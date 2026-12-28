import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  API_KEY_PREFIX,
  generateApiKey,
  hashApiKey,
} from "@/lib/crypto/secrets";
import { conflictError, notFoundError, parseInput } from "@/lib/errors";
import { assertUserCanMutate } from "@/lib/tenancy";

export const apiKeyNameSchema = z
  .string()
  .trim()
  .min(1, "Name is required.")
  .max(80, "Name must be 80 characters or fewer.");

export const createApiKeyInputSchema = z
  .object({
    name: apiKeyNameSchema,
  })
  .strict();

export interface ApiKeyDto {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface CreatedApiKey {
  apiKey: ApiKeyDto;
  /** Full `whk_...` key. Shown exactly once; never stored in plaintext. */
  secret: string;
}

interface ApiKeyRow {
  id: string;
  name: string;
  keyPrefix: string;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

const apiKeySelect = {
  id: true,
  name: true,
  keyPrefix: true,
  lastUsedAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

export function toApiKeyDto(row: ApiKeyRow): ApiKeyDto {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listApiKeys(
  prisma: PrismaClient,
  userId: string,
): Promise<ApiKeyDto[]> {
  const rows = await prisma.apiKey.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: apiKeySelect,
  });
  return rows.map(toApiKeyDto);
}

export async function createApiKey(
  prisma: PrismaClient,
  userId: string,
  input: unknown,
): Promise<CreatedApiKey> {
  await assertUserCanMutate(prisma, userId);
  const { name } = parseInput(createApiKeyInputSchema, input);
  const generated = generateApiKey();

  const row = await prisma.apiKey.create({
    data: {
      userId,
      name,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
    },
    select: apiKeySelect,
  });

  return { apiKey: toApiKeyDto(row), secret: generated.plaintext };
}

export async function revokeApiKey(
  prisma: PrismaClient,
  userId: string,
  apiKeyId: string,
  now: Date = new Date(),
): Promise<ApiKeyDto> {
  await assertUserCanMutate(prisma, userId);

  // Tenant check first: a key owned by someone else is indistinguishable from
  // a missing key (404), never 403/409, so IDs cannot be enumerated.
  const existing = await prisma.apiKey.findFirst({
    where: { id: apiKeyId, userId },
    select: { id: true, revokedAt: true },
  });
  if (!existing) {
    throw notFoundError();
  }
  if (existing.revokedAt) {
    throw conflictError("API key is already revoked.");
  }

  const updated = await prisma.apiKey.updateMany({
    where: { id: apiKeyId, userId, revokedAt: null },
    data: { revokedAt: now },
  });
  if (updated.count !== 1) {
    throw conflictError("API key is already revoked.");
  }

  const row = await prisma.apiKey.findUniqueOrThrow({
    where: { id: apiKeyId },
    select: apiKeySelect,
  });
  return toApiKeyDto(row);
}

export interface AuthenticatedApiKey {
  apiKeyId: string;
  userId: string;
}

/**
 * Phase 3 ingestion helper: resolves `Authorization: Bearer whk_...` to an
 * active, non-demo key. Unknown, malformed, revoked, and demo keys all return
 * null (no distinction is exposed). Updates lastUsedAt on success.
 */
export async function authenticateApiKey(
  prisma: PrismaClient,
  authorizationHeader: string | null | undefined,
  now: Date = new Date(),
): Promise<AuthenticatedApiKey | null> {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;

  const plaintext = match[1].trim();
  if (!plaintext.startsWith(API_KEY_PREFIX)) return null;

  const row = await prisma.apiKey.findUnique({
    where: { keyHash: hashApiKey(plaintext) },
    select: {
      id: true,
      userId: true,
      revokedAt: true,
      user: { select: { isDemo: true } },
    },
  });
  if (!row || row.revokedAt || row.user.isDemo) {
    return null;
  }

  await prisma.apiKey.update({
    where: { id: row.id },
    data: { lastUsedAt: now },
  });

  return { apiKeyId: row.id, userId: row.userId };
}
