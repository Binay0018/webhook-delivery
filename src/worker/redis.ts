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
    // Dual-stack lookup; required for legacy Railway private networks that
    // publish AAAA-only records for *.railway.internal.
    family: 0,
  });
}

function parseConfigGetPairs(raw: unknown): Record<string, string> {
  if (!Array.isArray(raw)) return {};
  const map: Record<string, string> = {};
  for (let i = 0; i + 1 < raw.length; i += 2) {
    map[String(raw[i])] = String(raw[i + 1]);
  }
  return map;
}

/**
 * Verifies Redis persistence and eviction settings required for BullMQ
 * reliability (noeviction + appendonly=yes). Fails fast on mismatch.
 */
export async function assertRedisConfig(redis: Pick<Redis, "config">): Promise<void> {
  const policyRaw = await redis.config("GET", "maxmemory-policy");
  const aofRaw = await redis.config("GET", "appendonly");

  const policy = parseConfigGetPairs(policyRaw)["maxmemory-policy"];
  const appendonly = parseConfigGetPairs(aofRaw)["appendonly"];

  if (policy !== "noeviction") {
    throw new Error(
      `Unsafe Redis configuration: expected maxmemory-policy=noeviction, got "${policy ?? "unknown"}".`,
    );
  }
  if (appendonly !== "yes") {
    throw new Error(
      `Unsafe Redis configuration: expected appendonly=yes, got "${appendonly ?? "unknown"}".`,
    );
  }
}
