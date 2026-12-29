import { describe, expect, it } from "@jest/globals";
import nextConfig, { securityHeaders } from "../../next.config";
import { apiErrorResponse, getRequestId } from "@/lib/api/route";
import { AppError } from "@/lib/errors";

describe("production security headers and request correlation", () => {
  it("configures standalone output and baseline security headers", async () => {
    expect(nextConfig.output).toBe("standalone");
    expect(nextConfig.poweredByHeader).toBe(false);

    const rules = await nextConfig.headers?.();
    expect(rules).toHaveLength(1);
    expect(rules?.[0].headers).toEqual(securityHeaders);

    const headerKeys = securityHeaders.map((h) => h.key);
    expect(headerKeys).toContain("Strict-Transport-Security");
    expect(headerKeys).toContain("X-Content-Type-Options");
    expect(headerKeys).toContain("X-Frame-Options");
    expect(headerKeys).toContain("Referrer-Policy");
    expect(headerKeys).toContain("Permissions-Policy");
  });

  it("propagates valid x-request-id or generates one, and attaches it to error responses", () => {
    const reqWithId = new Request("http://localhost:3000/api/health", {
      headers: { "x-request-id": "req-abc-123" },
    });
    expect(getRequestId(reqWithId)).toBe("req-abc-123");

    const reqWithoutId = new Request("http://localhost:3000/api/health");
    const generated = getRequestId(reqWithoutId);
    expect(generated.length).toBeGreaterThan(10);

    const errRes = apiErrorResponse(new AppError(400, "bad_input", "Invalid"), "req-abc-123");
    expect(errRes.status).toBe(400);
    expect(errRes.headers.get("x-request-id")).toBe("req-abc-123");
  });
});
