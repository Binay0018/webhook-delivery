import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Worker } from "bullmq";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { encryptSigningSecret, generateSigningSecret, parseEncryptionKey } from "@/lib/crypto/secrets";
import { verifyWebhookSignature } from "@/lib/delivery/signature";
import { createPrismaClient } from "@/lib/prisma-client";
import { dispatchDueDeliveries } from "@/worker/dispatcher";
import { acquireLeaderLock } from "@/worker/leader-lock";
import { processDeliveryJob } from "@/worker/processor";
import { createDeliveryQueue, type DeliveryJobData } from "@/worker/queue";
import { createRedisConnection } from "@/worker/redis";
import { getIntegrationEnv } from "../helpers/integration";

describe("worker delivery pipeline (integration)", () => {
  const { databaseUrl, redisUrl } = getIntegrationEnv();
  const encryptionKey = parseEncryptionKey(process.env.ENCRYPTION_KEY!);
  let prisma: PrismaClient;
  let redis: ReturnType<typeof createRedisConnection>;
  let queue: ReturnType<typeof createDeliveryQueue>;
  const queuePrefix = `test-worker-${randomUUID()}`;
  const createdUserIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
    redis = createRedisConnection(redisUrl);
    queue = createDeliveryQueue(redis, queuePrefix);
  });

  afterAll(async () => {
    for (const userId of createdUserIds) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await queue.obliterate({ force: true });
    await queue.close();
    await redis.quit();
    await prisma.$disconnect();
  });

  async function createFixture(url: string, endpointStatus: EndpointStatus = EndpointStatus.ACTIVE) {
    const userId = `worker-user-${randomUUID()}`;
    createdUserIds.push(userId);
    const plaintextSecret = generateSigningSecret();

    await prisma.user.create({
      data: {
        id: userId,
        name: "Worker Test User",
        email: `${userId}@example.com`,
        emailVerified: true,
      },
    });

    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: "Test Endpoint",
        url,
        status: endpointStatus,
        secrets: {
          create: {
            secretCiphertext: encryptSigningSecret(plaintextSecret, encryptionKey),
          },
        },
      },
    });

    const payload = Buffer.from(JSON.stringify({ type: "test.event", payload: { ok: true } }), "utf8");
    const event = await prisma.event.create({
      data: {
        userId,
        type: "test.event",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        payload,
        payloadSize: payload.byteLength,
      },
    });

    const delivery = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId: endpoint.id,
        status: DeliveryStatus.PENDING,
        runNumber: 1,
        nextAttemptAt: new Date(Date.now() - 1000),
      },
    });

    return { userId, endpoint, event, delivery, plaintextSecret };
  }

  it("dispatches, delivers with HMAC signature, retries via moveToDelayed, and dead-letters", async () => {
    let mode: "ok" | "flaky" | "fail" = "ok";
    let flakyHits = 0;
    const receivedHeaders: Array<http.IncomingHttpHeaders> = [];

    const server = http.createServer((req, res) => {
      receivedHeaders.push(req.headers);
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (mode === "ok") {
          res.writeHead(200);
          res.end("accepted");
        } else if (mode === "flaky") {
          flakyHits += 1;
          if (flakyHits === 1) {
            res.writeHead(503);
            res.end("try again");
          } else {
            res.writeHead(202);
            res.end("accepted on retry");
          }
        } else {
          res.writeHead(500);
          res.end("always failing");
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const targetUrl = `http://127.0.0.1:${port}/webhook`;

    const workerRedis = createRedisConnection(redisUrl);
    const worker = new Worker<DeliveryJobData>(
      queue.name,
      async (job, token) => {
        await processDeliveryJob(job, token, {
          prisma,
          encryptionKey,
          maxAttempts: 3,
          backoffBaseMs: 50,
          backoffCapMs: 100,
          nodeEnv: "test",
          allowLocalhost: true,
        });
      },
      { connection: workerRedis, prefix: queuePrefix, concurrency: 2 },
    );

    const waitForDeliveryStatus = async (
      deliveryId: string,
      expected: DeliveryStatus,
    ): Promise<void> => {
      const deadline = Date.now() + 8_000;
      while (Date.now() < deadline) {
        const row = await prisma.delivery.findUnique({ where: { id: deliveryId } });
        if (row?.status === expected) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`Timed out waiting for delivery ${deliveryId} -> ${expected}`);
    };

    try {
      // 1) Success case
      mode = "ok";
      const f1 = await createFixture(targetUrl);
      const d1 = await dispatchDueDeliveries({ prisma, queue });
      expect(d1.enqueued).toBeGreaterThanOrEqual(1);
      await waitForDeliveryStatus(f1.delivery.id, DeliveryStatus.SUCCEEDED);

      const updated1 = await prisma.delivery.findUnique({
        where: { id: f1.delivery.id },
        include: { attempts: true },
      });
      expect(updated1?.enqueuedAt).not.toBeNull();
      expect(updated1?.attemptCount).toBe(1);
      expect(updated1?.attempts).toHaveLength(1);
      expect(updated1?.attempts[0].status).toBe(AttemptStatus.SUCCEEDED);

      const lastHeaders = receivedHeaders[receivedHeaders.length - 1];
      const verify = verifyWebhookSignature({
        messageId: f1.event.id,
        timestampHeader: String(lastHeaders["x-webhook-timestamp"]),
        signatureHeader: String(lastHeaders["x-webhook-signature"]),
        rawBody: Buffer.from(f1.event.payload!),
        secrets: [f1.plaintextSecret],
      });
      expect(verify.ok).toBe(true);

      // 2) Flaky retry via moveToDelayed + DelayedError
      mode = "flaky";
      flakyHits = 0;
      const f2 = await createFixture(targetUrl);
      await dispatchDueDeliveries({ prisma, queue });
      await waitForDeliveryStatus(f2.delivery.id, DeliveryStatus.SUCCEEDED);

      const attempts2 = await prisma.deliveryAttempt.findMany({
        where: { deliveryId: f2.delivery.id },
        orderBy: { attemptNumber: "asc" },
      });
      expect(attempts2.map((a) => a.status)).toEqual([
        AttemptStatus.FAILED,
        AttemptStatus.SUCCEEDED,
      ]);

      // 3) Exhaust attempts -> dead letter
      mode = "fail";
      const f3 = await createFixture(targetUrl);
      await dispatchDueDeliveries({ prisma, queue });
      await waitForDeliveryStatus(f3.delivery.id, DeliveryStatus.DEAD_LETTER);

      const dlq = await prisma.deadLetter.findUnique({
        where: { deliveryId_runNumber: { deliveryId: f3.delivery.id, runNumber: 1 } },
      });
      expect(dlq?.status).toBe(DeadLetterStatus.OPEN);
      expect(dlq?.lastResponseStatus).toBe(500);
    } finally {
      await worker.close();
      await workerRedis.quit();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("marks stale PENDING attempts FAILED on the next run", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const f = await createFixture(`http://127.0.0.1:${port}/hook`);
      await prisma.deliveryAttempt.create({
        data: {
          deliveryId: f.delivery.id,
          runNumber: 1,
          attemptNumber: 1,
          status: AttemptStatus.PENDING,
        },
      });

      const outcome = await processDeliveryJob(
        {
          data: { deliveryId: f.delivery.id, runNumber: 1 },
          moveToDelayed: async () => undefined,
        },
        undefined,
        {
          prisma,
          encryptionKey,
          maxAttempts: 8,
          backoffBaseMs: 50,
          backoffCapMs: 100,
          nodeEnv: "test",
          allowLocalhost: true,
        },
      );

      expect(outcome.status).toBe("succeeded");
      const attempts = await prisma.deliveryAttempt.findMany({
        where: { deliveryId: f.delivery.id },
        orderBy: { attemptNumber: "asc" },
      });
      expect(attempts).toHaveLength(2);
      expect(attempts[0].status).toBe(AttemptStatus.FAILED);
      expect(attempts[0].failureReason).toBe("STALE_PENDING_ATTEMPT");
      expect(attempts[1].status).toBe(AttemptStatus.SUCCEEDED);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("only accepts 2xx, never follows redirects, times out, and stores a truncated response", async () => {
    const hits = { redirect: 0, final: 0, slow: 0, long: 0 };
    const openResponses: http.ServerResponse[] = [];
    const server = http.createServer((req, res) => {
      if (req.url === "/redirect") {
        hits.redirect += 1;
        res.writeHead(302, { Location: "/final" });
        res.end("Redirecting");
        return;
      }
      if (req.url === "/final") {
        hits.final += 1;
        res.writeHead(200);
        res.end("should never be requested");
        return;
      }
      if (req.url === "/slow") {
        hits.slow += 1;
        openResponses.push(res);
        return;
      }
      if (req.url === "/long") {
        hits.long += 1;
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("E".repeat(2_000));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const baseConfig = {
      prisma,
      encryptionKey,
      backoffBaseMs: 50,
      backoffCapMs: 100,
      nodeEnv: "test",
      allowLocalhost: true,
    };

    try {
      const redirectFixture = await createFixture(`http://127.0.0.1:${port}/redirect`);
      const redirectOutcome = await processDeliveryJob(
        {
          data: { deliveryId: redirectFixture.delivery.id, runNumber: 1 },
          moveToDelayed: async () => {
            throw new Error("Direct processor call must not move jobs");
          },
        },
        undefined,
        { ...baseConfig, maxAttempts: 3 },
      );
      expect(redirectOutcome.status).toBe("retry_scheduled");
      const redirectAttempt = await prisma.deliveryAttempt.findFirstOrThrow({
        where: { deliveryId: redirectFixture.delivery.id },
      });
      expect(redirectAttempt.status).toBe(AttemptStatus.FAILED);
      expect(redirectAttempt.responseStatus).toBe(302);
      expect(redirectAttempt.latencyMs).not.toBeNull();
      expect(redirectAttempt.failureReason).toContain("REDIRECT_NOT_ALLOWED (HTTP 302)");
      expect(hits.redirect).toBe(1);
      expect(hits.final).toBe(0);

      const slowFixture = await createFixture(`http://127.0.0.1:${port}/slow`);
      const timeoutOutcome = await processDeliveryJob(
        {
          data: { deliveryId: slowFixture.delivery.id, runNumber: 1 },
          moveToDelayed: async () => {
            throw new Error("Direct processor call must not move jobs");
          },
        },
        undefined,
        { ...baseConfig, maxAttempts: 3, timeoutMs: 80 },
      );
      expect(timeoutOutcome).toMatchObject({
        status: "retry_scheduled",
        attemptNumber: 1,
        failureReason: "Request timed out after 80ms",
      });
      const timeoutAttempt = await prisma.deliveryAttempt.findFirstOrThrow({
        where: { deliveryId: slowFixture.delivery.id },
      });
      expect(timeoutAttempt.status).toBe(AttemptStatus.FAILED);
      expect(timeoutAttempt.responseStatus).toBeNull();
      expect(timeoutAttempt.latencyMs).not.toBeNull();
      expect(timeoutAttempt.failureReason).toBe("Request timed out after 80ms");
      expect(hits.slow).toBe(1);

      const longFixture = await createFixture(`http://127.0.0.1:${port}/long`);
      const longOutcome = await processDeliveryJob(
        {
          data: { deliveryId: longFixture.delivery.id, runNumber: 1 },
          moveToDelayed: async () => {
            throw new Error("Direct processor call must not move jobs");
          },
        },
        undefined,
        { ...baseConfig, maxAttempts: 1 },
      );
      expect(longOutcome.status).toBe("dead_lettered");
      const longAttempt = await prisma.deliveryAttempt.findFirstOrThrow({
        where: { deliveryId: longFixture.delivery.id },
      });
      expect(longAttempt.status).toBe(AttemptStatus.FAILED);
      expect(longAttempt.responseStatus).toBe(500);
      expect(longAttempt.latencyMs).not.toBeNull();
      expect(longAttempt.failureReason).toMatch(/^HTTP 500: E+\.\.\.$/);
      expect(longAttempt.failureReason!.length).toBeLessThanOrEqual(500);
      expect(hits.long).toBe(1);
      const deadLetter = await prisma.deadLetter.findUniqueOrThrow({
        where: {
          deliveryId_runNumber: { deliveryId: longFixture.delivery.id, runNumber: 1 },
        },
      });
      expect(deadLetter.lastResponseStatus).toBe(500);
      expect(deadLetter.lastError).toBe(longAttempt.failureReason);
    } finally {
      for (const res of openResponses) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("never requests an SSRF-blocked URL, logs the attempt, and dead-letters immediately", async () => {
    const f = await createFixture("https://169.254.169.254/latest/meta-data");

    const outcome = await processDeliveryJob(
      {
        data: { deliveryId: f.delivery.id, runNumber: 1 },
        moveToDelayed: async () => {
          throw new Error("Should not retry SSRF-blocked delivery");
        },
      },
      undefined,
      {
        prisma,
        encryptionKey,
        maxAttempts: 8,
        backoffBaseMs: 50,
        backoffCapMs: 100,
        nodeEnv: "test",
        allowLocalhost: true,
      },
    );

    expect(outcome.status).toBe("dead_lettered");
    const delivery = await prisma.delivery.findUnique({
      where: { id: f.delivery.id },
      include: { attempts: true, deadLetters: true },
    });
    expect(delivery?.status).toBe(DeliveryStatus.DEAD_LETTER);
    expect(delivery?.attempts).toHaveLength(1);
    expect(delivery?.attempts[0].status).toBe(AttemptStatus.FAILED);
    expect(delivery?.attempts[0].failureReason).toContain("SSRF_BLOCKED");
    expect(delivery?.deadLetters[0].reason).toBe("SSRF_BLOCKED");
  });

  it("acquires and releases the Redis leader lock exclusively", async () => {
    const key = `test-lock:${randomUUID()}`;
    const lock1 = await acquireLeaderLock(redis, key, 5_000);
    const lock2 = await acquireLeaderLock(redis, key, 5_000);

    expect(lock1.acquired).toBe(true);
    expect(lock2.acquired).toBe(false);

    await lock1.release();
    const lock3 = await acquireLeaderLock(redis, key, 5_000);
    expect(lock3.acquired).toBe(true);
    await lock3.release();
  });
});
