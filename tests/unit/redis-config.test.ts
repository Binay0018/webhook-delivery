import { describe, expect, it } from "@jest/globals";
import { assertRedisConfig } from "@/worker/redis";

function fakeRedis(config: Record<string, string>) {
  return {
    config: async (_command: string, key: string) => [key, config[key]],
  } as unknown as Parameters<typeof assertRedisConfig>[0];
}

describe("assertRedisConfig", () => {
  it("accepts noeviction with AOF enabled", async () => {
    await expect(
      assertRedisConfig(fakeRedis({ "maxmemory-policy": "noeviction", appendonly: "yes" })),
    ).resolves.toBeUndefined();
  });

  it("fails fast on unsafe eviction policy or disabled AOF", async () => {
    await expect(
      assertRedisConfig(fakeRedis({ "maxmemory-policy": "allkeys-lru", appendonly: "yes" })),
    ).rejects.toThrow(/maxmemory-policy=noeviction/);

    await expect(
      assertRedisConfig(fakeRedis({ "maxmemory-policy": "noeviction", appendonly: "no" })),
    ).rejects.toThrow(/appendonly=yes/);
  });
});
