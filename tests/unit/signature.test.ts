import { describe, expect, it } from "@jest/globals";
import {
  computeWebhookSignature,
  signWebhookPayload,
  verifyWebhookSignature,
} from "@/lib/delivery/signature";

describe("webhook HMAC-SHA256 signatures", () => {
  const secret1 = "whsec_primary_secret_value_123456";
  const secret2 = "whsec_previous_secret_value_654321";
  const messageId = "evt-123";
  const rawBody = Buffer.from('{"type":"order.created","payload":{"id":"ord_1"}}', "utf8");
  const nowSeconds = 1_800_000_000;

  it("signs id.timestamp.rawBody and verifies with primary or overlap secret", () => {
    const header = signWebhookPayload({
      messageId,
      timestampSeconds: nowSeconds,
      rawBody,
      secrets: [secret1, secret2],
    });

    expect(header.split(",")).toHaveLength(2);

    const okBoth = verifyWebhookSignature({
      messageId,
      timestampHeader: String(nowSeconds),
      signatureHeader: header,
      rawBody,
      secrets: [secret1, secret2],
      nowSeconds,
    });
    expect(okBoth).toEqual({ ok: true, timestampSeconds: nowSeconds });

    const okSecondOnly = verifyWebhookSignature({
      messageId,
      timestampHeader: String(nowSeconds),
      signatureHeader: header,
      rawBody,
      secrets: [secret2],
      nowSeconds,
    });
    expect(okSecondOnly).toEqual({ ok: true, timestampSeconds: nowSeconds });
  });

  it("rejects timestamps more than 300s off even if HMAC would match", () => {
    const staleTs = nowSeconds - 301;
    const sig = `v1=${computeWebhookSignature(secret1, messageId, staleTs, rawBody)}`;

    const res = verifyWebhookSignature({
      messageId,
      timestampHeader: String(staleTs),
      signatureHeader: sig,
      rawBody,
      secrets: [secret1],
      nowSeconds,
    });
    expect(res).toEqual({ ok: false, reason: "timestamp_out_of_range" });

    const futureTs = nowSeconds + 301;
    const futureSig = `v1=${computeWebhookSignature(secret1, messageId, futureTs, rawBody)}`;
    const futureRes = verifyWebhookSignature({
      messageId,
      timestampHeader: String(futureTs),
      signatureHeader: futureSig,
      rawBody,
      secrets: [secret1],
      nowSeconds,
    });
    expect(futureRes).toEqual({ ok: false, reason: "timestamp_out_of_range" });
  });

  it("rejects tampered bodies or wrong secrets", () => {
    const sig = signWebhookPayload({
      messageId,
      timestampSeconds: nowSeconds,
      rawBody,
      secrets: [secret1],
    });

    const tampered = verifyWebhookSignature({
      messageId,
      timestampHeader: String(nowSeconds),
      signatureHeader: sig,
      rawBody: Buffer.from('{"type":"order.created","payload":{"id":"ord_2"}}', "utf8"),
      secrets: [secret1],
      nowSeconds,
    });
    expect(tampered).toEqual({ ok: false, reason: "signature_mismatch" });
  });
});
