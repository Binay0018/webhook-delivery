import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { getTenantDeliveryDetail } from "@/lib/observability/service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const { id } = await context.params;
    const delivery = await getTenantDeliveryDetail(getPrisma(), user.id, id);
    return NextResponse.json({ delivery });
  });
}
