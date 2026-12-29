import {
  DeliveryStatus,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { ensureDeliveryJob, type EnsureDeliveryJobQueue } from "@/worker/job-helper";

export interface DispatchOutboxOptions {
  prisma: PrismaClient;
  queue: EnsureDeliveryJobQueue;
  now?: Date;
  batchSize?: number;
}

export interface DispatchOutboxResult {
  scanned: number;
  enqueued: number;
  skipped: number;
  failed: number;
}

interface OutboxCandidate {
  id: string;
  runNumber: number;
  nextAttemptAt: Date;
}

/**
 * Polls due PENDING deliveries with enqueuedAt = null on ACTIVE, non-demo
 * endpoints and hands them to BullMQ using the shared ensureDeliveryJob helper.
 *
 * Sets enqueuedAt only after BullMQ accepts the job. If BullMQ rejects/fails,
 * enqueuedAt remains null so the next tick retries.
 */
export async function dispatchDueDeliveries(
  options: DispatchOutboxOptions,
): Promise<DispatchOutboxResult> {
  const { prisma, queue } = options;
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 100;

  const result: DispatchOutboxResult = {
    scanned: 0,
    enqueued: 0,
    skipped: 0,
    failed: 0,
  };

  let cursor: Pick<OutboxCandidate, "nextAttemptAt" | "id"> | null = null;

  for (;;) {
    const where: Prisma.DeliveryWhereInput = {
      status: DeliveryStatus.PENDING,
      enqueuedAt: null,
      nextAttemptAt: { lte: now },
      endpoint: { status: EndpointStatus.ACTIVE },
      event: { user: { isDemo: false } },
      ...(cursor
        ? {
            OR: [
              { nextAttemptAt: { gt: cursor.nextAttemptAt } },
              { nextAttemptAt: cursor.nextAttemptAt, id: { gt: cursor.id } },
            ],
          }
        : {}),
    };

    const rows: OutboxCandidate[] = await prisma.delivery.findMany({
      where,
      orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }],
      take: batchSize,
      select: { id: true, runNumber: true, nextAttemptAt: true },
    });

    for (const row of rows) {
      result.scanned += 1;
      try {
        const outcome = await ensureDeliveryJob(queue, {
          deliveryId: row.id,
          runNumber: row.runNumber,
        });

        await prisma.delivery.updateMany({
          where: { id: row.id, enqueuedAt: null },
          data: { enqueuedAt: new Date() },
        });

        if (outcome === "skipped") {
          result.skipped += 1;
        } else {
          result.enqueued += 1;
        }
      } catch {
        // Leave enqueuedAt = null so the next dispatcher tick retries.
        result.failed += 1;
      }
    }

    if (rows.length < batchSize) {
      break;
    }

    const last = rows[rows.length - 1];
    cursor = { nextAttemptAt: last.nextAttemptAt, id: last.id };
  }

  return result;
}
