import { createHash, randomUUID } from "node:crypto";
import {
  DeliveryStatus,
  Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  AppError,
  conflictError,
  parseInput,
  storageUnavailableError,
} from "@/lib/errors";
import {
  eventPayloadTooLargeError,
  ingestEventBodySchema,
  MAX_EVENT_BODY_BYTES,
  parseIdempotencyKey,
} from "@/lib/events/schemas";
import {
  buildEventPayloadKey,
  PAYLOAD_S3_THRESHOLD_BYTES,
  type PayloadStorage,
} from "@/lib/storage/s3";

export interface IngestEventOptions {
  prisma: PrismaClient;
  /** Tenant resolved from the API key. */
  userId: string;
  /** API key that authenticated this request. */
  apiKeyId: string | null;
  idempotencyKey: string | null | undefined;
  /** Raw request bytes, also stored inline or offloaded and signed byte-for-byte. */
  bodyBytes: Uint8Array<ArrayBuffer>;
  /**
   * Optional S3-compatible storage. When configured, raw bodies larger than
   * 32 KiB are uploaded before the DB transaction and referenced by key.
   */
  payloadStorage?: PayloadStorage | null;
  /** Injectable clock for deterministic tests. */
  now?: Date;
}

export interface EventDto {
  id: string;
  type: string;
  idempotencyKey: string;
  payloadSize: number;
  deliveryCount: number;
  createdAt: string;
}

export interface IngestEventResult {
  event: EventDto;
  /** True when an existing event with the same key and request hash was returned. */
  replayed: boolean;
}

const eventSelect = {
  id: true,
  type: true,
  idempotencyKey: true,
  payloadSize: true,
  createdAt: true,
  _count: { select: { deliveries: true } },
} satisfies Prisma.EventSelect;

type EventRow = Prisma.EventGetPayload<{ select: typeof eventSelect }>;

function toEventDto(row: EventRow): EventDto {
  return {
    id: row.id,
    type: row.type,
    idempotencyKey: row.idempotencyKey,
    payloadSize: row.payloadSize,
    deliveryCount: row._count.deliveries,
    createdAt: row.createdAt.toISOString(),
  };
}

function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function invalidJsonError(): AppError {
  return new AppError(400, "invalid_json", "Request body must be valid JSON.");
}

function decodeJsonBody(bodyBytes: Uint8Array<ArrayBuffer>): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
  } catch {
    throw invalidJsonError();
  }

  if (!text.trim()) {
    throw invalidJsonError();
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw invalidJsonError();
  }
}

/**
 * Ingests one event with tenant-scoped idempotency and transactional fan-out.
 *
 * The unique index on Event(userId, idempotencyKey) is the concurrency
 * arbiter: there is no pre-insert existence check. Every request attempts the
 * insert; exactly one transaction wins and writes the Event plus all Delivery
 * rows. A concurrent or later duplicate fails with P2002, rolls back, then
 * compares the stored SHA-256 of the raw body with the incoming body:
 *   - same hash  -> return the existing event (202 replay, no new deliveries)
 *   - other hash -> 409 conflict
 *
 * All matching endpoints for the tenant are fanned out: an endpoint with an
 * empty eventTypes array receives every event type, otherwise it must include
 * the event's type. Matching includes DISABLED and AUTO_DISABLED endpoints.
 * Those deliveries are PENDING rows with enqueuedAt = null; the worker treats
 * them as paused until re-enabled because dispatch filters on
 * Endpoint.status = ACTIVE.
 */
export async function ingestEvent(
  options: IngestEventOptions,
): Promise<IngestEventResult> {
  const { prisma, userId, apiKeyId, bodyBytes, payloadStorage = null } = options;
  const now = options.now ?? new Date();

  if (bodyBytes.byteLength > MAX_EVENT_BODY_BYTES) {
    throw eventPayloadTooLargeError();
  }

  const idempotencyKey = parseIdempotencyKey(options.idempotencyKey);
  const parsedBody = parseInput(ingestEventBodySchema, decodeJsonBody(bodyBytes));
  const requestHash = createHash("sha256").update(bodyBytes).digest("hex");
  const rawPayload = Uint8Array.from(bodyBytes);
  const eventId = randomUUID();

  // Offload only when storage is configured. Without S3, all accepted bodies
  // (up to 256 KiB) stay inline so the web app keeps its no-S3 behavior.
  const shouldOffload =
    payloadStorage !== null &&
    rawPayload.byteLength > PAYLOAD_S3_THRESHOLD_BYTES;
  let uploadedKey: string | null = null;

  if (shouldOffload && payloadStorage) {
    const key = buildEventPayloadKey(eventId);
    try {
      await payloadStorage.putObject(key, rawPayload, "application/json");
    } catch {
      throw storageUnavailableError();
    }
    uploadedKey = key;
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      // Insert first so the unique index arbitrates concurrent races before
      // any endpoint fan-out work happens in the losing transaction.
      const event = await tx.event.create({
        data: {
          id: eventId,
          userId,
          apiKeyId,
          type: parsedBody.type,
          idempotencyKey,
          requestHash,
          payload: uploadedKey ? null : rawPayload,
          payloadS3Key: uploadedKey,
          payloadSize: rawPayload.byteLength,
          createdAt: now,
        },
        select: {
          id: true,
          type: true,
          idempotencyKey: true,
          payloadSize: true,
          createdAt: true,
        },
      });

      const endpoints = await tx.endpoint.findMany({
        where: {
          userId,
          OR: [
            { eventTypes: { isEmpty: true } },
            { eventTypes: { has: parsedBody.type } },
          ],
        },
        orderBy: { id: "asc" },
        select: { id: true },
      });

      let deliveryCount = 0;
      if (endpoints.length > 0) {
        const result = await tx.delivery.createMany({
          data: endpoints.map((endpoint) => ({
            eventId: event.id,
            endpointId: endpoint.id,
            status: DeliveryStatus.PENDING,
            runNumber: 1,
            replayCount: 0,
            attemptCount: 0,
            nextAttemptAt: now,
            enqueuedAt: null,
            createdAt: now,
            updatedAt: now,
          })),
        });
        deliveryCount = result.count;
      }

      return {
        event: toEventDto({ ...event, _count: { deliveries: deliveryCount } }),
        replayed: false,
      };
    });

    return created;
  } catch (error) {
    // A rollback (including a lost idempotency race) or any other failure must
    // not leave the request-owned object behind. Cleanup is best-effort; the
    // worker's orphan cleanup catches objects whose delete call also failed.
    if (uploadedKey && payloadStorage) {
      await payloadStorage.deleteObject(uploadedKey).catch(() => undefined);
    }

    if (!isUniqueConstraintViolation(error)) throw error;

    const existing = await prisma.event.findUnique({
      where: {
        userId_idempotencyKey: { userId, idempotencyKey },
      },
      select: { ...eventSelect, requestHash: true },
    });

    if (!existing) {
      // The conflicting row was removed between the unique violation and this
      // lookup. Surface the original uniqueness failure; callers can retry.
      throw error;
    }

    if (existing.requestHash !== requestHash) {
      throw conflictError(
        "Idempotency-Key was already used with a different request body.",
      );
    }

    return { event: toEventDto(existing), replayed: true };
  }
}
