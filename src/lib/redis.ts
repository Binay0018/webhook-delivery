import Redis from "ioredis";
import { getServerEnv } from "@/lib/env";

/**
 * BullMQ requires maxRetriesPerRequest: null; otherwise blocking commands fail
 * after the default retry limit. Pass a rediss:// URL to enable TLS.
 */
export function createRedisConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}

const globalForRedis = globalThis as unknown as { redis?: Redis };

/**
 * Lazily creates (and in development, reuses across Next.js hot reloads) the
 * web app's producer connection. Kept lazy so importing pure helpers never
 * opens a socket as a side effect.
 */
export function getAppRedis(): Redis {
  if (process.env.NODE_ENV === "production") {
    return createRedisConnection(getServerEnv().REDIS_URL);
  }

  globalForRedis.redis ??= createRedisConnection(getServerEnv().REDIS_URL);
  return globalForRedis.redis;
}
