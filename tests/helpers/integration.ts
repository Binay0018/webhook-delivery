import { parseWorkerEnv } from "@/lib/env";

export interface IntegrationEnv {
  databaseUrl: string;
  redisUrl: string;
}

/**
 * Integration tests exercise the worker/sweeper side too, so they validate the
 * worker environment (including REDIS_URL). next/jest loads .env files, so
 * this fails early with a readable message if PostgreSQL/Redis URLs are missing.
 */
export function getIntegrationEnv(): IntegrationEnv {
  const env = parseWorkerEnv(process.env);
  return { databaseUrl: env.DATABASE_URL, redisUrl: env.REDIS_URL };
}

/**
 * Fixed credentials for the local Docker Compose Garage service. Tests must
 * only ever point S3 at this localhost endpoint, never at production storage.
 */
export const LOCAL_GARAGE_S3 = {
  endpoint: "http://localhost:3900",
  region: "garage",
  bucket: "webhook-delivery-local",
  accessKeyId: "GK0123456789abcdef0123456789abcdef",
  secretAccessKey:
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  presignExpiresSeconds: 300,
} as const;

/** Installs local Garage values into process.env before the web env is cached. */
export function installLocalS3Env(): void {
  const endpoint = new URL(LOCAL_GARAGE_S3.endpoint);
  if (endpoint.hostname !== "localhost" && endpoint.hostname !== "127.0.0.1") {
    throw new Error("Integration storage must target the local Garage endpoint.");
  }
  process.env.S3_ENDPOINT = LOCAL_GARAGE_S3.endpoint;
  process.env.S3_FORCE_PATH_STYLE = "true";
  process.env.AWS_REGION = LOCAL_GARAGE_S3.region;
  process.env.S3_BUCKET = LOCAL_GARAGE_S3.bucket;
  process.env.AWS_ACCESS_KEY_ID = LOCAL_GARAGE_S3.accessKeyId;
  process.env.AWS_SECRET_ACCESS_KEY = LOCAL_GARAGE_S3.secretAccessKey;
  process.env.S3_PRESIGN_EXPIRES_SECONDS = String(
    LOCAL_GARAGE_S3.presignExpiresSeconds,
  );
}
