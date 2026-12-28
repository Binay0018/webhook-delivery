import type { PrismaClient } from "@/generated/prisma/client";
import { getServerEnv } from "@/lib/env";
import { createPrismaClient } from "@/lib/prisma-client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createAppPrismaClient(): PrismaClient {
  const env = getServerEnv();
  return createPrismaClient(env.DATABASE_URL, { maxConnections: env.DATABASE_POOL_MAX });
}

// Reuse one client across Next.js hot reloads and warm serverless invocations.
export const prisma: PrismaClient = globalForPrisma.prisma ?? createAppPrismaClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
