import { createHash, randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import {
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { POST as ingestEventPOST } from "@/app/api/events/route";
import { createApiKey, revokeApiKey } from "@/lib/api-keys";
import { hashApiKey } from "@/lib/crypto/secrets";
import { getPrisma } from "@/lib/db";
import { MAX_EVENT_BODY_BYTES } from "@/lib/events/schemas";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

jest.setTimeout(30_000);

// This suite asserts the no-S3 fallback (all accepted bodies stay inline).
// Remove storage env loaded from .env so the web singleton resolves to null.
for (const key of [
  "S3_BUCKET",
  "AWS_REGION",
  "S3_ENDPOINT",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
]) {
  delete process.env[key];
}

let prisma: PrismaClient;
let userA: string;
let userB: string;
let demoUser: string;

interface RequestOptions {
  apiKey?: string | null;
  idempotencyKey?: string | null;
  body: string;
  headers?: Record<string, string>;
}

function eventRequest(options: RequestOptions): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...options.headers,
  };
  if (options.apiKey) headers.authorization = `Bearer ${options.apiKey}`;
  if (options.idempotencyKey !== null && options.idempotencyKey !== undefined) {
    headers["idempotency-key"] = options.idempotencyKey;
  }
  return new Request("http://localhost:3000/api/events", {
    method: "POST",
    headers,
    body: options.body,
  });
}

function eventBody(id = "ord_1"): string {
  return JSON.stringify({
    type: "order.created",
    payload: { id, total: 4900, currency: "usd" },
  });
}

function jsonBodyOfExactByteSize(size: number): string {
  const prefix = '{"type":"order.created","payload":{"pad":"';
  const suffix = '"}}';
  const padLength =
    size - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
  if (padLength < 1) throw new Error("Requested size is too small.");
  return `${prefix}${"x".repeat(padLength)}${suffix}`;
}

async function createUser(id: string, isDemo = false): Promise<void> {
  await prisma.user.create({
    data: {
      id,
      name: isDemo ? "Demo User" : "Events Test User",
      email: `${id}@example.test`,
      emailVerified: true,
      isDemo,
    },
  });
}

async function createEndpoint(
  userId: string,
  status: EndpointStatus = EndpointStatus.ACTIVE,
  name = "Webhook",
  eventTypes?: string[],
): Promise<{ id: string; status: EndpointStatus }> {
  const now = new Date();
  return prisma.endpoint.create({
    data: {
      userId,
      name: `${name} ${randomUUID().slice(0, 8)}`,
      url: `https://example.com/hooks/${randomUUID()}`,
      status,
      ...(eventTypes !== undefined ? { eventTypes } : {}),
      ...(status !== EndpointStatus.ACTIVE
        ? {
            disabledAt: now,
            disabledReason:
              status === EndpointStatus.AUTO_DISABLED
                ? "Auto-disabled in test"
                : "Disabled in test",
          }
        : {}),
    },
    select: { id: true, status: true },
  });
}

async function cleanupUsersData(): Promise<void> {
  const userIds = [userA, userB, demoUser];
  // Event deletion cascades to deliveries, attempts and dead letters.
  await prisma.event.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.endpoint.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.apiKey.deleteMany({ where: { userId: { in: userIds } } });
}

beforeAll(async () => {
  const env = getIntegrationEnv();
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 4 });
  userA = `test-events-a-${randomUUID()}`;
  userB = `test-events-b-${randomUUID()}`;
  demoUser = `test-events-demo-${randomUUID()}`;
  await createUser(userA);
  await createUser(userB);
  await createUser(demoUser, true);
});

afterEach(async () => {
  await cleanupUsersData();
});

afterAll(async () => {
  await prisma.user.deleteMany({
    where: { id: { in: [userA, userB, demoUser] } },
  });
  await prisma.$disconnect();
  // Close the singleton pool used by the route handler so Jest exits cleanly.
  await getPrisma().$disconnect();
});

describe("POST /api/events", () => {
  test("authenticates with an API key, returns 202, fans out to all tenant endpoints including paused ones, and stores the payload inline", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Events key" });
    const active = await createEndpoint(userA, EndpointStatus.ACTIVE, "Orders");
    const disabled = await createEndpoint(userA, EndpointStatus.DISABLED, "Legacy");
    const autoDisabled = await createEndpoint(
      userA,
      EndpointStatus.AUTO_DISABLED,
      "Broken",
    );
    const otherTenantEndpoint = await createEndpoint(
      userB,
      EndpointStatus.ACTIVE,
      "Other tenant",
    );

    const body = eventBody("ord_ingest_1");
    const idempotencyKey = `idem-${randomUUID()}`;
    const nowBefore = new Date();
    const response = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey,
        body,
      }) as never,
    );

    expect(response.status).toBe(202);
    expect(response.headers.get("idempotent-replayed")).toBeNull();
    const payload = (await response.json()) as {
      event: {
        id: string;
        type: string;
        idempotencyKey: string;
        payloadSize: number;
        deliveryCount: number;
        createdAt: string;
      };
    };
    expect(payload.event).toMatchObject({
      type: "order.created",
      idempotencyKey,
      payloadSize: Buffer.byteLength(body, "utf8"),
      deliveryCount: 3,
    });
    expect(payload.event.id).toBeTruthy();
    expect(new Date(payload.event.createdAt).getTime()).toBeGreaterThanOrEqual(
      nowBefore.getTime() - 1_000,
    );

    const stored = await prisma.event.findUniqueOrThrow({
      where: { id: payload.event.id },
      include: { deliveries: { orderBy: { endpointId: "asc" } } },
    });
    expect(stored.userId).toBe(userA);
    expect(stored.apiKeyId).toBe(createdKey.apiKey.id);
    expect(stored.type).toBe("order.created");
    expect(stored.idempotencyKey).toBe(idempotencyKey);
    expect(stored.requestHash).toBe(
      createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex"),
    );
    expect(stored.payload).not.toBeNull();
    expect(Buffer.from(stored.payload as Uint8Array).toString("utf8")).toBe(body);
    expect(stored.payloadS3Key).toBeNull();
    expect(stored.payloadSize).toBe(Buffer.byteLength(body, "utf8"));

    expect(stored.deliveries).toHaveLength(3);
    expect(new Set(stored.deliveries.map((delivery) => delivery.endpointId))).toEqual(
      new Set([active.id, disabled.id, autoDisabled.id]),
    );
    expect(
      stored.deliveries.some(
        (delivery) => delivery.endpointId === otherTenantEndpoint.id,
      ),
    ).toBe(false);
    for (const delivery of stored.deliveries) {
      expect(delivery.status).toBe(DeliveryStatus.PENDING);
      expect(delivery.enqueuedAt).toBeNull();
      expect(delivery.runNumber).toBe(1);
      expect(delivery.replayCount).toBe(0);
      expect(delivery.attemptCount).toBe(0);
      // Disabled endpoints keep PENDING deliveries as paused rows; the worker
      // skips them because Endpoint.status is not ACTIVE.
      expect(delivery.nextAttemptAt).toEqual(stored.createdAt);
    }

    const usedKey = await prisma.apiKey.findUniqueOrThrow({
      where: { id: createdKey.apiKey.id },
    });
    expect(usedKey.lastUsedAt).not.toBeNull();
  });

  test("fans out only to endpoints subscribed to the event type", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Subscriptions key" });
    const orders = await createEndpoint(userA, EndpointStatus.ACTIVE, "Orders", [
      "order.created",
    ]);
    const invoices = await createEndpoint(userA, EndpointStatus.ACTIVE, "Invoices", [
      "invoice.paid",
    ]);

    const response = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey: `idem-${randomUUID()}`,
        body: eventBody("ord_subscription_1"),
      }) as never,
    );
    expect(response.status).toBe(202);

    const payload = (await response.json()) as {
      event: { id: string; deliveryCount: number };
    };
    expect(payload.event.deliveryCount).toBe(1);

    const deliveries = await prisma.delivery.findMany({
      where: { eventId: payload.event.id },
      select: { endpointId: true },
    });
    expect(deliveries).toEqual([{ endpointId: orders.id }]);
    expect(
      deliveries.some((delivery) => delivery.endpointId === invoices.id),
    ).toBe(false);
  });

  test("replays identical requests with 202 + Idempotent-Replayed and rejects a differing body with 409", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Replay key" });
    await createEndpoint(userA);
    const body = eventBody("ord_replay");
    const idempotencyKey = `idem-${randomUUID()}`;

    const first = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey,
        body,
      }) as never,
    );
    expect(first.status).toBe(202);
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    const firstBody = (await first.json()) as { event: { id: string; deliveryCount: number } };

    const second = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey,
        body,
      }) as never,
    );
    expect(second.status).toBe(202);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    const secondBody = (await second.json()) as { event: { id: string; deliveryCount: number } };
    expect(secondBody.event.id).toBe(firstBody.event.id);
    expect(secondBody.event.deliveryCount).toBe(1);

    const conflicting = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey,
        body: eventBody("ord_different"),
      }) as never,
    );
    expect(conflicting.status).toBe(409);
    expect(await conflicting.json()).toEqual({
      error: {
        code: "conflict",
        message: "Idempotency-Key was already used with a different request body.",
      },
    });

    expect(
      await prisma.event.count({ where: { userId: userA, idempotencyKey } }),
    ).toBe(1);
    expect(
      await prisma.delivery.count({
        where: { event: { userId: userA, idempotencyKey } },
      }),
    ).toBe(1);
  });

  test("handles concurrent requests with the same Idempotency-Key without duplicate events or deliveries", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Race key" });
    await createEndpoint(userA, EndpointStatus.ACTIVE, "One");
    await createEndpoint(userA, EndpointStatus.DISABLED, "Two");
    const body = eventBody("ord_race");
    const idempotencyKey = `idem-${randomUUID()}`;

    const responses = await Promise.all(
      Array.from({ length: 4 }, () =>
        ingestEventPOST(
          eventRequest({
            apiKey: createdKey.secret,
            idempotencyKey,
            body,
          }) as never,
        ),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([
      202, 202, 202, 202,
    ]);
    const replayHeaders = responses.map((response) =>
      response.headers.get("idempotent-replayed"),
    );
    expect(replayHeaders.filter((value) => value === "true")).toHaveLength(3);
    expect(replayHeaders.filter((value) => value === null)).toHaveLength(1);

    const responseBodies = (await Promise.all(
      responses.map((response) => response.json()),
    )) as Array<{
      event: { id: string; deliveryCount: number };
    }>;
    const eventIds = new Set(responseBodies.map((body) => body.event.id));
    expect(eventIds.size).toBe(1);
    expect(responseBodies.every((body) => body.event.deliveryCount === 2)).toBe(true);

    const eventId = responseBodies[0].event.id;
    expect(
      await prisma.event.count({ where: { userId: userA, idempotencyKey } }),
    ).toBe(1);
    expect(await prisma.delivery.count({ where: { eventId } })).toBe(2);
  });

  test("rejects missing/revoked/demo API keys and invalid Idempotency-Key, JSON, or Zod input", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Validation key" });
    await createEndpoint(userA);
    const body = eventBody("ord_validation");
    const idempotencyKey = `idem-${randomUUID()}`;

    const missingKey = await ingestEventPOST(
      eventRequest({ apiKey: null, idempotencyKey, body }) as never,
    );
    expect(missingKey.status).toBe(401);
    expect(await missingKey.json()).toEqual({
      error: { code: "unauthorized", message: "A valid API key is required." },
    });

    const malformedKey = await ingestEventPOST(
      eventRequest({ apiKey: "whk_not-a-real-key", idempotencyKey, body }) as never,
    );
    expect(malformedKey.status).toBe(401);

    const revokedKey = await createApiKey(prisma, userA, { name: "Revoked key" });
    await revokeApiKey(prisma, userA, revokedKey.apiKey.id);
    const revokedResponse = await ingestEventPOST(
      eventRequest({ apiKey: revokedKey.secret, idempotencyKey, body }) as never,
    );
    expect(revokedResponse.status).toBe(401);

    const demoPlaintext = `whk_demo_${randomUUID()}`;
    await prisma.apiKey.create({
      data: {
        userId: demoUser,
        name: "Demo key",
        keyPrefix: demoPlaintext.slice(0, 12),
        keyHash: hashApiKey(demoPlaintext),
      },
    });
    const demoResponse = await ingestEventPOST(
      eventRequest({ apiKey: demoPlaintext, idempotencyKey, body }) as never,
    );
    expect(demoResponse.status).toBe(401);

    const missingIdempotencyKey = await ingestEventPOST(
      eventRequest({ apiKey: createdKey.secret, body }) as never,
    );
    expect(missingIdempotencyKey.status).toBe(422);
    expect(
      ((await missingIdempotencyKey.json()) as { error: { code: string; message: string } })
        .error.message,
    ).toContain("Idempotency-Key");

    const longIdempotencyKey = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey: "k".repeat(256),
        body,
      }) as never,
    );
    expect(longIdempotencyKey.status).toBe(422);

    const invalidJson = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey,
        body: "{not-json",
      }) as never,
    );
    expect(invalidJson.status).toBe(400);
    expect(await invalidJson.json()).toEqual({
      error: { code: "invalid_json", message: "Request body must be valid JSON." },
    });

    const emptyBody = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey,
        body: "",
      }) as never,
    );
    expect(emptyBody.status).toBe(400);

    for (const invalidBody of [
      JSON.stringify({ payload: { id: "missing-type" } }),
      JSON.stringify({ type: " ", payload: { id: "blank-type" } }),
      JSON.stringify({ type: "order.created", payload: [1, 2, 3] }),
      JSON.stringify({ type: "order.created", payload: {}, extra: true }),
    ]) {
      const response = await ingestEventPOST(
        eventRequest({
          apiKey: createdKey.secret,
          idempotencyKey,
          body: invalidBody,
        }) as never,
      );
      expect(response.status).toBe(422);
      expect(
        ((await response.json()) as { error: { code: string } }).error.code,
      ).toBe("validation_error");
    }

    expect(await prisma.event.count({ where: { userId: userA } })).toBe(0);
    expect(await prisma.event.count({ where: { userId: demoUser } })).toBe(0);
  });

  test("requires an Idempotency-Key header", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "No idempotency key" });

    const response = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey: null,
        body: eventBody("ord_missing_idempotency"),
      }) as never,
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: {
        code: "validation_error",
        message: "Idempotency-Key header is required.",
      },
    });
    expect(await prisma.event.count({ where: { userId: userA } })).toBe(0);
  });

  test("enforces the 256 KiB raw-body limit with 413 and stores an exact-limit payload inline", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Limit key" });
    await createEndpoint(userA);

    const oversized = jsonBodyOfExactByteSize(MAX_EVENT_BODY_BYTES + 1);
    const tooLarge = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey: `idem-${randomUUID()}`,
        body: oversized,
      }) as never,
    );
    expect(tooLarge.status).toBe(413);
    expect(await tooLarge.json()).toEqual({
      error: {
        code: "payload_too_large",
        message: "Request body exceeds the 256 KiB limit.",
      },
    });
    expect(await prisma.event.count({ where: { userId: userA } })).toBe(0);

    const exact = jsonBodyOfExactByteSize(MAX_EVENT_BODY_BYTES);
    const accepted = await ingestEventPOST(
      eventRequest({
        apiKey: createdKey.secret,
        idempotencyKey: `idem-${randomUUID()}`,
        body: exact,
      }) as never,
    );
    expect(accepted.status).toBe(202);
    const responseBody = (await accepted.json()) as {
      event: { id: string; payloadSize: number; deliveryCount: number };
    };
    expect(responseBody.event.payloadSize).toBe(MAX_EVENT_BODY_BYTES);
    expect(responseBody.event.deliveryCount).toBe(1);

    const stored = await prisma.event.findUniqueOrThrow({
      where: { id: responseBody.event.id },
    });
    expect(stored.payloadSize).toBe(MAX_EVENT_BODY_BYTES);
    expect(stored.payload).not.toBeNull();
    expect(stored.payloadS3Key).toBeNull();
    expect((stored.payload as Uint8Array).byteLength).toBe(MAX_EVENT_BODY_BYTES);
  });

  test("aborts an oversized chunked stream with no Content-Length header", async () => {
    const createdKey = await createApiKey(prisma, userA, { name: "Stream limit key" });
    await createEndpoint(userA);

    const chunkSize = 64 * 1024;
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 10) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        cancelled = true;
      },
    });

    const request = new Request("http://localhost:3000/api/events", {
      method: "POST",
      headers: {
        authorization: `Bearer ${createdKey.secret}`,
        "content-type": "application/json",
        "idempotency-key": `idem-${randomUUID()}`,
      },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });

    expect(request.headers.get("content-length")).toBeNull();

    const response = await ingestEventPOST(request as never);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      error: {
        code: "payload_too_large",
        message: "Request body exceeds the 256 KiB limit.",
      },
    });

    // Four 64 KiB chunks are exactly 256 KiB; the fifth crosses the limit and
    // cancels the stream instead of draining it (one extra pull can be
    // prefetched by the stream's default highWaterMark).
    expect(pulls).toBeGreaterThanOrEqual(5);
    expect(pulls).toBeLessThanOrEqual(6);
    expect(cancelled).toBe(true);
    expect(await prisma.event.count({ where: { userId: userA } })).toBe(0);
  });

  test("keeps idempotency keys tenant-scoped and accepts events when a tenant has no endpoints", async () => {
    const keyA = await createApiKey(prisma, userA, { name: "Tenant A key" });
    const keyB = await createApiKey(prisma, userB, { name: "Tenant B key" });
    await createEndpoint(userA, EndpointStatus.ACTIVE, "Tenant A endpoint");
    const body = eventBody("ord_shared_key");
    const idempotencyKey = `idem-${randomUUID()}`;

    const responseB = await ingestEventPOST(
      eventRequest({
        apiKey: keyB.secret,
        idempotencyKey,
        body,
      }) as never,
    );
    expect(responseB.status).toBe(202);
    expect(responseB.headers.get("idempotent-replayed")).toBeNull();
    const dataB = (await responseB.json()) as {
      event: { id: string; deliveryCount: number };
    };
    expect(dataB.event.deliveryCount).toBe(0);

    const responseA = await ingestEventPOST(
      eventRequest({
        apiKey: keyA.secret,
        idempotencyKey,
        body,
      }) as never,
    );
    expect(responseA.status).toBe(202);
    expect(responseA.headers.get("idempotent-replayed")).toBeNull();
    const dataA = (await responseA.json()) as {
      event: { id: string; deliveryCount: number };
    };
    expect(dataA.event.id).not.toBe(dataB.event.id);
    expect(dataA.event.deliveryCount).toBe(1);

    expect(
      await prisma.event.count({
        where: { userId: userA, idempotencyKey },
      }),
    ).toBe(1);
    expect(
      await prisma.event.count({
        where: { userId: userB, idempotencyKey },
      }),
    ).toBe(1);
    expect(
      await prisma.delivery.count({ where: { eventId: dataB.event.id } }),
    ).toBe(0);
    expect(
      await prisma.delivery.count({ where: { eventId: dataA.event.id } }),
    ).toBe(1);

    const conflictingB = await ingestEventPOST(
      eventRequest({
        apiKey: keyB.secret,
        idempotencyKey,
        body: eventBody("ord_tenant_b_different"),
      }) as never,
    );
    expect(conflictingB.status).toBe(409);
  });
});
