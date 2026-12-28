import { z } from "zod";

const NODE_ENVS = ["development", "test", "production"] as const;

function emptyToUndefined(value: unknown): unknown {
  return value === "" ? undefined : value;
}

function hasProtocol(value: string, protocols: readonly string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

function isBase64Encoded32ByteKey(value: string): boolean {
  // Reject malformed base64 early and require exactly 256 bits for AES-256-GCM.
  return /^[A-Za-z0-9+/]+={0,2}$/.test(value) && Buffer.from(value, "base64").length === 32;
}

const optionalSecret = (minimumLength = 1) =>
  z.preprocess(emptyToUndefined, z.string().min(minimumLength).optional());

/**
 * Single source of truth for server-side environment configuration.
 * Defaults match the approved production values; tests, k6 and demos can
 * override retry timings without changing code.
 */
export const envSchema = z
  .object({
    NODE_ENV: z.enum(NODE_ENVS).default("development"),
    APP_URL: z
      .string()
      .refine(
        (value) => hasProtocol(value, ["http:", "https:"]),
        "must be an absolute http(s) URL",
      )
      .default("http://localhost:3000"),

    DATABASE_URL: z
      .string()
      .refine(
        (value) => hasProtocol(value, ["postgresql:", "postgres:"]),
        "must be a postgresql:// connection URL",
      ),
    DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
    REDIS_URL: z
      .string()
      .refine(
        (value) => hasProtocol(value, ["redis:", "rediss:"]),
        "must be a redis:// or rediss:// connection URL",
      ),

    DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
    DELIVERY_BACKOFF_BASE_MS: z.coerce.number().int().min(1).max(86_400_000).default(30_000),
    DELIVERY_BACKOFF_CAP_MS: z.coerce.number().int().min(1).max(604_800_000).default(3_600_000),

    SWEEPER_INTERVAL_MS: z.coerce.number().int().min(100).max(86_400_000).default(30_000),
    SWEEPER_STALENESS_GRACE_MS: z.coerce.number().int().min(0).max(86_400_000).default(60_000),
    SWEEPER_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
    WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),

    // Phase 2+ secrets are validated only when supplied.
    ENCRYPTION_KEY: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine(isBase64Encoded32ByteKey, "must be a base64-encoded 32-byte key")
        .optional(),
    ),
    BETTER_AUTH_SECRET: optionalSecret(32),
    INTERNAL_ENQUEUE_SECRET: optionalSecret(32),
    GOOGLE_CLIENT_ID: optionalSecret(),
    GOOGLE_CLIENT_SECRET: optionalSecret(),
    GITHUB_CLIENT_ID: optionalSecret(),
    GITHUB_CLIENT_SECRET: optionalSecret(),
    AWS_REGION: optionalSecret(),
    S3_BUCKET: optionalSecret(),
    AWS_ACCESS_KEY_ID: optionalSecret(),
    AWS_SECRET_ACCESS_KEY: optionalSecret(),
  })
  .superRefine((env, ctx) => {
    if (env.DELIVERY_BACKOFF_CAP_MS < env.DELIVERY_BACKOFF_BASE_MS) {
      ctx.addIssue({
        code: "custom",
        path: ["DELIVERY_BACKOFF_CAP_MS"],
        message: "must be greater than or equal to DELIVERY_BACKOFF_BASE_MS",
      });
    }

    if (env.NODE_ENV === "production" && !env.APP_URL.startsWith("https://")) {
      ctx.addIssue({
        code: "custom",
        path: ["APP_URL"],
        message: "must use https:// in production",
      });
    }
  });

export type ServerEnv = z.infer<typeof envSchema>;

/**
 * Pure parser used by tests and by getServerEnv(). Throws one readable error
 * listing every invalid variable instead of failing later with undefined.
 */
export function parseEnv(raw: Record<string, string | undefined> = process.env): ServerEnv {
  const result = envSchema.safeParse(raw);

  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  return result.data;
}

let cachedEnv: ServerEnv | undefined;

/** Server-only cached configuration. Import this from route handlers/worker. */
export function getServerEnv(): ServerEnv {
  cachedEnv ??= parseEnv(process.env);
  return cachedEnv;
}
