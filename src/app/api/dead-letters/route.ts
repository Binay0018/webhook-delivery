import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { listOpenDeadLetters } from "@/lib/dead-letters/service";
import { getPrisma } from "@/lib/db";

export async function GET(request: Request): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const deadLetters = await listOpenDeadLetters(getPrisma(), user.id);
    return NextResponse.json({ deadLetters });
  });
}
