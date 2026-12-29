import { randomBytes } from "node:crypto";
import { z } from "zod";
import {
  DemoReceiverMode,
  Prisma,
  type PrismaClient,
} from "@/generated/prisma/client";
import { decryptSigningSecret } from "@/lib/crypto/secrets";
import {
  verifyWebhookSignature,
  WEBHOOK_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from "@/lib/delivery/signature";
import { notFoundError, parseInput } from "@/lib/errors";
import { assertUserCanMutate } from "@/lib/tenancy";

const DEFAULT_TIMEOUT_DELAY_MS = 6_000;

export const updateDemoReceiverModeSchema = z
  .object({
    mode: z.nativeEnum(DemoReceiverMode),
  })
  .strict();

function isUniqueConstraintViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface UpdateDemoReceiverModeInput {
  prisma: PrismaClient;
  userId: string;
  endpointId: string;
  body: unknown;
}

export async function updateDemoReceiverMode(input: UpdateDemoReceiverModeInput) {
  await assertUserCanMutate(input.prisma, input.userId);
  const parsed = parseInput(updateDemoReceiverModeSchema, input.body);

  const endpoint = await input.prisma.endpoint.findFirst({
    where: { id: input.endpointId, userId: input.userId },
    select: { id: true },
  });
  if (!endpoint) {
    throw notFoundError();
  }

  const receiver = await input.prisma.demoReceiver.upsert({
    where: { userId: input.userId },
    update: {
      endpointId: endpoint.id,
      mode: parsed.mode,
    },
    create: {
      userId: input.userId,
      endpointId: endpoint.id,
      token: `demo_${randomBytes(16).toString("hex")}`,
      mode: parsed.mode,
    },
    select: {
      id: true,
      endpointId: true,
      mode: true,
      updatedAt: true,
    },
  });

  return {
    id: receiver.id,
    endpointId: receiver.endpointId,
    mode: receiver.mode,
    updatedAt: receiver.updatedAt.toISOString(),
  };
}

export interface HandleDemoReceiverInput {
  prisma: PrismaClient;
  endpointId: string;
  encryptionKey: Uint8Array;
  headers: Headers;
  rawBody: Uint8Array;
  now?: Date;
  signal?: AbortSignal;
  timeoutDelayMs?: number;
}

export type DemoReceiverResult =
  | { status: 200; body: { ok: true; duplicate: boolean; webhookId: string } }
  | { status: 400 | 401 | 404 | 500 | 504; body: { error: { code: string; message: string } } };

/**
 * Handles an incoming webhook for a DemoReceiver endpoint:
 * 1. Verifies timestamp (±300s) before HMAC-SHA256 over id.timestamp.rawBody
 *    against all unexpired secrets.
 * 2. Applies the configured DemoReceiverMode (SUCCESS, FAIL, FAIL_ONCE, TIMEOUT).
 * 3. Records a PostgreSQL DemoReceiverReceipt ONLY after a successful accept;
 *    failure modes record nothing, and valid duplicates return 200.
 */
export async function handleDemoReceiverWebhook(
  input: HandleDemoReceiverInput,
): Promise<DemoReceiverResult> {
  const now = input.now ?? new Date();

  const receiver = await input.prisma.demoReceiver.findUnique({
    where: { endpointId: input.endpointId },
    include: {
      endpoint: {
        include: {
          secrets: {
            where: {
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            orderBy: { createdAt: "desc" },
          },
        },
      },
    },
  });

  if (!receiver) {
    return {
      status: 404,
      body: { error: { code: "not_found", message: "Demo receiver not found." } },
    };
  }

  const webhookId = input.headers.get(WEBHOOK_ID_HEADER)?.trim();
  if (!webhookId) {
    return {
      status: 400,
      body: { error: { code: "missing_webhook_id", message: "Missing X-Webhook-Id header." } },
    };
  }

  const secrets = receiver.endpoint.secrets.map((row) =>
    decryptSigningSecret(row.secretCiphertext, input.encryptionKey),
  );

  const verification = verifyWebhookSignature({
    messageId: webhookId,
    timestampHeader: input.headers.get(WEBHOOK_TIMESTAMP_HEADER),
    signatureHeader: input.headers.get(WEBHOOK_SIGNATURE_HEADER),
    rawBody: input.rawBody,
    secrets,
    nowSeconds: Math.floor(now.getTime() / 1000),
  });

  if (!verification.ok) {
    return {
      status: 401,
      body: {
        error: {
          code: verification.reason,
          message: `Webhook signature verification failed (${verification.reason}).`,
        },
      },
    };
  }

  if (receiver.mode === DemoReceiverMode.FAIL) {
    return {
      status: 500,
      body: {
        error: {
          code: "demo_simulated_failure",
          message: "Demo receiver is configured to fail.",
        },
      },
    };
  }

  if (receiver.mode === DemoReceiverMode.TIMEOUT) {
    await sleepAbortable(
      input.timeoutDelayMs ?? DEFAULT_TIMEOUT_DELAY_MS,
      input.signal,
    );
    return {
      status: 504,
      body: {
        error: {
          code: "demo_simulated_timeout",
          message: "Demo receiver timed out.",
        },
      },
    };
  }

  if (receiver.mode === DemoReceiverMode.FAIL_ONCE) {
    const transitioned = await input.prisma.demoReceiver.updateMany({
      where: { id: receiver.id, mode: DemoReceiverMode.FAIL_ONCE },
      data: { mode: DemoReceiverMode.SUCCESS },
    });
    if (transitioned.count === 1) {
      return {
        status: 500,
        body: {
          error: {
            code: "demo_simulated_failure_once",
            message: "Demo receiver failed once as configured.",
          },
        },
      };
    }
  }

  try {
    await input.prisma.demoReceiverReceipt.create({
      data: {
        demoReceiverId: receiver.id,
        webhookId,
      },
    });
    return { status: 200, body: { ok: true, duplicate: false, webhookId } };
  } catch (error) {
    if (isUniqueConstraintViolation(error)) {
      return { status: 200, body: { ok: true, duplicate: true, webhookId } };
    }
    throw error;
  }
}
