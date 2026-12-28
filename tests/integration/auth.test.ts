import { createHmac, randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import type { PrismaClient } from "@/generated/prisma/client";
import { createAuth, getAuth } from "@/lib/auth";
import { getPrisma } from "@/lib/db";
import { createPrismaClient } from "@/lib/prisma-client";
import { parseEnv } from "@/lib/env";
import { POST as createApiKeyPOST } from "@/app/api/api-keys/route";
import { GET as authRouteGET } from "@/app/api/auth/[...all]/route";
import { GET as listEndpointsGET } from "@/app/api/endpoints/route";
import { getIntegrationEnv } from "../helpers/integration";

jest.setTimeout(30_000);

const APP_URL = "http://localhost:3000";
const TEST_AUTH_ENV = {
  APP_URL,
  BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789abcdef",
  GITHUB_CLIENT_ID: "test-github-client-id",
  GITHUB_CLIENT_SECRET: "test-github-client-secret",
  GOOGLE_CLIENT_ID: "test-google-client-id",
  GOOGLE_CLIENT_SECRET: "test-google-client-secret",
} as const;

let prisma: PrismaClient;
const createdUserIds: string[] = [];

async function createAuthTestUser(options: {
  emailPrefix: string;
  localEmailVerified?: boolean;
}): Promise<{ id: string; email: string }> {
  const id = `test-auth-${randomUUID()}`;
  const email = `${options.emailPrefix}-${randomUUID()}@example.test`;
  await prisma.user.create({
    data: {
      id,
      name: "Auth Link Test User",
      email,
      emailVerified: options.localEmailVerified ?? true,
      isDemo: false,
    },
  });
  createdUserIds.push(id);
  return { id, email };
}

async function runOAuthSignIn(
  auth: ReturnType<typeof createAuth>,
  options: {
    email: string;
    providerEmailVerified: boolean;
    providerId?: string;
  },
) {
  const accountId = `oauth-${randomUUID()}`;
  const context = await auth.$context;
  const result = await handleOAuthUserInfo({ context } as never, {
    userInfo: {
      id: `provider-user-${accountId}`,
      name: "OAuth Test User",
      email: options.email,
      emailVerified: options.providerEmailVerified,
      image: null,
    },
    account: {
      providerId: options.providerId ?? "github",
      accountId,
      accessToken: "test-access-token",
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      scope: "read:user",
    },
    callbackURL: "/dashboard",
  });
  return { result, accountId, providerId: options.providerId ?? "github" };
}

function buildSessionCookie(
  token: string,
  secret: string,
  appUrl: string,
): string {
  const signature = createHmac("sha256", secret).update(token).digest("base64");
  const prefix = appUrl.startsWith("https://") ? "__Secure-" : "";
  return `${prefix}better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

beforeAll(() => {
  const env = getIntegrationEnv();
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 3 });
});

afterEach(async () => {
  if (createdUserIds.length > 0) {
    // Cascades to sessions and accounts.
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    createdUserIds.length = 0;
  }
});

afterAll(async () => {
  await prisma.$disconnect();
  // Close the singleton pool used by getAuth()/route handlers so Jest exits cleanly.
  await getPrisma().$disconnect();
});

describe("Better Auth OAuth routes", () => {
  test("initializes with the Prisma adapter and returns null session for anonymous requests", async () => {
    const auth = createAuth({ prisma, env: TEST_AUTH_ENV });
    const response = await auth.handler(
      new Request(`${APP_URL}/api/auth/get-session`, { method: "GET" }),
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  });

  test("starts GitHub and Google OAuth redirects with the configured callback URLs", async () => {
    const auth = createAuth({ prisma, env: TEST_AUTH_ENV });

    for (const provider of ["github", "google"] as const) {
      const response = await auth.handler(
        new Request(`${APP_URL}/api/auth/sign-in/social`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP_URL,
            host: "localhost:3000",
          },
          body: JSON.stringify({ provider, callbackURL: "/dashboard" }),
        }),
      );

      expect(response.status).toBe(200);
      const body = (await response.json()) as { url?: string; redirect?: boolean };
      expect(body.redirect).toBe(true);
      expect(body.url).toBeDefined();

      const authorizeUrl = new URL(body.url as string);
      expect(
        provider === "github"
          ? authorizeUrl.hostname.endsWith("github.com")
          : authorizeUrl.hostname.endsWith("google.com"),
      ).toBe(true);
      expect(authorizeUrl.searchParams.get("client_id")).toBe(
        provider === "github" ? TEST_AUTH_ENV.GITHUB_CLIENT_ID : TEST_AUTH_ENV.GOOGLE_CLIENT_ID,
      );
      expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(
        `${APP_URL}/api/auth/callback/${provider}`,
      );
    }
  });

  test("serves the Next.js auth route handler and protects API routes without a session", async () => {
    const authResponse = await authRouteGET(
      new Request(`${APP_URL}/api/auth/get-session`, { method: "GET" }) as never,
    );
    expect(authResponse.status).toBe(200);
    expect(await authResponse.json()).toBeNull();

    const endpointsResponse = await listEndpointsGET(
      new Request(`${APP_URL}/api/endpoints`, { method: "GET" }) as never,
    );
    expect(endpointsResponse.status).toBe(401);
    expect(await endpointsResponse.json()).toEqual({
      error: { code: "unauthorized", message: "Authentication required." },
    });
  });
});

describe("Account linking policy", () => {
  test("implicitly links an OAuth account when the matching provider and local emails are verified", async () => {
    const auth = createAuth({ prisma, env: TEST_AUTH_ENV });
    const user = await createAuthTestUser({ emailPrefix: "link-verified" });

    const { result, providerId, accountId } = await runOAuthSignIn(auth, {
      email: user.email,
      providerEmailVerified: true,
    });

    expect(result.error).toBeNull();
    expect(result.isRegister).toBe(false);
    expect(result.data?.user.id).toBe(user.id);
    expect(result.data?.session.userId).toBe(user.id);

    const account = await prisma.account.findUnique({
      where: { providerId_accountId: { providerId, accountId } },
    });
    expect(account?.userId).toBe(user.id);
    expect(await prisma.user.count({ where: { email: user.email } })).toBe(1);
  });

  test("does not link when the provider email is unverified", async () => {
    const auth = createAuth({ prisma, env: TEST_AUTH_ENV });
    const user = await createAuthTestUser({ emailPrefix: "link-provider-unverified" });

    const { result, providerId, accountId } = await runOAuthSignIn(auth, {
      email: user.email,
      providerEmailVerified: false,
    });

    expect(result.error).toBe("account not linked");
    expect(result.data).toBeNull();
    expect(
      await prisma.account.findUnique({
        where: { providerId_accountId: { providerId, accountId } },
      }),
    ).toBeNull();
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.user.count({ where: { email: user.email } })).toBe(1);
  });

  test("does not link when the existing local user email is unverified", async () => {
    const auth = createAuth({ prisma, env: TEST_AUTH_ENV });
    const user = await createAuthTestUser({
      emailPrefix: "link-local-unverified",
      localEmailVerified: false,
    });

    const { result, providerId, accountId } = await runOAuthSignIn(auth, {
      email: user.email,
      providerEmailVerified: true,
    });

    expect(result.error).toBe("account not linked");
    expect(result.data).toBeNull();
    expect(
      await prisma.account.findUnique({
        where: { providerId_accountId: { providerId, accountId } },
      }),
    ).toBeNull();
    expect(await prisma.session.count({ where: { userId: user.id } })).toBe(0);
    expect(await prisma.user.count({ where: { email: user.email } })).toBe(1);
  });
});

describe("Session mutation Origin verification", () => {
  test("rejects foreign Origins with 403 on auth and management mutations, and allows APP_URL", async () => {
    const runtimeEnv = parseEnv(process.env);
    const auth = getAuth();
    const user = await createAuthTestUser({ emailPrefix: "origin-check" });

    const context = await auth.$context;
    const session = await context.internalAdapter.createSession(user.id);
    const cookie = buildSessionCookie(
      session.token,
      runtimeEnv.BETTER_AUTH_SECRET,
      runtimeEnv.APP_URL,
    );
    const host = new URL(runtimeEnv.APP_URL).host;

    // Sanity check that the signed session cookie authenticates the session.
    const sessionResponse = await auth.handler(
      new Request(`${runtimeEnv.APP_URL}/api/auth/get-session`, {
        method: "GET",
        headers: { cookie },
      }),
    );
    expect(sessionResponse.status).toBe(200);
    expect(((await sessionResponse.json()) as { user?: { id: string } }).user?.id).toBe(
      user.id,
    );

    // Better Auth's built-in originCheckMiddleware protects session mutations.
    const foreignSignOut = await auth.handler(
      new Request(`${runtimeEnv.APP_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          host,
          cookie,
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(foreignSignOut.status).toBe(403);
    expect(
      await prisma.session.findUnique({ where: { id: session.id } }),
    ).not.toBeNull();

    // Session-authenticated management mutations enforce the same rule.
    const foreignCreateKey = await createApiKeyPOST(
      new Request(`${runtimeEnv.APP_URL}/api/api-keys`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          host,
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Cross-origin key" }),
      }) as never,
    );
    expect(foreignCreateKey.status).toBe(403);
    expect(await foreignCreateKey.json()).toEqual({
      error: {
        code: "invalid_origin",
        message: "Request origin is not allowed.",
      },
    });
    expect(await prisma.apiKey.count({ where: { userId: user.id } })).toBe(0);

    const allowedCreateKey = await createApiKeyPOST(
      new Request(`${runtimeEnv.APP_URL}/api/api-keys`, {
        method: "POST",
        headers: {
          origin: runtimeEnv.APP_URL,
          host,
          cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Same-origin key" }),
      }) as never,
    );
    expect(allowedCreateKey.status).toBe(201);

    const allowedSignOut = await auth.handler(
      new Request(`${runtimeEnv.APP_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: {
          origin: runtimeEnv.APP_URL,
          host,
          cookie,
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
    expect(allowedSignOut.status).toBe(200);
    expect(
      await prisma.session.findUnique({ where: { id: session.id } }),
    ).toBeNull();
  });
});
