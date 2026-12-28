import Redis from "ioredis";

/**
 * Worker-only Redis connection helper.
 *
 * The Next.js web app on Vercel must never import this module: Vercel only
 * writes to PostgreSQL. Redis is reachable only by the worker over Railway's
 * private network.
 *
 * BullMQ requires maxRetriesPerRequest: null; otherwise blocking commands fail
 * after the default retry limit. Pass a rediss:// URL to enable TLS.
 */
export function createRedisConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
}
