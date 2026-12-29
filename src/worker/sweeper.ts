import {
  DeliveryStatus,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { ensureDeliveryJob, type EnsureDeliveryJobQueue } from "@/worker/job-helper";

export interface SweepOptions {
  prisma: PrismaClient;
  queue: EnsureDeliveryJobQueue;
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
 * Repairs missing BullMQ jobs for overdue, deliverable deliveries.
 *
 * Scans ONLY overdue rows: PENDING, non-demo, endpoint ACTIVE, and
 * nextAttemptAt <= now - graceMs. Paused deliveries (endpoint DISABLED or
 * AUTO_DISABLED) never match, and neither do future retries. Rows are read in
 * keyset-paginated batches using (nextAttemptAt, id).
 *
 * The database row is already committed before any job is enqueued, so this
 * function never creates business state or increments attempt counters.
 * Before each add/replace, the row is re-checked so a delivery that became
 * non-pending, non-due, paused, or demo between the page query and the enqueue
 * is skipped rather than re-added.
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

      // Re-check immediately before touching BullMQ. The page query above can
      // be stale if a worker finishes or reschedules the row in the meantime.
      const stillEligible = await prisma.delivery.findFirst({
        where: {
          id: row.id,
          status: DeliveryStatus.PENDING,
          endpoint: { status: EndpointStatus.ACTIVE },
          event: { user: { isDemo: false } },
          nextAttemptAt: { lte: cutoff },
        },
        select: { id: true },
      });
      if (!stillEligible) {
        result.skipped += 1;
        continue;
      }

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
