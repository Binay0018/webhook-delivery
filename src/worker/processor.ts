import { DelayedError, type Job } from "bullmq";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { decryptSigningSecret } from "@/lib/crypto/secrets";
import {
  archiveDeadLetterWithRetry,
  DEFAULT_ARCHIVE_MAX_ATTEMPTS,
  DEFAULT_ARCHIVE_RETRY_DELAY_MS,
} from "@/lib/dead-letters/archive";
import { computeBackoffDelayMs } from "@/lib/delivery/backoff";
import {
  signWebhookPayload,
  WEBHOOK_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@/lib/delivery/signature";
import type { Logger } from "@/lib/logger";
import type { PayloadStorage } from "@/lib/storage/s3";
import type { DeliveryJobData } from "@/worker/queue";
import {
  DEFAULT_DELIVERY_TIMEOUT_MS,
  DeliveryTimeoutError,
  type DnsLookupAll,
  sendPinnedWebhookRequest,
  SsrfBlockedError,
} from "@/worker/ssrf-fetch";

const MAX_FAILURE_REASON_CHARS = 500;
export const DEFAULT_STORAGE_RETRY_DELAY_MS = 30_000;

export function truncateReason(text: string, maxChars = MAX_FAILURE_REASON_CHARS): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3)}...`;
}

export interface ProcessDeliveryConfig {
  prisma: PrismaClient;
  encryptionKey: Uint8Array;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffCapMs: number;
  nodeEnv: string;
  allowLocalhost: boolean;
  timeoutMs?: number;
  dnsLookup?: DnsLookupAll;
  /** Optional S3-compatible storage for offloaded payloads and DLQ archives. */
  payloadStorage?: PayloadStorage | null;
  /** Delay before retrying our own storage failure (no attempt consumed). */
  storageRetryDelayMs?: number;
  archiveMaxAttempts?: number;
  archiveRetryDelayMs?: number;
  logger?: Logger;
  now?: () => Date;
  random?: () => number;
}

export type ProcessDeliveryOutcome =
  | { status: "skipped"; reason: string }
  | { status: "succeeded"; attemptNumber: number; responseStatus: number; latencyMs: number }
  | { status: "retry_scheduled"; attemptNumber: number; nextAttemptAt: Date; failureReason: string }
  | { status: "storage_retry_scheduled"; nextAttemptAt: Date; failureReason: string }
  | { status: "dead_lettered"; attemptNumber: number; reason: string; failureReason: string };

interface DeadLetterArchiveContext {
  storage?: PayloadStorage | null;
  rawPayload?: Uint8Array | null;
  maxAttempts?: number;
  retryDelayMs?: number;
  logger?: Logger;
}

async function deadLetterDelivery(
  prisma: PrismaClient,
  params: {
    deliveryId: string;
    runNumber: number;
    attemptNumber: number;
    reason: string;
    lastResponseStatus: number | null;
    lastError: string;
    now: Date;
  },
  archive?: DeadLetterArchiveContext,
): Promise<void> {
  const deadLetter = await prisma.$transaction(async (tx) => {
    await tx.delivery.update({
      where: { id: params.deliveryId },
      data: {
        status: DeliveryStatus.DEAD_LETTER,
        attemptCount: params.attemptNumber,
        lastError: params.lastError,
        completedAt: params.now,
      },
    });

    return tx.deadLetter.upsert({
      where: {
        deliveryId_runNumber: {
          deliveryId: params.deliveryId,
          runNumber: params.runNumber,
        },
      },
      update: {},
      create: {
        deliveryId: params.deliveryId,
        runNumber: params.runNumber,
        status: DeadLetterStatus.OPEN,
        reason: params.reason,
        lastResponseStatus: params.lastResponseStatus,
        lastError: params.lastError,
      },
      select: { id: true },
    });
  });

  if (!archive?.storage) return;

  const archived = await archiveDeadLetterWithRetry({
    prisma,
    storage: archive.storage,
    deadLetterId: deadLetter.id,
    rawPayload: archive.rawPayload ?? null,
    maxAttempts: archive.maxAttempts ?? DEFAULT_ARCHIVE_MAX_ATTEMPTS,
    retryDelayMs: archive.retryDelayMs ?? DEFAULT_ARCHIVE_RETRY_DELAY_MS,
    now: params.now,
  });

  if (!archived.archived) {
    archive.logger?.warn("dead_letter_archive_failed", {
      deadLetterId: deadLetter.id,
      deliveryId: params.deliveryId,
      runNumber: params.runNumber,
      attempts: archived.attempts,
      error: archived.error,
    });
  }
}

type PayloadLoadResult =
  | { kind: "inline"; body: Buffer }
  | { kind: "stored"; body: Buffer }
  | { kind: "missing" }
  | { kind: "storage_unavailable"; reason: string };

async function loadEventPayload(
  event: {
    payload: Uint8Array | null;
    payloadS3Key: string | null;
    payloadSize: number;
  },
  storage: PayloadStorage | null | undefined,
): Promise<PayloadLoadResult> {
  if (event.payload !== null) {
    return { kind: "inline", body: Buffer.from(event.payload) };
  }
  if (!event.payloadS3Key) {
    return { kind: "missing" };
  }
  if (!storage) {
    return {
      kind: "storage_unavailable",
      reason: "Object storage is not configured for this worker.",
    };
  }

  try {
    const bytes = await storage.getObjectBytes(event.payloadS3Key);
    if (bytes.byteLength !== event.payloadSize) {
      return {
        kind: "storage_unavailable",
        reason: `Object storage payload size mismatch (expected ${event.payloadSize}, got ${bytes.byteLength}).`,
      };
    }
    return { kind: "stored", body: Buffer.from(bytes) };
  } catch (error) {
    const errorName = error instanceof Error ? error.name : "UnknownError";
    return {
      kind: "storage_unavailable",
      reason: `Object storage read failed (${errorName}).`,
    };
  }
}

/**
 * Executes one webhook delivery attempt for a BullMQ job.
 *
 * - Writes the DeliveryAttempt row (PENDING) BEFORE sending.
 * - Marks any prior stale PENDING attempts for (deliveryId, runNumber) FAILED.
 * - SSRF-blocked URLs are never requested: attempt is logged FAILED and the
 *   delivery is dead-lettered immediately.
 * - On retryable failure, persists nextAttemptAt and reschedules via BullMQ
 *   moveToDelayed + DelayedError.
 */
export async function processDeliveryJob(
  job: Pick<Job<DeliveryJobData>, "data" | "moveToDelayed">,
  token: string | undefined,
  config: ProcessDeliveryConfig,
): Promise<ProcessDeliveryOutcome> {
  const nowFn = config.now ?? (() => new Date());
  const startTime = nowFn();
  const { deliveryId, runNumber } = job.data;

  const delivery = await config.prisma.delivery.findUnique({
    where: { id: deliveryId },
    include: {
      event: {
        include: {
          user: { select: { isDemo: true } },
        },
      },
      endpoint: {
        include: {
          secrets: {
            where: {
              OR: [{ expiresAt: null }, { expiresAt: { gt: startTime } }],
            },
            orderBy: { createdAt: "desc" },
          },
        },
      },
    },
  });

  if (!delivery) {
    return { status: "skipped", reason: "delivery_not_found" };
  }
  if (delivery.event.user.isDemo) {
    return { status: "skipped", reason: "demo_user" };
  }
  if (delivery.status !== DeliveryStatus.PENDING) {
    return { status: "skipped", reason: `delivery_status_${delivery.status}` };
  }
  if (delivery.runNumber !== runNumber) {
    return { status: "skipped", reason: "stale_run_number" };
  }
  if (delivery.endpoint.status !== EndpointStatus.ACTIVE) {
    return { status: "skipped", reason: `endpoint_${delivery.endpoint.status}` };
  }

  // Storage reads happen BEFORE an attempt row or attemptCounter is written.
  // An object-store outage or missing worker S3 config is our fault, so it
  // delays the job instead of consuming an attempt or dead-lettering it.
  const payloadResult = await loadEventPayload(
    delivery.event,
    config.payloadStorage,
  );

  const scheduleStorageRetry = async (
    reason: string,
  ): Promise<ProcessDeliveryOutcome> => {
    const failedAt = nowFn();
    const delayMs =
      config.storageRetryDelayMs ?? DEFAULT_STORAGE_RETRY_DELAY_MS;
    const nextAttemptAt = new Date(failedAt.getTime() + delayMs);
    const truncated = truncateReason(reason);

    await config.prisma.delivery.update({
      where: { id: deliveryId },
      data: {
        nextAttemptAt,
        lastError: truncated,
      },
    });

    config.logger?.warn("delivery_storage_retry_scheduled", {
      deliveryId,
      runNumber,
      delayMs,
      nextAttemptAt: nextAttemptAt.toISOString(),
      reason: truncated,
    });

    if (token) {
      await job.moveToDelayed(nextAttemptAt.getTime(), token);
      throw new DelayedError();
    }

    return {
      status: "storage_retry_scheduled",
      nextAttemptAt,
      failureReason: truncated,
    };
  };

  if (payloadResult.kind === "storage_unavailable") {
    return scheduleStorageRetry(payloadResult.reason);
  }

  const loadedPayload =
    payloadResult.kind === "missing" ? null : payloadResult.body;
  const archiveContext = (
    rawPayload: Uint8Array | null,
  ): DeadLetterArchiveContext => ({
    storage: config.payloadStorage,
    rawPayload,
    maxAttempts: config.archiveMaxAttempts,
    retryDelayMs: config.archiveRetryDelayMs,
    logger: config.logger,
  });

  // Prepare attempt: mark any stale PENDING attempts FAILED, then insert new PENDING attempt.
  const prepared = await config.prisma.$transaction(async (tx) => {
    const stale = await tx.deliveryAttempt.updateMany({
      where: {
        deliveryId,
        runNumber,
        status: AttemptStatus.PENDING,
      },
      data: {
        status: AttemptStatus.FAILED,
        finishedAt: startTime,
        failureReason: "STALE_PENDING_ATTEMPT",
      },
    });

    const highestAttempt = await tx.deliveryAttempt.findFirst({
      where: { deliveryId, runNumber },
      orderBy: { attemptNumber: "desc" },
      select: { attemptNumber: true },
    });

    const attemptNumber =
      Math.max(delivery.attemptCount, highestAttempt?.attemptNumber ?? 0) + 1;

    if (attemptNumber > config.maxAttempts) {
      return { exhausted: true as const, attemptNumber, staleMarked: stale.count };
    }

    const attempt = await tx.deliveryAttempt.create({
      data: {
        deliveryId,
        runNumber,
        attemptNumber,
        status: AttemptStatus.PENDING,
        startedAt: startTime,
      },
    });

    return {
      exhausted: false as const,
      attemptId: attempt.id,
      attemptNumber,
      staleMarked: stale.count,
    };
  });

  if (prepared.staleMarked > 0) {
    config.logger?.warn("stale_pending_attempts_marked_failed", {
      deliveryId,
      runNumber,
      staleMarked: prepared.staleMarked,
    });
  }

  if (prepared.exhausted) {
    const failureReason = "Maximum delivery attempts exhausted";
    await deadLetterDelivery(
      config.prisma,
      {
        deliveryId,
        runNumber,
        attemptNumber: config.maxAttempts,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        lastResponseStatus: null,
        lastError: failureReason,
        now: startTime,
      },
      archiveContext(loadedPayload),
    );
    return {
      status: "dead_lettered",
      attemptNumber: config.maxAttempts,
      reason: "MAX_ATTEMPTS_EXHAUSTED",
      failureReason,
    };
  }

  const { attemptId, attemptNumber } = prepared;

  const markAttemptFailed = async (
    finishedAt: Date,
    latencyMs: number,
    responseStatus: number | null,
    failureReason: string,
  ) => {
    await config.prisma.deliveryAttempt.update({
      where: { id: attemptId },
      data: {
        status: AttemptStatus.FAILED,
        finishedAt,
        latencyMs,
        responseStatus,
        failureReason: truncateReason(failureReason),
      },
    });
  };

  if (loadedPayload === null) {
    const failureReason = "Event payload is missing";
    await markAttemptFailed(nowFn(), 0, null, failureReason);
    await deadLetterDelivery(
      config.prisma,
      {
        deliveryId,
        runNumber,
        attemptNumber,
        reason: "MISSING_PAYLOAD",
        lastResponseStatus: null,
        lastError: failureReason,
        now: nowFn(),
      },
      archiveContext(null),
    );
    return { status: "dead_lettered", attemptNumber, reason: "MISSING_PAYLOAD", failureReason };
  }

  if (delivery.endpoint.secrets.length === 0) {
    const failureReason = "Endpoint has no unexpired signing secrets";
    await markAttemptFailed(nowFn(), 0, null, failureReason);
    await deadLetterDelivery(
      config.prisma,
      {
        deliveryId,
        runNumber,
        attemptNumber,
        reason: "NO_SIGNING_SECRET",
        lastResponseStatus: null,
        lastError: failureReason,
        now: nowFn(),
      },
      archiveContext(loadedPayload),
    );
    return { status: "dead_lettered", attemptNumber, reason: "NO_SIGNING_SECRET", failureReason };
  }

  const rawBody = loadedPayload;
  const secrets = delivery.endpoint.secrets.map((row) =>
    decryptSigningSecret(row.secretCiphertext, config.encryptionKey),
  );
  const timestampSeconds = Math.floor(nowFn().getTime() / 1000);
  const signature = signWebhookPayload({
    messageId: delivery.event.id,
    timestampSeconds,
    rawBody,
    secrets,
  });

  let responseStatus: number | null = null;
  let failureReason: string | null = null;
  let latencyMs = 0;

  try {
    const res = await sendPinnedWebhookRequest({
      url: delivery.endpoint.url,
      body: rawBody,
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_ID_HEADER]: delivery.event.id,
        [WEBHOOK_TIMESTAMP_HEADER]: String(timestampSeconds),
        [WEBHOOK_SIGNATURE_HEADER]: signature,
      },
      timeoutMs: config.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS,
      nodeEnv: config.nodeEnv,
      allowLocalhost: config.allowLocalhost,
      dnsLookup: config.dnsLookup,
    });

    responseStatus = res.status;
    latencyMs = res.latencyMs;

    if (res.status >= 200 && res.status < 300) {
      const finishedAt = nowFn();
      await config.prisma.$transaction([
        config.prisma.deliveryAttempt.update({
          where: { id: attemptId },
          data: {
            status: AttemptStatus.SUCCEEDED,
            finishedAt,
            latencyMs,
            responseStatus: res.status,
            failureReason: null,
          },
        }),
        config.prisma.delivery.update({
          where: { id: deliveryId },
          data: {
            status: DeliveryStatus.SUCCEEDED,
            attemptCount: attemptNumber,
            lastError: null,
            completedAt: finishedAt,
          },
        }),
        config.prisma.endpoint.update({
          where: { id: delivery.endpoint.id },
          data: { consecutiveFailures: 0 },
        }),
      ]);

      config.logger?.info("delivery_succeeded", {
        deliveryId,
        runNumber,
        attemptNumber,
        responseStatus: res.status,
        latencyMs,
      });

      return { status: "succeeded", attemptNumber, responseStatus: res.status, latencyMs };
    }

    if (res.status >= 300 && res.status < 400) {
      failureReason = res.responseSnippet
        ? `REDIRECT_NOT_ALLOWED (HTTP ${res.status}): ${res.responseSnippet}`
        : `REDIRECT_NOT_ALLOWED (HTTP ${res.status})`;
    } else {
      failureReason = res.responseSnippet
        ? `HTTP ${res.status}: ${res.responseSnippet}`
        : `HTTP ${res.status}`;
    }
  } catch (error) {
    const finishedAt = nowFn();
    latencyMs = Math.max(0, finishedAt.getTime() - startTime.getTime());

    if (error instanceof SsrfBlockedError) {
      const ssrfReason = truncateReason(`SSRF_BLOCKED: ${error.message}`);
      await markAttemptFailed(finishedAt, latencyMs, null, ssrfReason);
      await deadLetterDelivery(
        config.prisma,
        {
          deliveryId,
          runNumber,
          attemptNumber,
          reason: "SSRF_BLOCKED",
          lastResponseStatus: null,
          lastError: ssrfReason,
          now: finishedAt,
        },
        archiveContext(rawBody),
      );

      config.logger?.warn("delivery_ssrf_blocked", {
        deliveryId,
        runNumber,
        attemptNumber,
        reason: ssrfReason,
      });

      return {
        status: "dead_lettered",
        attemptNumber,
        reason: "SSRF_BLOCKED",
        failureReason: ssrfReason,
      };
    }

    if (error instanceof DeliveryTimeoutError) {
      failureReason = error.message;
    } else {
      failureReason = error instanceof Error ? error.message : "Network delivery error";
    }
  }

  const finishedAt = nowFn();
  const truncatedFailure = truncateReason(failureReason ?? "Delivery failed");
  await markAttemptFailed(finishedAt, latencyMs, responseStatus, truncatedFailure);

  if (attemptNumber >= config.maxAttempts) {
    await deadLetterDelivery(
      config.prisma,
      {
        deliveryId,
        runNumber,
        attemptNumber,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        lastResponseStatus: responseStatus,
        lastError: truncatedFailure,
        now: finishedAt,
      },
      archiveContext(rawBody),
    );

    config.logger?.warn("delivery_dead_lettered", {
      deliveryId,
      runNumber,
      attemptNumber,
      responseStatus,
      reason: truncatedFailure,
    });

    return {
      status: "dead_lettered",
      attemptNumber,
      reason: "MAX_ATTEMPTS_EXHAUSTED",
      failureReason: truncatedFailure,
    };
  }

  const delayMs = computeBackoffDelayMs(
    attemptNumber,
    { baseDelayMs: config.backoffBaseMs, maxDelayMs: config.backoffCapMs },
    config.random,
  );
  const nextAttemptAt = new Date(finishedAt.getTime() + delayMs);

  await config.prisma.delivery.update({
    where: { id: deliveryId },
    data: {
      attemptCount: attemptNumber,
      nextAttemptAt,
      lastError: truncatedFailure,
    },
  });

  config.logger?.info("delivery_retry_scheduled", {
    deliveryId,
    runNumber,
    attemptNumber,
    delayMs,
    nextAttemptAt: nextAttemptAt.toISOString(),
  });

  if (token) {
    await job.moveToDelayed(nextAttemptAt.getTime(), token);
    throw new DelayedError();
  }

  return {
    status: "retry_scheduled",
    attemptNumber,
    nextAttemptAt,
    failureReason: truncatedFailure,
  };
}
