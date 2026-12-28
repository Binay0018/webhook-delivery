import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { parseEncryptionKey } from "@/lib/crypto/secrets";
import { getPrisma } from "@/lib/db";
import { rotateEndpointSecret } from "@/lib/endpoints/service";
import { getServerEnv } from "@/lib/env";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAuth(request, async (user) => {
    const env = getServerEnv();
    const { id } = await context.params;
    const rotated = await rotateEndpointSecret({
      prisma: getPrisma(),
      userId: user.id,
      endpointId: id,
      encryptionKey: parseEncryptionKey(env.ENCRYPTION_KEY),
      overlapHours: env.SIGNING_SECRET_OVERLAP_HOURS,
    });
    return NextResponse.json(rotated);
  });
}
