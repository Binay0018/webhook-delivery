import { NextResponse } from "next/server";
import { withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";
import { getPayloadStorage } from "@/lib/storage";
import { createDeadLetterArchiveDownload } from "@/lib/storage/downloads";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  return withApiAuth(request, async (user) => {
    const { id } = await context.params;
    const download = await createDeadLetterArchiveDownload(
      getPrisma(),
      user.id,
      id,
      getPayloadStorage(),
    );
    return NextResponse.json(download, {
      headers: { "Cache-Control": "no-store" },
    });
  });
}
