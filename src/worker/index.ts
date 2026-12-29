import "dotenv/config";
import { Worker } from "bullmq";
import { parseEncryptionKey } from "@/lib/crypto/secrets";
import { parseWorkerEnv } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { createPrismaClient } from "@/lib/prisma-client";
import { dispatchDueDeliveries } from "@/worker/dispatcher";
import { startWorkerHealthServer } from "@/worker/health";
import { acquireLeaderLock } from "@/worker/leader-lock";
import { createDeliveryQueue, DELIVERY_QUEUE_NAME, type DeliveryJobData } from "@/worker/queue";
import { processDeliveryJob } from "@/worker/processor";
import { assertRedisConfig, createRedisConnection } from "@/worker/redis";
import { createWorkerShutdown } from "@/worker/shutdown";
import { sweepOverdueDeliveries } from "@/worker/sweeper";

const DISPATCH_INTERVAL_MS = 1_000;
const SWEEPER_LOCK_KEY = "webhook-delivery:sweeper:leader";

async function main(): Promise<void> {
  const logger = createLogger("worker");
  const env = parseWorkerEnv(process.env);
  const encryptionKey = parseEncryptionKey(env.ENCRYPTION_KEY);

  const prisma = createPrismaClient(env.DATABASE_URL, {
    maxConnections: env.DATABASE_POOL_MAX,
  });
  const queueRedis = createRedisConnection(env.REDIS_URL);
  const workerRedis = createRedisConnection(env.REDIS_URL);

  await assertRedisConfig(queueRedis);

  const queue = createDeliveryQueue(queueRedis);
  const healthPort = env.PORT ?? env.WORKER_HEALTH_PORT;
  const healthServer = startWorkerHealthServer({
    port: healthPort,
    prisma,
    redis: queueRedis,
  });

  const bullWorker = new Worker<DeliveryJobData>(
    DELIVERY_QUEUE_NAME,
    async (job, token) => {
      await processDeliveryJob(job, token, {
        prisma,
        encryptionKey,
        maxAttempts: env.DELIVERY_MAX_ATTEMPTS,
        backoffBaseMs: env.DELIVERY_BACKOFF_BASE_MS,
        backoffCapMs: env.DELIVERY_BACKOFF_CAP_MS,
        nodeEnv: env.NODE_ENV,
        allowLocalhost: env.ALLOW_LOCALHOST_WEBHOOKS,
        logger,
      });
    },
    {
      connection: workerRedis,
      concurrency: env.WORKER_CONCURRENCY,
    },
  );

  bullWorker.on("failed", (job, err) => {
    logger.error("bullmq_job_failed", {
      jobId: job?.id,
      deliveryId: job?.data?.deliveryId,
      error: err,
    });
  });

  let shuttingDown = false;
  let dispatchInFlight: Promise<void> | null = null;
  let sweepInFlight: Promise<void> | null = null;

  const runDispatch = async (): Promise<void> => {
    try {
      const res = await dispatchDueDeliveries({ prisma, queue });
      if (res.enqueued > 0 || res.failed > 0) {
        logger.info("outbox_dispatched", { ...res });
      }
    } catch (error) {
      logger.error("outbox_dispatch_error", { error });
    }
  };

  const dispatchTimer = setInterval(() => {
    if (shuttingDown || dispatchInFlight) return;
    dispatchInFlight = runDispatch().finally(() => {
      dispatchInFlight = null;
    });
  }, DISPATCH_INTERVAL_MS);

  const runSweep = async (): Promise<void> => {
    try {
      const lockTtl = Math.max(env.SWEEPER_INTERVAL_MS, 10_000);
      const lock = await acquireLeaderLock(queueRedis, SWEEPER_LOCK_KEY, lockTtl);
      if (!lock.acquired) return;
      try {
        const res = await sweepOverdueDeliveries({
          prisma,
          queue,
          graceMs: env.SWEEPER_STALENESS_GRACE_MS,
          batchSize: env.SWEEPER_BATCH_SIZE,
        });
        if (res.added > 0 || res.replaced > 0) {
          logger.info("sweeper_repaired", { ...res });
        }
      } finally {
        await lock.release();
      }
    } catch (error) {
      logger.error("sweeper_error", { error });
    }
  };

  const sweeperTimer = setInterval(() => {
    if (shuttingDown || sweepInFlight) return;
    sweepInFlight = runSweep().finally(() => {
      sweepInFlight = null;
    });
  }, env.SWEEPER_INTERVAL_MS);

  logger.info("worker_started", {
    concurrency: env.WORKER_CONCURRENCY,
    healthPort,
    sweeperIntervalMs: env.SWEEPER_INTERVAL_MS,
  });

  const shutdown = createWorkerShutdown({
    logger,
    clearTimers: () => {
      shuttingDown = true;
      clearInterval(dispatchTimer);
      clearInterval(sweeperTimer);
    },
    waitForBackgroundWork: async () => {
      await Promise.allSettled([dispatchInFlight, sweepInFlight]);
    },
    bullWorker,
    queue,
    healthServer,
    queueRedis,
    workerRedis,
    prisma,
    exit: (code) => process.exit(code),
  });

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error) => {
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "error",
      component: "worker",
      event: "worker_fatal",
      message: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exit(1);
});
