import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { createHmac, randomUUID } from "node:crypto";
import {
  AttemptStatus,
  DeadLetterStatus,
  DeliveryStatus,
  EndpointStatus,
  type PrismaClient,
} from "@/generated/prisma/client";
import { GET as attemptsGET } from "@/app/api/deliveries/[id]/attempts/route";
import { GET as deliveryDetailGET } from "@/app/api/deliveries/[id]/route";
import { GET as deliveriesGET } from "@/app/api/deliveries/route";
import { POST as replayOnePOST } from "@/app/api/dead-letters/[id]/replay/route";
import { POST as replayAllPOST } from "@/app/api/dead-letters/replay-all/route";
import { GET as deadLettersGET } from "@/app/api/dead-letters/route";
import { PATCH as demoReceiverPATCH } from "@/app/api/demo/receiver/[endpointId]/route";
import { POST as apiKeysPOST } from "@/app/api/api-keys/route";
import { GET as metricsGET } from "@/app/api/metrics/route";
import { getPrisma } from "@/lib/db";
import { parseEnv } from "@/lib/env";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

const runtimeEnv = parseEnv(process.env);

interface SeedResult {
  userId: string;
  endpointId: string;
  deliveryId: string;
  deadLetterId: string;
}

describe("Phase 5 HTTP API: tenant isolation, pagination, and demo read-only", () => {
  const { databaseUrl } = getIntegrationEnv();
  let prisma: PrismaClient;
  let tenantA: SeedResult;
  let tenantB: string;
  let demo: SeedResult;
  const createdUserIds: string[] = [];

  async function createUser(label: string, isDemo = false): Promise<string> {
    const userId = `phase5-${label}-${randomUUID()}`;
    createdUserIds.push(userId);
    await prisma.user.create({
      data: {
        id: userId,
        name: `Phase 5 ${label}`,
        email: `${userId}@example.com`,
        emailVerified: true,
        isDemo,
      },
    });
    return userId;
  }

  async function createTenant(label: string, isDemo = false): Promise<SeedResult> {
    const userId = await createUser(label, isDemo);
    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: `Endpoint ${label}`,
        url: "https://example.com/phase5",
        status: EndpointStatus.ACTIVE,
      },
    });
    const event = await prisma.event.create({
      data: {
        userId,
        type: `phase5.${label}`,
        idempotencyKey: `idem-${label}-${randomUUID()}`,
        requestHash: `hash-${label}-${randomUUID()}`,
        payload: Buffer.from('{"ok":true}'),
        payloadSize: 11,
      },
    });
    const delivery = await prisma.delivery.create({
      data: {
        eventId: event.id,
        endpointId: endpoint.id,
        status: DeliveryStatus.DEAD_LETTER,
        runNumber: 1,
        attemptCount: 3,
        enqueuedAt: new Date(),
        completedAt: new Date(),
      },
    });
    for (const [index, latencyMs] of [100, 200, 300].entries()) {
      await prisma.deliveryAttempt.create({
        data: {
          deliveryId: delivery.id,
          runNumber: 1,
          attemptNumber: index + 1,
          status: AttemptStatus.FAILED,
          responseStatus: 500,
          latencyMs,
          failureReason: "HTTP_5XX",
          finishedAt: new Date(),
        },
      });
    }
    const deadLetter = await prisma.deadLetter.create({
      data: {
        deliveryId: delivery.id,
        runNumber: 1,
        status: DeadLetterStatus.OPEN,
        reason: "MAX_ATTEMPTS_EXHAUSTED",
      },
    });
    return {
      userId,
      endpointId: endpoint.id,
      deliveryId: delivery.id,
      deadLetterId: deadLetter.id,
    };
  }

  async function sessionCookie(userId: string): Promise<string> {
    const token = `${randomUUID()}${randomUUID()}`.replaceAll("-", "");
    await prisma.session.create({
      data: {
        id: randomUUID(),
        token,
        userId,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
    const signature = createHmac("sha256", runtimeEnv.BETTER_AUTH_SECRET)
      .update(token)
      .digest("base64");
    const prefix = runtimeEnv.APP_URL.startsWith("https://") ? "__Secure-" : "";
    return `${prefix}better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
  }

  function apiRequest(
    path: string,
    cookie: string,
    options: { method?: string; body?: unknown } = {},
  ): Request {
    const method = options.method ?? "GET";
    const headers: Record<string, string> = {
      cookie,
      host: new URL(runtimeEnv.APP_URL).host,
    };
    if (method !== "GET") {
      headers.origin = runtimeEnv.APP_URL;
      headers["content-type"] = "application/json";
    }
    return new Request(`${runtimeEnv.APP_URL}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  }

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
    tenantA = await createTenant("a");
    tenantB = await createUser("b");
    demo = await createTenant("demo", true);
  });

  afterAll(async () => {
    for (const userId of createdUserIds) {
      await prisma.event.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
    await getPrisma().$disconnect();
  });

  it("scopes delivery, attempt, metric, dead-letter, and replay routes to the session tenant", async () => {
    const cookieA = await sessionCookie(tenantA.userId);
    const cookieB = await sessionCookie(tenantB);

    const listA = await deliveriesGET(apiRequest("/api/deliveries", cookieA) as never);
    expect(listA.status).toBe(200);
    const listABody = (await listA.json()) as {
      deliveries: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(listABody.deliveries.map((d) => d.id)).toEqual([tenantA.deliveryId]);
    expect(listABody.nextCursor).toBeNull();

    const listB = await deliveriesGET(apiRequest("/api/deliveries", cookieB) as never);
    expect(listB.status).toBe(200);
    expect(await listB.json()).toEqual({ deliveries: [], nextCursor: null });

    const filteredB = await deliveriesGET(
      apiRequest(`/api/deliveries?endpointId=${tenantA.endpointId}`, cookieB) as never,
    );
    expect(filteredB.status).toBe(200);
    expect((await filteredB.json()) as { deliveries: unknown[] }).toEqual({
      deliveries: [],
      nextCursor: null,
    });

    const detailB = await deliveryDetailGET(
      apiRequest(`/api/deliveries/${tenantA.deliveryId}`, cookieB) as never,
      { params: Promise.resolve({ id: tenantA.deliveryId }) },
    );
    expect(detailB.status).toBe(404);

    const attemptsB = await attemptsGET(
      apiRequest(`/api/deliveries/${tenantA.deliveryId}/attempts`, cookieB) as never,
      { params: Promise.resolve({ id: tenantA.deliveryId }) },
    );
    expect(attemptsB.status).toBe(404);

    const metricsB = await metricsGET(apiRequest("/api/metrics", cookieB) as never);
    expect(metricsB.status).toBe(200);
    expect(((await metricsB.json()) as { metrics: unknown }).metrics).toEqual({
      queueDepth: 0,
      pausedCount: 0,
      succeededCount: 0,
      deadLetterCount: 0,
      openDeadLetterCount: 0,
      successRate: null,
      p95LatencyMs: null,
    });

    const deadLettersB = await deadLettersGET(
      apiRequest("/api/dead-letters", cookieB) as never,
    );
    expect(deadLettersB.status).toBe(200);
    expect(await deadLettersB.json()).toEqual({ deadLetters: [] });

    const crossReplay = await replayOnePOST(
      apiRequest(`/api/dead-letters/${tenantA.deadLetterId}/replay`, cookieB, {
        method: "POST",
      }) as never,
      { params: Promise.resolve({ id: tenantA.deadLetterId }) },
    );
    expect(crossReplay.status).toBe(404);

    const crossReplayAll = await replayAllPOST(
      apiRequest("/api/dead-letters/replay-all", cookieB, { method: "POST" }) as never,
    );
    expect(crossReplayAll.status).toBe(200);
    expect(await crossReplayAll.json()).toEqual({
      replay: { replayedCount: 0, skippedPausedCount: 0 },
    });
    expect(
      (await prisma.deadLetter.findUniqueOrThrow({ where: { id: tenantA.deadLetterId } }))
        .status,
    ).toBe(DeadLetterStatus.OPEN);
  });

  it("paginates and filters attempts and exposes exact tenant metrics through the API", async () => {
    const cookieA = await sessionCookie(tenantA.userId);

    const metricsA = await metricsGET(apiRequest("/api/metrics", cookieA) as never);
    expect(metricsA.status).toBe(200);
    expect(((await metricsA.json()) as { metrics: unknown }).metrics).toEqual({
      queueDepth: 0,
      pausedCount: 0,
      succeededCount: 0,
      deadLetterCount: 1,
      openDeadLetterCount: 1,
      successRate: 0,
      p95LatencyMs: 290,
    });

    const page1 = await attemptsGET(
      apiRequest(`/api/deliveries/${tenantA.deliveryId}/attempts?limit=2`, cookieA) as never,
      { params: Promise.resolve({ id: tenantA.deliveryId }) },
    );
    expect(page1.status).toBe(200);
    const page1Body = (await page1.json()) as {
      attempts: Array<{ id: string; attemptNumber: number; status: string }>;
      nextCursor: string | null;
    };
    expect(page1Body.attempts.map((a) => a.attemptNumber)).toEqual([3, 2]);
    expect(page1Body.nextCursor).not.toBeNull();

    const page2 = await attemptsGET(
      apiRequest(
        `/api/deliveries/${tenantA.deliveryId}/attempts?limit=2&cursor=${encodeURIComponent(page1Body.nextCursor!)}`,
        cookieA,
      ) as never,
      { params: Promise.resolve({ id: tenantA.deliveryId }) },
    );
    expect(page2.status).toBe(200);
    const page2Body = (await page2.json()) as {
      attempts: Array<{ attemptNumber: number }>;
      nextCursor: string | null;
    };
    expect(page2Body.attempts.map((a) => a.attemptNumber)).toEqual([1]);
    expect(page2Body.nextCursor).toBeNull();

    const filtered = await attemptsGET(
      apiRequest(
        `/api/deliveries/${tenantA.deliveryId}/attempts?status=SUCCEEDED`,
        cookieA,
      ) as never,
      { params: Promise.resolve({ id: tenantA.deliveryId }) },
    );
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toEqual({ attempts: [], nextCursor: null });
  });

  it("allows demo reads but rejects mutations with 403 demo_read_only", async () => {
    const demoCookie = await sessionCookie(demo.userId);

    const demoList = await deliveriesGET(apiRequest("/api/deliveries", demoCookie) as never);
    expect(demoList.status).toBe(200);
    expect(((await demoList.json()) as { deliveries: unknown[] }).deliveries).toHaveLength(1);

    const demoMetrics = await metricsGET(apiRequest("/api/metrics", demoCookie) as never);
    expect(demoMetrics.status).toBe(200);

    const demoReplay = await replayOnePOST(
      apiRequest(`/api/dead-letters/${demo.deadLetterId}/replay`, demoCookie, {
        method: "POST",
      }) as never,
      { params: Promise.resolve({ id: demo.deadLetterId }) },
    );
    expect(demoReplay.status).toBe(403);
    expect(await demoReplay.json()).toMatchObject({
      error: { code: "demo_read_only" },
    });

    const demoReplayAll = await replayAllPOST(
      apiRequest("/api/dead-letters/replay-all", demoCookie, { method: "POST" }) as never,
    );
    expect(demoReplayAll.status).toBe(403);
    expect(await demoReplayAll.json()).toMatchObject({
      error: { code: "demo_read_only" },
    });

    const demoReceiver = await demoReceiverPATCH(
      apiRequest(`/api/demo/receiver/${demo.endpointId}`, demoCookie, {
        method: "PATCH",
        body: { mode: "FAIL" },
      }) as never,
      { params: Promise.resolve({ endpointId: demo.endpointId }) },
    );
    expect(demoReceiver.status).toBe(403);
    expect(await demoReceiver.json()).toMatchObject({
      error: { code: "demo_read_only" },
    });

    const demoApiKey = await apiKeysPOST(
      apiRequest("/api/api-keys", demoCookie, {
        method: "POST",
        body: { name: "Blocked key" },
      }) as never,
    );
    expect(demoApiKey.status).toBe(403);

    expect(
      (await prisma.deadLetter.findUniqueOrThrow({ where: { id: demo.deadLetterId } })).status,
    ).toBe(DeadLetterStatus.OPEN);
    expect(await prisma.demoReceiver.count({ where: { userId: demo.userId } })).toBe(0);
    expect(await prisma.apiKey.count({ where: { userId: demo.userId } })).toBe(0);
  });
});
