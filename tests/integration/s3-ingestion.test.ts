import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { createHmac, randomUUID } from "node:crypto";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { POST as ingestEventPOST } from "@/app/api/events/route";
import { GET as eventPayloadGET } from "@/app/api/events/[id]/payload/route";
import { GET as deadLetterArchiveGET } from "@/app/api/dead-letters/[id]/archive/route";
import { createApiKey } from "@/lib/api-keys";
import { parseEnv } from "@/lib/env";
import { ingestEvent } from "@/lib/events/service";
import { createPrismaClient } from "@/lib/prisma-client";
import { getPrisma } from "@/lib/db";
import {
  buildDeadLetterArchiveKey,
  buildEventPayloadKey,
  PAYLOAD_S3_THRESHOLD_BYTES,
  S3PayloadStorage,
  type PayloadStorage,
} from "@/lib/storage/s3";
import type { PresignedDownloadUrl } from "@/lib/storage/s3";
import {
  createDeadLetterArchiveDownload,
  createEventPayloadDownload,
} from "@/lib/storage/downloads";
import { cleanupOrphanedObjects } from "@/lib/storage/orphan-cleanup";
import {
  getIntegrationEnv,
  installLocalS3Env,
  LOCAL_GARAGE_S3,
} from "../helpers/integration";

installLocalS3Env();
const runtimeEnv = parseEnv(process.env);

jest.setTimeout(60_000);

function jsonBodyOfExactByteSize(size: number, marker = "x"): string {
  const prefix = '{"type":"phase7.test","payload":{"pad":"';
  const suffix = '"}}';
  const padLength =
    size - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
  if (padLength < 1) throw new Error("Requested size is too small.");
  return `${prefix}${marker.repeat(padLength)}${suffix}`;
}

function eventRequest(apiKey: string, idempotencyKey: string, body: string): Request {
  return new Request("http://localhost:3000/api/events", {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
      "idempotency-key": idempotencyKey,
    },
    body,
  });
}

function storageRef(): S3PayloadStorage {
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

describe("Phase 7 S3 ingestion, presigned downloads and orphan cleanup", () => {
  const { databaseUrl } = getIntegrationEnv();
  let prisma: PrismaClient;
  let storage: S3PayloadStorage;
  let userA: string;
  let userB: string;
  let apiKeyA: { secret: string };
  const createdUserIds: string[] = [];
  const trackedKeys = new Set<string>();

  async function createUser(label: string): Promise<string> {
    const id = `phase7-ingest-${label}-${randomUUID()}`;
    createdUserIds.push(id);
    await prisma.user.create({
      data: {
        id,
        name: `Phase 7 ${label}`,
        email: `${id}@example.test`,
        emailVerified: true,
      },
    });
    return id;
  }

  async function sessionCookie(userId: string): Promise<string> {
    const token = `${randomUUID()}${randomUUID()}`.replaceAll("-", "");
    await prisma.session.create({
      data: {
        id: randomUUID(),
        token,
        userId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const signature = createHmac("sha256", runtimeEnv.BETTER_AUTH_SECRET)
      .update(token)
      .digest("base64");
    const prefix = runtimeEnv.APP_URL.startsWith("https://") ? "__Secure-" : "";
    return `${prefix}better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
  }

  function apiRequest(path: string, cookie: string): Request {
    return new Request(`${runtimeEnv.APP_URL}${path}`, {
      method: "GET",
      headers: {
        cookie,
        host: new URL(runtimeEnv.APP_URL).host,
      },
    });
  }

  async function postLargeEvent(
    userId: string,
    secret: string,
    body: string,
    idempotencyKey = `idem-${randomUUID()}`,
  ): Promise<{ status: number; id: string; headers: Headers }> {
    const response = await ingestEventPOST(
      eventRequest(secret, idempotencyKey, body) as never,
    );
    const payload = (await response.json()) as {
      event?: { id: string };
    };
    expect(response.status).toBe(202);
    const id = payload.event!.id;

    const row = await prisma.event.findUniqueOrThrow({
      where: { id, userId },
      select: { payloadS3Key: true },
    });
    if (row.payloadS3Key) trackedKeys.add(row.payloadS3Key);
    return { status: response.status, id, headers: response.headers };
  }

  async function createEndpoint(userId: string): Promise<string> {
    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: `Phase 7 endpoint ${randomUUID().slice(0, 8)}`,
        url: "https://example.com/phase7",
        status: EndpointStatus.ACTIVE,
      },
    });
    return endpoint.id;
  }

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
    storage = storageRef();
    userA = await createUser("a");
    userB = await createUser("b");
    const createdKey = await createApiKey(prisma, userA, { name: "Phase 7 key" });
    apiKeyA = { secret: createdKey.secret };
  });

  afterAll(async () => {
    for (const key of trackedKeys) {
      await storage.deleteObject(key).catch(() => undefined);
    }
    for (const userId of createdUserIds) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.apiKey.deleteMany({ where: { userId } });
      await prisma.session.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
    await getPrisma().$disconnect();
  });

  it("keeps bodies at exactly 32 KiB inline and offloads 32 KiB + 1 byte byte-for-byte", async () => {
    await createEndpoint(userA);
    const atThreshold = jsonBodyOfExactByteSize(
      PAYLOAD_S3_THRESHOLD_BYTES,
      "a",
    );
    const overThreshold = jsonBodyOfExactByteSize(
      PAYLOAD_S3_THRESHOLD_BYTES + 1,
      "b",
    );

    const inlineResponse = await ingestEventPOST(
      eventRequest(apiKeyA.secret, `idem-${randomUUID()}`, atThreshold) as never,
    );
    expect(inlineResponse.status).toBe(202);
    const inlineBody = (await inlineResponse.json()) as {
      event: { id: string };
    };
    const inlineRow = await prisma.event.findUniqueOrThrow({
      where: { id: inlineBody.event.id, userId: userA },
    });
    expect(inlineRow.payloadS3Key).toBeNull();
    expect(inlineRow.payload).not.toBeNull();
    expect(Buffer.from(inlineRow.payload as Uint8Array).equals(Buffer.from(atThreshold, "utf8"))).toBe(true);
    expect(inlineRow.payloadSize).toBe(PAYLOAD_S3_THRESHOLD_BYTES);

    const offloadedResponse = await ingestEventPOST(
      eventRequest(apiKeyA.secret, `idem-${randomUUID()}`, overThreshold) as never,
    );
    expect(offloadedResponse.status).toBe(202);
    const offloadedBody = (await offloadedResponse.json()) as {
      event: { id: string };
    };
    const offloadedRow = await prisma.event.findUniqueOrThrow({
      where: { id: offloadedBody.event.id, userId: userA },
    });
    expect(offloadedRow.payload).toBeNull();
    expect(offloadedRow.payloadS3Key).toBe(
      buildEventPayloadKey(offloadedBody.event.id),
    );
    expect(offloadedRow.payloadSize).toBe(PAYLOAD_S3_THRESHOLD_BYTES + 1);
    trackedKeys.add(offloadedRow.payloadS3Key!);

    const storedBytes = await storage.getObjectBytes(offloadedRow.payloadS3Key!);
    expect(Buffer.from(storedBytes).equals(Buffer.from(overThreshold, "utf8"))).toBe(
      true,
    );
  });

  it("returns the existing event on idempotent replay and deletes the losing upload", async () => {
    const body = jsonBodyOfExactByteSize(48 * 1024, "r");
    const idempotencyKey = `idem-${randomUUID()}`;

    const first = await ingestEventPOST(
      eventRequest(apiKeyA.secret, idempotencyKey, body) as never,
    );
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as { event: { id: string } };
    const firstRow = await prisma.event.findUniqueOrThrow({
      where: { id: firstBody.event.id },
    });
    const firstKey = firstRow.payloadS3Key!;
    trackedKeys.add(firstKey);

    const keysBeforeReplay = new Set(
      (await storage.listObjects("events/")).objects.map((object) => object.key),
    );

    const replay = await ingestEventPOST(
      eventRequest(apiKeyA.secret, idempotencyKey, body) as never,
    );
    expect(replay.status).toBe(202);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(((await replay.json()) as { event: { id: string } }).event.id).toBe(
      firstBody.event.id,
    );

    const keysAfterReplay = new Set(
      (await storage.listObjects("events/")).objects.map((object) => object.key),
    );
    expect(keysAfterReplay).toEqual(keysBeforeReplay);
    expect(await prisma.event.count({ where: { idempotencyKey } })).toBe(1);
    const stored = await storage.getObjectBytes(firstKey);
    expect(Buffer.from(stored).equals(Buffer.from(body, "utf8"))).toBe(true);
  });

  it("returns 503 storage_unavailable and writes no event when upload fails", async () => {
    const failingStorage = {
      bucket: "fake",
      putObject: async () => {
        throw new Error("simulated S3 put outage");
      },
      getObjectBytes: async () => {
        throw new Error("not used");
      },
      deleteObject: async () => {
        throw new Error("not used");
      },
      listObjects: async () => ({ objects: [] }),
      createPresignedDownloadUrl: async () => {
        throw new Error("not used");
      },
    } satisfies PayloadStorage;
    const body = jsonBodyOfExactByteSize(40 * 1024, "f");
    const idempotencyKey = `idem-${randomUUID()}`;

    await expect(
      ingestEvent({
        prisma,
        userId: userA,
        apiKeyId: null,
        idempotencyKey,
        bodyBytes: Uint8Array.from(Buffer.from(body, "utf8")),
        payloadStorage: failingStorage,
      }),
    ).rejects.toMatchObject({
      status: 503,
      code: "storage_unavailable",
    });
    expect(await prisma.event.count({ where: { idempotencyKey } })).toBe(0);
  });

  it("deletes the uploaded object when the database transaction rolls back", async () => {
    const uploaded: string[] = [];
    const deleted: string[] = [];
    const trackingStorage: PayloadStorage = {
      bucket: storage.bucket,
      putObject: async (key, body, contentType) => {
        await storage.putObject(key, body, contentType);
        uploaded.push(key);
      },
      getObjectBytes: (key) => storage.getObjectBytes(key),
      deleteObject: async (key) => {
        deleted.push(key);
        await storage.deleteObject(key);
      },
      listObjects: (prefix, token) => storage.listObjects(prefix, token),
      createPresignedDownloadUrl: (key, now) =>
        storage.createPresignedDownloadUrl(key, now),
    };
    const body = jsonBodyOfExactByteSize(40 * 1024, "q");
    const idempotencyKey = `idem-${randomUUID()}`;

    await expect(
      ingestEvent({
        prisma,
        userId: `missing-owner-${randomUUID()}`,
        apiKeyId: null,
        idempotencyKey,
        bodyBytes: Uint8Array.from(Buffer.from(body, "utf8")),
        payloadStorage: trackingStorage,
      }),
    ).rejects.toBeDefined();

    expect(uploaded).toHaveLength(1);
    expect(deleted).toEqual(uploaded);
    await expect(storage.getObjectBytes(uploaded[0])).rejects.toBeDefined();
    expect(await prisma.event.count({ where: { idempotencyKey } })).toBe(0);
  });

  it("keeps all payloads inline when S3 is not configured (no-S3 fallback)", async () => {
    const body = jsonBodyOfExactByteSize(40 * 1024, "n");
    const idempotencyKey = `idem-${randomUUID()}`;

    const created = await ingestEvent({
      prisma,
      userId: userA,
      apiKeyId: null,
      idempotencyKey,
      bodyBytes: Uint8Array.from(Buffer.from(body, "utf8")),
      payloadStorage: null,
    });
    const row = await prisma.event.findUniqueOrThrow({
      where: { id: created.event.id },
    });
    expect(row.payloadS3Key).toBeNull();
    expect(row.payload).not.toBeNull();
    expect(Buffer.from(row.payload as Uint8Array).byteLength).toBe(body.length);
    expect(Buffer.from(row.payload as Uint8Array).equals(Buffer.from(body, "utf8"))).toBe(true);
  });

  it("returns short-lived presigned payload URLs only to the owning tenant", async () => {
    const body = jsonBodyOfExactByteSize(40 * 1024, "p");
    const created = await postLargeEvent(
      userA,
      apiKeyA.secret,
      body,
      `idem-${randomUUID()}`,
    );
    const cookieA = await sessionCookie(userA);
    const cookieB = await sessionCookie(userB);

    const own = await eventPayloadGET(
      apiRequest(`/api/events/${created.id}/payload`, cookieA) as never,
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(own.status).toBe(200);
    expect(own.headers.get("cache-control")).toBe("no-store");
    const download = (await own.json()) as PresignedDownloadUrl;
    expect(download.url).toContain("http://localhost:3900");
    expect(download.url).toContain("X-Amz-Signature=");
    const expiresInMs =
      new Date(download.expiresAt).getTime() - Date.now();
    expect(expiresInMs).toBeGreaterThan(250_000);
    expect(expiresInMs).toBeLessThanOrEqual(300_000);

    const fetched = await fetch(download.url);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(Buffer.from(body, "utf8"))).toBe(
      true,
    );

    const crossTenant = await eventPayloadGET(
      apiRequest(`/api/events/${created.id}/payload`, cookieB) as never,
      { params: Promise.resolve({ id: created.id }) },
    );
    expect(crossTenant.status).toBe(404);

    const missing = await eventPayloadGET(
      apiRequest(`/api/events/${randomUUID()}/payload`, cookieA) as never,
      { params: Promise.resolve({ id: randomUUID() }) },
    );
    expect(missing.status).toBe(404);

    const small = await ingestEventPOST(
      eventRequest(
        apiKeyA.secret,
        `idem-${randomUUID()}`,
        JSON.stringify({ type: "phase7.small", payload: { ok: true } }),
      ) as never,
    );
    const smallBody = (await small.json()) as { event: { id: string } };
    const inline = await eventPayloadGET(
      apiRequest(`/api/events/${smallBody.event.id}/payload`, cookieA) as never,
      { params: Promise.resolve({ id: smallBody.event.id }) },
    );
    expect(inline.status).toBe(409);
    expect(await inline.json()).toMatchObject({
      error: { code: "payload_not_offloaded" },
    });

    await expect(
      createEventPayloadDownload(prisma, userB, created.id, null),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      createEventPayloadDownload(prisma, userA, created.id, null),
    ).rejects.toMatchObject({ status: 503, code: "storage_unavailable" });
  });

  it("presigns dead-letter archives only after tenant ownership and archive readiness checks", async () => {
    const cookieA = await sessionCookie(userA);
    const cookieB = await sessionCookie(userB);
    const endpointId = await createEndpoint(userA);
    const event = await prisma.event.create({
      data: {
        userId: userA,
        type: "phase7.archive",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: "a".repeat(64),
        payload: Buffer.from('{"type":"phase7.archive"}'),
        payloadSize: 25,
      },
    });
    const delivery = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId,
        status: DeliveryStatus.DEAD_LETTER,
        attemptCount: 1,
        completedAt: new Date(),
      },
    });
    await prisma.deliveryAttempt.create({
      data: {
        deliveryId: delivery.id,
        runNumber: 1,
        attemptNumber: 1,
        status: AttemptStatus.FAILED,
        responseStatus: 500,
        latencyMs: 12,
        failureReason: "HTTP 500",
        finishedAt: new Date(),
      },
    });
    const archiveKey = buildDeadLetterArchiveKey(delivery.id, 1);
    const archiveBytes = Buffer.from(JSON.stringify({ hello: "archive" }), "utf8");
    await storage.putObject(archiveKey, archiveBytes, "application/json");
    trackedKeys.add(archiveKey);
    const deadLetter = await prisma.deadLetter.create({
      data: {
        deliveryId: delivery.id,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        archiveS3Key: archiveKey,
      },
    });

    const own = await deadLetterArchiveGET(
      apiRequest(`/api/dead-letters/${deadLetter.id}/archive`, cookieA) as never,
      { params: Promise.resolve({ id: deadLetter.id }) },
    );
    expect(own.status).toBe(200);
    expect(own.headers.get("cache-control")).toBe("no-store");
    const download = (await own.json()) as PresignedDownloadUrl;
    const fetched = await fetch(download.url);
    expect(fetched.status).toBe(200);
    expect(Buffer.from(await fetched.arrayBuffer()).equals(archiveBytes)).toBe(true);

    const crossTenant = await deadLetterArchiveGET(
      apiRequest(`/api/dead-letters/${deadLetter.id}/archive`, cookieB) as never,
      { params: Promise.resolve({ id: deadLetter.id }) },
    );
    expect(crossTenant.status).toBe(404);

    await prisma.deadLetter.update({
      where: { id: deadLetter.id },
      data: { status: DeadLetterStatus.REPLAYED, replayedAt: new Date() },
    });
    const unarchived = await prisma.deadLetter.create({
      data: {
        deliveryId: delivery.id,
        runNumber: 2,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        archiveS3Key: null,
      },
    });
    const notReady = await deadLetterArchiveGET(
      apiRequest(`/api/dead-letters/${unarchived.id}/archive`, cookieA) as never,
      { params: Promise.resolve({ id: unarchived.id }) },
    );
    expect(notReady.status).toBe(409);
    expect(await notReady.json()).toMatchObject({
      error: { code: "archive_not_available" },
    });

    await expect(
      createDeadLetterArchiveDownload(prisma, userB, deadLetter.id, null),
    ).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(
      createDeadLetterArchiveDownload(prisma, userA, deadLetter.id, null),
    ).rejects.toMatchObject({ status: 503, code: "storage_unavailable" });
  });

  it("cleans only old, unreferenced objects and preserves DB-referenced and recent uploads", async () => {
    const endpointId = await createEndpoint(userA);

    const referencedEventId = randomUUID();
    const referencedEventKey = buildEventPayloadKey(referencedEventId);
    const orphanEventKey = buildEventPayloadKey(randomUUID());
    const orphanArchiveKey = buildDeadLetterArchiveKey(randomUUID(), 1);
    await storage.putObject(referencedEventKey, Buffer.from("referenced-event"));
    await storage.putObject(orphanEventKey, Buffer.from("orphan-event"));
    await storage.putObject(orphanArchiveKey, Buffer.from("orphan-archive"));
    trackedKeys.add(referencedEventKey);
    trackedKeys.add(orphanEventKey);
    trackedKeys.add(orphanArchiveKey);

    await prisma.event.create({
      data: {
        id: referencedEventId,
        userId: userA,
        type: "phase7.orphan-check",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: "b".repeat(64),
        payload: null,
        payloadS3Key: referencedEventKey,
        payloadSize: 16,
      },
    });

    const referencedArchiveKey = buildDeadLetterArchiveKey(randomUUID(), 1);
    await storage.putObject(referencedArchiveKey, Buffer.from("referenced-archive"));
    trackedKeys.add(referencedArchiveKey);
    const archiveEvent = await prisma.event.create({
      data: {
        userId: userA,
        type: "phase7.orphan-check",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: "c".repeat(64),
        payload: Buffer.from("{}"),
        payloadSize: 2,
      },
    });
    const archiveDelivery = await prisma.delivery.create({
      data: {
        eventId: archiveEvent.id,
        endpointId,
        status: DeliveryStatus.DEAD_LETTER,
        attemptCount: 1,
        completedAt: new Date(),
      },
    });
    const deadLetter = await prisma.deadLetter.create({
      data: {
        deliveryId: archiveDelivery.id,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        archiveS3Key: referencedArchiveKey,
      },
    });

    // Shift "now" far enough ahead that all uploads above are older than the
    // grace window, while DB rows prove which keys are live.
    const oldCutoff = await cleanupOrphanedObjects({
      prisma,
      storage,
      now: new Date(Date.now() + 10 * 60 * 1000),
      graceMs: 60_000,
    });

    expect(oldCutoff.deleted).toBeGreaterThanOrEqual(2);
    await expect(storage.getObjectBytes(orphanEventKey)).rejects.toBeDefined();
    await expect(storage.getObjectBytes(orphanArchiveKey)).rejects.toBeDefined();
    expect(
      Buffer.from(await storage.getObjectBytes(referencedEventKey)).toString("utf8"),
    ).toBe("referenced-event");
    expect(
      Buffer.from(await storage.getObjectBytes(referencedArchiveKey)).toString("utf8"),
    ).toBe("referenced-archive");

    // A freshly uploaded orphan must be skipped until the grace window passes.
    const recentOrphanKey = buildEventPayloadKey(randomUUID());
    await storage.putObject(recentOrphanKey, Buffer.from("recent-orphan"));
    trackedKeys.add(recentOrphanKey);
    const recent = await cleanupOrphanedObjects({
      prisma,
      storage,
      now: new Date(),
      graceMs: 60_000,
    });
    expect(recent.skippedRecent).toBeGreaterThan(0);
    expect(
      Buffer.from(await storage.getObjectBytes(recentOrphanKey)).toString("utf8"),
    ).toBe("recent-orphan");

    // Keep the unused variable referenced for clarity of the fixture above.
    expect(deadLetter.archiveS3Key).toBe(referencedArchiveKey);
  });
});
