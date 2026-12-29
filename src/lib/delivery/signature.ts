import { createHmac, timingSafeEqual } from "node:crypto";

export const WEBHOOK_SIGNATURE_TOLERANCE_SECONDS = 300;
export const WEBHOOK_ID_HEADER = "x-webhook-id";
export const WEBHOOK_TIMESTAMP_HEADER = "x-webhook-timestamp";
export const WEBHOOK_SIGNATURE_HEADER = "x-webhook-signature";

export interface SignWebhookInput {
  messageId: string;
  timestampSeconds: number;
  rawBody: Uint8Array;
  secrets: readonly string[];
}

export function computeWebhookSignature(
  secret: string,
  messageId: string,
  timestampSeconds: number,
  rawBody: Uint8Array,
): string {
  const prefix = Buffer.from(`${messageId}.${timestampSeconds}.`, "utf8");
  const signedBytes = Buffer.concat([prefix, rawBody]);
  return createHmac("sha256", secret).update(signedBytes).digest("hex");
}

/**
 * Signs a webhook payload with all unexpired endpoint secrets.
 * Format: "v1=<hex>,v1=<hex>"
 */
export function signWebhookPayload(input: SignWebhookInput): string {
  if (input.secrets.length === 0) {
    throw new Error("At least one signing secret is required.");
  }
  return input.secrets
    .map(
      (secret) =>
        `v1=${computeWebhookSignature(secret, input.messageId, input.timestampSeconds, input.rawBody)}`,
    )
    .join(",");
}

export function parseV1Signatures(headerValue: string | null | undefined): string[] {
  if (!headerValue) return [];
  const digests: string[] = [];
  for (const part of headerValue.split(",")) {
    const trimmed = part.trim();
    if (!trimmed.startsWith("v1=")) continue;
    const hex = trimmed.slice(3).trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(hex)) {
      digests.push(hex);
    }
  }
  return digests;
}

export type SignatureVerificationFailure =
  | "missing_timestamp"
  | "invalid_timestamp"
  | "timestamp_out_of_range"
  | "missing_signature"
  | "signature_mismatch";

export type SignatureVerificationResult =
  | { ok: true; timestampSeconds: number }
  | { ok: false; reason: SignatureVerificationFailure };

export interface VerifyWebhookSignatureInput {
  messageId: string;
  timestampHeader: string | null | undefined;
  signatureHeader: string | null | undefined;
  rawBody: Uint8Array;
  secrets: readonly string[];
  nowSeconds?: number;
  toleranceSeconds?: number;
}

/**
 * Verifies X-Webhook-Timestamp (within ±300s by default) BEFORE computing HMAC,
 * then checks X-Webhook-Signature against all unexpired secrets in constant time.
 */
export function verifyWebhookSignature(
  input: VerifyWebhookSignatureInput,
): SignatureVerificationResult {
  const rawTimestamp = input.timestampHeader?.trim();
  if (!rawTimestamp) {
    return { ok: false, reason: "missing_timestamp" };
  }
  if (!/^\d+$/.test(rawTimestamp)) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  const timestampSeconds = Number(rawTimestamp);
  if (!Number.isSafeInteger(timestampSeconds)) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  const nowSeconds = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const toleranceSeconds = input.toleranceSeconds ?? WEBHOOK_SIGNATURE_TOLERANCE_SECONDS;

  if (Math.abs(nowSeconds - timestampSeconds) > toleranceSeconds) {
    return { ok: false, reason: "timestamp_out_of_range" };
  }

  const providedDigests = parseV1Signatures(input.signatureHeader);
  if (providedDigests.length === 0) {
    return { ok: false, reason: "missing_signature" };
  }

  for (const secret of input.secrets) {
    const expectedHex = computeWebhookSignature(
      secret,
      input.messageId,
      timestampSeconds,
      input.rawBody,
    );
    const expectedBuf = Buffer.from(expectedHex, "hex");

    for (const providedHex of providedDigests) {
      const providedBuf = Buffer.from(providedHex, "hex");
      if (
        expectedBuf.length === providedBuf.length &&
        timingSafeEqual(expectedBuf, providedBuf)
      ) {
        return { ok: true, timestampSeconds };
      }
    }
  }

  return { ok: false, reason: "signature_mismatch" };
}
