import { NextResponse } from "next/server";
import { readJsonBody, withApiAuth } from "@/lib/api/route";
import { parseEncryptionKey } from "@/lib/crypto/secrets";
import { getPrisma } from "@/lib/db";
import {
  getEndpoint,
  updateEndpoint,
} from "@/lib/endpoints/service";
import { getServerEnv } from "@/lib/env";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAuth(request, async (user) => {
    const { id } = await context.params;
    const endpoint = await getEndpoint(getPrisma(), user.id, id);
    return NextResponse.json({ endpoint });
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAuth(request, async (user) => {
    const env = getServerEnv();
    const { id } = await context.params;
    const body = await readJsonBody(request);
    const endpoint = await updateEndpoint({
      prisma: getPrisma(),
      userId: user.id,
      endpointId: id,
      encryptionKey: parseEncryptionKey(env.ENCRYPTION_KEY),
      input: body,
      urlOptions: {
        nodeEnv: env.NODE_ENV,
        allowLocalhost: env.ALLOW_LOCALHOST_WEBHOOKS,
      },
    });
    return NextResponse.json({ endpoint });
  });
}
