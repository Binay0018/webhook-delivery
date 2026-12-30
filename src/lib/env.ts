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

const redisUrlSchema = z
  .string()
  .refine(
    (value) => hasProtocol(value, ["redis:", "rediss:"]),
    "must be a redis:// or rediss:// connection URL",
  );

/**
 * Single source of truth for server-side environment configuration.
 *
 * The Next.js web app (Vercel) is PostgreSQL-only and this schema does not even
 * include REDIS_URL, so no Redis setting or client can leak into the Vercel
 * runtime. Only the worker calls parseWorkerEnv(), which requires REDIS_URL.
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

    DELIVERY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(8),
    DELIVERY_BACKOFF_BASE_MS: z.coerce.number().int().min(1).max(86_400_000).default(30_000),
    DELIVERY_BACKOFF_CAP_MS: z.coerce.number().int().min(1).max(604_800_000).default(3_600_000),

    SWEEPER_INTERVAL_MS: z.coerce.number().int().min(100).max(86_400_000).default(30_000),
    SWEEPER_STALENESS_GRACE_MS: z.coerce.number().int().min(0).max(86_400_000).default(60_000),
    SWEEPER_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
    WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
    WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),
    // Railway injects PORT for health checks; the worker binds its probe server
    // to PORT when present, otherwise WORKER_HEALTH_PORT (Compose/local default).
    PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65_535).optional(),
    ),

    // Required in Phase 2: Better Auth sessions and signing-secret encryption.
    ENCRYPTION_KEY: z
      .string()
      .refine(isBase64Encoded32ByteKey, "must be a base64-encoded 32-byte key"),
    BETTER_AUTH_SECRET: z.string().min(32, "must be at least 32 characters"),

    // Loopback webhook targets are allowed only when this is true AND the
    // process is not running in production.
    ALLOW_LOCALHOST_WEBHOOKS: z
      .enum(["true", "false"])
      .default("false")
      .transform((value) => value === "true"),
    SIGNING_SECRET_OVERLAP_HOURS: z.coerce.number().int().min(0).max(720).default(24),

    GOOGLE_CLIENT_ID: optionalSecret(),
    GOOGLE_CLIENT_SECRET: optionalSecret(),
    GITHUB_CLIENT_ID: optionalSecret(),
    GITHUB_CLIENT_SECRET: optionalSecret(),
    // Optional S3-compatible payload/archive storage. S3 is enabled only when
    // both AWS_REGION and S3_BUCKET are set; without them payloads stay inline.
    AWS_REGION: optionalSecret(),
    S3_BUCKET: optionalSecret(),
    AWS_ACCESS_KEY_ID: optionalSecret(),
    AWS_SECRET_ACCESS_KEY: optionalSecret(),
    S3_ENDPOINT: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .refine(
          (value) => hasProtocol(value, ["http:", "https:"]),
          "must be an absolute http(s) URL",
        )
        .optional(),
    ),
    S3_FORCE_PATH_STYLE: z
      .preprocess(emptyToUndefined, z.enum(["true", "false"]).default("false"))
      .transform((value) => value === "true"),
    S3_PRESIGN_EXPIRES_SECONDS: z.coerce.number().int().min(60).max(3600).default(300),
    STORAGE_RETRY_DELAY_MS: z.coerce.number().int().min(100).max(3_600_000).default(30_000),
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

    if (env.NODE_ENV === "production" && env.ALLOW_LOCALHOST_WEBHOOKS) {
      ctx.addIssue({
        code: "custom",
        path: ["ALLOW_LOCALHOST_WEBHOOKS"],
        message: "must be false in production",
      });
    }

    if (Boolean(env.GOOGLE_CLIENT_ID) !== Boolean(env.GOOGLE_CLIENT_SECRET)) {
      ctx.addIssue({
        code: "custom",
        path: [env.GOOGLE_CLIENT_ID ? "GOOGLE_CLIENT_SECRET" : "GOOGLE_CLIENT_ID"],
        message: "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together",
      });
    }

    if (Boolean(env.GITHUB_CLIENT_ID) !== Boolean(env.GITHUB_CLIENT_SECRET)) {
      ctx.addIssue({
        code: "custom",
        path: [env.GITHUB_CLIENT_ID ? "GITHUB_CLIENT_SECRET" : "GITHUB_CLIENT_ID"],
        message: "GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be set together",
      });
    }

    const s3Configured = Boolean(env.AWS_REGION && env.S3_BUCKET);
    if (Boolean(env.AWS_REGION) !== Boolean(env.S3_BUCKET)) {
      ctx.addIssue({
        code: "custom",
        path: [env.AWS_REGION ? "S3_BUCKET" : "AWS_REGION"],
        message: "AWS_REGION and S3_BUCKET must be set together",
      });
    }
    if (Boolean(env.AWS_ACCESS_KEY_ID) !== Boolean(env.AWS_SECRET_ACCESS_KEY)) {
      ctx.addIssue({
        code: "custom",
        path: [
          env.AWS_ACCESS_KEY_ID ? "AWS_SECRET_ACCESS_KEY" : "AWS_ACCESS_KEY_ID",
        ],
        message: "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set together",
      });
    }
    if (env.S3_ENDPOINT && !s3Configured) {
      ctx.addIssue({
        code: "custom",
        path: ["S3_ENDPOINT"],
        message: "requires AWS_REGION and S3_BUCKET to be set",
      });
    }
  });

export type ServerEnv = z.infer<typeof envSchema>;

export type WorkerEnv = ServerEnv & { REDIS_URL: string };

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

/**
 * Worker-only parser. The worker is the only process that may talk to Redis.
 */
export function parseWorkerEnv(
  raw: Record<string, string | undefined> = process.env,
): WorkerEnv {
  const redisResult = redisUrlSchema.safeParse(raw.REDIS_URL);
  if (!redisResult.success) {
    const reason =
      raw.REDIS_URL === undefined || raw.REDIS_URL === ""
        ? "required for worker processes"
        : "must be a redis:// or rediss:// connection URL";
    throw new Error(`Invalid environment configuration: REDIS_URL: ${reason}`);
  }
  const env = parseEnv(raw);
  return { ...env, REDIS_URL: redisResult.data };
}

let cachedEnv: ServerEnv | undefined;

/** Server-only cached configuration. Import this from route handlers/pages. */
export function getServerEnv(): ServerEnv {
  cachedEnv ??= parseEnv(process.env);
  return cachedEnv;
}
