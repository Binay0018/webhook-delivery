import type Redis from "ioredis";
import type { Logger } from "@/lib/logger";

export interface WorkerShutdownDependencies {
  logger: Logger;
  clearTimers: () => void;
  /** Resolves after any in-flight dispatcher/sweeper tick has finished. */
  waitForBackgroundWork: () => Promise<unknown>;
  bullWorker: { close(): Promise<void> };
  queue: { close(): Promise<void> };
  healthServer: { close(callback: (err?: Error) => void): unknown };
  queueRedis: Pick<Redis, "quit">;
  workerRedis: Pick<Redis, "quit">;
  prisma: { $disconnect(): Promise<void> };
  exit: (code: number) => void;
}

/**
 * Idempotent graceful worker shutdown:
 * 1. clear periodic timers so no new dispatcher/sweeper ticks start,
 * 2. wait for timers already running to release DB/Redis work,
 * 3. close BullMQ worker (drains in-flight delivery jobs) and queue,
 * 4. close health server, Redis connections, and PostgreSQL pool,
 * 5. exit 0. Any cleanup error is logged and exits 1.
 */
export function createWorkerShutdown(
  deps: WorkerShutdownDependencies,
): (signal: string) => Promise<void> {
  let shuttingDown = false;

  return async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    deps.logger.info("worker_shutting_down", { signal });
    deps.clearTimers();

    try {
      await deps.waitForBackgroundWork();
      await deps.bullWorker.close();
      await deps.queue.close();
      await new Promise<void>((resolve, reject) => {
        deps.healthServer.close((err) => (err ? reject(err) : resolve()));
      });
      await deps.queueRedis.quit();
      await deps.workerRedis.quit();
      await deps.prisma.$disconnect();

      deps.logger.info("worker_stopped");
      deps.exit(0);
    } catch (error) {
      deps.logger.error("worker_shutdown_error", { error });
      deps.exit(1);
    }
  };
}
