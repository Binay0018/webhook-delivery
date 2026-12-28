import { describe, expect, test } from "@jest/globals";
import {
  classifyIpLiteral,
  normalizeWebhookUrl,
  WebhookUrlError,
} from "@/lib/security/webhook-url";

const DEV_LOCALHOST = { nodeEnv: "development", allowLocalhost: true } as const;

describe("normalizeWebhookUrl", () => {
  test("accepts and normalizes public HTTPS URLs", () => {
    expect(normalizeWebhookUrl("https://Example.com/hooks/orders?source=app")).toBe(
      "https://example.com/hooks/orders?source=app",
    );
    expect(normalizeWebhookUrl("https://93.184.216.34/webhook")).toBe(
      "https://93.184.216.34/webhook",
    );
    expect(normalizeWebhookUrl("https://[2606:4700:4700::1111]/hook")).toBe(
      "https://[2606:4700:4700::1111]/hook",
    );
  });

  test.each([
    "http://example.com/hook",
    "ftp://example.com/hook",
    "javascript:alert(1)",
    "not a url",
    "https://user:pass@example.com/hook",
    "https://user@example.com/hook",
    "https://example.com/hook#fragment",
    "https://localhost/hook",
    "https://intranet/hook",
    "https://service.local/hook",
    "https://metadata.google.internal/computeMetadata/v1/",
    "https://service.home.arpa/hook",
  ])("rejects %s by default", (url) => {
    expect(() => normalizeWebhookUrl(url)).toThrow(WebhookUrlError);
  });

  test.each([
    "https://10.0.0.1/hook",
    "https://172.16.5.4/hook",
    "https://192.168.1.20/hook",
    "https://169.254.169.254/latest/meta-data/",
    "https://100.64.0.1/hook",
    "https://127.0.0.1/hook",
    "https://0.0.0.0/hook",
    "https://224.0.0.1/hook",
    "https://198.18.0.1/hook",
    "https://192.0.2.10/hook",
    "https://198.51.100.10/hook",
    "https://203.0.113.10/hook",
    "https://255.255.255.255/hook",
  ])("blocks private/reserved IPv4 literal %s", (url) => {
    expect(() => normalizeWebhookUrl(url)).toThrow(WebhookUrlError);
  });

  test.each([
    "https://[::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://[::ffff:8.8.8.8]/hook",
    "https://[fe80::1]/hook",
    "https://[fc00::1]/hook",
    "https://[2001:db8::1]/hook",
    "https://[ff02::1]/hook",
    "https://[2002:7f00:1::1]/hook",
  ])("blocks loopback, mapped, private or reserved IPv6 literal %s", (url) => {
    expect(() => normalizeWebhookUrl(url)).toThrow(WebhookUrlError);
  });

  test("allows loopback only in non-production with explicit opt-in", () => {
    expect(normalizeWebhookUrl("http://localhost:3000/api/demo", DEV_LOCALHOST)).toBe(
      "http://localhost:3000/api/demo",
    );
    expect(normalizeWebhookUrl("http://127.0.0.1:4000/hook", DEV_LOCALHOST)).toBe(
      "http://127.0.0.1:4000/hook",
    );
    expect(normalizeWebhookUrl("http://[::1]:4000/hook", DEV_LOCALHOST)).toBe(
      "http://[::1]:4000/hook",
    );

    expect(() =>
      normalizeWebhookUrl("http://localhost:3000/hook", {
        nodeEnv: "development",
        allowLocalhost: false,
      }),
    ).toThrow(/ALLOW_LOCALHOST_WEBHOOKS=true/);

    expect(() =>
      normalizeWebhookUrl("http://localhost:3000/hook", {
        nodeEnv: "production",
        allowLocalhost: true,
      }),
    ).toThrow(/Loopback/);

    // Even with opt-in, non-loopback private targets stay blocked and public
    // URLs must still be HTTPS.
    expect(() =>
      normalizeWebhookUrl("http://example.com/hook", DEV_LOCALHOST),
    ).toThrow(/https/);
    expect(() =>
      normalizeWebhookUrl("https://10.0.0.1/hook", DEV_LOCALHOST),
    ).toThrow(WebhookUrlError);
  });

  test("classifies IP literals for reuse by the future send-time SSRF guard", () => {
    expect(classifyIpLiteral("127.0.0.1")).toBe("loopback");
    expect(classifyIpLiteral("::1")).toBe("loopback");
    expect(classifyIpLiteral("169.254.169.254")).toBe("blocked");
    expect(classifyIpLiteral("::ffff:10.0.0.1")).toBe("blocked");
    expect(classifyIpLiteral("8.8.8.8")).toBe("public");
    expect(classifyIpLiteral("example.com")).toBeNull();
  });
});
