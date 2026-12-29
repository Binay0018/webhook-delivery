import {
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { conflictError, notFoundError } from "@/lib/errors";
import { assertUserCanMutate } from "@/lib/tenancy";

export interface DeadLetterDto {
  id: string;
  deliveryId: string;
  runNumber: number;
  status: DeadLetterStatus;
  reason: string | null;
  lastResponseStatus: number | null;
  lastError: string | null;
  createdAt: string;
  replayedAt: string | null;
  eventId: string;
  eventType: string;
  endpointId: string;
  endpointName: string;
  endpointStatus: EndpointStatus;
}

export async function listOpenDeadLetters(
  prisma: PrismaClient,
  userId: string,
): Promise<DeadLetterDto[]> {
  const rows = await prisma.deadLetter.findMany({
    where: {
      status: DeadLetterStatus.OPEN,
      delivery: { event: { userId } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: {
      delivery: {
        include: {
          event: { select: { id: true, type: true } },
          endpoint: { select: { id: true, name: true, status: true } },
        },
      },
    },
  });

  return rows.map((row) => ({
    id: row.id,
    deliveryId: row.deliveryId,
    runNumber: row.runNumber,
    status: row.status,
    reason: row.reason,
    lastResponseStatus: row.lastResponseStatus,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    replayedAt: row.replayedAt?.toISOString() ?? null,
    eventId: row.delivery.event.id,
    eventType: row.delivery.event.type,
    endpointId: row.delivery.endpoint.id,
    endpointName: row.delivery.endpoint.name,
    endpointStatus: row.delivery.endpoint.status,
  }));
}

export interface ReplaySingleResult {
  deadLetterId: string;
  deliveryId: string;
  newRunNumber: number;
  replayCount: number;
}

/**
 * Replays one OPEN dead letter for an ACTIVE endpoint.
 * Sets Delivery.enqueuedAt = null so the worker's 1s outbox dispatcher picks it
 * up without Vercel touching Redis.
 */
export async function replayDeadLetter(
  prisma: PrismaClient,
  userId: string,
  deadLetterId: string,
  now: Date = new Date(),
): Promise<ReplaySingleResult> {
  await assertUserCanMutate(prisma, userId);

  const row = await prisma.deadLetter.findFirst({
    where: {
      id: deadLetterId,
      delivery: { event: { userId } },
    },
    include: {
      delivery: {
        include: {
          endpoint: { select: { status: true } },
        },
      },
    },
  });

  if (!row) {
    throw notFoundError();
  }
  if (row.status !== DeadLetterStatus.OPEN) {
    throw conflictError("Dead letter has already been replayed.");
  }
  if (row.delivery.endpoint.status !== EndpointStatus.ACTIVE) {
    throw conflictError("Cannot replay a dead letter for a disabled endpoint.");
  }

  const updated = await prisma.$transaction(async (tx) => {
    const claimed = await tx.deadLetter.updateMany({
      where: { id: row.id, status: DeadLetterStatus.OPEN },
      data: {
        status: DeadLetterStatus.REPLAYED,
        replayedAt: now,
        replayedByUserId: userId,
      },
    });
    if (claimed.count === 0) {
      throw conflictError("Dead letter has already been replayed.");
    }

    const delivery = await tx.delivery.update({
      where: { id: row.deliveryId },
      data: {
        status: DeliveryStatus.PENDING,
        runNumber: { increment: 1 },
        replayCount: { increment: 1 },
        attemptCount: 0,
        nextAttemptAt: now,
        enqueuedAt: null,
        lastError: null,
        completedAt: null,
      },
      select: { id: true, runNumber: true, replayCount: true },
    });

    return delivery;
  });

  return {
    deadLetterId: row.id,
    deliveryId: updated.id,
    newRunNumber: updated.runNumber,
    replayCount: updated.replayCount,
  };
}

export interface ReplayAllResult {
  replayedCount: number;
  skippedPausedCount: number;
}

/**
 * Replays all OPEN dead letters belonging to ACTIVE endpoints for this tenant.
 * Disabled/auto-disabled endpoints are skipped (never cancelled).
 */
export async function replayAllDeadLetters(
  prisma: PrismaClient,
  userId: string,
  now: Date = new Date(),
): Promise<ReplayAllResult> {
  await assertUserCanMutate(prisma, userId);

  const openRows = await prisma.deadLetter.findMany({
    where: {
      status: DeadLetterStatus.OPEN,
      delivery: { event: { userId } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: {
      delivery: {
        include: {
          endpoint: { select: { status: true } },
        },
      },
    },
  });

  const eligible = openRows.filter(
    (row) => row.delivery.endpoint.status === EndpointStatus.ACTIVE,
  );
  const skippedPausedCount = openRows.length - eligible.length;

  if (eligible.length === 0) {
    return { replayedCount: 0, skippedPausedCount };
  }

  let replayedCount = 0;
  await prisma.$transaction(async (tx) => {
    for (const row of eligible) {
      const claimed = await tx.deadLetter.updateMany({
        where: { id: row.id, status: DeadLetterStatus.OPEN },
        data: {
          status: DeadLetterStatus.REPLAYED,
          replayedAt: now,
          replayedByUserId: userId,
        },
      });
      if (claimed.count === 0) continue;

      await tx.delivery.update({
        where: { id: row.deliveryId },
        data: {
          status: DeliveryStatus.PENDING,
          runNumber: { increment: 1 },
          replayCount: { increment: 1 },
          attemptCount: 0,
          nextAttemptAt: now,
          enqueuedAt: null,
          lastError: null,
          completedAt: null,
        },
      });
      replayedCount += 1;
    }
  });

  return { replayedCount, skippedPausedCount };
}
