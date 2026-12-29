import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { replayDeadLetter } from "@/lib/dead-letters/service";
import { getPrisma } from "@/lib/db";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const { id } = await context.params;
    const result = await replayDeadLetter(getPrisma(), user.id, id);
    return NextResponse.json({ replay: result });
  });
}
