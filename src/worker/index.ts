import "dotenv/config";
import { Worker } from "bullmq";
import { parseEncryptionKey } from "@/lib/crypto/secrets";
import { archivePendingDeadLetters } from "@/lib/dead-letters/archive";
import { parseWorkerEnv } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { createPrismaClient } from "@/lib/prisma-client";
import { createPayloadStorageFromEnv } from "@/lib/storage/s3";
import { cleanupOrphanedObjects, DEFAULT_ORPHAN_GRACE_MS } from "@/lib/storage/orphan-cleanup";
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
const ORPHAN_CLEANUP_LOCK_KEY = "webhook-delivery:orphans:leader";
const ORPHAN_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const ARCHIVE_PENDING_LIMIT = 50;

async function main(): Promise<void> {
  const logger = createLogger("worker");
  const env = parseWorkerEnv(process.env);
  const encryptionKey = parseEncryptionKey(env.ENCRYPTION_KEY);
  const payloadStorage = createPayloadStorageFromEnv(env);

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
        payloadStorage,
        storageRetryDelayMs: env.STORAGE_RETRY_DELAY_MS,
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
  let orphanCleanupInFlight: Promise<void> | null = null;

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
        if (payloadStorage) {
          const archived = await archivePendingDeadLetters({
            prisma,
            storage: payloadStorage,
            limit: ARCHIVE_PENDING_LIMIT,
          });
          if (archived.archived > 0 || archived.failed > 0) {
            logger.info("dead_letter_archive_sweep", { ...archived });
          }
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

  const runOrphanCleanup = async (): Promise<void> => {
    if (!payloadStorage) return;
    try {
      const lock = await acquireLeaderLock(
        queueRedis,
        ORPHAN_CLEANUP_LOCK_KEY,
        Math.max(ORPHAN_CLEANUP_INTERVAL_MS, 60_000),
      );
      if (!lock.acquired) return;
      try {
        const res = await cleanupOrphanedObjects({
          prisma,
          storage: payloadStorage,
          graceMs: DEFAULT_ORPHAN_GRACE_MS,
        });
        if (res.deleted > 0 || res.failed > 0) {
          logger.info("storage_orphans_cleaned", { ...res });
        }
      } finally {
        await lock.release();
      }
    } catch (error) {
      logger.error("storage_orphan_cleanup_error", { error });
    }
  };

  const orphanCleanupTimer = setInterval(() => {
    if (shuttingDown || orphanCleanupInFlight || !payloadStorage) return;
    orphanCleanupInFlight = runOrphanCleanup().finally(() => {
      orphanCleanupInFlight = null;
    });
  }, ORPHAN_CLEANUP_INTERVAL_MS);

  logger.info("worker_started", {
    concurrency: env.WORKER_CONCURRENCY,
    healthPort,
    sweeperIntervalMs: env.SWEEPER_INTERVAL_MS,
    s3Configured: payloadStorage !== null,
    storageRetryDelayMs: env.STORAGE_RETRY_DELAY_MS,
  });

  const shutdown = createWorkerShutdown({
    logger,
    clearTimers: () => {
      shuttingDown = true;
      clearInterval(dispatchTimer);
      clearInterval(sweeperTimer);
      clearInterval(orphanCleanupTimer);
    },
    waitForBackgroundWork: async () => {
      await Promise.allSettled([
        dispatchInFlight,
        sweepInFlight,
        orphanCleanupInFlight,
      ]);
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
