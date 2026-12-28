import { describe, expect, test } from "@jest/globals";
import { parseEnv } from "@/lib/env";

const MINIMAL_ENV: Record<string, string | undefined> = {
  DATABASE_URL: "postgresql://webhook:webhook@localhost:5432/webhook_delivery?schema=public",
  REDIS_URL: "redis://default:webhook-redis-dev@localhost:6379",
};

describe("parseEnv", () => {
  test("applies the approved delivery defaults", () => {
    const env = parseEnv(MINIMAL_ENV);

    expect(env.NODE_ENV).toBe("development");
    expect(env.APP_URL).toBe("http://localhost:3000");
    expect(env.DATABASE_POOL_MAX).toBe(5);
    expect(env.DELIVERY_MAX_ATTEMPTS).toBe(8);
    expect(env.DELIVERY_BACKOFF_BASE_MS).toBe(30_000);
    expect(env.DELIVERY_BACKOFF_CAP_MS).toBe(3_600_000);
    expect(env.SWEEPER_INTERVAL_MS).toBe(30_000);
    expect(env.SWEEPER_STALENESS_GRACE_MS).toBe(60_000);
    expect(env.SWEEPER_BATCH_SIZE).toBe(100);
    expect(env.WORKER_CONCURRENCY).toBe(10);
  });

  test("accepts short retry overrides for tests, k6 and demos", () => {
    const env = parseEnv({
      ...MINIMAL_ENV,
      NODE_ENV: "test",
      DELIVERY_MAX_ATTEMPTS: "4",
      DELIVERY_BACKOFF_BASE_MS: "100",
      DELIVERY_BACKOFF_CAP_MS: "1000",
      DATABASE_POOL_MAX: "2",
    });

    expect(env.NODE_ENV).toBe("test");
    expect(env.DELIVERY_MAX_ATTEMPTS).toBe(4);
    expect(env.DELIVERY_BACKOFF_BASE_MS).toBe(100);
    expect(env.DELIVERY_BACKOFF_CAP_MS).toBe(1_000);
    expect(env.DATABASE_POOL_MAX).toBe(2);
  });

  test("rejects base delay greater than cap delay", () => {
    expect(() =>
      parseEnv({
        ...MINIMAL_ENV,
        DELIVERY_BACKOFF_BASE_MS: "2000",
        DELIVERY_BACKOFF_CAP_MS: "1000",
      }),
    ).toThrow(/DELIVERY_BACKOFF_CAP_MS.*greater than or equal/);
  });

  test("allows base delay equal to cap delay", () => {
    const env = parseEnv({
      ...MINIMAL_ENV,
      DELIVERY_BACKOFF_BASE_MS: "1000",
      DELIVERY_BACKOFF_CAP_MS: "1000",
    });

    expect(env.DELIVERY_BACKOFF_BASE_MS).toBe(1_000);
    expect(env.DELIVERY_BACKOFF_CAP_MS).toBe(1_000);
  });

  test.each([
    ["DELIVERY_MAX_ATTEMPTS", "0"],
    ["DELIVERY_MAX_ATTEMPTS", "2.5"],
    ["DELIVERY_MAX_ATTEMPTS", "not-a-number"],
    ["DELIVERY_BACKOFF_BASE_MS", "-5"],
    ["SWEEPER_BATCH_SIZE", "0"],
    ["SWEEPER_STALENESS_GRACE_MS", "-1"],
  ])("rejects invalid %s=%p", (key, value) => {
    expect(() => parseEnv({ ...MINIMAL_ENV, [key]: value })).toThrow(
      new RegExp(key),
    );
  });

  test("rejects non-PostgreSQL database URLs and non-Redis queue URLs", () => {
    expect(() => parseEnv({ ...MINIMAL_ENV, DATABASE_URL: "mysql://localhost/db" })).toThrow(
      /DATABASE_URL/,
    );
    expect(() => parseEnv({ ...MINIMAL_ENV, REDIS_URL: "http://localhost:6379" })).toThrow(
      /REDIS_URL/,
    );
  });

  test("accepts TLS rediss:// URLs", () => {
    const env = parseEnv({ ...MINIMAL_ENV, REDIS_URL: "rediss://default:secret@redis.example.com:6379" });

    expect(env.REDIS_URL.startsWith("rediss://")).toBe(true);
  });

  test("requires https APP_URL in production", () => {
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, NODE_ENV: "production", APP_URL: "http://example.com" }),
    ).toThrow(/APP_URL.*https/);

    const env = parseEnv({
      ...MINIMAL_ENV,
      NODE_ENV: "production",
      APP_URL: "https://webhooks.example.com",
    });
    expect(env.APP_URL).toBe("https://webhooks.example.com");
  });

  test("treats empty optional secrets as absent and validates supplied keys", () => {
    const env = parseEnv({
      ...MINIMAL_ENV,
      ENCRYPTION_KEY: "",
      BETTER_AUTH_SECRET: "",
      INTERNAL_ENQUEUE_SECRET: "",
    });

    expect(env.ENCRYPTION_KEY).toBeUndefined();
    expect(env.BETTER_AUTH_SECRET).toBeUndefined();
    expect(env.INTERNAL_ENQUEUE_SECRET).toBeUndefined();

    const validKey = Buffer.alloc(32, 7).toString("base64");
    const withSecrets = parseEnv({
      ...MINIMAL_ENV,
      ENCRYPTION_KEY: validKey,
      BETTER_AUTH_SECRET: "a".repeat(32),
      INTERNAL_ENQUEUE_SECRET: "b".repeat(32),
    });

    expect(withSecrets.ENCRYPTION_KEY).toBe(validKey);
    expect(withSecrets.BETTER_AUTH_SECRET).toHaveLength(32);
    expect(withSecrets.INTERNAL_ENQUEUE_SECRET).toHaveLength(32);
  });

  test("rejects malformed encryption keys and short secrets", () => {
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, BETTER_AUTH_SECRET: "too-short" }),
    ).toThrow(/BETTER_AUTH_SECRET/);
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, INTERNAL_ENQUEUE_SECRET: "too-short" }),
    ).toThrow(/INTERNAL_ENQUEUE_SECRET/);
  });
});
