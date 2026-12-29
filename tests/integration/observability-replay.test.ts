import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { randomUUID } from "node:crypto";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import {
  listOpenDeadLetters,
  replayAllDeadLetters,
  replayDeadLetter,
} from "@/lib/dead-letters/service";
import { DEMO_USER_ID, seedDemoData } from "@/lib/demo-seed";
import { updateDemoReceiverMode } from "@/lib/demo/receiver-service";
import { AppError } from "@/lib/errors";
import {
  getTenantDeliveryDetail,
  getTenantMetrics,
  listDeliveryAttemptsPage,
  listTenantDeliveries,
  listTenantDeliveriesPage,
} from "@/lib/observability/service";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

describe("observability metrics and dead-letter replay (integration)", () => {
  const { databaseUrl } = getIntegrationEnv();
  let prisma: PrismaClient;
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
    await seedDemoData(prisma);
  });

  afterAll(async () => {
    for (const userId of createdUserIds) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
  });

  it("computes accurate tenant metrics and filtered deliveries on seeded demo data", async () => {
    const metrics = await getTenantMetrics(prisma, DEMO_USER_ID);
    expect(metrics.queueDepth).toBe(1);
    expect(metrics.pausedCount).toBe(7);
    expect(metrics.succeededCount).toBe(5);
    expect(metrics.deadLetterCount).toBe(5);
    expect(metrics.openDeadLetterCount).toBe(5);
    // 5 SUCCEEDED / (5 SUCCEEDED + 5 DEAD_LETTER); the 8 PENDING rows are excluded.
    expect(metrics.successRate).toBeCloseTo(0.5, 5);
    // percentile_cont(0.95) over all 46 non-null demo attempt latencies (incl. failures).
    expect(metrics.p95LatencyMs).toBe(550);

    const deadDeliveries = await listTenantDeliveries(prisma, DEMO_USER_ID, {
      status: DeliveryStatus.DEAD_LETTER,
      eventType: "order.",
    });
    expect(deadDeliveries.length).toBeGreaterThanOrEqual(3);
    expect(deadDeliveries.every((d) => d.status === DeliveryStatus.DEAD_LETTER)).toBe(true);

    const detail = await getTenantDeliveryDetail(
      prisma,
      DEMO_USER_ID,
      deadDeliveries[0].id,
    );
    expect(detail.attempts.length).toBe(8);
    expect(detail.attemptsNextCursor).toBeNull();
    expect(detail.deadLetters.length).toBe(1);

    await expect(
      getTenantDeliveryDetail(prisma, "non-existent-tenant", deadDeliveries[0].id),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      listDeliveryAttemptsPage(prisma, "non-existent-tenant", deadDeliveries[0].id),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("paginates filtered deliveries and attempts with stable non-overlapping cursors", async () => {
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let pageCount = 0;

    do {
      const page = await listTenantDeliveriesPage(prisma, DEMO_USER_ID, {
        limit: 5,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.deliveries.length).toBeLessThanOrEqual(5);
      seenIds.push(...page.deliveries.map((d) => d.id));
      cursor = page.nextCursor;
      pageCount += 1;
    } while (cursor);

    expect(pageCount).toBe(4); // 18 seeded deliveries: 5 + 5 + 5 + 3
    expect(seenIds).toHaveLength(18);
    expect(new Set(seenIds).size).toBe(18);

    const firstPage = await listTenantDeliveriesPage(prisma, DEMO_USER_ID, {
      status: DeliveryStatus.DEAD_LETTER,
      endpointId: "demo-endpoint-crm",
      eventType: "order.",
      limit: 2,
    });
    expect(firstPage.deliveries).toHaveLength(2);
    expect(firstPage.nextCursor).not.toBeNull();
    expect(
      firstPage.deliveries.every(
        (d) =>
          d.status === DeliveryStatus.DEAD_LETTER &&
          d.endpointId === "demo-endpoint-crm" &&
          d.eventType.startsWith("order."),
      ),
    ).toBe(true);
    const secondPage = await listTenantDeliveriesPage(prisma, DEMO_USER_ID, {
      status: DeliveryStatus.DEAD_LETTER,
      endpointId: "demo-endpoint-crm",
      eventType: "order.",
      limit: 2,
      cursor: firstPage.nextCursor,
    });
    expect(secondPage.deliveries).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();
    expect(
      secondPage.deliveries.some((d) => firstPage.deliveries.some((x) => x.id === d.id)),
    ).toBe(false);

    await expect(
      listTenantDeliveriesPage(prisma, DEMO_USER_ID, { cursor: "not-a-cursor" }),
    ).rejects.toMatchObject({ status: 422 });

    const deadDelivery = await prisma.delivery.findFirstOrThrow({
      where: {
        event: { userId: DEMO_USER_ID },
        status: DeliveryStatus.DEAD_LETTER,
      },
      orderBy: { createdAt: "desc" },
    });
    const attemptPage1 = await listDeliveryAttemptsPage(
      prisma,
      DEMO_USER_ID,
      deadDelivery.id,
      { limit: 3 },
    );
    expect(attemptPage1.attempts).toHaveLength(3);
    expect(attemptPage1.nextCursor).not.toBeNull();
    const attemptPage2 = await listDeliveryAttemptsPage(
      prisma,
      DEMO_USER_ID,
      deadDelivery.id,
      { limit: 3, cursor: attemptPage1.nextCursor },
    );
    const attemptPage3 = await listDeliveryAttemptsPage(
      prisma,
      DEMO_USER_ID,
      deadDelivery.id,
      { limit: 3, cursor: attemptPage2.nextCursor },
    );
    const allAttempts = [
      ...attemptPage1.attempts,
      ...attemptPage2.attempts,
      ...attemptPage3.attempts,
    ];
    expect(allAttempts).toHaveLength(8);
    expect(new Set(allAttempts.map((a) => a.id)).size).toBe(8);
    expect(attemptPage3.nextCursor).toBeNull();
    expect(allAttempts[0].runNumber * 100 + allAttempts[0].attemptNumber).toBeGreaterThan(
      allAttempts[7].runNumber * 100 + allAttempts[7].attemptNumber,
    );

    const failedOnly = await listDeliveryAttemptsPage(
      prisma,
      DEMO_USER_ID,
      deadDelivery.id,
      { status: AttemptStatus.FAILED, runNumber: 1 },
    );
    expect(failedOnly.attempts).toHaveLength(8);
    const wrongRun = await listDeliveryAttemptsPage(
      prisma,
      DEMO_USER_ID,
      deadDelivery.id,
      { runNumber: 2 },
    );
    expect(wrongRun.attempts).toHaveLength(0);
  });

  it("replays single and all active dead letters, enforces ACTIVE-only and tenant isolation, and blocks demo user", async () => {
    const userId = `obs-user-${randomUUID()}`;
    createdUserIds.push(userId);

    await prisma.user.create({
      data: {
        id: userId,
        name: "Replay Test User",
        email: `${userId}@example.com`,
        emailVerified: true,
      },
    });

    const activeEp = await prisma.endpoint.create({
      data: { userId, name: "Active EP", url: "https://example.com/a", status: EndpointStatus.ACTIVE },
    });
    const disabledEp = await prisma.endpoint.create({
      data: { userId, name: "Disabled EP", url: "https://example.com/b", status: EndpointStatus.DISABLED },
    });

    const event = await prisma.event.create({
      data: {
        userId,
        type: "invoice.paid",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        payload: Buffer.from('{"ok":true}'),
        payloadSize: 11,
      },
    });

    const dActive1 = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId: activeEp.id,
        status: DeliveryStatus.DEAD_LETTER,
        runNumber: 1,
        attemptCount: 8,
        enqueuedAt: new Date(),
        lastError: "HTTP 500",
        completedAt: new Date(),
      },
    });
    const dlActive1 = await prisma.deadLetter.create({
      data: {
        deliveryId: dActive1.id,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        lastResponseStatus: 500,
        lastError: "HTTP 500",
      },
    });

    const dDisabled = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId: disabledEp.id,
        status: DeliveryStatus.DEAD_LETTER,
        runNumber: 1,
        attemptCount: 8,
        enqueuedAt: new Date(),
        lastError: "HTTP 502",
        completedAt: new Date(),
      },
    });
    const dlDisabled = await prisma.deadLetter.create({
      data: {
        deliveryId: dDisabled.id,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
        lastResponseStatus: 502,
        lastError: "HTTP 502",
      },
    });

    // Disabled endpoint replay -> 409
    await expect(
      replayDeadLetter(prisma, userId, dlDisabled.id),
    ).rejects.toMatchObject({ status: 409 });

    // Cross-tenant replay -> 404
    const otherUserId = `obs-other-${randomUUID()}`;
    createdUserIds.push(otherUserId);
    await prisma.user.create({
      data: {
        id: otherUserId,
        name: "Other Tenant",
        email: `${otherUserId}@example.com`,
        emailVerified: true,
      },
    });
    await expect(
      replayDeadLetter(prisma, otherUserId, dlActive1.id),
    ).rejects.toMatchObject({ status: 404 });

    // Other tenants cannot list this user's deliveries, attempts, metrics, or dead letters.
    expect(await listOpenDeadLetters(prisma, otherUserId)).toEqual([]);
    expect(await listTenantDeliveries(prisma, otherUserId)).toEqual([]);
    expect(
      (await listTenantDeliveriesPage(prisma, otherUserId)).deliveries,
    ).toEqual([]);
    await expect(
      listDeliveryAttemptsPage(prisma, otherUserId, dActive1.id),
    ).rejects.toMatchObject({ status: 404 });
    expect(await getTenantMetrics(prisma, otherUserId)).toEqual({
      queueDepth: 0,
      pausedCount: 0,
      succeededCount: 0,
      deadLetterCount: 0,
      openDeadLetterCount: 0,
      successRate: null,
      p95LatencyMs: null,
    });
    expect(await replayAllDeadLetters(prisma, otherUserId)).toEqual({
      replayedCount: 0,
      skippedPausedCount: 0,
    });
    expect(
      (await prisma.deadLetter.findUniqueOrThrow({ where: { id: dlActive1.id } })).status,
    ).toBe(DeadLetterStatus.OPEN);

    // Demo user replay and receiver mode mutation -> 403 (read-only).
    const demoDls = await listOpenDeadLetters(prisma, DEMO_USER_ID);
    await expect(
      replayDeadLetter(prisma, DEMO_USER_ID, demoDls[0].id),
    ).rejects.toBeInstanceOf(AppError);
    await expect(
      replayDeadLetter(prisma, DEMO_USER_ID, demoDls[0].id),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      updateDemoReceiverMode({
        prisma,
        userId: DEMO_USER_ID,
        endpointId: "demo-endpoint-orders",
        body: { mode: "FAIL" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "demo_read_only" });
    expect(
      (await prisma.demoReceiver.findUniqueOrThrow({ where: { userId: DEMO_USER_ID } })).mode,
    ).toBe("SUCCESS");

    // Single replay on active endpoint
    const single = await replayDeadLetter(prisma, userId, dlActive1.id);
    expect(single.newRunNumber).toBe(2);
    expect(single.replayCount).toBe(1);

    const updatedDelivery = await prisma.delivery.findUnique({ where: { id: dActive1.id } });
    expect(updatedDelivery?.status).toBe(DeliveryStatus.PENDING);
    expect(updatedDelivery?.enqueuedAt).toBeNull();
    expect(updatedDelivery?.attemptCount).toBe(0);

    // Repeat single replay -> 409
    await expect(
      replayDeadLetter(prisma, userId, dlActive1.id),
    ).rejects.toMatchObject({ status: 409 });

    // Create a second active dead letter and test replayAllDeadLetters
    const event2 = await prisma.event.create({
      data: {
        userId,
        type: "invoice.failed",
        idempotencyKey: `idem-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        payload: Buffer.from('{"ok":false}'),
        payloadSize: 12,
      },
    });
    const dActive2 = await prisma.delivery.create({
      data: {
        eventId: event2.id,
        endpointId: activeEp.id,
        status: DeliveryStatus.DEAD_LETTER,
        runNumber: 1,
        attemptCount: 8,
        enqueuedAt: new Date(),
      },
    });
    await prisma.deadLetter.create({
      data: {
        deliveryId: dActive2.id,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
      },
    });

    const bulk = await replayAllDeadLetters(prisma, userId);
    expect(bulk.replayedCount).toBe(1);
    expect(bulk.skippedPausedCount).toBe(1);
  });

  async function createBulkOpenDeadLetters(
    userId: string,
    endpointId: string,
    count: number,
    label: string,
  ) {
    const now = new Date();
    const events = Array.from({ length: count }, (_, index) => ({
      id: randomUUID(),
      userId,
      type: `bulk.${label}`,
      idempotencyKey: `${label}-${index}-${randomUUID()}`,
      requestHash: `hash-${label}-${index}-${randomUUID()}`,
      payload: Buffer.from("{}"),
      payloadSize: 2,
    }));
    await prisma.event.createMany({ data: events });

    const deliveries = events.map((event) => ({
      id: randomUUID(),
      eventId: event.id,
      endpointId,
      status: DeliveryStatus.DEAD_LETTER,
      runNumber: 1,
      attemptCount: 8,
      enqueuedAt: now,
      completedAt: now,
      lastError: "HTTP 500",
    }));
    await prisma.delivery.createMany({ data: deliveries });

    const deadLetters = deliveries.map((delivery) => ({
      id: randomUUID(),
      deliveryId: delivery.id,
      runNumber: 1,
      status: DeadLetterStatus.OPEN,
      reason: "MAX_ATTEMPTS_EXHAUSTED",
    }));
    await prisma.deadLetter.createMany({ data: deadLetters });

    return {
      deliveryIds: deliveries.map((d) => d.id),
      deadLetterIds: deadLetters.map((dl) => dl.id),
    };
  }

  it(
    "replays more than 100 dead letters in batches of 100 while skipping paused endpoints",
    async () => {
      const userId = `obs-batch-${randomUUID()}`;
      createdUserIds.push(userId);
      await prisma.user.create({
        data: {
          id: userId,
          name: "Replay Batch User",
          email: `${userId}@example.com`,
          emailVerified: true,
        },
      });
      const activeEp = await prisma.endpoint.create({
        data: {
          userId,
          name: "Batch Active EP",
          url: "https://example.com/batch-active",
          status: EndpointStatus.ACTIVE,
        },
      });
      const disabledEp = await prisma.endpoint.create({
        data: {
          userId,
          name: "Batch Disabled EP",
          url: "https://example.com/batch-disabled",
          status: EndpointStatus.DISABLED,
        },
      });

      const active = await createBulkOpenDeadLetters(
        userId,
        activeEp.id,
        205,
        "single",
      );
      const paused = await createBulkOpenDeadLetters(
        userId,
        disabledEp.id,
        3,
        "paused",
      );

      const result = await replayAllDeadLetters(prisma, userId);
      expect(result).toEqual({ replayedCount: 205, skippedPausedCount: 3 });

      expect(
        await prisma.deadLetter.count({
          where: { id: { in: active.deadLetterIds }, status: DeadLetterStatus.REPLAYED },
        }),
      ).toBe(205);
      expect(
        await prisma.deadLetter.count({
          where: { id: { in: active.deadLetterIds }, status: DeadLetterStatus.OPEN },
        }),
      ).toBe(0);
      expect(
        await prisma.deadLetter.count({
          where: { id: { in: paused.deadLetterIds }, status: DeadLetterStatus.OPEN },
        }),
      ).toBe(3);

      const activeDeliveries = await prisma.delivery.findMany({
        where: { id: { in: active.deliveryIds } },
        select: {
          runNumber: true,
          replayCount: true,
          status: true,
          attemptCount: true,
          enqueuedAt: true,
        },
      });
      expect(activeDeliveries).toHaveLength(205);
      for (const delivery of activeDeliveries) {
        expect(delivery).toMatchObject({
          runNumber: 2,
          replayCount: 1,
          status: DeliveryStatus.PENDING,
          attemptCount: 0,
          enqueuedAt: null,
        });
      }

      const pausedDeliveries = await prisma.delivery.findMany({
        where: { id: { in: paused.deliveryIds } },
        select: { runNumber: true, replayCount: true, status: true },
      });
      expect(
        pausedDeliveries.every(
          (delivery) =>
            delivery.runNumber === 1 &&
            delivery.replayCount === 0 &&
            delivery.status === DeliveryStatus.DEAD_LETTER,
        ),
      ).toBe(true);
    },
    30_000,
  );

  it(
    "processes more than 100 dead letters across concurrent replay-all calls without duplicates",
    async () => {
      const userId = `obs-batch-race-${randomUUID()}`;
      createdUserIds.push(userId);
      await prisma.user.create({
        data: {
          id: userId,
          name: "Replay Batch Race User",
          email: `${userId}@example.com`,
          emailVerified: true,
        },
      });
      const endpoint = await prisma.endpoint.create({
        data: {
          userId,
          name: "Batch Race EP",
          url: "https://example.com/batch-race",
          status: EndpointStatus.ACTIVE,
        },
      });
      const bulk = await createBulkOpenDeadLetters(userId, endpoint.id, 205, "race");

      const results = await Promise.all([
        replayAllDeadLetters(prisma, userId),
        replayAllDeadLetters(prisma, userId),
      ]);
      expect(results.reduce((sum, result) => sum + result.replayedCount, 0)).toBe(205);
      expect(results.every((result) => result.skippedPausedCount === 0)).toBe(true);

      const deliveries = await prisma.delivery.findMany({
        where: { id: { in: bulk.deliveryIds } },
        select: {
          runNumber: true,
          replayCount: true,
          status: true,
          attemptCount: true,
          enqueuedAt: true,
        },
      });
      expect(deliveries).toHaveLength(205);
      expect(
        deliveries.every(
          (delivery) =>
            delivery.runNumber === 2 &&
            delivery.replayCount === 1 &&
            delivery.status === DeliveryStatus.PENDING &&
            delivery.attemptCount === 0 &&
            delivery.enqueuedAt === null,
        ),
      ).toBe(true);

      expect(
        await prisma.deadLetter.count({
          where: { id: { in: bulk.deadLetterIds }, status: DeadLetterStatus.REPLAYED },
        }),
      ).toBe(205);
      expect(
        await prisma.deadLetter.count({
          where: { id: { in: bulk.deadLetterIds }, status: DeadLetterStatus.OPEN },
        }),
      ).toBe(0);
      expect(await replayAllDeadLetters(prisma, userId)).toEqual({
        replayedCount: 0,
        skippedPausedCount: 0,
      });
    },
    30_000,
  );

  it("serializes double-clicks and concurrent single/all replays into one rerun per dead letter", async () => {
    const userId = `obs-race-${randomUUID()}`;
    createdUserIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        name: "Replay Race User",
        email: `${userId}@example.com`,
        emailVerified: true,
      },
    });
    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: "Race EP",
        url: "https://example.com/race",
        status: EndpointStatus.ACTIVE,
      },
    });

    async function createOpenDeadLetter(label: string) {
      const event = await prisma.event.create({
        data: {
          userId,
          type: `race.${label}`,
          idempotencyKey: `idem-${label}-${randomUUID()}`,
          requestHash: `hash-${label}-${randomUUID()}`,
          payload: Buffer.from("{}"),
          payloadSize: 2,
        },
      });
      const delivery = await prisma.delivery.create({
        data: {
          eventId: event.id,
          endpointId: endpoint.id,
          status: DeliveryStatus.DEAD_LETTER,
          runNumber: 1,
          attemptCount: 8,
          enqueuedAt: new Date(),
        },
      });
      const deadLetter = await prisma.deadLetter.create({
        data: {
          deliveryId: delivery.id,
          runNumber: 1,
          status: DeadLetterStatus.OPEN,
          reason: "MAX_ATTEMPTS_EXHAUSTED",
        },
      });
      return { deliveryId: delivery.id, deadLetterId: deadLetter.id };
    }

    // Double-click on "Replay": exactly one request wins, the other gets 409.
    const single = await createOpenDeadLetter("single");
    const singleResults = await Promise.allSettled([
      replayDeadLetter(prisma, userId, single.deadLetterId),
      replayDeadLetter(prisma, userId, single.deadLetterId),
    ]);
    const fulfilled = singleResults.filter((r) => r.status === "fulfilled");
    const rejected = singleResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(
      (rejected[0] as PromiseRejectedResult).reason,
    ).toMatchObject({ status: 409 });

    const singleDelivery = await prisma.delivery.findUniqueOrThrow({
      where: { id: single.deliveryId },
    });
    expect(singleDelivery.runNumber).toBe(2);
    expect(singleDelivery.replayCount).toBe(1);
    expect(singleDelivery.status).toBe(DeliveryStatus.PENDING);
    expect(singleDelivery.attemptCount).toBe(0);
    expect(singleDelivery.enqueuedAt).toBeNull();
    const singleDeadLetter = await prisma.deadLetter.findUniqueOrThrow({
      where: { id: single.deadLetterId },
    });
    expect(singleDeadLetter.status).toBe(DeadLetterStatus.REPLAYED);
    expect(singleDeadLetter.replayedByUserId).toBe(userId);

    // Concurrent "Replay all": both HTTP calls may succeed, but each dead letter
    // is claimed once, so the two responses together report 2 replays, not 4.
    const bulkA = await createOpenDeadLetter("bulk-a");
    const bulkB = await createOpenDeadLetter("bulk-b");
    const bulkResults = await Promise.all([
      replayAllDeadLetters(prisma, userId),
      replayAllDeadLetters(prisma, userId),
    ]);
    expect(bulkResults.reduce((sum, r) => sum + r.replayedCount, 0)).toBe(2);
    expect(bulkResults.reduce((sum, r) => sum + r.skippedPausedCount, 0)).toBe(0);

    for (const item of [bulkA, bulkB]) {
      const delivery = await prisma.delivery.findUniqueOrThrow({
        where: { id: item.deliveryId },
      });
      expect(delivery.runNumber).toBe(2);
      expect(delivery.replayCount).toBe(1);
      expect(delivery.status).toBe(DeliveryStatus.PENDING);
      expect(delivery.enqueuedAt).toBeNull();
      const deadLetter = await prisma.deadLetter.findUniqueOrThrow({
        where: { id: item.deadLetterId },
      });
      expect(deadLetter.status).toBe(DeadLetterStatus.REPLAYED);
    }

    expect(await replayAllDeadLetters(prisma, userId)).toEqual({
      replayedCount: 0,
      skippedPausedCount: 0,
    });
    await expect(
      replayDeadLetter(prisma, userId, bulkA.deadLetterId),
    ).rejects.toMatchObject({ status: 409 });
  });
});
