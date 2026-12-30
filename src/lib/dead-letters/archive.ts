import type { PrismaClient } from "@/generated/prisma/client";
import { buildDeadLetterArchiveKey } from "@/lib/storage/s3";
import type { PayloadStorage } from "@/lib/storage/s3";

export const DEFAULT_ARCHIVE_MAX_ATTEMPTS = 3;
export const DEFAULT_ARCHIVE_RETRY_DELAY_MS = 500;

export interface ArchiveDeadLetterOptions {
  prisma: PrismaClient;
  storage: PayloadStorage;
  deadLetterId: string;
  /** Raw body already loaded for delivery; avoids a second S3 GET. */
  rawPayload?: Uint8Array | null;
  now?: Date;
  maxAttempts?: number;
  retryDelayMs?: number;
}

export interface ArchiveDeadLetterResult {
  archived: boolean;
  archiveS3Key: string | null;
  attempts: number;
  error?: unknown;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function archiveDeadLetterOnce(
  options: ArchiveDeadLetterOptions,
): Promise<string> {
  const { prisma, storage, deadLetterId } = options;

  const deadLetter = await prisma.deadLetter.findUnique({
    where: { id: deadLetterId },
    include: {
      delivery: {
        include: {
          event: true,
          endpoint: {
            select: { id: true, name: true, url: true, status: true },
          },
          attempts: { orderBy: { attemptNumber: "asc" } },
        },
      },
    },
  });
  if (!deadLetter) {
    throw new Error("Dead letter not found for archiving.");
  }
  if (deadLetter.archiveS3Key) {
    return deadLetter.archiveS3Key;
  }

  let payloadBytes: Uint8Array | null = null;
  if (options.rawPayload !== undefined && options.rawPayload !== null) {
    payloadBytes = Uint8Array.from(options.rawPayload);
  } else if (deadLetter.delivery.event.payload) {
    payloadBytes = Uint8Array.from(deadLetter.delivery.event.payload);
  } else if (deadLetter.delivery.event.payloadS3Key) {
    payloadBytes = await storage.getObjectBytes(
      deadLetter.delivery.event.payloadS3Key,
    );
  }

  const { delivery } = deadLetter;
  const archiveKey = buildDeadLetterArchiveKey(
    deadLetter.deliveryId,
    deadLetter.runNumber,
  );
  const archive = {
    archiveVersion: 1,
    archivedAt: (options.now ?? new Date()).toISOString(),
    deadLetter: {
      id: deadLetter.id,
      deliveryId: deadLetter.deliveryId,
      runNumber: deadLetter.runNumber,
      status: deadLetter.status,
      reason: deadLetter.reason,
      lastResponseStatus: deadLetter.lastResponseStatus,
      lastError: deadLetter.lastError,
      createdAt: deadLetter.createdAt.toISOString(),
    },
    event: {
      id: delivery.event.id,
      type: delivery.event.type,
      idempotencyKey: delivery.event.idempotencyKey,
      payloadSize: delivery.event.payloadSize,
      requestHash: delivery.event.requestHash,
      createdAt: delivery.event.createdAt.toISOString(),
    },
    endpoint: {
      id: delivery.endpoint.id,
      name: delivery.endpoint.name,
      url: delivery.endpoint.url,
      status: delivery.endpoint.status,
    },
    delivery: {
      id: delivery.id,
      status: delivery.status,
      runNumber: delivery.runNumber,
      replayCount: delivery.replayCount,
      attemptCount: delivery.attemptCount,
      lastError: delivery.lastError,
      completedAt: delivery.completedAt?.toISOString() ?? null,
    },
    attempts: delivery.attempts
      .filter((attempt) => attempt.runNumber === deadLetter.runNumber)
      .map((attempt) => ({
        attemptNumber: attempt.attemptNumber,
        status: attempt.status,
        startedAt: attempt.startedAt.toISOString(),
        finishedAt: attempt.finishedAt?.toISOString() ?? null,
        latencyMs: attempt.latencyMs,
        responseStatus: attempt.responseStatus,
        failureReason: attempt.failureReason,
      })),
    payload: payloadBytes
      ? {
          sizeBytes: payloadBytes.byteLength,
          encoding: "utf8",
          body: Buffer.from(payloadBytes).toString("utf8"),
        }
      : null,
  };

  const archiveBytes = Uint8Array.from(
    Buffer.from(JSON.stringify(archive), "utf8"),
  );
  await storage.putObject(archiveKey, archiveBytes, "application/json");

  await prisma.deadLetter.updateMany({
    where: { id: deadLetter.id, archiveS3Key: null },
    data: { archiveS3Key: archiveKey },
  });

  return archiveKey;
}

/**
 * Archives one dead letter, retrying transient storage failures. A failed
 * archive never changes delivery/attempt state; it leaves archiveS3Key NULL
 * so the periodic pending-archive sweep can try again later.
 */
export async function archiveDeadLetterWithRetry(
  options: ArchiveDeadLetterOptions,
): Promise<ArchiveDeadLetterResult> {
  const maxAttempts = Math.max(
    1,
    Math.floor(options.maxAttempts ?? DEFAULT_ARCHIVE_MAX_ATTEMPTS),
  );
  const retryDelayMs = Math.max(
    0,
    options.retryDelayMs ?? DEFAULT_ARCHIVE_RETRY_DELAY_MS,
  );

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const archiveS3Key = await archiveDeadLetterOnce(options);
      return { archived: true, archiveS3Key, attempts: attempt };
    } catch (error) {
      lastError = error;
      if (attempt < maxAttempts && retryDelayMs > 0) {
        await wait(retryDelayMs);
      }
    }
  }

  return {
    archived: false,
    archiveS3Key: null,
    attempts: maxAttempts,
    error: lastError,
  };
}

export interface ArchivePendingOptions {
  prisma: PrismaClient;
  storage: PayloadStorage;
  limit?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  now?: Date;
  /** Optional targeted retry list for tests or operational one-offs. */
  deadLetterIds?: readonly string[];
}

export interface ArchivePendingResult {
  scanned: number;
  archived: number;
  failed: number;
}

/**
 * Finds dead letters whose archive upload previously failed (or ran while the
 * worker had no S3 config) and retries them. Called by the worker's leader
 * loop after DLQ rows exist.
 */
export async function archivePendingDeadLetters(
  options: ArchivePendingOptions,
): Promise<ArchivePendingResult> {
  const limit = Math.max(1, Math.floor(options.limit ?? 50));
  const pending = await options.prisma.deadLetter.findMany({
    where: {
      archiveS3Key: null,
      ...(options.deadLetterIds
        ? { id: { in: [...options.deadLetterIds] } }
        : {}),
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: limit,
    select: { id: true },
  });

  const result: ArchivePendingResult = {
    scanned: pending.length,
    archived: 0,
    failed: 0,
  };

  for (const row of pending) {
    const archived = await archiveDeadLetterWithRetry({
      prisma: options.prisma,
      storage: options.storage,
      deadLetterId: row.id,
      now: options.now,
      maxAttempts: options.maxAttempts ?? 1,
      retryDelayMs: options.retryDelayMs ?? 0,
    });
    if (archived.archived) {
      result.archived += 1;
    } else {
      result.failed += 1;
    }
  }

  return result;
}
