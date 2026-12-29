import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { listTenantDeliveriesPage } from "@/lib/observability/service";

export async function GET(request: Request): Promise<Response> {
  return withApiAuth(request, async (user, req) => {
    const url = new URL(req.url);
    const page = await listTenantDeliveriesPage(getPrisma(), user.id, {
      status: url.searchParams.get("status") ?? undefined,
      endpointId: url.searchParams.get("endpointId") ?? undefined,
      eventType: url.searchParams.get("eventType") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
      cursor: url.searchParams.get("cursor") ?? undefined,
    });
    return NextResponse.json(page);
  });
}
