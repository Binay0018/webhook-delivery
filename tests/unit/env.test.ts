import { describe, expect, test } from "@jest/globals";
import { parseEnv, parseWorkerEnv } from "@/lib/env";

const VALID_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

const MINIMAL_ENV: Record<string, string | undefined> = {
  DATABASE_URL: "postgresql://webhook:webhook@localhost:5432/webhook_delivery?schema=public",
  ENCRYPTION_KEY: VALID_ENCRYPTION_KEY,
  BETTER_AUTH_SECRET: "a".repeat(32),
};

describe("parseEnv (web/API)", () => {
  test("applies approved defaults and has no Redis setting in the web schema", () => {
    const env = parseEnv(MINIMAL_ENV);

    expect(env.NODE_ENV).toBe("development");
    expect(env.APP_URL).toBe("http://localhost:3000");
    expect(env.DATABASE_POOL_MAX).toBe(5);
    expect("REDIS_URL" in env).toBe(false);
    expect(env.DELIVERY_MAX_ATTEMPTS).toBe(8);
    expect(env.DELIVERY_BACKOFF_BASE_MS).toBe(30_000);
    expect(env.DELIVERY_BACKOFF_CAP_MS).toBe(3_600_000);
    expect(env.SWEEPER_INTERVAL_MS).toBe(30_000);
    expect(env.SWEEPER_STALENESS_GRACE_MS).toBe(60_000);
    expect(env.SWEEPER_BATCH_SIZE).toBe(100);
    expect(env.WORKER_CONCURRENCY).toBe(10);
    expect(env.ALLOW_LOCALHOST_WEBHOOKS).toBe(false);
    expect(env.SIGNING_SECRET_OVERLAP_HOURS).toBe(24);
    expect(env.AWS_REGION).toBeUndefined();
    expect(env.S3_BUCKET).toBeUndefined();
    expect(env.S3_FORCE_PATH_STYLE).toBe(false);
    expect(env.S3_PRESIGN_EXPIRES_SECONDS).toBe(300);
    expect(env.STORAGE_RETRY_DELAY_MS).toBe(30_000);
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
    ["SIGNING_SECRET_OVERLAP_HOURS", "-1"],
    ["SIGNING_SECRET_OVERLAP_HOURS", "2.5"],
  ])("rejects invalid %s=%p", (key, value) => {
    expect(() => parseEnv({ ...MINIMAL_ENV, [key]: value })).toThrow(
      new RegExp(key),
    );
  });

  test("accepts a zero-hour signing-secret overlap", () => {
    const env = parseEnv({ ...MINIMAL_ENV, SIGNING_SECRET_OVERLAP_HOURS: "0" });
    expect(env.SIGNING_SECRET_OVERLAP_HOURS).toBe(0);
  });

  test("rejects non-PostgreSQL database URLs", () => {
    expect(() => parseEnv({ ...MINIMAL_ENV, DATABASE_URL: "mysql://localhost/db" })).toThrow(
      /DATABASE_URL/,
    );
  });

  test("ignores a REDIS_URL value in the web parser (worker-only setting)", () => {
    const env = parseEnv({ ...MINIMAL_ENV, REDIS_URL: "not-a-redis-url" });
    expect("REDIS_URL" in env).toBe(false);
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

  test("allows localhost webhooks only outside production", () => {
    const dev = parseEnv({ ...MINIMAL_ENV, ALLOW_LOCALHOST_WEBHOOKS: "true" });
    expect(dev.ALLOW_LOCALHOST_WEBHOOKS).toBe(true);

    expect(() =>
      parseEnv({
        ...MINIMAL_ENV,
        NODE_ENV: "production",
        APP_URL: "https://webhooks.example.com",
        ALLOW_LOCALHOST_WEBHOOKS: "true",
      }),
    ).toThrow(/ALLOW_LOCALHOST_WEBHOOKS.*false in production/);
  });

  test("validates secrets: required Phase 2 keys, no internal enqueue secret", () => {
    expect(() => parseEnv({ DATABASE_URL: MINIMAL_ENV.DATABASE_URL })).toThrow(
      /ENCRYPTION_KEY/,
    );
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, BETTER_AUTH_SECRET: "too-short" }),
    ).toThrow(/BETTER_AUTH_SECRET/);
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") }),
    ).toThrow(/ENCRYPTION_KEY/);
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, ENCRYPTION_KEY: "" }),
    ).toThrow(/ENCRYPTION_KEY/);

    const env = parseEnv(MINIMAL_ENV);
    expect(env.ENCRYPTION_KEY).toBe(VALID_ENCRYPTION_KEY);
    expect(env.BETTER_AUTH_SECRET).toHaveLength(32);
    expect("INTERNAL_ENQUEUE_SECRET" in env).toBe(false);
  });

  test("requires OAuth client id and secret to be paired", () => {
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, GOOGLE_CLIENT_ID: "only-id" }),
    ).toThrow(/GOOGLE_CLIENT_SECRET/);
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, GITHUB_CLIENT_SECRET: "only-secret" }),
    ).toThrow(/GITHUB_CLIENT_ID/);

    const env = parseEnv({
      ...MINIMAL_ENV,
      GOOGLE_CLIENT_ID: "google-id",
      GOOGLE_CLIENT_SECRET: "google-secret",
      GITHUB_CLIENT_ID: "github-id",
      GITHUB_CLIENT_SECRET: "github-secret",
    });
    expect(env.GOOGLE_CLIENT_ID).toBe("google-id");
    expect(env.GITHUB_CLIENT_SECRET).toBe("github-secret");
  });

  test("parses complete S3-compatible storage settings, including local endpoint", () => {
    const env = parseEnv({
      ...MINIMAL_ENV,
      AWS_REGION: "garage",
      S3_BUCKET: "webhook-delivery-local",
      S3_ENDPOINT: "http://localhost:3900",
      S3_FORCE_PATH_STYLE: "true",
      AWS_ACCESS_KEY_ID: "local-key",
      AWS_SECRET_ACCESS_KEY: "local-secret",
      S3_PRESIGN_EXPIRES_SECONDS: "120",
      STORAGE_RETRY_DELAY_MS: "500",
    });

    expect(env.AWS_REGION).toBe("garage");
    expect(env.S3_BUCKET).toBe("webhook-delivery-local");
    expect(env.S3_ENDPOINT).toBe("http://localhost:3900");
    expect(env.S3_FORCE_PATH_STYLE).toBe(true);
    expect(env.S3_PRESIGN_EXPIRES_SECONDS).toBe(120);
    expect(env.STORAGE_RETRY_DELAY_MS).toBe(500);
  });

  test("allows AWS role-based S3 config without static credentials", () => {
    const env = parseEnv({
      ...MINIMAL_ENV,
      AWS_REGION: "us-east-1",
      S3_BUCKET: "private-webhook-bucket",
    });
    expect(env.AWS_ACCESS_KEY_ID).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  test("rejects partial or malformed S3 configuration", () => {
    expect(() => parseEnv({ ...MINIMAL_ENV, AWS_REGION: "us-east-1" })).toThrow(
      /S3_BUCKET.*AWS_REGION.*set together|S3_BUCKET/,
    );
    expect(() => parseEnv({ ...MINIMAL_ENV, S3_BUCKET: "bucket" })).toThrow(
      /AWS_REGION/,
    );
    expect(() =>
      parseEnv({
        ...MINIMAL_ENV,
        AWS_REGION: "us-east-1",
        S3_BUCKET: "bucket",
        AWS_ACCESS_KEY_ID: "only-key",
      }),
    ).toThrow(/AWS_SECRET_ACCESS_KEY/);
    expect(() =>
      parseEnv({ ...MINIMAL_ENV, S3_ENDPOINT: "http://localhost:3900" }),
    ).toThrow(/S3_ENDPOINT/);
    expect(() =>
      parseEnv({
        ...MINIMAL_ENV,
        AWS_REGION: "us-east-1",
        S3_BUCKET: "bucket",
        S3_ENDPOINT: "ftp://storage.example.com",
      }),
    ).toThrow(/S3_ENDPOINT/);
    expect(() =>
      parseEnv({
        ...MINIMAL_ENV,
        AWS_REGION: "us-east-1",
        S3_BUCKET: "bucket",
        S3_PRESIGN_EXPIRES_SECONDS: "30",
      }),
    ).toThrow(/S3_PRESIGN_EXPIRES_SECONDS/);
    expect(() =>
      parseEnv({
        ...MINIMAL_ENV,
        AWS_REGION: "us-east-1",
        S3_BUCKET: "bucket",
        STORAGE_RETRY_DELAY_MS: "10",
      }),
    ).toThrow(/STORAGE_RETRY_DELAY_MS/);
  });
});

describe("parseWorkerEnv", () => {
  test("requires REDIS_URL for the worker process", () => {
    expect(() => parseWorkerEnv(MINIMAL_ENV)).toThrow(/REDIS_URL.*required for worker/);
  });

  test("rejects a malformed REDIS_URL in the worker parser", () => {
    expect(() =>
      parseWorkerEnv({ ...MINIMAL_ENV, REDIS_URL: "http://localhost:6379" }),
    ).toThrow(/REDIS_URL/);
  });

  test("accepts valid redis:// and TLS rediss:// worker URLs", () => {
    const plain = parseWorkerEnv({
      ...MINIMAL_ENV,
      REDIS_URL: "redis://default:secret@redis.railway.internal:6379",
    });
    expect(plain.REDIS_URL).toBe("redis://default:secret@redis.railway.internal:6379");

    const tls = parseWorkerEnv({
      ...MINIMAL_ENV,
      REDIS_URL: "rediss://default:secret@redis.example.com:6380",
    });
    expect(tls.REDIS_URL.startsWith("rediss://")).toBe(true);
  });

  test("accepts PORT as the worker health-check port override", () => {
    const env = parseWorkerEnv({
      ...MINIMAL_ENV,
      REDIS_URL: "redis://default:secret@redis.railway.internal:6379",
      PORT: "8080",
    });
    expect(env.PORT).toBe(8080);
    expect(env.WORKER_HEALTH_PORT).toBe(3001);
  });
});
