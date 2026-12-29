import { randomUUID } from "node:crypto";
import type Redis from "ioredis";

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

export interface LeaderLockHandle {
  acquired: boolean;
  release(): Promise<void>;
}

/**
 * Acquires a best-effort Redis leader lock for periodic background tasks
 * (such as the sweeper) so only one worker replica runs at a time.
 */
export async function acquireLeaderLock(
  redis: Pick<Redis, "set" | "eval">,
  key: string,
  ttlMs: number,
): Promise<LeaderLockHandle> {
  const token = randomUUID();
  const result = await redis.set(key, token, "PX", ttlMs, "NX");
  const acquired = result === "OK";

  return {
    acquired,
    async release() {
      if (!acquired) return;
      await redis.eval(RELEASE_LOCK_LUA, 1, key, token);
    },
  };
}
