import { describe, expect, it } from "@jest/globals";
import { assertTrustedOrigin } from "@/lib/api/route";

const appOrigin = new URL(process.env.APP_URL!).origin;

function request(method: string, origin?: string): Request {
  return new Request(`${appOrigin}/api/endpoints`, {
    method,
    headers: origin ? { origin } : {},
  });
}

describe("assertTrustedOrigin", () => {
  it("rejects a foreign origin with 403", () => {
    expect(() =>
      assertTrustedOrigin(request("POST", "https://evil.example")),
    ).toThrow(expect.objectContaining({ status: 403 }));
  });

  it("rejects a mutation with no origin", () => {
    expect(() => assertTrustedOrigin(request("POST"))).toThrow();
  });

  it("allows the app's own origin", () => {
    expect(() =>
      assertTrustedOrigin(request("POST", appOrigin)),
    ).not.toThrow();
  });

  it("does not check read requests", () => {
    expect(() => assertTrustedOrigin(request("GET"))).not.toThrow();
  });
});
