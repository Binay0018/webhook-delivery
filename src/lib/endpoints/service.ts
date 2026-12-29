import {
  DeliveryStatus,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  encryptSigningSecret,
  generateSigningSecret,
} from "@/lib/crypto/secrets";
import {
  notFoundError,
  parseInput,
  validationError,
} from "@/lib/errors";
import {
  createEndpointInputSchema,
  normalizeEndpointUrl,
  updateEndpointInputSchema,
  type WebhookUrlOptions,
} from "@/lib/endpoints/schemas";
import { WebhookUrlError } from "@/lib/security/webhook-url";
import { assertUserCanMutate } from "@/lib/tenancy";

const HOUR_MS = 60 * 60 * 1000;

const endpointSelect = {
  id: true,
  name: true,
  url: true,
  status: true,
  eventTypes: true,
  disabledAt: true,
  disabledReason: true,
  consecutiveFailures: true,
  createdAt: true,
  updatedAt: true,
  secrets: {
    where: { expiresAt: null },
    orderBy: { createdAt: "desc" },
    take: 1,
    select: { id: true, createdAt: true },
  },
} satisfies Prisma.EndpointSelect;

type EndpointRow = Prisma.EndpointGetPayload<{ select: typeof endpointSelect }>;

export interface EndpointDto {
  id: string;
  name: string;
  url: string;
  status: EndpointStatus;
  /** Empty array means the endpoint receives every event type. */
  eventTypes: string[];
  disabledAt: string | null;
  disabledReason: string | null;
  consecutiveFailures: number;
  currentSecretCreatedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreatedEndpoint {
  endpoint: EndpointDto;
  /** Full `whsec_...` secret. Shown exactly once; only ciphertext is stored. */
  signingSecret: string;
}

export interface RotatedEndpointSecret {
  endpoint: EndpointDto;
  signingSecret: string;
  secretId: string;
  /** When the previous secret stops being valid; equals now when overlap is 0. */
  overlapUntil: string;
}

export interface EndpointBaseOptions {
  prisma: PrismaClient;
  userId: string;
  now?: Date;
}

export interface EndpointServiceOptions extends EndpointBaseOptions {
  encryptionKey: Uint8Array;
  urlOptions?: WebhookUrlOptions;
}

function toEndpointDto(row: EndpointRow): EndpointDto {
  const currentSecret = row.secrets[0] ?? null;
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    status: row.status,
    eventTypes: row.eventTypes,
    disabledAt: row.disabledAt ? row.disabledAt.toISOString() : null,
    disabledReason: row.disabledReason,
    consecutiveFailures: row.consecutiveFailures,
    currentSecretCreatedAt: currentSecret ? currentSecret.createdAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function normalizeUrlOrThrow(rawUrl: string, options: WebhookUrlOptions | undefined): string {
  try {
    return normalizeEndpointUrl(rawUrl, options);
  } catch (error) {
    if (error instanceof WebhookUrlError) {
      throw validationError(error.message);
    }
    throw error;
  }
}

export async function listEndpoints(
  prisma: PrismaClient,
  userId: string,
): Promise<EndpointDto[]> {
  const rows = await prisma.endpoint.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    select: endpointSelect,
  });
  return rows.map(toEndpointDto);
}

export async function getEndpoint(
  prisma: PrismaClient,
  userId: string,
  endpointId: string,
): Promise<EndpointDto> {
  const row = await prisma.endpoint.findFirst({
    where: { id: endpointId, userId },
    select: endpointSelect,
  });
  if (!row) throw notFoundError();
  return toEndpointDto(row);
}

export async function createEndpoint(
  options: EndpointServiceOptions & { input: unknown },
): Promise<CreatedEndpoint> {
  const { prisma, userId, encryptionKey, input } = options;
  const now = options.now ?? new Date();

  await assertUserCanMutate(prisma, userId);
  const parsed = parseInput(createEndpointInputSchema, input);
  const url = normalizeUrlOrThrow(parsed.url, options.urlOptions);

  const signingSecret = generateSigningSecret();
  const secretCiphertext = encryptSigningSecret(signingSecret, encryptionKey);

  const row = await prisma.$transaction(async (tx) => {
    const endpoint = await tx.endpoint.create({
      data: {
        userId,
        name: parsed.name,
        url,
        status: EndpointStatus.ACTIVE,
        eventTypes: parsed.eventTypes ?? [],
        createdAt: now,
        updatedAt: now,
      },
    });
    const secret = await tx.endpointSecret.create({
      data: {
        endpointId: endpoint.id,
        secretCiphertext,
        createdAt: now,
      },
      select: { id: true, createdAt: true },
    });
    return { ...endpoint, secrets: [secret] };
  });

  return { endpoint: toEndpointDto(row), signingSecret };
}

export async function updateEndpoint(
  options: EndpointServiceOptions & { endpointId: string; input: unknown },
): Promise<EndpointDto> {
  const { prisma, userId, endpointId, input } = options;
  const now = options.now ?? new Date();

  await assertUserCanMutate(prisma, userId);
  const parsed = parseInput(updateEndpointInputSchema, input);

  const existing = await prisma.endpoint.findFirst({
    where: { id: endpointId, userId },
    select: { id: true },
  });
  if (!existing) throw notFoundError();

  const url = parsed.url !== undefined ? normalizeUrlOrThrow(parsed.url, options.urlOptions) : undefined;

  await prisma.endpoint.update({
    where: { id: endpointId },
    data: {
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(parsed.eventTypes !== undefined ? { eventTypes: parsed.eventTypes } : {}),
      updatedAt: now,
    },
  });

  const row = await prisma.endpoint.findUniqueOrThrow({
    where: { id: endpointId },
    select: endpointSelect,
  });
  return toEndpointDto(row);
}

/**
 * Disables delivery for an endpoint without cancelling or mutating existing
 * PENDING deliveries. Those rows become "paused" and are skipped by the
 * worker until the endpoint is re-enabled.
 */
export async function disableEndpoint(
  options: EndpointBaseOptions & { endpointId: string },
): Promise<EndpointDto> {
  const { prisma, userId, endpointId } = options;
  const now = options.now ?? new Date();

  await assertUserCanMutate(prisma, userId);
  const existing = await prisma.endpoint.findFirst({
    where: { id: endpointId, userId },
    select: endpointSelect,
  });
  if (!existing) throw notFoundError();
  if (existing.status === EndpointStatus.DISABLED) {
    return toEndpointDto(existing);
  }

  const row = await prisma.endpoint.update({
    where: { id: endpointId },
    data: {
      status: EndpointStatus.DISABLED,
      disabledAt: now,
      disabledReason: "Disabled by user.",
      updatedAt: now,
    },
    select: endpointSelect,
  });
  return toEndpointDto(row);
}

/**
 * Re-enables a disabled or auto-disabled endpoint. The transaction resets the
 * endpoint failure state and marks every PENDING delivery for it as not yet
 * enqueued (enqueuedAt = null) so the worker's outbox dispatcher can pick it
 * up from PostgreSQL. The web app never touches Redis.
 */
export async function enableEndpoint(
  options: EndpointBaseOptions & { endpointId: string },
): Promise<EndpointDto> {
  const { prisma, userId, endpointId } = options;
  const now = options.now ?? new Date();

  await assertUserCanMutate(prisma, userId);

  const row = await prisma.$transaction(async (tx) => {
    const existing = await tx.endpoint.findFirst({
      where: { id: endpointId, userId },
      select: { id: true, status: true },
    });
    if (!existing) throw notFoundError();

    if (existing.status === EndpointStatus.ACTIVE) {
      return tx.endpoint.findUniqueOrThrow({
        where: { id: endpointId },
        select: endpointSelect,
      });
    }

    const updated = await tx.endpoint.update({
      where: { id: endpointId },
      data: {
        status: EndpointStatus.ACTIVE,
        disabledAt: null,
        disabledReason: null,
        consecutiveFailures: 0,
        updatedAt: now,
      },
      select: endpointSelect,
    });

    await tx.delivery.updateMany({
      where: {
        endpointId,
        status: DeliveryStatus.PENDING,
      },
      data: { enqueuedAt: null },
    });

    return updated;
  });

  return toEndpointDto(row);
}

/**
 * Rotates the endpoint's signing secret inside one transaction:
 * - the old current secret gets expiresAt = now + overlapHours (or now when 0)
 * - a new current secret is created with expiresAt = null
 *
 * Both rows are kept so the worker can emit multiple v1= signatures during
 * the overlap window. The new plaintext secret is returned exactly once.
 */
export async function rotateEndpointSecret(
  options: EndpointServiceOptions & {
    endpointId: string;
    overlapHours: number;
  },
): Promise<RotatedEndpointSecret> {
  const { prisma, userId, endpointId, encryptionKey, overlapHours } = options;
  const now = options.now ?? new Date();

  if (!Number.isInteger(overlapHours) || overlapHours < 0) {
    throw new RangeError("overlapHours must be a non-negative integer");
  }

  await assertUserCanMutate(prisma, userId);

  const newSigningSecret = generateSigningSecret();
  const newCiphertext = encryptSigningSecret(newSigningSecret, encryptionKey);
  const overlapUntil = new Date(now.getTime() + overlapHours * HOUR_MS);

  const result = await prisma.$transaction(async (tx) => {
    const endpoint = await tx.endpoint.findFirst({
      where: { id: endpointId, userId },
      select: { id: true },
    });
    if (!endpoint) throw notFoundError();

    const currentSecret = await tx.endpointSecret.findFirst({
      where: { endpointId, expiresAt: null },
      select: { id: true },
    });

    // Retire the old current secret first: the partial unique index allows only
    // one row with expiresAt IS NULL per endpoint.
    if (currentSecret) {
      await tx.endpointSecret.update({
        where: { id: currentSecret.id },
        data: { expiresAt: overlapUntil },
      });
    }

    const created = await tx.endpointSecret.create({
      data: {
        endpointId,
        secretCiphertext: newCiphertext,
        createdAt: now,
      },
      select: { id: true, createdAt: true },
    });

    const updatedEndpoint = await tx.endpoint.update({
      where: { id: endpointId },
      data: { updatedAt: now },
      select: endpointSelect,
    });

    return { secretId: created.id, endpoint: updatedEndpoint };
  });

  return {
    endpoint: toEndpointDto(result.endpoint),
    signingSecret: newSigningSecret,
    secretId: result.secretId,
    overlapUntil: overlapUntil.toISOString(),
  };
}
