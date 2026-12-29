import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { getTenantMetrics } from "@/lib/observability/service";

export async function GET(request: Request): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const metrics = await getTenantMetrics(getPrisma(), user.id);
    return NextResponse.json({ metrics });
  });
}
