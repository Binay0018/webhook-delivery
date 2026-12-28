import { NextResponse } from "next/server";
import { readJsonBody, withApiAuth } from "@/lib/api/route";
import { parseEncryptionKey } from "@/lib/crypto/secrets";
import { getPrisma } from "@/lib/db";
import { createEndpoint, listEndpoints } from "@/lib/endpoints/service";
import { getServerEnv } from "@/lib/env";

export async function GET(request: Request) {
  return withApiAuth(request, async (user) => {
    const endpoints = await listEndpoints(getPrisma(), user.id);
    return NextResponse.json({ endpoints });
  });
}

export async function POST(request: Request) {
  return withApiAuth(request, async (user) => {
    const env = getServerEnv();
    const body = await readJsonBody(request);
    const created = await createEndpoint({
      prisma: getPrisma(),
      userId: user.id,
      encryptionKey: parseEncryptionKey(env.ENCRYPTION_KEY),
      input: body,
      urlOptions: {
        nodeEnv: env.NODE_ENV,
        allowLocalhost: env.ALLOW_LOCALHOST_WEBHOOKS,
      },
    });
    return NextResponse.json(created, { status: 201 });
  });
}
