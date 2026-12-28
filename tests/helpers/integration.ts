import { parseEnv } from "@/lib/env";

export interface IntegrationEnv {
  databaseUrl: string;
  redisUrl: string;
}

/**
 * Validates the same environment the app uses. next/jest loads .env files, so
 * this fails early with a readable message if PostgreSQL/Redis URLs are missing.
 */
export function getIntegrationEnv(): IntegrationEnv {
  const env = parseEnv(process.env);
  return { databaseUrl: env.DATABASE_URL, redisUrl: env.REDIS_URL };
}
