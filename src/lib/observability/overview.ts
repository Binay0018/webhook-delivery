import {
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { createQueryLimiter, type QueryLimiter } from "@/lib/query-limiter";

/**
 * OVERVIEW WINDOW TIMESTAMP
 *
 * A Delivery belongs to an overview time window by `Delivery.createdAt`, using
 * a half-open interval: windowStart <= createdAt < windowEnd. Every
 * delivery-based overview card and chart uses this same field and interval,
 * including totals, outcomes, endpoint health, and recent-activity context.
 * Attempt-level metrics (delivery volume and p95 latency) use
 * `DeliveryAttempt.startedAt` with the same half-open window.
 *
 * The /demo page anchors to the newest demo delivery's createdAt, then uses
 * anchor + 1 ms as `windowEnd` so that newest delivery is included in the
 * half-open window. This keeps old seed data visible without the wall clock.
 */
export const DELIVERY_WINDOW_FIELD = "Delivery.createdAt" as const;
export const ATTEMPT_WINDOW_FIELD = "DeliveryAttempt.startedAt" as const;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export const OVERVIEW_WINDOW_MS = DAY_MS;
export const OUTCOME_BUCKET_COUNT = 6;
export const OUTCOME_BUCKET_MS = 4 * HOUR_MS;
/** Leaves at least one pool connection free for the rest of the page. */
export const OVERVIEW_QUERY_CONCURRENCY = 2;

function createOverviewQueryLimiter(): QueryLimiter {
  return createQueryLimiter(OVERVIEW_QUERY_CONCURRENCY);
}

export const VOLUME_RANGE_CONFIG = {
  "24h": { durationMs: DAY_MS, bucketMs: HOUR_MS, bucketCount: 24 },
  "7d": { durationMs: 7 * DAY_MS, bucketMs: DAY_MS, bucketCount: 7 },
  "30d": { durationMs: 30 * DAY_MS, bucketMs: DAY_MS, bucketCount: 30 },
} as const;

export type OverviewRange = keyof typeof VOLUME_RANGE_CONFIG;

export interface OverviewDeltasDto {
  /** Percent change vs the previous 24h; null when there is no baseline. */
  totalPercent: number | null;
  succeededPercent: number | null;
  failedPercent: number | null;
  /** Percentage-point change vs the previous 24h; null when either side has no completed deliveries. */
  successRatePoints: number | null;
  /** Milliseconds change vs the previous 24h; null when either side has no latency samples. */
  p95LatencyMs: number | null;
}

export interface OverviewSummaryDto {
  windowStart: string;
  windowEnd: string;
  previousWindowStart: string;
  totalDeliveries: number;
  succeededDeliveries: number;
  failedDeliveries: number;
  /** SUCCEEDED / (SUCCEEDED + DEAD_LETTER) inside the window, or null. */
  successRate: number | null;
  p95LatencyMs: number | null;
  totalEndpoints: number;
  activeEndpoints: number;
  disabledEndpoints: number;
  deltas: OverviewDeltasDto;
}

export interface VolumePointDto {
  start: string;
  end: string;
  count: number;
}

export interface AttemptVolumeSeriesDto {
  range: OverviewRange;
  totalAttempts: number;
  points: VolumePointDto[];
}

export interface OutcomePointDto {
  start: string;
  end: string;
  succeeded: number;
  failed: number;
}

export interface OutcomeSeriesDto {
  totalSucceeded: number;
  totalFailed: number;
  successRate: number | null;
  points: OutcomePointDto[];
}

export interface EndpointHealthDto {
  id: string;
  name: string;
  url: string;
  status: EndpointStatus;
  succeeded: number;
  failed: number;
  /** SUCCEEDED / (SUCCEEDED + DEAD_LETTER) inside the window, or null when no completed deliveries. */
  successRate: number | null;
}

export interface NavigationCountsDto {
  endpoints: number;
  deadLettersOpen: number;
}

export interface OverviewDataDto {
  summary: OverviewSummaryDto;
  volume: Record<OverviewRange, AttemptVolumeSeriesDto>;
  outcomes: OutcomeSeriesDto;
  endpointHealth: EndpointHealthDto[];
}

interface StatusCountRow {
  status: DeliveryStatus;
  _count: { _all: number };
}

interface EndpointStatusCountRow {
  status: EndpointStatus;
  _count: { _all: number };
}

interface EndpointStatusGroupRow {
  endpointId: string;
  status: DeliveryStatus;
  _count: { _all: number };
}

function roundMetric(value: number): number {
  return Math.round(value * 100) / 100;
}

function relativePercentChange(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return roundMetric(((current - previous) / previous) * 100);
}

function toRate(succeeded: number, failed: number): number | null {
  const completed = succeeded + failed;
  return completed > 0 ? succeeded / completed : null;
}

function toP95(rows: Array<{ p95: number | string | null }>): number | null {
  const raw = rows[0]?.p95 ?? null;
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.round(value) : null;
}

function buildBucketTimes(
  end: Date,
  durationMs: number,
  bucketMs: number,
  bucketCount: number,
): Array<{ start: Date; end: Date }> {
  const windowStart = end.getTime() - durationMs;
  return Array.from({ length: bucketCount }, (_, index) => {
    const bucketStart = windowStart + index * bucketMs;
    return {
      start: new Date(bucketStart),
      end: new Date(bucketStart + bucketMs),
    };
  });
}

async function getDeliveryStatusCounts(
  prisma: PrismaClient,
  userId: string,
  start: Date,
  end: Date,
  run: QueryLimiter,
): Promise<Record<DeliveryStatus, number>> {
  const rows = await run(() =>
    prisma.delivery.groupBy({
      by: ["status"],
      where: {
        event: { userId },
        createdAt: { gte: start, lt: end },
      },
      _count: { _all: true },
    }),
  );

  const counts: Record<DeliveryStatus, number> = {
    [DeliveryStatus.PENDING]: 0,
    [DeliveryStatus.SUCCEEDED]: 0,
    [DeliveryStatus.DEAD_LETTER]: 0,
  };
  for (const row of rows as StatusCountRow[]) {
    counts[row.status] = row._count._all;
  }
  return counts;
}

async function getP95Latency(
  prisma: PrismaClient,
  userId: string,
  start: Date,
  end: Date,
  run: QueryLimiter,
): Promise<number | null> {
  const rows = await run(() =>
    prisma.$queryRaw<Array<{ p95: number | string | null }>>`
      SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY da."latencyMs") AS p95
      FROM "DeliveryAttempt" da
      JOIN "Delivery" d ON d."id" = da."deliveryId"
      JOIN "Event" e ON e."id" = d."eventId"
      WHERE e."userId" = ${userId}
        AND da."latencyMs" IS NOT NULL
        AND da."startedAt" >= ${start.toISOString()}::timestamp
        AND da."startedAt" < ${end.toISOString()}::timestamp
    `,
  );
  return toP95(rows);
}

async function getOverviewSummaryWithLimiter(
  prisma: PrismaClient,
  userId: string,
  options: { now?: Date },
  run: QueryLimiter,
): Promise<OverviewSummaryDto> {
  const end = options.now ?? new Date();
  const start = new Date(end.getTime() - OVERVIEW_WINDOW_MS);
  const previousStart = new Date(end.getTime() - 2 * OVERVIEW_WINDOW_MS);

  const [currentCounts, previousCounts, currentP95, previousP95, endpointGroups] =
    await Promise.all([
      getDeliveryStatusCounts(prisma, userId, start, end, run),
      getDeliveryStatusCounts(prisma, userId, previousStart, start, run),
      getP95Latency(prisma, userId, start, end, run),
      getP95Latency(prisma, userId, previousStart, start, run),
      run(() =>
        prisma.endpoint.groupBy({
          by: ["status"],
          where: { userId },
          _count: { _all: true },
        }),
      ),
    ]);

  const totalDeliveries =
    currentCounts[DeliveryStatus.PENDING] +
    currentCounts[DeliveryStatus.SUCCEEDED] +
    currentCounts[DeliveryStatus.DEAD_LETTER];
  const totalPrevious =
    previousCounts[DeliveryStatus.PENDING] +
    previousCounts[DeliveryStatus.SUCCEEDED] +
    previousCounts[DeliveryStatus.DEAD_LETTER];
  const succeededDeliveries = currentCounts[DeliveryStatus.SUCCEEDED];
  const succeededPrevious = previousCounts[DeliveryStatus.SUCCEEDED];
  const failedDeliveries = currentCounts[DeliveryStatus.DEAD_LETTER];
  const failedPrevious = previousCounts[DeliveryStatus.DEAD_LETTER];

  const successRate = toRate(succeededDeliveries, failedDeliveries);
  const previousSuccessRate = toRate(succeededPrevious, failedPrevious);

  let totalEndpoints = 0;
  let activeEndpoints = 0;
  let disabledEndpoints = 0;
  for (const row of endpointGroups as EndpointStatusCountRow[]) {
    totalEndpoints += row._count._all;
    if (row.status === EndpointStatus.ACTIVE) {
      activeEndpoints += row._count._all;
    } else {
      disabledEndpoints += row._count._all;
    }
  }

  const successRatePoints =
    successRate !== null && previousSuccessRate !== null
      ? roundMetric((successRate - previousSuccessRate) * 100)
      : null;

  return {
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    previousWindowStart: previousStart.toISOString(),
    totalDeliveries,
    succeededDeliveries,
    failedDeliveries,
    successRate,
    p95LatencyMs: currentP95,
    totalEndpoints,
    activeEndpoints,
    disabledEndpoints,
    deltas: {
      totalPercent: relativePercentChange(totalDeliveries, totalPrevious),
      succeededPercent: relativePercentChange(succeededDeliveries, succeededPrevious),
      failedPercent: relativePercentChange(failedDeliveries, failedPrevious),
      successRatePoints,
      p95LatencyMs:
        currentP95 !== null && previousP95 !== null ? currentP95 - previousP95 : null,
    },
  };
}

export async function getOverviewSummary(
  prisma: PrismaClient,
  userId: string,
  options: { now?: Date } = {},
): Promise<OverviewSummaryDto> {
  return getOverviewSummaryWithLimiter(
    prisma,
    userId,
    options,
    createOverviewQueryLimiter(),
  );
}

async function getAttemptVolumeSeriesWithLimiter(
  prisma: PrismaClient,
  userId: string,
  range: OverviewRange,
  options: { now?: Date },
  run: QueryLimiter,
): Promise<AttemptVolumeSeriesDto> {
  const config = VOLUME_RANGE_CONFIG[range];
  const end = options.now ?? new Date();
  const start = new Date(end.getTime() - config.durationMs);
  const bucketSeconds = config.bucketMs / 1000;

  const rows = await run(() =>
    prisma.$queryRaw<Array<{ bucket: number; count: number }>>`
      SELECT
        FLOOR(
          EXTRACT(EPOCH FROM (da."startedAt" - ${start.toISOString()}::timestamp))
          / ${bucketSeconds}::double precision
        )::int AS bucket,
        COUNT(*)::int AS count
      FROM "DeliveryAttempt" da
      JOIN "Delivery" d ON d."id" = da."deliveryId"
      JOIN "Event" e ON e."id" = d."eventId"
      WHERE e."userId" = ${userId}
        AND da."startedAt" >= ${start.toISOString()}::timestamp
        AND da."startedAt" < ${end.toISOString()}::timestamp
      GROUP BY 1
    `,
  );

  const counts = new Array<number>(config.bucketCount).fill(0);
  for (const row of rows) {
    const bucket = Number(row.bucket);
    if (Number.isInteger(bucket) && bucket >= 0 && bucket < counts.length) {
      counts[bucket] += Number(row.count);
    }
  }

  const buckets = buildBucketTimes(
    end,
    config.durationMs,
    config.bucketMs,
    config.bucketCount,
  );
  const points = buckets.map((bucket, index) => ({
    start: bucket.start.toISOString(),
    end: bucket.end.toISOString(),
    count: counts[index] ?? 0,
  }));

  return {
    range,
    totalAttempts: points.reduce((sum, point) => sum + point.count, 0),
    points,
  };
}

export async function getAttemptVolumeSeries(
  prisma: PrismaClient,
  userId: string,
  range: OverviewRange,
  options: { now?: Date } = {},
): Promise<AttemptVolumeSeriesDto> {
  return getAttemptVolumeSeriesWithLimiter(
    prisma,
    userId,
    range,
    options,
    createOverviewQueryLimiter(),
  );
}

async function getOutcomeSeriesWithLimiter(
  prisma: PrismaClient,
  userId: string,
  options: { now?: Date },
  run: QueryLimiter,
): Promise<OutcomeSeriesDto> {
  const end = options.now ?? new Date();
  const start = new Date(end.getTime() - OVERVIEW_WINDOW_MS);
  const bucketSeconds = OUTCOME_BUCKET_MS / 1000;

  const rows = await run(() =>
    prisma.$queryRaw<Array<{ bucket: number; succeeded: number; failed: number }>>`
      SELECT
        FLOOR(
          EXTRACT(EPOCH FROM (d."createdAt" - ${start.toISOString()}::timestamp))
          / ${bucketSeconds}::double precision
        )::int AS bucket,
        COUNT(*) FILTER (WHERE d."status" = 'SUCCEEDED')::int AS succeeded,
        COUNT(*) FILTER (WHERE d."status" = 'DEAD_LETTER')::int AS failed
      FROM "Delivery" d
      JOIN "Event" e ON e."id" = d."eventId"
      WHERE e."userId" = ${userId}
        AND d."createdAt" >= ${start.toISOString()}::timestamp
        AND d."createdAt" < ${end.toISOString()}::timestamp
        AND d."status" IN ('SUCCEEDED', 'DEAD_LETTER')
      GROUP BY 1
    `,
  );

  const buckets = buildBucketTimes(
    end,
    OVERVIEW_WINDOW_MS,
    OUTCOME_BUCKET_MS,
    OUTCOME_BUCKET_COUNT,
  );
  const points: OutcomePointDto[] = buckets.map((bucket) => ({
    start: bucket.start.toISOString(),
    end: bucket.end.toISOString(),
    succeeded: 0,
    failed: 0,
  }));

  for (const row of rows) {
    const bucket = Number(row.bucket);
    if (!Number.isInteger(bucket) || bucket < 0 || bucket >= points.length) {
      continue;
    }
    points[bucket].succeeded += Number(row.succeeded);
    points[bucket].failed += Number(row.failed);
  }

  const totalSucceeded = points.reduce((sum, point) => sum + point.succeeded, 0);
  const totalFailed = points.reduce((sum, point) => sum + point.failed, 0);

  return {
    totalSucceeded,
    totalFailed,
    successRate: toRate(totalSucceeded, totalFailed),
    points,
  };
}

export async function getOutcomeSeries(
  prisma: PrismaClient,
  userId: string,
  options: { now?: Date } = {},
): Promise<OutcomeSeriesDto> {
  return getOutcomeSeriesWithLimiter(
    prisma,
    userId,
    options,
    createOverviewQueryLimiter(),
  );
}

async function getEndpointHealthWithLimiter(
  prisma: PrismaClient,
  userId: string,
  options: { now?: Date; limit?: number },
  run: QueryLimiter,
): Promise<EndpointHealthDto[]> {
  const end = options.now ?? new Date();
  const start = new Date(end.getTime() - OVERVIEW_WINDOW_MS);
  const limit = Math.min(Math.max(options.limit ?? 4, 1), 20);

  const endpoints = await run(() =>
    prisma.endpoint.findMany({
      where: { userId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      select: { id: true, name: true, url: true, status: true },
    }),
  );
  if (endpoints.length === 0) return [];

  const endpointIds = endpoints.map((endpoint) => endpoint.id);
  const groups = await run(() =>
    prisma.delivery.groupBy({
      by: ["endpointId", "status"],
      where: {
        event: { userId },
        endpointId: { in: endpointIds },
        createdAt: { gte: start, lt: end },
        status: { in: [DeliveryStatus.SUCCEEDED, DeliveryStatus.DEAD_LETTER] },
      },
      _count: { _all: true },
    }),
  );

  const succeededByEndpoint = new Map<string, number>();
  const failedByEndpoint = new Map<string, number>();
  for (const row of groups as EndpointStatusGroupRow[]) {
    const count = row._count._all;
    if (row.status === DeliveryStatus.SUCCEEDED) {
      succeededByEndpoint.set(row.endpointId, count);
    } else if (row.status === DeliveryStatus.DEAD_LETTER) {
      failedByEndpoint.set(row.endpointId, count);
    }
  }

  return endpoints.map((endpoint) => {
    const succeeded = succeededByEndpoint.get(endpoint.id) ?? 0;
    const failed = failedByEndpoint.get(endpoint.id) ?? 0;
    return {
      ...endpoint,
      succeeded,
      failed,
      successRate: toRate(succeeded, failed),
    };
  });
}

export async function getEndpointHealth(
  prisma: PrismaClient,
  userId: string,
  options: { now?: Date; limit?: number } = {},
): Promise<EndpointHealthDto[]> {
  return getEndpointHealthWithLimiter(
    prisma,
    userId,
    options,
    createOverviewQueryLimiter(),
  );
}

export async function getNavigationCounts(
  prisma: PrismaClient,
  userId: string,
): Promise<NavigationCountsDto> {
  // Keep the layout's two counts sequential so it does not compete with the
  // page content for a small connection pool.
  const endpoints = await prisma.endpoint.count({ where: { userId } });
  const deadLettersOpen = await prisma.deadLetter.count({
    where: {
      status: DeadLetterStatus.OPEN,
      delivery: { event: { userId } },
    },
  });
  return { endpoints, deadLettersOpen };
}

/**
 * Returns the newest Delivery.createdAt for a tenant, or null when the tenant
 * has no deliveries. /demo uses this as its window anchor so old seed data is
 * interpreted relative to itself instead of the wall clock.
 */
export async function getTimeWindowAnchor(
  prisma: PrismaClient,
  userId: string,
): Promise<Date | null> {
  const result = await prisma.delivery.aggregate({
    where: { event: { userId } },
    _max: { createdAt: true },
  });
  return result._max.createdAt ?? null;
}

export async function getOverviewData(
  prisma: PrismaClient,
  userId: string,
  now: Date = new Date(),
): Promise<OverviewDataDto> {
  const run = createOverviewQueryLimiter();
  const [summary, volume24h, volume7d, volume30d, outcomes, endpointHealth] =
    await Promise.all([
      getOverviewSummaryWithLimiter(prisma, userId, { now }, run),
      getAttemptVolumeSeriesWithLimiter(prisma, userId, "24h", { now }, run),
      getAttemptVolumeSeriesWithLimiter(prisma, userId, "7d", { now }, run),
      getAttemptVolumeSeriesWithLimiter(prisma, userId, "30d", { now }, run),
      getOutcomeSeriesWithLimiter(prisma, userId, { now }, run),
      getEndpointHealthWithLimiter(prisma, userId, { now, limit: 4 }, run),
    ]);

  return {
    summary,
    volume: {
      "24h": volume24h,
      "7d": volume7d,
      "30d": volume30d,
    },
    outcomes,
    endpointHealth,
  };
}
