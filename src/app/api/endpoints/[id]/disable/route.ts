import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { disableEndpoint } from "@/lib/endpoints/service";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAuth(request, async (user) => {
    const { id } = await context.params;
    const endpoint = await disableEndpoint({
      prisma: getPrisma(),
      userId: user.id,
      endpointId: id,
    });
    return NextResponse.json({ endpoint });
  });
}
