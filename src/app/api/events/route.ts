import { NextResponse } from "next/server";
import { authenticateApiKey } from "@/lib/api-keys";
import { readBodyBytesLimited } from "@/lib/api/body";
import { apiErrorResponse } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { AppError } from "@/lib/errors";
import { eventPayloadTooLargeError, MAX_EVENT_BODY_BYTES } from "@/lib/events/schemas";
import { ingestEvent } from "@/lib/events/service";
import { getPayloadStorage } from "@/lib/storage";

/**
 * Event ingestion API for tenant API keys.
 *
 * Persists Event + Delivery rows in PostgreSQL (enqueuedAt = null) and, when
 * optional S3 storage is configured, offloads raw bodies strictly >32 KiB
 * before the transaction. It never imports Redis/BullMQ; the worker's outbox
 * dispatcher picks rows up later. Success is always 202, including idempotent
 * replay; a replay adds `Idempotent-Replayed: true`.
 */
export async function POST(request: Request) {
  try {
    const prisma = getPrisma();
    const apiKey = await authenticateApiKey(
      prisma,
      request.headers.get("authorization"),
    );
    if (!apiKey) {
      throw new AppError(401, "unauthorized", "A valid API key is required.");
    }

    const bodyBytes = await readBodyBytesLimited(
      request,
      MAX_EVENT_BODY_BYTES,
      eventPayloadTooLargeError,
    );

    const result = await ingestEvent({
      prisma,
      userId: apiKey.userId,
      apiKeyId: apiKey.apiKeyId,
      idempotencyKey: request.headers.get("idempotency-key"),
      bodyBytes,
      payloadStorage: getPayloadStorage(),
    });

    const response = NextResponse.json({ event: result.event }, { status: 202 });
    if (result.replayed) {
      response.headers.set("Idempotent-Replayed", "true");
    }
    return response;
  } catch (error) {
    return apiErrorResponse(error);
  }
}
