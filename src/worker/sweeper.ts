import type { Queue } from "bullmq";
import {
  DeliveryStatus,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { buildDeliveryJobId } from "@/lib/delivery/job-id";
import { enqueueDeliveryJob, type DeliveryJobData } from "@/worker/queue";

export interface SweepOptions {
  prisma: PrismaClient;
  queue: Pick<Queue<DeliveryJobData>, "getJob" | "add">;
  /** Current time, injectable for tests. */
  now?: Date;
  /** Only rows overdue by at least this much are considered. */
  graceMs?: number;
  /** Keyset page size. */
  batchSize?: number;
}

export interface SweepResult {
  scanned: number;
  added: number;
  replaced: number;
  skipped: number;
}

interface Candidate {
  id: string;
  runNumber: number;
  nextAttemptAt: Date;
}

/**
 * Ensures one overdue delivery has a usable BullMQ job.
 *
 * BullMQ ignores Queue.add() when a job with the same ID already exists, even
 * if that job is completed or failed and only retained for history. In that
 * case the stale job must be removed before the same ID can be re-added.
 *
 * Worker-phase note: when the outbox dispatcher is implemented, extract this
 * into one shared helper used by BOTH the dispatcher and sweeper (missing ->
 * add; completed/failed -> remove then add; other states -> skip). Do not
 * duplicate this logic in the dispatcher.
 */
async function ensureDeliveryJob(
  queue: Pick<Queue<DeliveryJobData>, "getJob" | "add">,
  delivery: DeliveryJobData,
): Promise<"added" | "replaced" | "skipped"> {
  const jobId = buildDeliveryJobId(delivery.deliveryId, delivery.runNumber);
  const existing = await queue.getJob(jobId);

  if (!existing) {
    await enqueueDeliveryJob(queue, delivery);
    return "added";
  }

  const state = await existing.getState();
  if (state !== "completed" && state !== "failed") {
    // waiting, delayed, active or waiting-children: a job already exists.
    return "skipped";
  }

  try {
    await existing.remove();
  } catch (error) {
    // Auto-removal may have won the race. If the job is really gone, adding a
    // fresh one below is correct. If it is still retained or became active,
    // leave it for the next sweep instead of masking the failure.
    const current = await queue.getJob(jobId);
    if (current) {
      const currentState = await current.getState();
      if (currentState === "completed" || currentState === "failed") {
        throw error;
      }
      return "skipped";
    }
  }

  await enqueueDeliveryJob(queue, delivery);
  return "replaced";
}

/**
 * Repairs missing BullMQ jobs for overdue, deliverable deliveries.
 *
 * Scans ONLY overdue rows: PENDING, non-demo, endpoint ACTIVE, and
 * nextAttemptAt <= now - graceMs. Paused deliveries (endpoint DISABLED or
 * AUTO_DISABLED) never match, and neither do future retries. Rows are read in
 * keyset-paginated batches using (nextAttemptAt, id).
 *
 * The database row is already committed before any job is enqueued, so this
 * function never creates business state or increments attempt counters.
 */
export async function sweepOverdueDeliveries(options: SweepOptions): Promise<SweepResult> {
  const { prisma, queue } = options;
  const now = options.now ?? new Date();
  const graceMs = options.graceMs ?? 60_000;
  const batchSize = options.batchSize ?? 100;

  if (!Number.isFinite(graceMs) || graceMs < 0) {
    throw new RangeError("graceMs must be a non-negative finite number");
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError("batchSize must be a positive integer");
  }

  const cutoff = new Date(now.getTime() - graceMs);
  const result: SweepResult = { scanned: 0, added: 0, replaced: 0, skipped: 0 };
  let cursor: Pick<Candidate, "nextAttemptAt" | "id"> | null = null;

  for (;;) {
    const where: Prisma.DeliveryWhereInput = {
      status: DeliveryStatus.PENDING,
      endpoint: { status: EndpointStatus.ACTIVE },
      // Demo rows are read-only fixtures and are never delivered.
      event: { user: { isDemo: false } },
      nextAttemptAt: { lte: cutoff },
      ...(cursor
        ? {
            OR: [
              { nextAttemptAt: { gt: cursor.nextAttemptAt } },
              { nextAttemptAt: cursor.nextAttemptAt, id: { gt: cursor.id } },
            ],
          }
        : {}),
    };

    const rows: Candidate[] = await prisma.delivery.findMany({
      where,
      orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
      take: batchSize,
      select: { id: true, runNumber: true, nextAttemptAt: true },
    });

    for (const row of rows) {
      result.scanned += 1;
      const outcome = await ensureDeliveryJob(queue, {
        deliveryId: row.id,
        runNumber: row.runNumber,
      });
      result[outcome] += 1;
    }

    if (rows.length < batchSize) {
      break;
    }

    const last = rows[rows.length - 1];
    cursor = { nextAttemptAt: last.nextAttemptAt, id: last.id };
  }

  return result;
}
