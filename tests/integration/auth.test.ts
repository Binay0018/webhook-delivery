import {
  afterAll,
  beforeAll,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import type { PrismaClient } from "@/generated/prisma/client";
import { createAuth } from "@/lib/auth";
import { createPrismaClient } from "@/lib/prisma-client";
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

beforeAll(() => {
  const env = getIntegrationEnv();
  prisma = createPrismaClient(env.databaseUrl, { maxConnections: 2 });
});

afterAll(async () => {
  await prisma.$disconnect();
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
