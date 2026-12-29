import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { listDeliveryAttemptsPage } from "@/lib/observability/service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApiAuth(request, async (user, req) => {
    const { id } = await context.params;
    const url = new URL(req.url);
    const page = await listDeliveryAttemptsPage(getPrisma(), user.id, id, {
      status: url.searchParams.get("status") ?? undefined,
      runNumber: url.searchParams.get("runNumber") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    return NextResponse.json(page);
  });
}
