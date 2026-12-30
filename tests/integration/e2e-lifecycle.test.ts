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
import { POST as ingestEventPOST } from "@/app/api/events/route";
import { createApiKey } from "@/lib/api-keys";
import {
  encryptSigningSecret,
  generateSigningSecret,
  parseEncryptionKey,
} from "@/lib/crypto/secrets";
import { replayDeadLetter } from "@/lib/dead-letters/service";
import {
  verifyWebhookSignature,
  WEBHOOK_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@/lib/delivery/signature";
import { getPrisma } from "@/lib/db";
import { createPrismaClient } from "@/lib/prisma-client";
import { dispatchDueDeliveries } from "@/worker/dispatcher";
import { processDeliveryJob } from "@/worker/processor";
import { createDeliveryQueue, type DeliveryJobData } from "@/worker/queue";
import { createRedisConnection } from "@/worker/redis";
import { getIntegrationEnv } from "../helpers/integration";

interface ReceivedWebhook {
  eventId: string;
  timestamp: string;
  signature: string;
  rawBody: Buffer;
  responseStatus: number;
}

describe("end-to-end webhook lifecycle (integration)", () => {
  const { databaseUrl, redisUrl } = getIntegrationEnv();
  const encryptionKey = parseEncryptionKey(process.env.ENCRYPTION_KEY!);
  const queuePrefix = `test-e2e-${randomUUID()}`;
  const signingSecret = generateSigningSecret();

  let prisma: PrismaClient;
  let redis: ReturnType<typeof createRedisConnection>;
  let workerRedis: ReturnType<typeof createRedisConnection>;
  let queue: ReturnType<typeof createDeliveryQueue>;
  let worker: Worker<DeliveryJobData>;
  let server: http.Server;
  let userId = "";
  let apiKeySecret = "";
  let endpointId = "";

  const received: ReceivedWebhook[] = [];
  const retryHits = new Map<string, number>();
  let failDeadLetter = true;

  async function ingest(type: string, payload: Record<string, unknown>) {
    const body = JSON.stringify({ type, payload });
    const response = await ingestEventPOST(
      new Request("http://localhost:3000/api/events", {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKeySecret}`,
          "content-type": "application/json",
          "idempotency-key": `idem-${randomUUID()}`,
        },
        body,
      }) as never,
    );
    expect(response.status).toBe(202);
    const parsed = (await response.json()) as {
      event: { id: string; type: string; deliveryCount: number };
    };
    expect(parsed.event.type).toBe(type);
    expect(parsed.event.deliveryCount).toBe(1);
    return { eventId: parsed.event.id, body };
  }

  async function dispatchDue() {
    const result = await dispatchDueDeliveries({ prisma, queue });
    expect(result.enqueued).toBeGreaterThanOrEqual(1);
  }

  async function waitForDeliveryStatus(
    deliveryId: string,
    expected: DeliveryStatus,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const row = await prisma.delivery.findUnique({
        where: { id: deliveryId },
        select: { status: true },
      });
      if (row?.status === expected) return;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error(`Timed out waiting for delivery ${deliveryId} -> ${expected}`);
  }

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
    redis = createRedisConnection(redisUrl);
    workerRedis = createRedisConnection(redisUrl);
    queue = createDeliveryQueue(redis, queuePrefix);

    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        const eventId = String(req.headers[WEBHOOK_ID_HEADER] ?? "");
        const timestamp = String(req.headers[WEBHOOK_TIMESTAMP_HEADER] ?? "");
        const signature = String(req.headers[WEBHOOK_SIGNATURE_HEADER] ?? "");
        let type = "";
        try {
          type = (JSON.parse(rawBody.toString("utf8")) as { type?: string }).type ?? "";
        } catch {
          type = "";
        }

        let responseStatus = 200;
        if (type === "e2e.retry") {
          const hits = (retryHits.get(eventId) ?? 0) + 1;
          retryHits.set(eventId, hits);
          responseStatus = hits === 1 ? 503 : 202;
        } else if (type === "e2e.dead-letter") {
          responseStatus = failDeadLetter ? 500 : 204;
        }

        received.push({ eventId, timestamp, signature, rawBody, responseStatus });
        res.writeHead(responseStatus);
        res.end(responseStatus >= 200 && responseStatus < 300 ? "accepted" : "try again");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    userId = `e2e-user-${randomUUID()}`;
    await prisma.user.create({
      data: {
        id: userId,
        name: "E2E Test User",
        email: `${userId}@example.test`,
        emailVerified: true,
      },
    });

    const createdKey = await createApiKey(prisma, userId, { name: "E2E ingestion key" });
    apiKeySecret = createdKey.secret;

    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: "E2E receiver",
        url: `http://127.0.0.1:${port}/webhook`,
        status: EndpointStatus.ACTIVE,
        secrets: {
          create: {
            secretCiphertext: encryptSigningSecret(signingSecret, encryptionKey),
          },
        },
      },
      select: { id: true },
    });
    endpointId = endpoint.id;

    worker = new Worker<DeliveryJobData>(
      queue.name,
      async (job, token) => {
        await processDeliveryJob(job, token, {
          prisma,
          encryptionKey,
          maxAttempts: 2,
          backoffBaseMs: 100,
          backoffCapMs: 100,
          nodeEnv: "test",
          allowLocalhost: true,
        });
      },
      { connection: workerRedis, prefix: queuePrefix, concurrency: 2 },
    );
    await worker.waitUntilReady();
  });

  afterAll(async () => {
    if (worker) await worker.close();
    if (queue) {
      await queue.obliterate({ force: true });
      await queue.close();
    }
    if (redis) await redis.quit();
    if (workerRedis) await workerRedis.quit();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (prisma && userId) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.apiKey.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    if (prisma) await prisma.$disconnect();
    await getPrisma().$disconnect();
  });

  it(
    "ingests via API key, delivers a signed success, retries then succeeds, dead-letters, and redelivers after replay",
    async () => {
      const bodiesByEvent = new Map<string, string>();

      // 1) Success: API -> PostgreSQL outbox -> BullMQ -> signed HTTP delivery.
      const success = await ingest("e2e.success", { step: "success" });
      bodiesByEvent.set(success.eventId, success.body);
      const successDelivery = await prisma.delivery.findFirstOrThrow({
        where: { eventId: success.eventId, endpointId },
      });
      await dispatchDue();
      await waitForDeliveryStatus(successDelivery.id, DeliveryStatus.SUCCEEDED);
      const successRow = await prisma.delivery.findUniqueOrThrow({
        where: { id: successDelivery.id },
        include: {
          attempts: { orderBy: { attemptNumber: "asc" } },
          deadLetters: true,
        },
      });
      expect(successRow.runNumber).toBe(1);
      expect(successRow.replayCount).toBe(0);
      expect(successRow.attempts.map((a) => [a.status, a.responseStatus])).toEqual([
        [AttemptStatus.SUCCEEDED, 200],
      ]);
      expect(successRow.deadLetters).toHaveLength(0);

      // 2) Retry: first attempt 503, delayed retry succeeds with 202.
      const retry = await ingest("e2e.retry", { step: "retry" });
      bodiesByEvent.set(retry.eventId, retry.body);
      const retryDelivery = await prisma.delivery.findFirstOrThrow({
        where: { eventId: retry.eventId, endpointId },
      });
      await dispatchDue();
      await waitForDeliveryStatus(retryDelivery.id, DeliveryStatus.SUCCEEDED);
      const retryRow = await prisma.delivery.findUniqueOrThrow({
        where: { id: retryDelivery.id },
        include: {
          attempts: { orderBy: { attemptNumber: "asc" } },
          deadLetters: true,
        },
      });
      expect(retryRow.attempts.map((a) => [a.status, a.responseStatus])).toEqual([
        [AttemptStatus.FAILED, 503],
        [AttemptStatus.SUCCEEDED, 202],
      ]);
      expect(retryRow.deadLetters).toHaveLength(0);

      // 3) Dead letter: two failed attempts exhaust maxAttempts.
      const dead = await ingest("e2e.dead-letter", { step: "dead-letter" });
      bodiesByEvent.set(dead.eventId, dead.body);
      const deadDelivery = await prisma.delivery.findFirstOrThrow({
        where: { eventId: dead.eventId, endpointId },
      });
      await dispatchDue();
      await waitForDeliveryStatus(deadDelivery.id, DeliveryStatus.DEAD_LETTER);
      const deadRow = await prisma.delivery.findUniqueOrThrow({
        where: { id: deadDelivery.id },
        include: {
          attempts: { orderBy: { attemptNumber: "asc" } },
          deadLetters: true,
        },
      });
      expect(deadRow.attempts.map((a) => [a.status, a.responseStatus])).toEqual([
        [AttemptStatus.FAILED, 500],
        [AttemptStatus.FAILED, 500],
      ]);
      expect(deadRow.deadLetters).toHaveLength(1);
      const openDeadLetter = deadRow.deadLetters[0];
      expect(openDeadLetter.runNumber).toBe(1);
      expect(openDeadLetter.status).toBe(DeadLetterStatus.OPEN);

      // 4) Replay: receiver recovers, replay creates run 2, and it succeeds.
      failDeadLetter = false;
      const replay = await replayDeadLetter(prisma, userId, openDeadLetter.id);
      expect(replay).toMatchObject({
        deliveryId: deadDelivery.id,
        newRunNumber: 2,
        replayCount: 1,
      });
      const queuedForReplay = await prisma.delivery.findUniqueOrThrow({
        where: { id: deadDelivery.id },
      });
      expect(queuedForReplay.status).toBe(DeliveryStatus.PENDING);
      expect(queuedForReplay.enqueuedAt).toBeNull();

      await dispatchDue();
      await waitForDeliveryStatus(deadDelivery.id, DeliveryStatus.SUCCEEDED);
      const replayedRow = await prisma.delivery.findUniqueOrThrow({
        where: { id: deadDelivery.id },
        include: {
          attempts: {
            orderBy: [{ runNumber: "asc" }, { attemptNumber: "asc" }],
          },
          deadLetters: true,
        },
      });
      expect(replayedRow.runNumber).toBe(2);
      expect(replayedRow.replayCount).toBe(1);
      expect(
        replayedRow.attempts.map((a) => [
          a.runNumber,
          a.attemptNumber,
          a.status,
          a.responseStatus,
        ]),
      ).toEqual([
        [1, 1, AttemptStatus.FAILED, 500],
        [1, 2, AttemptStatus.FAILED, 500],
        [2, 1, AttemptStatus.SUCCEEDED, 204],
      ]);
      expect(
        replayedRow.deadLetters.map((dl) => [dl.runNumber, dl.status]),
      ).toEqual([[1, DeadLetterStatus.REPLAYED]]);

      // Every attempt carried the exact raw body and a valid HMAC signature.
      expect(received.filter((r) => r.eventId === success.eventId)).toHaveLength(1);
      expect(received.filter((r) => r.eventId === retry.eventId)).toHaveLength(2);
      expect(received.filter((r) => r.eventId === dead.eventId)).toHaveLength(3);
      for (const request of received) {
        const expectedBody = bodiesByEvent.get(request.eventId);
        expect(expectedBody).toBeDefined();
        expect(request.rawBody.equals(Buffer.from(expectedBody!, "utf8"))).toBe(true);
        const verification = verifyWebhookSignature({
          messageId: request.eventId,
          timestampHeader: request.timestamp,
          signatureHeader: request.signature,
          rawBody: request.rawBody,
          secrets: [signingSecret],
        });
        expect(verification.ok).toBe(true);
      }
    },
    20_000,
  );
});
