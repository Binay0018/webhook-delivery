import { describe, expect, it } from "@jest/globals";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  DeliveryTimeoutError,
  MAX_RESPONSE_SNIPPET_BYTES,
  sendPinnedWebhookRequest,
  SsrfBlockedError,
} from "@/worker/ssrf-fetch";

describe("sendPinnedWebhookRequest", () => {
  it("blocks private/metadata/loopback DNS results without making an HTTP request", async () => {
    await expect(
      sendPinnedWebhookRequest({
        url: "https://hooks.example.com/webhook",
        body: Buffer.from("{}"),
        headers: { "Content-Type": "application/json" },
        nodeEnv: "production",
        allowLocalhost: false,
        dnsLookup: async () => [{ address: "169.254.169.254", family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      sendPinnedWebhookRequest({
        url: "https://hooks.example.com/webhook",
        body: Buffer.from("{}"),
        headers: { "Content-Type": "application/json" },
        nodeEnv: "development",
        allowLocalhost: false,
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);
  });

  it("pins the vetted IP, rejects redirects, and truncates long responses", async () => {
    let seenPath = "";
    const server = http.createServer((req, res) => {
      seenPath = req.url ?? "";
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/final" });
        res.end("Redirecting");
        return;
      }
      if (req.url === "/slow") {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200);
            res.end("ok");
          }
        }, 300);
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("x".repeat(MAX_RESPONSE_SNIPPET_BYTES + 200));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const ok = await sendPinnedWebhookRequest({
        url: `http://localhost:${port}/hook`,
        body: Buffer.from('{"ok":true}'),
        headers: { "Content-Type": "application/json" },
        nodeEnv: "development",
        allowLocalhost: true,
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      });
      expect(ok.status).toBe(200);
      expect(ok.pinnedIp).toBe("127.0.0.1");
      expect(ok.responseSnippet.length).toBe(MAX_RESPONSE_SNIPPET_BYTES);
      expect(seenPath).toBe("/hook");

      const redir = await sendPinnedWebhookRequest({
        url: `http://127.0.0.1:${port}/redirect`,
        body: Buffer.from("{}"),
        headers: { "Content-Type": "application/json" },
        nodeEnv: "development",
        allowLocalhost: true,
      });
      expect(redir.status).toBe(302);
      expect(seenPath).toBe("/redirect");

      await expect(
        sendPinnedWebhookRequest({
          url: `http://127.0.0.1:${port}/slow`,
          body: Buffer.from("{}"),
          headers: { "Content-Type": "application/json" },
          nodeEnv: "development",
          allowLocalhost: true,
          timeoutMs: 80,
        }),
      ).rejects.toThrow(DeliveryTimeoutError);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("resolves once and pins the vetted IP even if a later DNS answer would rebind", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end("pinned");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    let lookupCalls = 0;
    try {
      const res = await sendPinnedWebhookRequest({
        url: `http://localhost:${port}/rebind`,
        body: Buffer.from("{}"),
        headers: { "Content-Type": "application/json" },
        nodeEnv: "development",
        allowLocalhost: true,
        dnsLookup: async () => {
          lookupCalls += 1;
          // First answer is allowed loopback; any second lookup would be
          // cloud metadata, simulating an attacker flipping DNS mid-request.
          return lookupCalls === 1
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }];
        },
      });

      expect(res.status).toBe(200);
      expect(res.pinnedIp).toBe("127.0.0.1");
      expect(lookupCalls).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
