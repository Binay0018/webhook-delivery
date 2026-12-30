import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { Worker, type Queue } from "bullmq";
import type Redis from "ioredis";
import {
  DeliveryStatus,
  EndpointStatus,
  type Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { buildDeliveryJobId } from "@/lib/delivery/job-id";
import { createPrismaClient } from "@/lib/prisma-client";
import {
  createDeliveryQueue,
  DELIVERY_JOB_NAME,
  DELIVERY_JOB_OPTIONS,
  DELIVERY_QUEUE_NAME,
  enqueueDeliveryJob,
  type DeliveryJobData,
  type DeliveryQueueAdd,
} from "@/worker/queue";
import { createRedisConnection } from "@/worker/redis";
import { sweepOverdueDeliveries } from "@/worker/sweeper";
import { getIntegrationEnv } from "../helpers/integration";

jest.setTimeout(30_000);

const SWEEPER_TEST_USER_PREFIX = "sweeper-test-";
const testUserId = `${SWEEPER_TEST_USER_PREFIX}${randomUUID()}`;
const extraUserIds: string[] = [];

let prisma: PrismaClient;
let redisConnection: Redis;
let queue: Queue<DeliveryJobData>;
let redisUrl: string;
const queuePrefix = `test-${randomUUID()}`;

async function cleanupUser(userId: string): Promise<void> {
  // Event deletion cascades to deliveries, attempts and dead letters.
  await prisma.event.deleteMany({ where: { userId } });
  await prisma.demoReceiver.deleteMany({ where: { userId } });
  await prisma.endpoint.deleteMany({ where: { userId } });
  await prisma.apiKey.deleteMany({ where: { userId } });
  await prisma.user.deleteMany({ where: { id: userId } });
}

async function cleanupTestUsers(): Promise<void> {
  for (const userId of [testUserId, ...extraUserIds]) {
    await cleanupUser(userId);
  }
  extraUserIds.length = 0;
}

/**
 * Removes only rows owned by users created by this test file (identified by
 * the sweeper-test- prefix). It is safe to run beforeAll even if a previous
 * run crashed mid-test, and never touches rows belonging to other tests.
 */
async function cleanupUsersCreatedByThisFile(): Promise<void> {
  const users = await prisma.user.findMany({
    where: { id: { startsWith: SWEEPER_TEST_USER_PREFIX } },
    select: { id: true },
  });
  for (const user of users) {
    await cleanupUser(user.id);
  }
  extraUserIds.length = 0;
}

async function ensureUser(userId: string, isDemo = false): Promise<void> {
  await prisma.user.upsert({
    where: { id: userId },
    update: { isDemo },
    create: {
      id: userId,
      name: isDemo ? "Demo Test User" : "Sweeper Test User",
      email: `${userId}@example.test`,
      emailVerified: true,
      isDemo,
    },
  });
}

interface DeliveryScenarioInput {
  userId?: string;
  endpointStatus?: EndpointStatus;
  status?: DeliveryStatus;
  /** Omit to exercise the schema default now(). */
  nextAttemptAt?: Date;
}

async function createDelivery(input: DeliveryScenarioInput = {}) {
  const userId = input.userId ?? testUserId;
  const status = input.endpointStatus ?? EndpointStatus.ACTIVE;
  const isPaused = status !== EndpointStatus.ACTIVE;

  const endpoint = await prisma.endpoint.create({
    data: {
      userId,
      name: `Test endpoint ${randomUUID().slice(0, 8)}`,
      url: "https://example.com/webhooks/test",
      status,
      ...(isPaused
        ? { disabledAt: new Date(), disabledReason: "test endpoint paused" }
        : {}),
    },
  });

  const event = await prisma.event.create({
    data: {
      userId,
      type: "test.event",
      idempotencyKey: `idem-${randomUUID()}`,
      requestHash: "a".repeat(64),
      payload: Uint8Array.from(Buffer.from('{"ok":true}', "utf8")),
      payloadSize: 11,
    },
  });

  const delivery = await prisma.delivery.create({
    data: {
      eventId: event.id,
      endpointId: endpoint.id,
      ...(input.status ? { status: input.status } : {}),
      ...(input.nextAttemptAt ? { nextAttemptAt: input.nextAttemptAt } : {}),
    },
  });

  return { endpoint, event, delivery };
}

async function waitForJobState(
  jobId: string,
  expectedState: "completed" | "failed",
): Promise<void> {
  const deadline = Date.now() + 5_000;

  while (Date.now() < deadline) {
    const job = await queue.getJob(jobId);
    if (job && (await job.getState()) === expectedState) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error(`Job ${jobId} did not reach state ${expectedState}`);
}

async function executeJobOnce(shouldFail: boolean): Promise<void> {
  const workerRedis = createRedisConnection(redisUrl);
  const worker = new Worker<DeliveryJobData>(
    DELIVERY_QUEUE_NAME,
    async () => {
      if (shouldFail) {
        throw new Error("intentional test delivery failure");
      }
      return { ok: true };
    },
    { connection: workerRedis, prefix: queuePrefix, concurrency: 1 },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Worker did not settle the job in time"));
      }, 10_000);

      const settle = (): void => {
        clearTimeout(timer);
        resolve();
      };

      worker.on("completed", () => {
        if (!shouldFail) settle();
      });
      worker.on("failed", () => {
        if (shouldFail) settle();
      });
      worker.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  } finally {
    // force=true interrupts any pending blocking fetch immediately.
    await worker.close(true);
    workerRedis.disconnect();
  }
}

beforeAll(async () => {
  const env = getIntegrationEnv();
  redisUrl = env.redisUrl;
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 3 });
  // Sweep counts must reflect only rows created by these tests; clean up
  // leftovers from earlier runs of this file only (scoped by user prefix).
  await cleanupUsersCreatedByThisFile();
  redisConnection = createRedisConnection(env.redisUrl);
  await redisConnection.ping();
  queue = createDeliveryQueue(redisConnection, queuePrefix);
});

beforeEach(async () => {
  // Clean only rows created by this test file so sweep counts are deterministic.
  await cleanupUsersCreatedByThisFile();
  await ensureUser(testUserId, false);
  await queue.obliterate({ force: true });
});

afterEach(async () => {
  await queue.obliterate({ force: true }).catch(() => undefined);
  await cleanupTestUsers();
});

afterAll(async () => {
  await queue.close();
  redisConnection.disconnect();
  await prisma.$disconnect();
});

describe("sweeper recovery (DB-before-queue)", () => {
  test("enqueue fails after commit, sweeper recovers the delivery", async () => {
    // 1. Business rows are committed with nextAttemptAt defaulted by PostgreSQL.
    const { delivery } = await createDelivery();
    expect(delivery.nextAttemptAt).toBeInstanceOf(Date);
    expect(Number.isNaN(delivery.nextAttemptAt.getTime())).toBe(false);

    // Make it overdue past the 60s grace window.
    const overdueAt = new Date(Date.now() - 120_000);
    await prisma.delivery.update({
      where: { id: delivery.id },
      data: { nextAttemptAt: overdueAt },
    });

    // 2. Simulate Redis being unavailable for the immediate enqueue after commit.
    const failingQueue = {
      add: async () => {
        throw new Error("simulated Redis outage");
      },
    } as unknown as DeliveryQueueAdd;

    await expect(
      enqueueDeliveryJob(failingQueue, {
        deliveryId: delivery.id,
        runNumber: delivery.runNumber,
      }),
    ).rejects.toThrow("simulated Redis outage");

    const jobId = buildDeliveryJobId(delivery.id, delivery.runNumber);
    expect(jobId).not.toContain(":");
    expect(await queue.getJob(jobId)).toBeUndefined();

    // The delivery still exists and is eligible for repair.
    const committed = await prisma.delivery.findUniqueOrThrow({
      where: { id: delivery.id },
    });
    expect(committed.status).toBe(DeliveryStatus.PENDING);
    expect(committed.attemptCount).toBe(0);

    // 3. The sweeper reconstructs the missing BullMQ job from PostgreSQL.
    const result = await sweepOverdueDeliveries({
      prisma,
      queue,
      now: new Date(),
      graceMs: 60_000,
      batchSize: 10,
    });

    expect(result).toEqual({ scanned: 1, added: 1, replaced: 0, skipped: 0 });

    const recoveredJob = await queue.getJob(jobId);
    expect(recoveredJob).toBeDefined();
    expect(recoveredJob?.id).toBe(jobId);
    expect(recoveredJob?.data).toEqual({
      deliveryId: delivery.id,
      runNumber: delivery.runNumber,
    });
    expect(recoveredJob?.opts.attempts).toBe(1);
    expect(await recoveredJob?.getState()).toBe("waiting");

    // Recovery never changes business state or invents an attempt.
    const afterSweep = await prisma.delivery.findUniqueOrThrow({
      where: { id: delivery.id },
    });
    expect(afterSweep.status).toBe(DeliveryStatus.PENDING);
    expect(afterSweep.attemptCount).toBe(0);
    expect(
      await prisma.deliveryAttempt.count({ where: { deliveryId: delivery.id } }),
    ).toBe(0);
  });

  test("skips a row that becomes ineligible between the page query and enqueue", async () => {
    const { delivery } = await createDelivery({
      nextAttemptAt: new Date(Date.now() - 120_000),
    });

    // Return the row as PENDING, then mark it SUCCEEDED, like a racing worker.
    const racingPrisma = {
      delivery: {
        findMany: async (args: Prisma.DeliveryFindManyArgs) => {
          const rows = await prisma.delivery.findMany(args);
          await prisma.delivery.update({
            where: { id: delivery.id },
            data: { status: DeliveryStatus.SUCCEEDED },
          });
          return rows;
        },
        findFirst: (args: Prisma.DeliveryFindFirstArgs) =>
          prisma.delivery.findFirst(args),
      },
    } as unknown as PrismaClient;

    const result = await sweepOverdueDeliveries({
      prisma: racingPrisma,
      queue,
      now: new Date(),
      graceMs: 60_000,
      batchSize: 10,
    });

    expect(result).toEqual({ scanned: 1, added: 0, replaced: 0, skipped: 1 });
    const jobId = buildDeliveryJobId(delivery.id, delivery.runNumber);
    expect(await queue.getJob(jobId)).toBeUndefined();
  });

  test.each(["completed", "failed"] as const)(
    "removes a stale %s job and re-adds the same job ID",
    async (terminalState) => {
      const { delivery } = await createDelivery({
        nextAttemptAt: new Date(Date.now() - 120_000),
      });
      const jobId = buildDeliveryJobId(delivery.id, delivery.runNumber);
      const data: DeliveryJobData = {
        deliveryId: delivery.id,
        runNumber: delivery.runNumber,
      };

      // Explicitly retain the finished job to model BullMQ's bounded retention.
      await queue.add(DELIVERY_JOB_NAME, data, {
        ...DELIVERY_JOB_OPTIONS,
        jobId,
        removeOnComplete: false,
        removeOnFail: false,
      });

      await executeJobOnce(terminalState === "failed");
      await waitForJobState(jobId, terminalState);

      const staleJob = await queue.getJob(jobId);
      expect(await staleJob?.getState()).toBe(terminalState);

      const result = await sweepOverdueDeliveries({
        prisma,
        queue,
        now: new Date(),
        graceMs: 60_000,
        batchSize: 10,
      });

      expect(result).toEqual({ scanned: 1, added: 0, replaced: 1, skipped: 0 });

      // If the sweeper only called add(), BullMQ would ignore the duplicate
      // jobId and this job would still be completed/failed.
      const freshJob = await queue.getJob(jobId);
      expect(freshJob).toBeDefined();
      expect(freshJob?.id).toBe(jobId);
      expect(freshJob?.data).toEqual(data);
      expect(await freshJob?.getState()).toBe("waiting");
    },
  );

  test("skips paused, not-yet-overdue and demo deliveries", async () => {
    const overdueAt = new Date(Date.now() - 120_000);
    const tooFreshAt = new Date(Date.now() - 30_000);

    const activeOverdue = await createDelivery({ nextAttemptAt: overdueAt });
    const activeTooFresh = await createDelivery({ nextAttemptAt: tooFreshAt });
    const disabled = await createDelivery({
      endpointStatus: EndpointStatus.DISABLED,
      nextAttemptAt: overdueAt,
    });
    const autoDisabled = await createDelivery({
      endpointStatus: EndpointStatus.AUTO_DISABLED,
      nextAttemptAt: overdueAt,
    });

    const demoUserId = `${SWEEPER_TEST_USER_PREFIX}demo-${randomUUID()}`;
    extraUserIds.push(demoUserId);
    await ensureUser(demoUserId, true);
    const demo = await createDelivery({
      userId: demoUserId,
      nextAttemptAt: overdueAt,
    });

    const result = await sweepOverdueDeliveries({
      prisma,
      queue,
      now: new Date(),
      graceMs: 60_000,
      batchSize: 10,
    });

    expect(result).toEqual({ scanned: 1, added: 1, replaced: 0, skipped: 0 });

    const jobIdFor = (deliveryId: string, runNumber = 1): string =>
      buildDeliveryJobId(deliveryId, runNumber);
    const expectedJobId = jobIdFor(activeOverdue.delivery.id);

    expect(await queue.getJob(expectedJobId)).toBeDefined();
    expect(await queue.getJob(jobIdFor(activeTooFresh.delivery.id))).toBeUndefined();
    expect(await queue.getJob(jobIdFor(disabled.delivery.id))).toBeUndefined();
    expect(await queue.getJob(jobIdFor(autoDisabled.delivery.id))).toBeUndefined();
    expect(await queue.getJob(jobIdFor(demo.delivery.id))).toBeUndefined();

    // None of the skipped rows is mutated or consumed.
    for (const scenario of [
      activeTooFresh,
      disabled,
      autoDisabled,
      demo,
    ]) {
      const row = await prisma.delivery.findUniqueOrThrow({
        where: { id: scenario.delivery.id },
      });
      expect(row.status).toBe(DeliveryStatus.PENDING);
      expect(row.attemptCount).toBe(0);
    }
  });

  test("never re-adds retained terminal jobs for non-pending or not-yet-due rows", async () => {
    const overdueAt = new Date(Date.now() - 120_000);
    const tooFreshAt = new Date(Date.now() - 30_000);

    const scenarios = [
      await createDelivery({
        status: DeliveryStatus.SUCCEEDED,
        nextAttemptAt: overdueAt,
      }),
      await createDelivery({
        status: DeliveryStatus.DEAD_LETTER,
        nextAttemptAt: overdueAt,
      }),
      await createDelivery({ nextAttemptAt: tooFreshAt }),
    ];

    const jobIds: string[] = [];
    for (const scenario of scenarios) {
      const jobId = buildDeliveryJobId(
        scenario.delivery.id,
        scenario.delivery.runNumber,
      );
      jobIds.push(jobId);
      await queue.add(
        DELIVERY_JOB_NAME,
        { deliveryId: scenario.delivery.id, runNumber: scenario.delivery.runNumber },
        {
          ...DELIVERY_JOB_OPTIONS,
          jobId,
          removeOnComplete: false,
          removeOnFail: false,
        },
      );
      // Wait for this job to finish before adding the next one so the worker
      // processes exactly the expected job each time.
      await executeJobOnce(false);
      await waitForJobState(jobId, "completed");
    }

    const result = await sweepOverdueDeliveries({
      prisma,
      queue,
      now: new Date(),
      graceMs: 60_000,
      batchSize: 10,
    });

    expect(result).toEqual({ scanned: 0, added: 0, replaced: 0, skipped: 0 });
    for (const jobId of jobIds) {
      const job = await queue.getJob(jobId);
      expect(job).toBeDefined();
      expect(await job?.getState()).toBe("completed");
    }
  });

  test("paginates keyset batches when many deliveries share nextAttemptAt", async () => {
    const overdueAt = new Date(Date.now() - 120_000);
    const scenarios = [];

    for (let index = 0; index < 5; index += 1) {
      scenarios.push(await createDelivery({ nextAttemptAt: overdueAt }));
    }

    const result = await sweepOverdueDeliveries({
      prisma,
      queue,
      now: new Date(),
      graceMs: 60_000,
      batchSize: 2,
    });

    expect(result).toEqual({ scanned: 5, added: 5, replaced: 0, skipped: 0 });

    for (const scenario of scenarios) {
      const jobId = buildDeliveryJobId(
        scenario.delivery.id,
        scenario.delivery.runNumber,
      );
      const job = await queue.getJob(jobId);
      expect(job).toBeDefined();
      expect(await job?.getState()).toBe("waiting");
    }
  });
});