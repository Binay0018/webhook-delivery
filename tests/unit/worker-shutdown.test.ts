import { describe, expect, it } from "@jest/globals";
import type { Logger } from "@/lib/logger";
import {
  createWorkerShutdown,
  type WorkerShutdownDependencies,
} from "@/worker/shutdown";

function createHarness(overrides: Partial<WorkerShutdownDependencies> = {}) {
  const calls: string[] = [];
  const logs: Array<{ level: string; event: string; fields?: Record<string, unknown> }> = [];
  const exits: number[] = [];

  const logger: Logger = {
    info: (event, fields) => logs.push({ level: "info", event, fields }),
    warn: (event, fields) => logs.push({ level: "warn", event, fields }),
    error: (event, fields) => logs.push({ level: "error", event, fields }),
  };

  const deps: WorkerShutdownDependencies = {
    logger,
    clearTimers: () => calls.push("clearTimers"),
    waitForBackgroundWork: async () => {
      calls.push("waitForBackgroundWork");
    },
    bullWorker: {
      close: async () => {
        calls.push("bullWorker.close");
      },
    },
    queue: {
      close: async () => {
        calls.push("queue.close");
      },
    },
    healthServer: {
      close: (callback) => {
        calls.push("healthServer.close");
        callback();
        return undefined;
      },
    },
    queueRedis: {
      quit: async () => {
        calls.push("queueRedis.quit");
        return "OK";
      },
    },
    workerRedis: {
      quit: async () => {
        calls.push("workerRedis.quit");
        return "OK";
      },
    },
    prisma: {
      $disconnect: async () => {
        calls.push("prisma.$disconnect");
      },
    },
    exit: (code) => exits.push(code),
    ...overrides,
  };

  return { deps, calls, logs, exits };
}

describe("createWorkerShutdown", () => {
  it("drains background work and BullMQ jobs, closes resources in order, and exits 0", async () => {
    const { deps, calls, logs, exits } = createHarness();
    const shutdown = createWorkerShutdown(deps);

    await shutdown("SIGTERM");

    expect(calls).toEqual([
      "clearTimers",
      "waitForBackgroundWork",
      "bullWorker.close",
      "queue.close",
      "healthServer.close",
      "queueRedis.quit",
      "workerRedis.quit",
      "prisma.$disconnect",
    ]);
    expect(exits).toEqual([0]);
    expect(logs.map((log) => log.event)).toEqual([
      "worker_shutting_down",
      "worker_stopped",
    ]);
    expect(logs[0].fields).toEqual({ signal: "SIGTERM" });
  });

  it("waits for in-flight background work before closing connections", async () => {
    let releaseBackground!: () => void;
    const backgroundGate = new Promise<void>((resolve) => {
      releaseBackground = resolve;
    });
    const { deps, calls, exits } = createHarness({
      waitForBackgroundWork: async () => {
        calls.push("waitForBackgroundWork:start");
        await backgroundGate;
        calls.push("waitForBackgroundWork:done");
      },
    });
    const shutdown = createWorkerShutdown(deps);

    const first = shutdown("SIGINT");
    await Promise.resolve();
    expect(calls).not.toContain("bullWorker.close");

    releaseBackground();
    await first;
    expect(calls.indexOf("waitForBackgroundWork:done")).toBeLessThan(
      calls.indexOf("bullWorker.close"),
    );
    expect(exits).toEqual([0]);
  });

  it("ignores duplicate signals and exits 1 when cleanup fails", async () => {
    const { deps, calls, exits } = createHarness();
    const shutdown = createWorkerShutdown(deps);

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);
    expect(calls.filter((call) => call === "clearTimers")).toHaveLength(1);
    expect(calls.filter((call) => call === "bullWorker.close")).toHaveLength(1);
    expect(exits).toEqual([0]);

    const failing = createHarness({
      queue: {
        close: async () => {
          throw new Error("queue close failed");
        },
      },
    });
    await createWorkerShutdown(failing.deps)("SIGTERM");
    expect(failing.exits).toEqual([1]);
    expect(failing.logs.map((log) => log.event)).toEqual([
      "worker_shutting_down",
      "worker_shutdown_error",
    ]);
  });
});
