import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { replayAllDeadLetters } from "@/lib/dead-letters/service";
import { getPrisma } from "@/lib/db";

export async function POST(request: Request): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const result = await replayAllDeadLetters(getPrisma(), user.id);
    return NextResponse.json({ replay: result });
  });
}
