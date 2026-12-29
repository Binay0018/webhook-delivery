import http from "node:http";
import type Redis from "ioredis";
import type { PrismaClient } from "@/generated/prisma/client";

export interface HealthServerOptions {
  port: number;
  prisma: PrismaClient;
  redis: Pick<Redis, "ping">;
}

export function startWorkerHealthServer(options: HealthServerOptions): http.Server {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "GET" || (req.url !== "/healthz" && req.url !== "/health")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
      return;
    }

    try {
      await options.prisma.$queryRaw`SELECT 1`;
      const pong = await options.redis.ping();
      if (pong !== "PONG") {
        throw new Error(`Unexpected Redis PING response: ${pong}`);
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, postgres: "ok", redis: "ok" }));
    } catch (error) {
      const message = error instanceof Error ? error.message : "unhealthy";
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: message }));
    }
  });

  server.listen(options.port);
  return server;
}
