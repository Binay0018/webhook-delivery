import { NextResponse } from "next/server";
import { readBodyBytesLimited } from "@/lib/api/body";
import { apiErrorResponse, readJsonBody, withApiAuth } from "@/lib/api/route";
import { parseEncryptionKey } from "@/lib/crypto/secrets";
import { getPrisma } from "@/lib/db";
import {
  handleDemoReceiverWebhook,
  updateDemoReceiverMode,
} from "@/lib/demo/receiver-service";
import { getServerEnv } from "@/lib/env";
import { MAX_EVENT_BODY_BYTES, eventPayloadTooLargeError } from "@/lib/events/schemas";

export async function POST(
  request: Request,
  context: { params: Promise<{ endpointId: string }> },
): Promise<Response> {
  try {
    const { endpointId } = await context.params;
    const rawBody = await readBodyBytesLimited(
      request,
      MAX_EVENT_BODY_BYTES,
      eventPayloadTooLargeError,
    );
    const encryptionKey = parseEncryptionKey(getServerEnv().ENCRYPTION_KEY);

    const result = await handleDemoReceiverWebhook({
      prisma: getPrisma(),
      endpointId,
      encryptionKey,
      headers: request.headers,
      rawBody,
      signal: request.signal,
    });

    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ endpointId: string }> },
): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const { endpointId } = await context.params;
    const body = await readJsonBody(request);
    const receiver = await updateDemoReceiverMode({
      prisma: getPrisma(),
      userId: user.id,
      endpointId,
      body,
    });
    return NextResponse.json({ receiver });
  });
}
