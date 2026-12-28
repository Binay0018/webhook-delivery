import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "@jest/globals";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  authenticateApiKey,
  createApiKey,
  listApiKeys,
  revokeApiKey,
} from "@/lib/api-keys";
import { hashApiKey } from "@/lib/crypto/secrets";
import { AppError } from "@/lib/errors";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

let prisma: PrismaClient;
let userA: string;
let userB: string;
let demoUser: string;

async function createUser(id: string, isDemo = false): Promise<void> {
  await prisma.user.create({
    data: {
      id,
      name: isDemo ? "Demo User" : "API Key Test User",
      email: `${id}@example.test`,
      emailVerified: true,
      isDemo,
    },
  });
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

beforeAll(async () => {
  const env = getIntegrationEnv();
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 3 });
  userA = `test-apikey-a-${randomUUID()}`;
  userB = `test-apikey-b-${randomUUID()}`;
  demoUser = `test-apikey-demo-${randomUUID()}`;
  await createUser(userA);
  await createUser(userB);
  await createUser(demoUser, true);
});

afterEach(async () => {
  await prisma.apiKey.deleteMany({ where: { userId: { in: [userA, userB, demoUser] } } });
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { id: { in: [userA, userB, demoUser] } } });
  await prisma.$disconnect();
});

describe("API key service", () => {
  test("shows the secret once, stores only hash + prefix, authenticates, and isolates tenants", async () => {
    const created = await createApiKey(prisma, userA, { name: "Production" });
    const { apiKey, secret } = created;

    expect(secret.startsWith("whk_")).toBe(true);
    expect(apiKey.keyPrefix).toBe(secret.slice(0, 12));
    expect(apiKey.keyPrefix).not.toBe(secret);
    expect(apiKey).not.toHaveProperty("secret");
    expect(apiKey).not.toHaveProperty("keyHash");
    expect(secret).not.toContain(apiKey.id);

    const stored = await prisma.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } });
    expect(stored.keyHash).toBe(hashApiKey(secret));
    expect(stored.keyHash).not.toBe(secret);
    expect(JSON.stringify(stored)).not.toContain(secret);

    const listedA = await listApiKeys(prisma, userA);
    expect(listedA).toHaveLength(1);
    expect(listedA[0]).toEqual(apiKey);
    expect(JSON.stringify(listedA)).not.toContain(secret);
    expect(JSON.stringify(listedA)).not.toContain(stored.keyHash);

    expect(await listApiKeys(prisma, userB)).toEqual([]);

    const usedAt = new Date("2027-01-02T03:04:05.000Z");
    expect(await authenticateApiKey(prisma, `Bearer ${secret}`, usedAt)).toEqual({
      apiKeyId: apiKey.id,
      userId: userA,
    });

    const afterUse = await listApiKeys(prisma, userA);
    expect(afterUse[0].lastUsedAt).toBe(usedAt.toISOString());

    expect(await authenticateApiKey(prisma, "Bearer whk_wrong", usedAt)).toBeNull();
    expect(await authenticateApiKey(prisma, "Basic abc", usedAt)).toBeNull();
    expect(await authenticateApiKey(prisma, null, usedAt)).toBeNull();
    expect(await authenticateApiKey(prisma, secret, usedAt)).toBeNull();

    // Another tenant cannot revoke it, and a cross-tenant ID is a 404.
    await expectAppError(revokeApiKey(prisma, userB, apiKey.id), 404, "not_found");
    expect((await prisma.apiKey.findUniqueOrThrow({ where: { id: apiKey.id } })).revokedAt).toBeNull();

    const revokedAt = new Date("2027-01-03T00:00:00.000Z");
    const revoked = await revokeApiKey(prisma, userA, apiKey.id, revokedAt);
    expect(revoked.revokedAt).toBe(revokedAt.toISOString());

    await expectAppError(revokeApiKey(prisma, userA, apiKey.id), 409, "conflict");
    expect(await authenticateApiKey(prisma, `Bearer ${secret}`, usedAt)).toBeNull();

    const listedAfterRevoke = await listApiKeys(prisma, userA);
    expect(listedAfterRevoke[0].revokedAt).toBe(revokedAt.toISOString());
  });

  test("validates names and rejects demo-user mutations and demo-key authentication", async () => {
    await expectAppError(createApiKey(prisma, userA, { name: "   " }), 422, "validation_error");
    await expectAppError(createApiKey(prisma, userA, { name: "x".repeat(81) }), 422, "validation_error");
    await expectAppError(
      createApiKey(prisma, userA, { name: "ok", extra: true }),
      422,
      "validation_error",
    );
    expect(await listApiKeys(prisma, userA)).toEqual([]);

    await expectAppError(createApiKey(prisma, demoUser, { name: "Nope" }), 403, "demo_read_only");

    // Even a manually inserted demo key must never authenticate.
    const plaintext = "whk_demo_manually_inserted_key_value";
    await prisma.apiKey.create({
      data: {
        userId: demoUser,
        name: "Demo key",
        keyPrefix: plaintext.slice(0, 12),
        keyHash: hashApiKey(plaintext),
      },
    });
    expect(await authenticateApiKey(prisma, `Bearer ${plaintext}`)).toBeNull();
    const demoRows = await listApiKeys(prisma, demoUser);
    await expectAppError(revokeApiKey(prisma, demoUser, demoRows[0].id), 403, "demo_read_only");
  });
});
