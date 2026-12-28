import type { PrismaClient } from "@/generated/prisma/client";
import { getServerEnv } from "@/lib/env";
import { createPrismaClient } from "@/lib/prisma-client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/**
 * Lazily creates the web/API Prisma client. Keeping this lazy means importing
 * pure modules (crypto, validation, tests) never opens a database pool.
 */
export function getPrisma(): PrismaClient {
  if (!globalForPrisma.prisma) {
    const env = getServerEnv();
    globalForPrisma.prisma = createPrismaClient(env.DATABASE_URL, {
      maxConnections: env.DATABASE_POOL_MAX,
    });
  }
  return globalForPrisma.prisma;
}
