import { z } from "zod";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { notFoundError, parseInput, validationError } from "@/lib/errors";
import { createQueryLimiter } from "@/lib/query-limiter";

export interface TenantMetricsDto {
  queueDepth: number;
  pausedCount: number;
  succeededCount: number;
  deadLetterCount: number;
  openDeadLetterCount: number;
  /** Ratio in [0, 1] over SUCCEEDED / (SUCCEEDED + DEAD_LETTER), or null if none. */
  successRate: number | null;
  p95LatencyMs: number | null;
}

const DETAIL_ATTEMPTS_PAGE_SIZE = 50;

export const listDeliveriesQuerySchema = z.object({
  status: z.nativeEnum(DeliveryStatus).optional(),
  endpointId: z.string().min(1).optional(),
  eventType: z.string().trim().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(500).optional(),
});

export type ListDeliveriesQuery = z.infer<typeof listDeliveriesQuerySchema>;

export const listAttemptsQuerySchema = z.object({
  status: z.nativeEnum(AttemptStatus).optional(),
  runNumber: z.coerce.number().int().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(200).optional(),
});

export type ListAttemptsQuery = z.infer<typeof listAttemptsQuerySchema>;

interface DeliveryCursor {
  createdAt: Date;
  id: string;
}

interface AttemptCursor {
  runNumber: number;
  attemptNumber: number;
}

function encodeCursor(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}

function decodeCursor(cursor: string, field: string): string {
  try {
    return Buffer.from(cursor, "base64url").toString("utf8");
  } catch {
    throw validationError(`Invalid ${field} cursor.`);
  }
}

function encodeDeliveryCursor(row: { createdAt: Date; id: string }): string {
  return encodeCursor(`${row.createdAt.toISOString()}|${row.id}`);
}

function decodeDeliveryCursor(cursor: string | undefined): DeliveryCursor | null {
  if (!cursor) return null;
  const decoded = decodeCursor(cursor, "delivery");
  const separator = decoded.indexOf("|");
  if (separator <= 0 || separator === decoded.length - 1) {
    throw validationError("Invalid delivery cursor.");
  }
  const createdAt = new Date(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(createdAt.getTime())) {
    throw validationError("Invalid delivery cursor.");
  }
  return { createdAt, id };
}

function encodeAttemptCursor(row: { runNumber: number; attemptNumber: number }): string {
  return encodeCursor(`${row.runNumber}|${row.attemptNumber}`);
}

function decodeAttemptCursor(cursor: string | undefined): AttemptCursor | null {
  if (!cursor) return null;
  const decoded = decodeCursor(cursor, "attempt");
  const match = /^(\d+)\|(\d+)$/.exec(decoded);
  if (!match) {
    throw validationError("Invalid attempt cursor.");
  }
  const runNumber = Number(match[1]);
  const attemptNumber = Number(match[2]);
  if (!Number.isSafeInteger(runNumber) || !Number.isSafeInteger(attemptNumber) || runNumber < 1 || attemptNumber < 1) {
    throw validationError("Invalid attempt cursor.");
  }
  return { runNumber, attemptNumber };
}

export interface DeliveryListItemDto {
  id: string;
  eventId: string;
  eventType: string;
  endpointId: string;
  endpointName: string;
  endpointStatus: EndpointStatus;
  status: DeliveryStatus;
  isPaused: boolean;
  runNumber: number;
  replayCount: number;
  attemptCount: number;
  nextAttemptAt: string;
  lastError: string | null;
  completedAt: string | null;
  createdAt: string;
  latestAttempt: {
    attemptNumber: number;
    status: string;
    responseStatus: number | null;
    latencyMs: number | null;
    failureReason: string | null;
    startedAt: string;
  } | null;
}

export interface DeliveryPageDto {
  deliveries: DeliveryListItemDto[];
  nextCursor: string | null;
}

export interface DeliveryAttemptDto {
  id: string;
  deliveryId: string;
  runNumber: number;
  attemptNumber: number;
  status: AttemptStatus;
  responseStatus: number | null;
  latencyMs: number | null;
  failureReason: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export interface DeliveryAttemptPageDto {
  attempts: DeliveryAttemptDto[];
  nextCursor: string | null;
}

export interface DeliveryDetailDto extends DeliveryListItemDto {
  endpointUrl: string;
  idempotencyKey: string;
  payloadSize: number;
  attempts: Array<{
    id: string;
    deliveryId: string;
    runNumber: number;
    attemptNumber: number;
    status: AttemptStatus;
    responseStatus: number | null;
    latencyMs: number | null;
    failureReason: string | null;
    startedAt: string;
    finishedAt: string | null;
  }>;
  attemptsNextCursor: string | null;
  deadLetters: Array<{
    id: string;
    runNumber: number;
    status: DeadLetterStatus;
    reason: string | null;
    lastResponseStatus: number | null;
    lastError: string | null;
    createdAt: string;
    replayedAt: string | null;
  }>;
}

export async function getTenantMetrics(
  prisma: PrismaClient,
  userId: string,
): Promise<TenantMetricsDto> {
  const run = createQueryLimiter();
  const [
    queueDepth,
    pausedCount,
    succeededCount,
    deadLetterCount,
    openDeadLetterCount,
    p95Rows,
  ] = await Promise.all([
    run(() =>
      prisma.delivery.count({
        where: {
          event: { userId },
          status: DeliveryStatus.PENDING,
          endpoint: { status: EndpointStatus.ACTIVE },
        },
      }),
    ),
    run(() =>
      prisma.delivery.count({
        where: {
          event: { userId },
          status: DeliveryStatus.PENDING,
          endpoint: { status: { in: [EndpointStatus.DISABLED, EndpointStatus.AUTO_DISABLED] } },
        },
      }),
    ),
    run(() =>
      prisma.delivery.count({
        where: {
          event: { userId },
          status: DeliveryStatus.SUCCEEDED,
        },
      }),
    ),
    run(() =>
      prisma.delivery.count({
        where: {
          event: { userId },
          status: DeliveryStatus.DEAD_LETTER,
        },
      }),
    ),
    run(() =>
      prisma.deadLetter.count({
        where: {
          status: DeadLetterStatus.OPEN,
          delivery: { event: { userId } },
        },
      }),
    ),
    run(() =>
      prisma.$queryRaw<Array<{ p95: number | null }>>`
        SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY da."latencyMs") AS p95
        FROM "DeliveryAttempt" da
        JOIN "Delivery" d ON d."id" = da."deliveryId"
        JOIN "Event" e ON e."id" = d."eventId"
        WHERE e."userId" = ${userId} AND da."latencyMs" IS NOT NULL
      `,
    ),
  ]);

  const completedTotal = succeededCount + deadLetterCount;
  const successRate = completedTotal > 0 ? succeededCount / completedTotal : null;
  const rawP95 = p95Rows[0]?.p95 ?? null;
  const p95LatencyMs = rawP95 !== null && Number.isFinite(Number(rawP95))
    ? Math.round(Number(rawP95))
    : null;

  return {
    queueDepth,
    pausedCount,
    succeededCount,
    deadLetterCount,
    openDeadLetterCount,
    successRate,
    p95LatencyMs,
  };
}

export async function listTenantDeliveriesPage(
  prisma: PrismaClient,
  userId: string,
  rawQuery: Record<string, unknown> = {},
): Promise<DeliveryPageDto> {
  const query = parseInput(listDeliveriesQuerySchema, rawQuery);
  const cursor = decodeDeliveryCursor(query.cursor);

  const where: Prisma.DeliveryWhereInput = {
    event: {
      userId,
      ...(query.eventType
        ? { type: { contains: query.eventType, mode: "insensitive" } }
        : {}),
    },
    ...(query.status ? { status: query.status } : {}),
    ...(query.endpointId ? { endpointId: query.endpointId } : {}),
    ...(cursor
      ? {
          OR: [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, id: { lt: cursor.id } },
          ],
        }
      : {}),
  };

  const rows = await prisma.delivery.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
    include: {
      event: { select: { id: true, type: true } },
      endpoint: { select: { id: true, name: true, status: true } },
      attempts: {
        orderBy: [{ runNumber: "desc" }, { attemptNumber: "desc" }],
        take: 1,
        select: {
          attemptNumber: true,
          status: true,
          responseStatus: true,
          latencyMs: true,
          failureReason: true,
          startedAt: true,
        },
      },
    },
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  const deliveries = pageRows.map((row) => {
    const latest = row.attempts[0] ?? null;
    return {
      id: row.id,
      eventId: row.event.id,
      eventType: row.event.type,
      endpointId: row.endpoint.id,
      endpointName: row.endpoint.name,
      endpointStatus: row.endpoint.status,
      status: row.status,
      isPaused:
        row.status === DeliveryStatus.PENDING &&
        row.endpoint.status !== EndpointStatus.ACTIVE,
      runNumber: row.runNumber,
      replayCount: row.replayCount,
      attemptCount: row.attemptCount,
      nextAttemptAt: row.nextAttemptAt.toISOString(),
      lastError: row.lastError,
      completedAt: row.completedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      latestAttempt: latest
        ? {
            attemptNumber: latest.attemptNumber,
            status: latest.status,
            responseStatus: latest.responseStatus,
            latencyMs: latest.latencyMs,
            failureReason: latest.failureReason,
            startedAt: latest.startedAt.toISOString(),
          }
        : null,
    };
  });

  return {
    deliveries,
    nextCursor: hasMore && lastRow ? encodeDeliveryCursor(lastRow) : null,
  };
}

export async function listTenantDeliveries(
  prisma: PrismaClient,
  userId: string,
  rawQuery: Record<string, unknown> = {},
): Promise<DeliveryListItemDto[]> {
  const page = await listTenantDeliveriesPage(prisma, userId, rawQuery);
  return page.deliveries;
}

export async function listDeliveryAttemptsPage(
  prisma: PrismaClient,
  userId: string,
  deliveryId: string,
  rawQuery: Record<string, unknown> = {},
): Promise<DeliveryAttemptPageDto> {
  const query = parseInput(listAttemptsQuerySchema, rawQuery);
  const cursor = decodeAttemptCursor(query.cursor);

  const delivery = await prisma.delivery.findFirst({
    where: { id: deliveryId, event: { userId } },
    select: { id: true },
  });
  if (!delivery) {
    throw notFoundError();
  }

  const rows = await prisma.deliveryAttempt.findMany({
    where: {
      deliveryId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.runNumber ? { runNumber: query.runNumber } : {}),
      ...(cursor
        ? {
            OR: [
              { runNumber: { lt: cursor.runNumber } },
              {
                runNumber: cursor.runNumber,
                attemptNumber: { lt: cursor.attemptNumber },
              },
            ],
          }
        : {}),
    },
    orderBy: [{ runNumber: "desc" }, { attemptNumber: "desc" }],
    take: query.limit + 1,
  });

  const hasMore = rows.length > query.limit;
  const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
  const lastRow = pageRows[pageRows.length - 1];

  return {
    attempts: pageRows.map((a) => ({
      id: a.id,
      deliveryId: a.deliveryId,
      runNumber: a.runNumber,
      attemptNumber: a.attemptNumber,
      status: a.status,
      responseStatus: a.responseStatus,
      latencyMs: a.latencyMs,
      failureReason: a.failureReason,
      startedAt: a.startedAt.toISOString(),
      finishedAt: a.finishedAt?.toISOString() ?? null,
    })),
    nextCursor: hasMore && lastRow ? encodeAttemptCursor(lastRow) : null,
  };
}

const deliveryDetailInclude = {
  event: {
    select: { id: true, type: true, idempotencyKey: true, payloadSize: true },
  },
  endpoint: { select: { id: true, name: true, url: true, status: true } },
  attempts: {
    orderBy: [{ runNumber: "desc" }, { attemptNumber: "desc" }],
    take: DETAIL_ATTEMPTS_PAGE_SIZE + 1,
  },
  deadLetters: {
    orderBy: { createdAt: "desc" },
  },
} satisfies Prisma.DeliveryInclude;

type DeliveryDetailRow = Prisma.DeliveryGetPayload<{
  include: typeof deliveryDetailInclude;
}>;

function toDeliveryDetailDto(row: DeliveryDetailRow): DeliveryDetailDto {
  const hasMoreAttempts = row.attempts.length > DETAIL_ATTEMPTS_PAGE_SIZE;
  const attemptRows = hasMoreAttempts
    ? row.attempts.slice(0, DETAIL_ATTEMPTS_PAGE_SIZE)
    : row.attempts;
  const lastAttemptRow = attemptRows[attemptRows.length - 1];
  const latest = attemptRows[0] ?? null;

  return {
    id: row.id,
    eventId: row.event.id,
    eventType: row.event.type,
    endpointId: row.endpoint.id,
    endpointName: row.endpoint.name,
    endpointUrl: row.endpoint.url,
    endpointStatus: row.endpoint.status,
    idempotencyKey: row.event.idempotencyKey,
    payloadSize: row.event.payloadSize,
    status: row.status,
    isPaused:
      row.status === DeliveryStatus.PENDING &&
      row.endpoint.status !== EndpointStatus.ACTIVE,
    runNumber: row.runNumber,
    replayCount: row.replayCount,
    attemptCount: row.attemptCount,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    lastError: row.lastError,
    completedAt: row.completedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    latestAttempt: latest
      ? {
          attemptNumber: latest.attemptNumber,
          status: latest.status,
          responseStatus: latest.responseStatus,
          latencyMs: latest.latencyMs,
          failureReason: latest.failureReason,
          startedAt: latest.startedAt.toISOString(),
        }
      : null,
    attempts: attemptRows.map((a) => ({
      id: a.id,
      deliveryId: a.deliveryId,
      runNumber: a.runNumber,
      attemptNumber: a.attemptNumber,
      status: a.status,
      responseStatus: a.responseStatus,
      latencyMs: a.latencyMs,
      failureReason: a.failureReason,
      startedAt: a.startedAt.toISOString(),
      finishedAt: a.finishedAt?.toISOString() ?? null,
    })),
    attemptsNextCursor:
      hasMoreAttempts && lastAttemptRow ? encodeAttemptCursor(lastAttemptRow) : null,
    deadLetters: row.deadLetters.map((dl) => ({
      id: dl.id,
      runNumber: dl.runNumber,
      status: dl.status,
      reason: dl.reason,
      lastResponseStatus: dl.lastResponseStatus,
      lastError: dl.lastError,
      createdAt: dl.createdAt.toISOString(),
      replayedAt: dl.replayedAt?.toISOString() ?? null,
    })),
  };
}

export async function getTenantDeliveryDetail(
  prisma: PrismaClient,
  userId: string,
  deliveryId: string,
): Promise<DeliveryDetailDto> {
  const row = await prisma.delivery.findFirst({
    where: {
      id: deliveryId,
      event: { userId },
    },
    include: deliveryDetailInclude,
  });

  if (!row) {
    throw notFoundError();
  }

  return toDeliveryDetailDto(row);
}

/**
 * Loads detail panels for a page of deliveries in one tenant-scoped query.
 * The read-only /demo page cannot fetch details on demand through the
 * session-protected API, so batching avoids an N+1 burst against the pool.
 */
export async function getTenantDeliveryDetails(
  prisma: PrismaClient,
  userId: string,
  deliveryIds: string[],
): Promise<Record<string, DeliveryDetailDto>> {
  const uniqueIds = Array.from(new Set(deliveryIds));
  if (uniqueIds.length === 0) return {};

  const rows = await prisma.delivery.findMany({
    where: {
      id: { in: uniqueIds },
      event: { userId },
    },
    include: deliveryDetailInclude,
  });

  return Object.fromEntries(rows.map((row) => [row.id, toDeliveryDetailDto(row)]));
}
