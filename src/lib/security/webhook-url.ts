import { isIP } from "node:net";

export interface WebhookUrlValidationOptions {
  /** Defaults to process.env.NODE_ENV ?? "development". */
  nodeEnv?: string;
  /** Defaults to false; must also be non-production to allow loopback. */
  allowLocalhost?: boolean;
}

export type IpLiteralClass = "public" | "loopback" | "blocked";

/**
 * Creation-time validation for endpoint URLs.
 *
 * This catches bad schemes, credentials, and literal private/reserved IPs.
 * It does NOT resolve DNS: the worker will resolve and vet every address again
 * at send time and pin the vetted address to prevent DNS rebinding.
 */
export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".home.arpa",
  ".intranet",
  ".corp",
];

const IPV4_PUBLIC_EXCEPTIONS = new Set([
  "192.0.0.9",
  "192.0.0.10",
]);

export function classifyIpLiteral(host: string): IpLiteralClass | null {
  const normalized = stripIpv6Brackets(host);
  const family = isIP(normalized);
  if (family === 4) {
    return classifyIpv4(normalized);
  }
  if (family === 6) {
    return classifyIpv6(normalized);
  }
  return null;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function parseIpv4(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function classifyIpv4(host: string): IpLiteralClass {
  const octets = parseIpv4(host);
  if (!octets) return "blocked";
  const [a, b, c] = octets;

  if (a === 127) return "loopback";
  if (
    a === 0 || // "this" network / unspecified
    a === 10 || // private
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
    (a === 169 && b === 254) || // link-local + cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0 && c === 0) || // IETF protocol assignments 192.0.0.0/24
    (a === 192 && b === 0 && c === 2) || // TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // deprecated 6to4 relay anycast
    (a === 192 && b === 168) || // private
    (a === 198 && (b === 18 || b === 19)) || // benchmarking 198.18.0.0/15
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast 224/4 + reserved 240/4 + broadcast
  ) {
    if (IPV4_PUBLIC_EXCEPTIONS.has(host)) return "public";
    return "blocked";
  }

  return "public";
}

function parseIpv6(host: string): number[] | null {
  const lower = host.toLowerCase();
  if (lower.includes("%")) return null; // zone identifiers are never allowed

  let normalized = lower;

  // Convert an embedded dotted IPv4 tail (e.g. ::ffff:127.0.0.1) to hex groups.
  const lastColon = normalized.lastIndexOf(":");
  if (lastColon !== -1) {
    const tail = normalized.slice(lastColon + 1);
    if (tail.includes(".")) {
      const octets = parseIpv4(tail);
      if (!octets) return null;
      const high = ((octets[0] << 8) | octets[1]).toString(16);
      const low = ((octets[2] << 8) | octets[3]).toString(16);
      normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
    }
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 0) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
  }

  if (groups.length !== 8) return null;
  const words: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    words.push(Number.parseInt(group, 16));
  }
  return words;
}

function classifyIpv6(host: string): IpLiteralClass {
  const words = parseIpv6(host);
  if (!words) return "blocked";

  const [w0, w1, w2, w3, w4, w5, w6, w7] = words;

  // :: and ::1
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0) {
    return w7 === 1 ? "loopback" : "blocked";
  }

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) forms are blocked
  // outright, even for public IPv4 addresses, to avoid parser-differential SSRF.
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0) {
    if (w5 === 0xffff || w5 === 0) return "blocked";
  }

  // NAT64 well-known prefix 64:ff9b::/96 can embed arbitrary IPv4 destinations.
  if (w0 === 0x0064 && w1 === 0xff9b && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0) {
    return "blocked";
  }

  // Link-local fe80::/10, site-local fec0::/10, unique-local fc00::/7, multicast ff00::/8.
  if ((w0 & 0xffc0) === 0xfe80) return "blocked";
  if ((w0 & 0xffc0) === 0xfec0) return "blocked";
  if ((w0 & 0xfe00) === 0xfc00) return "blocked";
  if ((w0 & 0xff00) === 0xff00) return "blocked";

  // Documentation 2001:db8::/32, Teredo 2001::/32, ORCHID 2001:10::/28 and
  // 2001:20::/28, 6to4 2002::/16, and 3fff::/20 documentation.
  if (w0 === 0x2001 && (w1 === 0x0db8 || w1 === 0x0000 || (w1 & 0xfff0) === 0x0010 || (w1 & 0xfff0) === 0x0020)) {
    return "blocked";
  }
  if (w0 === 0x2002) return "blocked";
  if ((w0 & 0xfff0) === 0x3ff0) return "blocked";

  // Only global unicast 2000::/3 is allowed for literal IPv6 endpoint hosts.
  if ((w0 & 0xe000) !== 0x2000) return "blocked";

  // 2001:4860:4860::8888, 2606:4700:4700::1111 etc. are public.
  return "public";
}

function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

function isLoopbackHostname(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

function isBlockedHostname(host: string): boolean {
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  // Single-label hostnames resolve via local/search DNS and are never valid
  // public webhook destinations (localhost is handled separately).
  if (!host.includes(".") && !host.includes(":")) return true;
  return false;
}

/**
 * Validates and normalizes a customer webhook URL. Throws WebhookUrlError with
 * a user-safe message. Callers map it to a 422 response.
 */
export function normalizeWebhookUrl(
  rawUrl: string,
  options: WebhookUrlValidationOptions = {},
): string {
  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? "development";
  const allowLoopback = nodeEnv !== "production" && options.allowLocalhost === true;

  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new WebhookUrlError("Enter a valid absolute URL.");
  }

  if (url.username !== "" || url.password !== "") {
    throw new WebhookUrlError("Webhook URLs must not contain embedded credentials.");
  }
  if (url.hash !== "") {
    throw new WebhookUrlError("Webhook URLs must not contain a fragment.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new WebhookUrlError("Webhook URLs must use https://.");
  }

  const host = normalizeHostname(url.hostname);
  if (!host) {
    throw new WebhookUrlError("Webhook URL must include a hostname.");
  }

  const ipClass = classifyIpLiteral(host);
  const loopbackHostname = ipClass === null && isLoopbackHostname(host);

  if (ipClass === "loopback" || loopbackHostname) {
    if (!allowLoopback) {
      throw new WebhookUrlError(
        "Loopback webhook targets are allowed only in non-production with ALLOW_LOCALHOST_WEBHOOKS=true.",
      );
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new WebhookUrlError("Webhook URLs must use https://.");
    }
    return url.href;
  }

  if (url.protocol !== "https:") {
    throw new WebhookUrlError("Webhook URLs must use https://.");
  }

  if (ipClass === "blocked") {
    throw new WebhookUrlError("Webhook URL targets a private, loopback, or reserved address.");
  }
  if (ipClass === null && isBlockedHostname(host)) {
    throw new WebhookUrlError("Webhook URL targets a private or non-public hostname.");
  }

  return url.href;
}
