import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { DemoReceiverMode, type PrismaClient } from "@/generated/prisma/client";
import { encryptSigningSecret, generateSigningSecret, parseEncryptionKey } from "@/lib/crypto/secrets";
import {
  signWebhookPayload,
  WEBHOOK_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@/lib/delivery/signature";
import {
  handleDemoReceiverWebhook,
  updateDemoReceiverMode,
} from "@/lib/demo/receiver-service";
import { AppError } from "@/lib/errors";
import { createPrismaClient } from "@/lib/prisma-client";
import { getIntegrationEnv } from "../helpers/integration";

describe("demo receiver (integration)", () => {
  const { databaseUrl } = getIntegrationEnv();
  const encryptionKey = parseEncryptionKey(process.env.ENCRYPTION_KEY!);
  let prisma: PrismaClient;
  const createdUserIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient(databaseUrl, { maxConnections: 5 });
  });

  afterAll(async () => {
    for (const userId of createdUserIds) {
      await prisma.demoReceiver.deleteMany({ where: { userId } });
      await prisma.endpoint.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    await prisma.$disconnect();
  });

  async function createReceiverFixture(mode: DemoReceiverMode = DemoReceiverMode.SUCCESS) {
    const userId = `demo-rx-user-${randomUUID()}`;
    createdUserIds.push(userId);
    const secret = generateSigningSecret();

    await prisma.user.create({
      data: {
        id: userId,
        name: "Demo Receiver Test",
        email: `${userId}@example.com`,
        emailVerified: true,
      },
    });

    const endpoint = await prisma.endpoint.create({
      data: {
        userId,
        name: "Demo Target",
        url: "https://example.com/demo",
        secrets: {
          create: {
            secretCiphertext: encryptSigningSecret(secret, encryptionKey),
          },
        },
      },
    });

    const receiver = await prisma.demoReceiver.create({
      data: {
        userId,
        endpointId: endpoint.id,
        token: `tok-${randomUUID()}`,
        mode,
      },
    });

    return { userId, endpoint, receiver, secret };
  }

  function buildHeaders(secret: string, webhookId: string, timestampSeconds: number, body: Buffer) {
    return new Headers({
      [WEBHOOK_ID_HEADER]: webhookId,
      [WEBHOOK_TIMESTAMP_HEADER]: String(timestampSeconds),
      [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload({
        messageId: webhookId,
        timestampSeconds,
        rawBody: body,
        secrets: [secret],
      }),
    });
  }

  it("verifies signature, rejects stale timestamps, and deduplicates only on SUCCESS", async () => {
    const { endpoint, receiver, secret } = await createReceiverFixture(DemoReceiverMode.SUCCESS);
    const rawBody = Buffer.from('{"type":"order.created"}', "utf8");
    const now = new Date("2027-01-01T00:00:00.000Z");
    const nowSeconds = Math.floor(now.getTime() / 1000);

    // Stale timestamp (> 5 minutes) rejected before HMAC
    const stale = await handleDemoReceiverWebhook({
      prisma,
      endpointId: endpoint.id,
      encryptionKey,
      headers: buildHeaders(secret, "evt-stale", nowSeconds - 301, rawBody),
      rawBody,
      now,
    });
    expect(stale.status).toBe(401);

    // First accept records receipt
    const first = await handleDemoReceiverWebhook({
      prisma,
      endpointId: endpoint.id,
      encryptionKey,
      headers: buildHeaders(secret, "evt-1", nowSeconds, rawBody),
      rawBody,
      now,
    });
    expect(first).toEqual({
      status: 200,
      body: { ok: true, duplicate: false, webhookId: "evt-1" },
    });

    // Valid duplicate returns 2xx without creating a second receipt
    const dup = await handleDemoReceiverWebhook({
      prisma,
      endpointId: endpoint.id,
      encryptionKey,
      headers: buildHeaders(secret, "evt-1", nowSeconds, rawBody),
      rawBody,
      now,
    });
    expect(dup).toEqual({
      status: 200,
      body: { ok: true, duplicate: true, webhookId: "evt-1" },
    });

    const receipts = await prisma.demoReceiverReceipt.count({
      where: { demoReceiverId: receiver.id },
    });
    expect(receipts).toBe(1);
  });

  it("records no dedup receipt on FAIL or TIMEOUT, and updates mode with tenant isolation", async () => {
    const { userId, endpoint, receiver, secret } = await createReceiverFixture(DemoReceiverMode.FAIL);
    const rawBody = Buffer.from('{"type":"order.failed"}', "utf8");
    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);

    const failRes = await handleDemoReceiverWebhook({
      prisma,
      endpointId: endpoint.id,
      encryptionKey,
      headers: buildHeaders(secret, "evt-fail", nowSeconds, rawBody),
      rawBody,
      now,
    });
    expect(failRes.status).toBe(500);

    // Switch to TIMEOUT via updateDemoReceiverMode
    const updated = await updateDemoReceiverMode({
      prisma,
      userId,
      endpointId: endpoint.id,
      body: { mode: DemoReceiverMode.TIMEOUT },
    });
    expect(updated.mode).toBe(DemoReceiverMode.TIMEOUT);

    const timeoutRes = await handleDemoReceiverWebhook({
      prisma,
      endpointId: endpoint.id,
      encryptionKey,
      headers: buildHeaders(secret, "evt-timeout", nowSeconds, rawBody),
      rawBody,
      now,
      timeoutDelayMs: 10,
    });
    expect(timeoutRes.status).toBe(504);

    // Neither FAIL nor TIMEOUT recorded a receipt
    const receipts = await prisma.demoReceiverReceipt.count({
      where: { demoReceiverId: receiver.id },
    });
    expect(receipts).toBe(0);

    // Cross-tenant update returns 404
    await expect(
      updateDemoReceiverMode({
        prisma,
        userId: "other-user-id",
        endpointId: endpoint.id,
        body: { mode: DemoReceiverMode.SUCCESS },
      }),
    ).rejects.toThrow(AppError);
  });
});
