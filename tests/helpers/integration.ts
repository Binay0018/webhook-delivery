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
