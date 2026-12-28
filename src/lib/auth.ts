import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import type { PrismaClient } from "@/generated/prisma/client";
import { getPrisma } from "@/lib/db";
import { getServerEnv, type ServerEnv } from "@/lib/env";

export type AuthEnv = Pick<
  ServerEnv,
  | "APP_URL"
  | "BETTER_AUTH_SECRET"
  | "GOOGLE_CLIENT_ID"
  | "GOOGLE_CLIENT_SECRET"
  | "GITHUB_CLIENT_ID"
  | "GITHUB_CLIENT_SECRET"
>;

export interface CreateAuthOptions {
  prisma: PrismaClient;
  env: AuthEnv;
}

/**
 * Builds the Better Auth instance. Injected from tests so OAuth configuration
 * and the Prisma adapter can be exercised without reading global env.
 */
export function createAuth({ prisma, env }: CreateAuthOptions) {
  return betterAuth({
    baseURL: env.APP_URL,
    secret: env.BETTER_AUTH_SECRET,
    // Better Auth's built-in origin check validates non-GET auth endpoints
    // (including sign-out and other session mutations) against this list.
    trustedOrigins: [env.APP_URL],
    advanced: {
      // Better Auth defaults origin checking off under NODE_ENV=test. Keep it
      // enabled in every environment so production behavior is exercised by
      // integration tests instead of silently diverging.
      disableOriginCheck: false,
    },
    database: prismaAdapter(prisma, { provider: "postgresql" }),
    account: {
      accountLinking: {
        enabled: true,
        // Deliberately do NOT add github/google to trustedProviders: a trusted
        // provider can implicitly link even when its email_verified claim is
        // false. With an empty list, both the incoming OAuth email and the
        // existing local user row must be verified before implicit linking.
        trustedProviders: [],
        requireLocalEmailVerified: true,
        allowDifferentEmails: false,
        allowUnlinkingAll: false,
      },
    },
    socialProviders: {
      ...(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
        ? {
            github: {
              clientId: env.GITHUB_CLIENT_ID,
              clientSecret: env.GITHUB_CLIENT_SECRET,
            },
          }
        : {}),
      ...(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
        ? {
            google: {
              clientId: env.GOOGLE_CLIENT_ID,
              clientSecret: env.GOOGLE_CLIENT_SECRET,
            },
          }
        : {}),
    },
    databaseHooks: {
      session: {
        create: {
          // Demo accounts are read-only and must never obtain a login session,
          // even if an OAuth provider returns the seeded demo email.
          before: async (session) => {
            const user = await prisma.user.findUnique({
              where: { id: session.userId },
              select: { isDemo: true },
            });
            if (user?.isDemo) return false;
          },
        },
      },
    },
  });
}

let cachedAuth: ReturnType<typeof createAuth> | undefined;

/**
 * Lazy singleton for route handlers and server components. Created on first
 * request so importing auth types or pure helpers never opens a database pool.
 */
export function getAuth(): ReturnType<typeof createAuth> {
  cachedAuth ??= createAuth({ prisma: getPrisma(), env: getServerEnv() });
  return cachedAuth;
}
