import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "@jest/globals";
import {
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  decryptSigningSecret,
  encryptSigningSecret,
} from "@/lib/crypto/secrets";
import {
  createEndpoint,
  disableEndpoint,
  enableEndpoint,
  getEndpoint,
  listEndpoints,
  rotateEndpointSecret,
  updateEndpoint,
} from "@/lib/endpoints/service";
import { AppError } from "@/lib/errors";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

const ENCRYPTION_KEY = Buffer.alloc(32, 5);
const DEV_URL_OPTIONS = { nodeEnv: "development", allowLocalhost: false } as const;
const LOCALHOST_DEV_OPTIONS = { nodeEnv: "development", allowLocalhost: true } as const;

let prisma: PrismaClient;
let userA: string;
let userB: string;
let demoUser: string;

async function createUser(id: string, isDemo = false): Promise<void> {
  await prisma.user.create({
    data: {
      id,
      name: isDemo ? "Demo User" : "Endpoint Test User",
      email: `${id}@example.test`,
      emailVerified: true,
      isDemo,
    },
  });
}

async function cleanupUserData(userId: string): Promise<void> {
  await prisma.event.deleteMany({ where: { userId } });
  await prisma.demoReceiver.deleteMany({ where: { userId } });
  await prisma.endpoint.deleteMany({ where: { userId } });
  await prisma.apiKey.deleteMany({ where: { userId } });
}

async function expectAppError(
  promise: Promise<unknown>,
  status: number,
  code?: string,
): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.status).toBe(status);
    if (code) expect(appError.code).toBe(code);
    return appError;
  }
  throw new Error("Expected the operation to reject with AppError.");
}

async function createPendingDelivery(
  userId: string,
  endpointId: string,
  options: { enqueuedAt: Date | null },
): Promise<string> {
  const event = await prisma.event.create({
    data: {
      userId,
      type: "order.created",
      idempotencyKey: `idem-${randomUUID()}`,
      requestHash: "a".repeat(64),
      payload: Uint8Array.from(Buffer.from('{"id":"ord_1"}', "utf8")),
      payloadSize: 14,
    },
    select: { id: true },
  });
  const delivery = await prisma.delivery.create({
    data: {
      eventId: event.id,
      endpointId,
      status: DeliveryStatus.PENDING,
      enqueuedAt: options.enqueuedAt,
    },
    select: { id: true },
  });
  return delivery.id;
}

beforeAll(async () => {
  const env = getIntegrationEnv();
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 3 });
  userA = `test-endpoints-a-${randomUUID()}`;
  userB = `test-endpoints-b-${randomUUID()}`;
  demoUser = `test-endpoints-demo-${randomUUID()}`;
  await createUser(userA);
  await createUser(userB);
  await createUser(demoUser, true);
});

afterEach(async () => {
  for (const userId of [userA, userB, demoUser]) {
    await cleanupUserData(userId);
  }
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [userA, userB, demoUser] } } });
  await prisma.$disconnect();
});

describe("Endpoint service", () => {
  test("creates an endpoint with one encrypted current secret and isolates tenants", async () => {
    const now = new Date("2027-01-01T10:00:00.000Z");
    const created = await createEndpoint({
      prisma,
      userId: userA,
      encryptionKey: ENCRYPTION_KEY,
      now,
      urlOptions: DEV_URL_OPTIONS,
      input: { name: "Orders", url: "https://Example.com/hooks/orders" },
    });

    expect(created.endpoint).toMatchObject({
      name: "Orders",
      url: "https://example.com/hooks/orders",
      status: EndpointStatus.ACTIVE,
      disabledAt: null,
      disabledReason: null,
      consecutiveFailures: 0,
      currentSecretCreatedAt: now.toISOString(),
      createdAt: now.toISOString(),
    });
    expect(created.signingSecret.startsWith("whsec_")).toBe(true);
    expect(created.endpoint).not.toHaveProperty("signingSecret");
    expect(JSON.stringify(created.endpoint)).not.toContain(created.signingSecret);

    const secrets = await prisma.endpointSecret.findMany({
      where: { endpointId: created.endpoint.id },
    });
    expect(secrets).toHaveLength(1);
    expect(secrets[0].expiresAt).toBeNull();
    expect(Buffer.from(secrets[0].secretCiphertext).toString("utf8")).not.toContain(
      created.signingSecret,
    );
    expect(decryptSigningSecret(secrets[0].secretCiphertext, ENCRYPTION_KEY)).toBe(
      created.signingSecret,
    );

    expect(await listEndpoints(prisma, userA)).toEqual([created.endpoint]);
    expect(await listEndpoints(prisma, userB)).toEqual([]);

    // Cross-tenant IDs behave as missing resources (404).
    await expectAppError(getEndpoint(prisma, userB, created.endpoint.id), 404, "not_found");
    await expectAppError(
      updateEndpoint({
        prisma,
        userId: userB,
        endpointId: created.endpoint.id,
        encryptionKey: ENCRYPTION_KEY,
        input: { name: "Hijacked" },
      }),
      404,
      "not_found",
    );
    await expectAppError(
      disableEndpoint({
        prisma,
        userId: userB,
        endpointId: created.endpoint.id,
      }),
      404,
      "not_found",
    );
    await expectAppError(
      rotateEndpointSecret({
        prisma,
        userId: userB,
        endpointId: created.endpoint.id,
        encryptionKey: ENCRYPTION_KEY,
        overlapHours: 24,
      }),
      404,
      "not_found",
    );
  });

  test("validates event-type subscriptions and persists create/update changes", async () => {
    const created = await createEndpoint({
      prisma,
      userId: userA,
      encryptionKey: ENCRYPTION_KEY,
      urlOptions: DEV_URL_OPTIONS,
      input: {
        name: "Subscribed",
        url: "https://example.com/hooks/subscribed",
        eventTypes: ["order.created", " invoice.paid "],
      },
    });
    expect(created.endpoint.eventTypes).toEqual(["order.created", "invoice.paid"]);

    const updated = await updateEndpoint({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      encryptionKey: ENCRYPTION_KEY,
      urlOptions: DEV_URL_OPTIONS,
      input: { eventTypes: ["invoice.paid"] },
    });
    expect(updated.eventTypes).toEqual(["invoice.paid"]);

    // An empty array resets the endpoint to receiving all event types.
    const cleared = await updateEndpoint({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      encryptionKey: ENCRYPTION_KEY,
      urlOptions: DEV_URL_OPTIONS,
      input: { eventTypes: [] },
    });
    expect(cleared.eventTypes).toEqual([]);

    for (const eventTypes of [
      ["order created"],
      [""],
      ["order.created", "order.created"],
      Array.from({ length: 51 }, (_, index) => `event.${index}`),
    ]) {
      await expectAppError(
        createEndpoint({
          prisma,
          userId: userA,
          encryptionKey: ENCRYPTION_KEY,
          urlOptions: DEV_URL_OPTIONS,
          input: {
            name: "Invalid subscription",
            url: "https://example.com/hooks/invalid-subscription",
            eventTypes,
          },
        }),
        422,
        "validation_error",
      );
    }

    await expectAppError(
      createEndpoint({
        prisma,
        userId: userA,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: DEV_URL_OPTIONS,
        input: {
          name: "Non-array subscription",
          url: "https://example.com/hooks/non-array",
          eventTypes: "order.created",
        },
      }),
      422,
      "validation_error",
    );

    await expectAppError(
      updateEndpoint({
        prisma,
        userId: userA,
        endpointId: created.endpoint.id,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: DEV_URL_OPTIONS,
        input: { eventTypes: ["bad type"] },
      }),
      422,
      "validation_error",
    );
  });

  test("validates URLs and names, allows loopback only with dev opt-in, and blocks demo mutations", async () => {
    for (const url of [
      "http://example.com/hook",
      "https://user:pass@example.com/hook",
      "https://10.0.0.1/hook",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/",
    ]) {
      await expectAppError(
        createEndpoint({
          prisma,
          userId: userA,
          encryptionKey: ENCRYPTION_KEY,
          urlOptions: DEV_URL_OPTIONS,
          input: { name: "Bad", url },
        }),
        422,
        "validation_error",
      );
    }

    await expectAppError(
      createEndpoint({
        prisma,
        userId: userA,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: DEV_URL_OPTIONS,
        input: { name: " ", url: "https://example.com/hook" },
      }),
      422,
      "validation_error",
    );

    await expectAppError(
      createEndpoint({
        prisma,
        userId: userA,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: DEV_URL_OPTIONS,
        input: { name: "Local", url: "http://localhost:3000/api/demo" },
      }),
      422,
      "validation_error",
    );

    const local = await createEndpoint({
      prisma,
      userId: userA,
      encryptionKey: ENCRYPTION_KEY,
      urlOptions: LOCALHOST_DEV_OPTIONS,
      input: { name: "Local", url: "http://localhost:3000/api/demo" },
    });
    expect(local.endpoint.url).toBe("http://localhost:3000/api/demo");

    await expectAppError(
      createEndpoint({
        prisma,
        userId: userA,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: { nodeEnv: "production", allowLocalhost: true },
        input: { name: "Prod local", url: "http://localhost:3000/api/demo" },
      }),
      422,
      "validation_error",
    );

    await expectAppError(
      createEndpoint({
        prisma,
        userId: demoUser,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: DEV_URL_OPTIONS,
        input: { name: "Demo", url: "https://example.com/hook" },
      }),
      403,
      "demo_read_only",
    );
    expect(await listEndpoints(prisma, demoUser)).toEqual([]);
  });

  test("updates endpoints, disables without cancelling, and re-enables through the outbox ", async () => {
    const created = await createEndpoint({
      prisma,
      userId: userA,
      encryptionKey: ENCRYPTION_KEY,
      urlOptions: DEV_URL_OPTIONS,
      input: { name: "Orders", url: "https://example.com/hooks/orders" },
    });

    const updated = await updateEndpoint({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      encryptionKey: ENCRYPTION_KEY,
      urlOptions: DEV_URL_OPTIONS,
      input: { name: "Orders v2", url: "https://example.com/hooks/orders-v2" },
    });
    expect(updated.name).toBe("Orders v2");
    expect(updated.url).toBe("https://example.com/hooks/orders-v2");

    await expectAppError(
      updateEndpoint({
        prisma,
        userId: userA,
        endpointId: created.endpoint.id,
        encryptionKey: ENCRYPTION_KEY,
        urlOptions: DEV_URL_OPTIONS,
        input: { name: "Only name", extra: 1 },
      }),
      422,
      "validation_error",
    );

    const enqueuedAt = new Date("2027-01-01T11:00:00.000Z");
    const deliveryId = await createPendingDelivery(userA, created.endpoint.id, { enqueuedAt });

    const disabled = await disableEndpoint({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      now: new Date("2027-01-01T12:00:00.000Z"),
    });
    expect(disabled.status).toBe(EndpointStatus.DISABLED);
    expect(disabled.disabledAt).toBe("2027-01-01T12:00:00.000Z");
    expect(disabled.disabledReason).toBe("Disabled by user.");

    // Disabling never cancels or rewrites pending deliveries.
    const paused = await prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(paused.status).toBe(DeliveryStatus.PENDING);
    expect(paused.enqueuedAt?.toISOString()).toBe(enqueuedAt.toISOString());

    // Disabling an already disabled endpoint is idempotent.
    const disabledAgain = await disableEndpoint({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      now: new Date("2027-01-01T12:05:00.000Z"),
    });
    expect(disabledAgain.disabledAt).toBe("2027-01-01T12:00:00.000Z");

    // Simulate worker auto-disable state with failures accumulated.
    await prisma.endpoint.update({
      where: { id: created.endpoint.id },
      data: {
        status: EndpointStatus.AUTO_DISABLED,
        consecutiveFailures: 5,
        disabledAt: new Date("2027-01-01T13:00:00.000Z"),
        disabledReason: "Auto-disabled after 5 consecutive dead letters.",
      },
    });

    const enabled = await enableEndpoint({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      now: new Date("2027-01-01T14:00:00.000Z"),
    });
    expect(enabled.status).toBe(EndpointStatus.ACTIVE);
    expect(enabled.consecutiveFailures).toBe(0);
    expect(enabled.disabledAt).toBeNull();
    expect(enabled.disabledReason).toBeNull();

    // Re-enable marks pending rows as not yet enqueued so the worker's outbox
    // dispatcher can pick them up from PostgreSQL. The web app touches no Redis.
    const resumed = await prisma.delivery.findUniqueOrThrow({ where: { id: deliveryId } });
    expect(resumed.status).toBe(DeliveryStatus.PENDING);
    expect(resumed.enqueuedAt).toBeNull();
  });

  test("rotates secrets with 24h and 0h overlap, decrypts ciphertext, and keeps only one current secret", async () => {
    const createdAt = new Date("2027-01-01T00:00:00.000Z");
    const created = await createEndpoint({
      prisma,
      userId: userA,
      encryptionKey: ENCRYPTION_KEY,
      now: createdAt,
      urlOptions: DEV_URL_OPTIONS,
      input: { name: "Rotating", url: "https://example.com/hooks/rotate" },
    });

    const rotateAt = new Date("2027-01-02T00:00:00.000Z");
    const rotated = await rotateEndpointSecret({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      encryptionKey: ENCRYPTION_KEY,
      overlapHours: 24,
      now: rotateAt,
    });

    expect(rotated.signingSecret.startsWith("whsec_")).toBe(true);
    expect(rotated.signingSecret).not.toBe(created.signingSecret);
    expect(rotated.overlapUntil).toBe("2027-01-03T00:00:00.000Z");
    expect(rotated.endpoint.currentSecretCreatedAt).toBe(rotateAt.toISOString());

    const afterFirstRotation = await prisma.endpointSecret.findMany({
      where: { endpointId: created.endpoint.id },
      orderBy: { createdAt: "asc" },
    });
    expect(afterFirstRotation).toHaveLength(2);
    expect(afterFirstRotation[0].expiresAt?.toISOString()).toBe(
      "2027-01-03T00:00:00.000Z",
    );
    expect(decryptSigningSecret(afterFirstRotation[0].secretCiphertext, ENCRYPTION_KEY)).toBe(
      created.signingSecret,
    );
    expect(afterFirstRotation[1].expiresAt).toBeNull();
    expect(afterFirstRotation[1].id).toBe(rotated.secretId);
    expect(decryptSigningSecret(afterFirstRotation[1].secretCiphertext, ENCRYPTION_KEY)).toBe(
      rotated.signingSecret,
    );

    // Zero-hour overlap: old secret is immediately expired at `now`.
    const secondRotateAt = new Date("2027-01-04T12:00:00.000Z");
    const rotatedZero = await rotateEndpointSecret({
      prisma,
      userId: userA,
      endpointId: created.endpoint.id,
      encryptionKey: ENCRYPTION_KEY,
      overlapHours: 0,
      now: secondRotateAt,
    });
    expect(rotatedZero.overlapUntil).toBe("2027-01-04T12:00:00.000Z");
    expect(rotatedZero.signingSecret).not.toBe(rotated.signingSecret);

    const allSecrets = await prisma.endpointSecret.findMany({
      where: { endpointId: created.endpoint.id },
      orderBy: { createdAt: "asc" },
    });
    expect(allSecrets).toHaveLength(3);
    expect(allSecrets.filter((secret) => secret.expiresAt === null)).toHaveLength(1);
    expect(allSecrets[1].expiresAt?.toISOString()).toBe("2027-01-04T12:00:00.000Z");
    expect(allSecrets[2].id).toBe(rotatedZero.secretId);
    expect(allSecrets[2].expiresAt).toBeNull();
    expect(
      decryptSigningSecret(allSecrets[2].secretCiphertext, ENCRYPTION_KEY),
    ).toBe(rotatedZero.signingSecret);

    await expect(
      rotateEndpointSecret({
        prisma,
        userId: userA,
        endpointId: created.endpoint.id,
        encryptionKey: ENCRYPTION_KEY,
        overlapHours: -1,
      }),
    ).rejects.toThrow(RangeError);
  });

  test("encrypting the same plaintext twice produces distinct ciphertext envelopes", () => {
    const first = encryptSigningSecret("whsec_same", ENCRYPTION_KEY);
    const second = encryptSigningSecret("whsec_same", ENCRYPTION_KEY);
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
  });
});
