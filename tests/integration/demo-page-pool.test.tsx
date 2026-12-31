/**
 * @jest-environment jsdom
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { PrismaClient } from "@/generated/prisma/client";
import { seedDemoData } from "@/lib/demo-seed";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

process.env.DATABASE_POOL_MAX = "3";

jest.mock("next/navigation", () => ({
  usePathname: () => "/demo",
  useRouter: () => ({
    push: jest.fn(),
    refresh: jest.fn(),
  }),
}));

interface QueryStats {
  active: number;
  maxActive: number;
  total: number;
  calls: Record<string, number>;
}

let mockPrisma: PrismaClient;
let mockStats: QueryStats;
let DemoDashboardPage: typeof import("@/app/demo/page").default;
let DashboardPage: typeof import("@/app/dashboard/page").default;

jest.mock("@/lib/db", () => ({
  getPrisma: () => mockPrisma,
}));

jest.mock("@/lib/auth-session", () => ({
  requireDashboardUser: async () => ({
    id: "demo-user",
    name: "Demo User",
    email: "demo@example.com",
    image: null,
    isDemo: true,
  }),
}));

function resetStats(): QueryStats {
  mockStats = { active: 0, maxActive: 0, total: 0, calls: {} };
  return mockStats;
}

function trackQueries(prisma: PrismaClient, stats: QueryStats): PrismaClient {
  async function track<T>(name: string, task: () => PromiseLike<T> | T): Promise<T> {
    stats.active += 1;
    stats.total += 1;
    stats.calls[name] = (stats.calls[name] ?? 0) + 1;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    try {
      return await task();
    } finally {
      stats.active -= 1;
    }
  }

  const delegates = new Map<PropertyKey, unknown>();

  return new Proxy(prisma, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof prop === "string" && prop.startsWith("$") && typeof value === "function") {
        return (...args: unknown[]) =>
          track(prop, () => value.apply(target, args));
      }
      if (typeof value === "function") {
        return value.bind(target);
      }
      if (value && typeof value === "object" && typeof prop === "string") {
        if (!delegates.has(prop)) {
          delegates.set(
            prop,
            new Proxy(value, {
              get(modelTarget, modelProp) {
                const modelValue = Reflect.get(modelTarget, modelProp, modelTarget);
                if (typeof modelProp === "string" && typeof modelValue === "function") {
                  return (...args: unknown[]) =>
                    track(`${prop}.${modelProp}`, () =>
                      modelValue.apply(modelTarget, args),
                    );
                }
                return modelValue;
              },
            }),
          );
        }
        return delegates.get(prop);
      }
      return value;
    },
  }) as PrismaClient;
}

describe("demo page data loading with a pool of 3", () => {
  let basePrisma: PrismaClient;

  beforeAll(async () => {
    const { databaseUrl } = getIntegrationEnv();
    basePrisma = createPrismaClient(databaseUrl, { maxConnections: 3 });
    await seedDemoData(basePrisma);
    resetStats();
    mockPrisma = trackQueries(basePrisma, mockStats);
    ({ default: DemoDashboardPage } = await import("@/app/demo/page"));
    ({ default: DashboardPage } = await import("@/app/dashboard/page"));
  }, 30_000);

  beforeEach(() => {
    mockStats.active = 0;
    mockStats.maxActive = 0;
    mockStats.total = 0;
    mockStats.calls = {};
  });

  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await basePrisma.$disconnect();
  });

  it("loads and renders demo data with bounded query concurrency and batched details", async () => {
    expect(process.env.DATABASE_POOL_MAX).toBe("3");

    const element = await DemoDashboardPage();

    expect(mockStats.total).toBeGreaterThan(0);
    expect(mockStats.maxActive).toBeLessThanOrEqual(2);
    // Details are loaded with one batched findMany instead of per-delivery N+1.
    expect(mockStats.calls["delivery.findFirst"] ?? 0).toBe(0);

    render(element);

    expect(
      screen.getByRole("heading", { level: 1, name: "Delivery Overview" }),
    ).toBeTruthy();
    expect(screen.getByText("Total deliveries (24h)")).toBeTruthy();
    expect(screen.getByText("18")).toBeTruthy();
    expect(
      screen.getByText(/Time windows are anchored to the newest demo delivery/),
    ).toBeTruthy();

    const inspectButtons = screen.getAllByRole("button", { name: "Inspect attempts" });
    expect(inspectButtons.length).toBeGreaterThan(0);
    fireEvent.click(inspectButtons[0]!);

    expect(await screen.findByText(/Event ID:/)).toBeTruthy();
    expect(screen.getByText(/Payload:/)).toBeTruthy();
  });

  it("loads and renders dashboard overview data with bounded query concurrency", async () => {
    const element = await DashboardPage();

    expect(mockStats.total).toBeGreaterThan(0);
    expect(mockStats.maxActive).toBeLessThanOrEqual(2);

    render(element);

    expect(
      screen.getByRole("heading", { level: 1, name: "Delivery Overview" }),
    ).toBeTruthy();
    expect(screen.getByText(/This demo account is read-only/)).toBeTruthy();
    expect(screen.getByText("Total deliveries (24h)")).toBeTruthy();
  });
});
