import { afterAll, describe, expect, test } from "@jest/globals";
import { GET } from "@/app/api/health/route";
import { getPrisma } from "@/lib/db";

describe("web health check", () => {
  afterAll(async () => {
    await getPrisma().$disconnect();
  });

  test("reports PostgreSQL health and disables caching", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, postgres: "ok" });
  });
});
