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
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    };

    if (req.method !== "GET" || (req.url !== "/healthz" && req.url !== "/health")) {
      res.writeHead(404, headers);
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
      return;
    }

    try {
      await options.prisma.$queryRaw`SELECT 1`;
      const pong = await options.redis.ping();
      if (pong !== "PONG") {
        throw new Error(`Unexpected Redis PING response: ${pong}`);
      }

      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, postgres: "ok", redis: "ok" }));
    } catch {
      // Keep probe responses generic; detailed errors stay out of public logs.
      res.writeHead(503, headers);
      res.end(JSON.stringify({ ok: false, error: "unhealthy" }));
    }
  });

  server.listen(options.port);
  return server;
}
