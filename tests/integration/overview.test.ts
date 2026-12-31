import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { DEMO_USER_ID, seedDemoData } from "@/lib/demo-seed";
import {
  getAttemptVolumeSeries,
  getEndpointHealth,
  getNavigationCounts,
  getOutcomeSeries,
  getOverviewData,
  getOverviewSummary,
  getTimeWindowAnchor,
} from "@/lib/observability/overview";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

describe("overview aggregation (integration)", () => {
  const { databaseUrl } = getIntegrationEnv();
  let prisma: PrismaClient;
  const createdUserIds: string[] = [];

  const now0 = new Date("2024-06-15T12:00:00.000Z");
  const start0 = new Date(now0.getTime() - 24 * 60 * 60 * 1000);
  let tenantA: { userId: string; activeEndpointId: string; disabledEndpointId: string };
  let tenantB: { userId: string; endpointId: string };
  let tenantBNewest: Date;

  async function createTenant(label: string) {
    const userId = `test-overview-${label}-${randomUUID()}`;
    createdUserIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        name: `Overview ${label}`,
        email: `${userId}@example.test`,
        emailVerified: true,
      },
    });
    return userId;
  }

  async function createEndpoint(userId: string, name: string, status: EndpointStatus) {
    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name,
        url: `https://${name.toLowerCase().replace(/\s+/g, "-")}.example.test/hook`,
        status,
      },
      select: { id: true },
    });
    return endpoint.id;
  }

  async function createDelivery(input: {
    userId: string;
    endpointId: string;
    status: DeliveryStatus;
    createdAt: Date;
    attemptStartedAt?: Date;
    latencyMs?: number;
    responseStatus?: number | null;
  }) {
    const event = await prisma.event.create({
      data: {
        userId: input.userId,
        type: "overview.test",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: "a".repeat(64),
        payload: Uint8Array.from(Buffer.from("{}", "utf8")),
        payloadSize: 2,
        createdAt: input.createdAt,
      },
      select: { id: true },
    });
    const delivery = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId: input.endpointId,
        status: input.status,
        attemptCount: input.attemptStartedAt ? 1 : 0,
        createdAt: input.createdAt,
        completedAt:
          input.status === DeliveryStatus.SUCCEEDED || input.status === DeliveryStatus.DEAD_LETTER
            ? input.attemptStartedAt ?? input.createdAt
            : null,
      },
      select: { id: true },
    });
    if (input.attemptStartedAt) {
      await prisma.deliveryAttempt.create({
        data: {
          deliveryId: delivery.id,
          runNumber: 1,
          attemptNumber: 1,
          status:
            input.status === DeliveryStatus.SUCCEEDED
              ? AttemptStatus.SUCCEEDED
              : AttemptStatus.FAILED,
          startedAt: input.attemptStartedAt,
          finishedAt: new Date(
            input.attemptStartedAt.getTime() + (input.latencyMs ?? 100),
          ),
          latencyMs: input.latencyMs ?? 100,
          responseStatus:
            input.responseStatus !== undefined
              ? input.responseStatus
              : input.status === DeliveryStatus.SUCCEEDED
                ? 200
                : 500,
        },
      });
    }
    return delivery.id;
  }

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });

    const userIdA = await createTenant("a");
    tenantA = {
      userId: userIdA,
      activeEndpointId: await createEndpoint(userIdA, "Orders", EndpointStatus.ACTIVE),
      disabledEndpointId: await createEndpoint(userIdA, "Legacy", EndpointStatus.DISABLED),
    };

    // The newest delivery sits 1 ms before the effective window end. The demo
    // page anchors at this createdAt and adds 1 ms so the half-open window
    // includes the newest demo record.
    const dStart = await createDelivery({
      userId: userIdA,
      endpointId: tenantA.activeEndpointId,
      status: DeliveryStatus.SUCCEEDED,
      createdAt: start0,
      attemptStartedAt: start0,
      latencyMs: 200,
    });
    await createDelivery({
      userId: userIdA,
      endpointId: tenantA.activeEndpointId,
      status: DeliveryStatus.SUCCEEDED,
      createdAt: new Date(start0.getTime() - 1),
      attemptStartedAt: new Date(start0.getTime() - 1),
      latencyMs: 100,
    });
    await createDelivery({
      userId: userIdA,
      endpointId: tenantA.activeEndpointId,
      status: DeliveryStatus.SUCCEEDED,
      createdAt: new Date(now0.getTime() - 1),
      attemptStartedAt: new Date(now0.getTime() - 1),
      latencyMs: 999,
    });
    const dFail = await createDelivery({
      userId: userIdA,
      endpointId: tenantA.disabledEndpointId,
      status: DeliveryStatus.DEAD_LETTER,
      createdAt: new Date(now0.getTime() - 2 * 60 * 60 * 1000),
      attemptStartedAt: new Date(now0.getTime() - 2 * 60 * 60 * 1000),
      latencyMs: 400,
    });
    await createDelivery({
      userId: userIdA,
      endpointId: tenantA.activeEndpointId,
      status: DeliveryStatus.SUCCEEDED,
      createdAt: new Date(now0.getTime() - 60 * 60 * 1000),
      attemptStartedAt: new Date(now0.getTime() - 60 * 60 * 1000),
      latencyMs: 600,
    });
    await createDelivery({
      userId: userIdA,
      endpointId: tenantA.activeEndpointId,
      status: DeliveryStatus.PENDING,
      createdAt: new Date(now0.getTime() - 3 * 60 * 60 * 1000),
      attemptStartedAt: new Date(now0.getTime() - 3 * 60 * 60 * 1000),
      latencyMs: 300,
    });
    const dPrevFail = await createDelivery({
      userId: userIdA,
      endpointId: tenantA.activeEndpointId,
      status: DeliveryStatus.DEAD_LETTER,
      createdAt: new Date(now0.getTime() - 30 * 60 * 60 * 1000),
      attemptStartedAt: new Date(now0.getTime() - 30 * 60 * 60 * 1000),
      latencyMs: 500,
    });

    await prisma.deadLetter.create({
      data: {
        deliveryId: dFail,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS",
        lastResponseStatus: 500,
      },
    });
    await prisma.deadLetter.create({
      data: {
        deliveryId: dPrevFail,
        runNumber: 1,
        status: DeadLetterStatus.REPLAYED,
        reason: "MAX_ATTEMPTS",
        replayedAt: new Date(now0.getTime() - 20 * 60 * 60 * 1000),
        replayedByUserId: null,
      },
    });

    expect(dStart).toBeTruthy();

    // Another tenant with a newer record must not influence tenant A's anchor
    // or any tenant A aggregate.
    const userIdB = await createTenant("b");
    tenantB = {
      userId: userIdB,
      endpointId: await createEndpoint(userIdB, "Newer", EndpointStatus.ACTIVE),
    };
    tenantBNewest = new Date("2026-12-30T00:00:00.000Z");
    await createDelivery({
      userId: userIdB,
      endpointId: tenantB.endpointId,
      status: DeliveryStatus.SUCCEEDED,
      createdAt: tenantBNewest,
      attemptStartedAt: tenantBNewest,
      latencyMs: 50,
    });

    await seedDemoData(prisma);
  }, 30_000);

  afterAll(async () => {
    for (const userId of createdUserIds) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
  });

  it("anchors to the newest tenant delivery and keeps old data visible", async () => {
    const anchorA = await getTimeWindowAnchor(prisma, tenantA.userId);
    expect(anchorA?.toISOString()).toBe(new Date(now0.getTime() - 1).toISOString());
    expect((anchorA?.getTime() ?? 0) < Date.now() - 365 * 24 * 60 * 60 * 1000).toBe(true);

    const anchorB = await getTimeWindowAnchor(prisma, tenantB.userId);
    expect(anchorB?.toISOString()).toBe(tenantBNewest.toISOString());

    // The same old tenant would show an empty current window against the wall clock.
    const unanchored = await getOverviewSummary(prisma, tenantA.userId, {
      now: new Date(now0.getTime() + 48 * 60 * 60 * 1000),
    });
    expect(unanchored.totalDeliveries).toBe(0);

    const effectiveEnd = new Date((anchorA?.getTime() ?? now0.getTime()) + 1);
    const summary = await getOverviewSummary(prisma, tenantA.userId, {
      now: effectiveEnd,
    });
    expect(summary.windowEnd).toBe(effectiveEnd.toISOString());
    expect(summary.totalDeliveries).toBe(5);
    expect(summary.succeededDeliveries).toBe(3);
    expect(summary.failedDeliveries).toBe(1);
    expect(summary.successRate).toBeCloseTo(0.75, 5);
    expect(summary.p95LatencyMs).toBe(919);
    expect(summary.totalEndpoints).toBe(2);
    expect(summary.activeEndpoints).toBe(1);
    expect(summary.disabledEndpoints).toBe(1);
    expect(summary.deltas.totalPercent).toBe(150);
    expect(summary.deltas.succeededPercent).toBe(200);
    expect(summary.deltas.failedPercent).toBe(0);
    expect(summary.deltas.successRatePoints).toBe(25);
    expect(summary.deltas.p95LatencyMs).toBe(439);
  });

  it("uses Delivery.createdAt for every delivery window and summary/outcome/health agree", async () => {
    const effectiveEnd = now0;
    const [summary, outcomes, health] = await Promise.all([
      getOverviewSummary(prisma, tenantA.userId, { now: effectiveEnd }),
      getOutcomeSeries(prisma, tenantA.userId, { now: effectiveEnd }),
      getEndpointHealth(prisma, tenantA.userId, { now: effectiveEnd }),
    ]);

    expect(outcomes.totalSucceeded).toBe(summary.succeededDeliveries);
    expect(outcomes.totalFailed).toBe(summary.failedDeliveries);
    expect(outcomes.successRate).toBeCloseTo(summary.successRate ?? 0, 5);
    expect(outcomes.points).toHaveLength(6);
    expect(outcomes.points[0]).toMatchObject({ succeeded: 1, failed: 0 });
    expect(outcomes.points[5]).toMatchObject({ succeeded: 2, failed: 1 });

    expect(health).toHaveLength(2);
    const orders = health.find((endpoint) => endpoint.name === "Orders");
    const legacy = health.find((endpoint) => endpoint.name === "Legacy");
    expect(orders).toMatchObject({ succeeded: 3, failed: 0 });
    expect(orders?.successRate).toBe(1);
    expect(legacy).toMatchObject({ succeeded: 0, failed: 1 });
    expect(legacy?.successRate).toBe(0);
    expect(health.reduce((sum, endpoint) => sum + endpoint.succeeded, 0)).toBe(
      summary.succeededDeliveries,
    );
    expect(health.reduce((sum, endpoint) => sum + endpoint.failed, 0)).toBe(
      summary.failedDeliveries,
    );
  });

  it("buckets attempt volume with startedAt over 24h, 7d, and 30d ranges", async () => {
    const effectiveEnd = now0;
    const [series24h, series7d, series30d] = await Promise.all([
      getAttemptVolumeSeries(prisma, tenantA.userId, "24h", { now: effectiveEnd }),
      getAttemptVolumeSeries(prisma, tenantA.userId, "7d", { now: effectiveEnd }),
      getAttemptVolumeSeries(prisma, tenantA.userId, "30d", { now: effectiveEnd }),
    ]);

    expect(series24h.points).toHaveLength(24);
    expect(series24h.totalAttempts).toBe(5);
    expect(series24h.points[0]?.count).toBe(1);
    expect(series24h.points[23]?.count).toBe(2);
    expect(series7d.points).toHaveLength(7);
    expect(series7d.totalAttempts).toBe(7);
    expect(series30d.points).toHaveLength(30);
    expect(series30d.totalAttempts).toBe(7);
    expect(series24h.totalAttempts).toBe(
      series24h.points.reduce((sum, point) => sum + point.count, 0),
    );
  });

  it("scopes navigation counts to the tenant and only counts open dead letters", async () => {
    await expect(getNavigationCounts(prisma, tenantA.userId)).resolves.toEqual({
      endpoints: 2,
      deadLettersOpen: 1,
    });
    await expect(getNavigationCounts(prisma, tenantB.userId)).resolves.toEqual({
      endpoints: 1,
      deadLettersOpen: 0,
    });
  });

  it("keeps the seeded demo overview populated when anchored to its newest delivery", async () => {
    const anchor = await getTimeWindowAnchor(prisma, DEMO_USER_ID);
    expect(anchor).not.toBeNull();
    const data = await getOverviewData(
      prisma,
      DEMO_USER_ID,
      new Date((anchor as Date).getTime() + 1),
    );
    expect(data.summary.totalDeliveries).toBe(18);
    expect(data.summary.succeededDeliveries).toBe(5);
    expect(data.summary.failedDeliveries).toBe(5);
    expect(data.outcomes.totalSucceeded).toBe(5);
    expect(data.outcomes.totalFailed).toBe(5);
    expect(data.volume["24h"].totalAttempts).toBeGreaterThan(0);
    expect(data.endpointHealth.length).toBeGreaterThan(0);
  });
});
