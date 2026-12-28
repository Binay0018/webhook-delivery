import { NextResponse } from "next/server";
import { revokeApiKey } from "@/lib/api-keys";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return withApiAuth(request, async (user) => {
    const { id } = await context.params;
    const apiKey = await revokeApiKey(getPrisma(), user.id, id);
    return NextResponse.json({ apiKey });
  });
}
