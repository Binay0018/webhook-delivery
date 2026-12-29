import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import {
  classifyIpLiteral,
  normalizeWebhookUrl,
  WebhookUrlError,
} from "@/lib/security/webhook-url";

export const DEFAULT_DELIVERY_TIMEOUT_MS = 5_000;
export const MAX_RESPONSE_SNIPPET_BYTES = 512;

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export class DeliveryTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs}ms`);
    this.name = "DeliveryTimeoutError";
  }
}

export type DnsLookupAll = (
  hostname: string,
) => Promise<Array<{ address: string; family: 4 | 6 }>>;

async function defaultDnsLookupAll(
  hostname: string,
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const results = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function assertAllowedIp(
  ip: string,
  options: { nodeEnv: string; allowLocalhost: boolean },
): void {
  const ipClass = classifyIpLiteral(ip);
  if (ipClass === "public") return;
  if (ipClass === "loopback" && options.nodeEnv !== "production" && options.allowLocalhost) {
    return;
  }
  throw new SsrfBlockedError(`Resolved IP address is blocked by SSRF policy (${ipClass ?? "invalid"}).`);
}

export interface PinnedWebhookRequestOptions {
  url: string;
  body: Uint8Array;
  headers: Record<string, string>;
  timeoutMs?: number;
  nodeEnv?: string;
  allowLocalhost?: boolean;
  dnsLookup?: DnsLookupAll;
}

export interface PinnedWebhookResponse {
  status: number;
  latencyMs: number;
  responseSnippet: string;
  pinnedIp: string;
}

/**
 * Resolves DNS at send time, vets every returned IP against SSRF rules, and
 * pins the vetted IP directly into the HTTP(S) socket lookup so DNS rebinding
 * cannot occur between check and connect. Never follows redirects or uses proxies.
 *
 * A single deadline covers DNS lookup, connect, headers, and body read. The
 * timer is cleared when the request settles.
 */
export async function sendPinnedWebhookRequest(
  options: PinnedWebhookRequestOptions,
): Promise<PinnedWebhookResponse> {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const allowLocalhost = options.allowLocalhost ?? false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_DELIVERY_TIMEOUT_MS;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookupAll;
  const startedAt = Date.now();

  return await new Promise<PinnedWebhookResponse>((resolve, reject) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let activeRequest: http.ClientRequest | undefined;
    let activeResponse: http.IncomingMessage | undefined;

    const clearDeadline = () => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
    };

    const finishError = (error: unknown) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const finishSuccess = (response: PinnedWebhookResponse) => {
      if (settled) return;
      settled = true;
      clearDeadline();
      resolve(response);
    };

    deadlineTimer = setTimeout(() => {
      if (settled) return;
      finishError(new DeliveryTimeoutError(timeoutMs));
      activeRequest?.destroy();
      activeResponse?.destroy();
    }, timeoutMs);

    const execute = async () => {
      let normalizedUrl: string;
      try {
        normalizedUrl = normalizeWebhookUrl(options.url, { nodeEnv, allowLocalhost });
      } catch (error) {
        finishError(error instanceof WebhookUrlError ? new SsrfBlockedError(error.message) : error);
        return;
      }

      if (settled) return;

      const parsed = new URL(normalizedUrl);
      const rawHost = parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
        ? parsed.hostname.slice(1, -1)
        : parsed.hostname;

      const literalClass = classifyIpLiteral(rawHost);
      let pinnedIp: string;
      let pinnedFamily: 4 | 6;

      if (literalClass !== null) {
        try {
          assertAllowedIp(rawHost, { nodeEnv, allowLocalhost });
        } catch (error) {
          finishError(error);
          return;
        }
        pinnedIp = rawHost;
        pinnedFamily = rawHost.includes(":") ? 6 : 4;
      } else {
        let resolved: Array<{ address: string; family: 4 | 6 }>;
        try {
          resolved = await dnsLookup(rawHost);
        } catch (error) {
          finishError(error);
          return;
        }
        if (settled) return;
        if (resolved.length === 0) {
          finishError(new SsrfBlockedError("DNS resolution returned no addresses."));
          return;
        }
        try {
          for (const entry of resolved) {
            assertAllowedIp(entry.address, { nodeEnv, allowLocalhost });
          }
        } catch (error) {
          finishError(error);
          return;
        }
        pinnedIp = resolved[0].address;
        pinnedFamily = resolved[0].family;
      }

      const transport = parsed.protocol === "https:" ? https : http;

      const pinnedLookup = (
        _hostname: string,
        optsOrCb: unknown,
        maybeCb?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void,
      ) => {
        const cb = typeof optsOrCb === "function" ? (optsOrCb as typeof maybeCb) : maybeCb;
        const opts = typeof optsOrCb === "object" && optsOrCb !== null ? (optsOrCb as dns.LookupOptions) : {};
        if (!cb) return;
        if (opts.all) {
          cb(null, [{ address: pinnedIp, family: pinnedFamily }]);
        } else {
          cb(null, pinnedIp, pinnedFamily);
        }
      };

      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: rawHost,
          port: parsed.port ? Number(parsed.port) : undefined,
          path: `${parsed.pathname}${parsed.search}`,
          method: "POST",
          headers: {
            ...options.headers,
            "Content-Length": String(options.body.byteLength),
          },
          agent: false,
          lookup: pinnedLookup as unknown as typeof dns.lookup,
        },
        (res) => {
          activeResponse = res;
          const chunks: Buffer[] = [];
          let collected = 0;

          res.on("data", (chunk: Buffer) => {
            if (collected < MAX_RESPONSE_SNIPPET_BYTES) {
              const remaining = MAX_RESPONSE_SNIPPET_BYTES - collected;
              chunks.push(chunk.subarray(0, remaining));
              collected += Math.min(chunk.length, remaining);
            }
            if (collected >= MAX_RESPONSE_SNIPPET_BYTES) {
              res.destroy();
            }
          });

          const finalize = () => {
            if (settled) return;
            const snippet = Buffer.concat(chunks)
              .toString("utf8")
              .replace(/[\r\n]+/g, " ")
              .trim();
            finishSuccess({
              status: res.statusCode ?? 0,
              latencyMs: Math.max(0, Date.now() - startedAt),
              responseSnippet: snippet,
              pinnedIp,
            });
          };

          res.on("end", finalize);
          res.on("close", finalize);
          res.on("error", finishError);
        },
      );

      activeRequest = req;
      req.on("error", finishError);
      req.end(Buffer.from(options.body));
    };

    void execute();
  });
}
