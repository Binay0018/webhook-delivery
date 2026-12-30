import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { DelayedError } from "bullmq";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  encryptSigningSecret,
  generateSigningSecret,
  parseEncryptionKey,
} from "@/lib/crypto/secrets";
import { archivePendingDeadLetters } from "@/lib/dead-letters/archive";
import { verifyWebhookSignature } from "@/lib/delivery/signature";
import { createPrismaClient } from "@/lib/prisma-client";
import {
  buildEventPayloadKey,
  PAYLOAD_S3_THRESHOLD_BYTES,
  S3PayloadStorage,
  type PayloadStorage,
} from "@/lib/storage/s3";
import { processDeliveryJob, type ProcessDeliveryConfig } from "@/worker/processor";
import {
  getIntegrationEnv,
  LOCAL_GARAGE_S3,
} from "../helpers/integration";

jest.setTimeout(60_000);

function createStorage(): S3PayloadStorage {
  return new S3PayloadStorage({
    region: LOCAL_GARAGE_S3.region,
    bucket: LOCAL_GARAGE_S3.bucket,
    endpoint: LOCAL_GARAGE_S3.endpoint,
    forcePathStyle: true,
    accessKeyId: LOCAL_GARAGE_S3.accessKeyId,
    secretAccessKey: LOCAL_GARAGE_S3.secretAccessKey,
    presignExpiresSeconds: LOCAL_GARAGE_S3.presignExpiresSeconds,
  });
}

function delegateStorage(
  base: PayloadStorage,
  overrides: Partial<PayloadStorage>,
): PayloadStorage {
  return {
    bucket: base.bucket,
    putObject: (key, body, contentType) =>
      base.putObject(key, body, contentType),
    getObjectBytes: (key) => base.getObjectBytes(key),
    deleteObject: (key) => base.deleteObject(key),
    listObjects: (prefix, token) => base.listObjects(prefix, token),
    createPresignedDownloadUrl: (key, now) =>
      base.createPresignedDownloadUrl(key, now),
    ...overrides,
  };
}

function delayedJob(
  deliveryId: string,
  runNumber: number,
  onDelay?: (timestamp: number) => void,
) {
  return {
    data: { deliveryId, runNumber },
    moveToDelayed: async (timestamp: number) => {
      onDelay?.(timestamp);
    },
  };
}

describe("Phase 7 S3 worker delivery and dead-letter archives", () => {
  const { databaseUrl } = getIntegrationEnv();
  const encryptionKey = parseEncryptionKey(process.env.ENCRYPTION_KEY!);
  let prisma: PrismaClient;
  let storage: S3PayloadStorage;
  let server: http.Server;
  let targetUrl: string;
  let responseStatus: number;
  let received: Array<{ headers: http.IncomingHttpHeaders; body: Buffer }>;
  const createdUserIds: string[] = [];
  const trackedKeys = new Set<string>();

  function baseConfig(overrides: Partial<ProcessDeliveryConfig> = {}): ProcessDeliveryConfig {
    return {
      prisma,
      encryptionKey,
      maxAttempts: 1,
      backoffBaseMs: 10,
      backoffCapMs: 10,
      nodeEnv: "test",
      allowLocalhost: true,
      payloadStorage: storage,
      storageRetryDelayMs: 5_000,
      archiveMaxAttempts: 2,
      archiveRetryDelayMs: 1,
      ...overrides,
    };
  }

  async function createFixture(options: {
    offloaded: boolean;
    body?: string;
  }) {
    const userId = `phase7-worker-${randomUUID()}`;
    createdUserIds.push(userId);
    const plaintextSecret = generateSigningSecret();
    await prisma.user.create({
      data: {
        id: userId,
        name: "Phase 7 Worker User",
        email: `${userId}@example.test`,
        emailVerified: true,
      },
    });
    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: "Phase 7 Worker Endpoint",
        url: targetUrl,
        status: EndpointStatus.ACTIVE,
        secrets: {
          create: {
            secretCiphertext: encryptSigningSecret(plaintextSecret, encryptionKey),
          },
        },
      },
    });

    const body =
      options.body ??
      JSON.stringify({
        type: "phase7.event",
        payload: { data: "x".repeat(40_000), marker: randomUUID() },
      });
    const payloadBytes = Uint8Array.from(Buffer.from(body, "utf8"));
    let payloadS3Key: string | null = null;
    if (options.offloaded) {
      payloadS3Key = buildEventPayloadKey(randomUUID());
      await storage.putObject(payloadS3Key, payloadBytes, "application/json");
      trackedKeys.add(payloadS3Key);
    }

    const event = await prisma.event.create({
      data: {
        userId,
        type: "phase7.event",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        payload: options.offloaded ? null : payloadBytes,
        payloadS3Key,
        payloadSize: payloadBytes.byteLength,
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

    return {
      userId,
      endpoint,
      event,
      delivery,
      plaintextSecret,
      body,
      payloadBytes,
      payloadS3Key,
    };
  }

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
    storage = createStorage();
    responseStatus = 200;
    received = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        received.push({
          headers: req.headers,
          body: Buffer.concat(chunks),
        });
        res.writeHead(responseStatus);
        res.end(responseStatus >= 400 ? "receiver failure" : "accepted");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    targetUrl = `http://127.0.0.1:${port}/phase7`;
  });

  beforeEach(() => {
    responseStatus = 200;
    received = [];
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const key of trackedKeys) {
      await storage.deleteObject(key).catch(() => undefined);
    }
    await prisma.deadLetter.deleteMany({
      where: { delivery: { event: { userId: { in: createdUserIds } } } },
    });
    for (const userId of createdUserIds) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
  });

  it("still delivers existing inline payloads when S3 is configured", async () => {
    const fixture = await createFixture({
      offloaded: false,
      body: JSON.stringify({ type: "phase7.inline", payload: { ok: true } }),
    });

    const outcome = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig(),
    );
    expect(outcome).toMatchObject({ status: "succeeded", attemptNumber: 1 });
    expect(received).toHaveLength(1);
    expect(received[0].body.equals(fixture.payloadBytes)).toBe(true);
    expect(fixture.payloadS3Key).toBeNull();
  });

  it("delivers an offloaded payload byte-for-byte with a valid signature", async () => {
    const fixture = await createFixture({ offloaded: true });
    expect(Buffer.byteLength(fixture.body, "utf8")).toBeGreaterThan(
      PAYLOAD_S3_THRESHOLD_BYTES,
    );

    const outcome = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig(),
    );

    expect(outcome).toMatchObject({
      status: "succeeded",
      attemptNumber: 1,
      responseStatus: 200,
    });
    expect(received).toHaveLength(1);
    expect(received[0].body.equals(fixture.payloadBytes)).toBe(true);

    const verify = verifyWebhookSignature({
      messageId: fixture.event.id,
      timestampHeader: String(received[0].headers["x-webhook-timestamp"]),
      signatureHeader: String(received[0].headers["x-webhook-signature"]),
      rawBody: fixture.payloadBytes,
      secrets: [fixture.plaintextSecret],
    });
    expect(verify.ok).toBe(true);

    const delivery = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
      include: { attempts: true },
    });
    expect(delivery.status).toBe(DeliveryStatus.SUCCEEDED);
    expect(delivery.attemptCount).toBe(1);
    expect(delivery.attempts).toHaveLength(1);
    expect(delivery.attempts[0].status).toBe(AttemptStatus.SUCCEEDED);
  });

  it("delays and retries S3 read failures without consuming attempts or dead-lettering", async () => {
    const fixture = await createFixture({ offloaded: true });
    const failingStorage = delegateStorage(storage, {
      getObjectBytes: async () => {
        throw new Error("simulated S3 read outage");
      },
    });

    const scheduled: number[] = [];
    await expect(
      processDeliveryJob(
        delayedJob(fixture.delivery.id, 1, (timestamp) => scheduled.push(timestamp)),
        "token-1",
        baseConfig({ payloadStorage: failingStorage, maxAttempts: 1 }),
      ),
    ).rejects.toBeInstanceOf(DelayedError);

    expect(scheduled).toHaveLength(1);
    const afterFirstFailure = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
    });
    expect(afterFirstFailure.status).toBe(DeliveryStatus.PENDING);
    expect(afterFirstFailure.attemptCount).toBe(0);
    expect(afterFirstFailure.lastError).toMatch(/Object storage read failed/);
    expect(afterFirstFailure.nextAttemptAt.getTime()).toBe(scheduled[0]);
    expect(
      await prisma.deliveryAttempt.count({
        where: { deliveryId: fixture.delivery.id },
      }),
    ).toBe(0);

    for (let index = 0; index < 4; index += 1) {
      const outcome = await processDeliveryJob(
        delayedJob(fixture.delivery.id, 1),
        undefined,
        baseConfig({ payloadStorage: failingStorage, maxAttempts: 1 }),
      );
      expect(outcome).toMatchObject({ status: "storage_retry_scheduled" });
    }

    const stillPending = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
    });
    expect(stillPending.status).toBe(DeliveryStatus.PENDING);
    expect(stillPending.attemptCount).toBe(0);
    expect(
      await prisma.deliveryAttempt.count({
        where: { deliveryId: fixture.delivery.id },
      }),
    ).toBe(0);
    expect(
      await prisma.deadLetter.count({
        where: { deliveryId: fixture.delivery.id },
      }),
    ).toBe(0);
    const endpointAfterOutage = await prisma.endpoint.findUniqueOrThrow({
      where: { id: fixture.endpoint.id },
    });
    expect(endpointAfterOutage.status).toBe(EndpointStatus.ACTIVE);
    expect(received).toHaveLength(0);

    // S3 recovers: the same delivery succeeds on attempt 1 with no lost attempt.
    const recovered = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig({ payloadStorage: storage, maxAttempts: 1 }),
    );
    expect(recovered).toMatchObject({
      status: "succeeded",
      attemptNumber: 1,
      responseStatus: 200,
    });
    expect(received).toHaveLength(1);
    expect(received[0].body.equals(fixture.payloadBytes)).toBe(true);
  });

  it("delays on an S3 payload size mismatch without consuming an attempt", async () => {
    const fixture = await createFixture({ offloaded: true });
    const mismatchedStorage = delegateStorage(storage, {
      getObjectBytes: async () => Uint8Array.from(Buffer.from("short", "utf8")),
    });

    const outcome = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig({ payloadStorage: mismatchedStorage, maxAttempts: 1 }),
    );
    expect(outcome).toMatchObject({ status: "storage_retry_scheduled" });
    expect(outcome.status === "storage_retry_scheduled" && outcome.failureReason).toMatch(
      /payload size mismatch/,
    );

    const delivery = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
    });
    expect(delivery.status).toBe(DeliveryStatus.PENDING);
    expect(delivery.attemptCount).toBe(0);
    expect(
      await prisma.deliveryAttempt.count({
        where: { deliveryId: fixture.delivery.id },
      }),
    ).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("never dead-letters an offloaded event when the worker has no S3 config", async () => {
    const fixture = await createFixture({ offloaded: true });

    for (let index = 0; index < 3; index += 1) {
      const outcome = await processDeliveryJob(
        delayedJob(fixture.delivery.id, 1),
        undefined,
        baseConfig({ payloadStorage: null, maxAttempts: 1 }),
      );
      expect(outcome).toMatchObject({
        status: "storage_retry_scheduled",
        failureReason: "Object storage is not configured for this worker.",
      });
    }

    const delivery = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
    });
    expect(delivery.status).toBe(DeliveryStatus.PENDING);
    expect(delivery.attemptCount).toBe(0);
    expect(
      await prisma.deliveryAttempt.count({
        where: { deliveryId: fixture.delivery.id },
      }),
    ).toBe(0);
    expect(
      await prisma.deadLetter.count({
        where: { deliveryId: fixture.delivery.id },
      }),
    ).toBe(0);
    expect(received).toHaveLength(0);

    const recovered = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig({ payloadStorage: storage, maxAttempts: 1 }),
    );
    expect(recovered).toMatchObject({ status: "succeeded", attemptNumber: 1 });
    expect(received).toHaveLength(1);
  });

  it("archives dead letters with transient upload retry and preserves the payload", async () => {
    responseStatus = 500;
    const fixture = await createFixture({ offloaded: true });
    let putCalls = 0;
    const flakyStorage = delegateStorage(storage, {
      putObject: async (key, body, contentType) => {
        putCalls += 1;
        if (putCalls === 1) {
          throw new Error("transient archive upload failure");
        }
        await storage.putObject(key, body, contentType);
      },
    });

    const outcome = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig({
        payloadStorage: flakyStorage,
        maxAttempts: 1,
        archiveMaxAttempts: 3,
        archiveRetryDelayMs: 1,
      }),
    );
    expect(outcome).toMatchObject({
      status: "dead_lettered",
      reason: "MAX_ATTEMPTS_EXHAUSTED",
    });
    expect(putCalls).toBe(2);

    const deadLetter = await prisma.deadLetter.findUniqueOrThrow({
      where: {
        deliveryId_runNumber: { deliveryId: fixture.delivery.id, runNumber: 1 },
      },
    });
    expect(deadLetter.archiveS3Key).toBeTruthy();
    trackedKeys.add(deadLetter.archiveS3Key!);

    const archiveBytes = await storage.getObjectBytes(deadLetter.archiveS3Key!);
    const archive = JSON.parse(Buffer.from(archiveBytes).toString("utf8")) as {
      deadLetter: { reason: string };
      event: { id: string };
      delivery: { id: string; attemptCount: number };
      attempts: Array<{ status: string; responseStatus: number | null }>;
      payload: { sizeBytes: number; encoding: string; body: string };
    };
    expect(archive.deadLetter.reason).toBe("MAX_ATTEMPTS_EXHAUSTED");
    expect(archive.event.id).toBe(fixture.event.id);
    expect(archive.delivery.id).toBe(fixture.delivery.id);
    expect(archive.delivery.attemptCount).toBe(1);
    expect(archive.attempts).toHaveLength(1);
    expect(archive.attempts[0]).toMatchObject({
      status: AttemptStatus.FAILED,
      responseStatus: 500,
    });
    expect(archive.payload.sizeBytes).toBe(fixture.payloadBytes.byteLength);
    expect(archive.payload.encoding).toBe("utf8");
    expect(archive.payload.body).toBe(fixture.body);

    const delivery = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
    });
    expect(delivery.status).toBe(DeliveryStatus.DEAD_LETTER);
    expect(delivery.attemptCount).toBe(1);
  });

  it("leaves failed archives unarchived and retries them in the pending archive sweep", async () => {
    responseStatus = 500;
    const fixture = await createFixture({ offloaded: true });
    const alwaysFailingPut = delegateStorage(storage, {
      putObject: async () => {
        throw new Error("simulated S3 put outage");
      },
    });

    const outcome = await processDeliveryJob(
      delayedJob(fixture.delivery.id, 1),
      undefined,
      baseConfig({
        payloadStorage: alwaysFailingPut,
        maxAttempts: 1,
        archiveMaxAttempts: 1,
        archiveRetryDelayMs: 0,
      }),
    );
    expect(outcome).toMatchObject({ status: "dead_lettered" });

    const pending = await prisma.deadLetter.findUniqueOrThrow({
      where: {
        deliveryId_runNumber: { deliveryId: fixture.delivery.id, runNumber: 1 },
      },
    });
    expect(pending.status).toBe(DeadLetterStatus.OPEN);
    expect(pending.archiveS3Key).toBeNull();

    const deliveryAfterFailure = await prisma.delivery.findUniqueOrThrow({
      where: { id: fixture.delivery.id },
      include: { attempts: true },
    });
    expect(deliveryAfterFailure.status).toBe(DeliveryStatus.DEAD_LETTER);
    expect(deliveryAfterFailure.attemptCount).toBe(1);
    expect(deliveryAfterFailure.attempts).toHaveLength(1);

    const sweep = await archivePendingDeadLetters({
      prisma,
      storage,
      limit: 500,
      now: new Date(),
      // Target only this test's dead letter so the shared test database's
      // unrelated pending rows are never uploaded to local Garage.
      deadLetterIds: [pending.id],
    });
    expect(sweep).toMatchObject({ scanned: 1, archived: 1, failed: 0 });

    const archived = await prisma.deadLetter.findUniqueOrThrow({
      where: { id: pending.id },
    });
    expect(archived.archiveS3Key).toBeTruthy();
    trackedKeys.add(archived.archiveS3Key!);
    const archive = JSON.parse(
      Buffer.from(await storage.getObjectBytes(archived.archiveS3Key!)).toString(
        "utf8",
      ),
    ) as { payload: { body: string }; event: { id: string } };
    expect(archive.event.id).toBe(fixture.event.id);
    expect(archive.payload.body).toBe(fixture.body);
  });
});
