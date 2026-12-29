import { describe, expect, it } from "@jest/globals";
import { once } from "node:events";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@/generated/prisma/client";
import { startWorkerHealthServer } from "@/worker/health";

async function startServer(options: {
  dbOk?: boolean;
  pong?: string;
}): Promise<{ server: http.Server; baseUrl: string }> {
  const prisma = {
    $queryRaw: async () => {
      if (options.dbOk === false) {
        throw new Error("postgres down");
      }
      return [{ "?column?": 1 }];
    },
  } as unknown as PrismaClient;

  const redis = {
    ping: async () => (options.pong ?? "PONG") as "PONG",
  };

  const server = startWorkerHealthServer({ port: 0, prisma, redis });
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("worker health server", () => {
  it("returns 200 when PostgreSQL and Redis are reachable", async () => {
    const { server, baseUrl } = await startServer({});
    try {
      for (const path of ["/healthz", "/health"]) {
        const res = await fetch(`${baseUrl}${path}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(await res.json()).toEqual({ ok: true, postgres: "ok", redis: "ok" });
      }
    } finally {
      await closeServer(server);
    }
  });

  it("returns a generic 503 when PostgreSQL or Redis is unhealthy", async () => {
    const dbDown = await startServer({ dbOk: false });
    try {
      const res = await fetch(`${dbDown.baseUrl}/healthz`);
      expect(res.status).toBe(503);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ ok: false, error: "unhealthy" });
    } finally {
      await closeServer(dbDown.server);
    }

    const redisDown = await startServer({ pong: "LOADING" });
    try {
      const res = await fetch(`${redisDown.baseUrl}/healthz`);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: "unhealthy" });
    } finally {
      await closeServer(redisDown.server);
    }
  });

  it("returns 404 for unknown routes and non-GET methods", async () => {
    const { server, baseUrl } = await startServer({});
    try {
      const unknown = await fetch(`${baseUrl}/not-found`);
      expect(unknown.status).toBe(404);

      const post = await fetch(`${baseUrl}/healthz`, { method: "POST" });
      expect(post.status).toBe(404);
      expect(await post.json()).toEqual({ ok: false, error: "not_found" });
    } finally {
      await closeServer(server);
    }
  });
});
