import { NextResponse } from "next/server";
import { createApiKey, listApiKeys } from "@/lib/api-keys";
import { readJsonBody, withApiAuth } from "@/lib/api/route";
import { getPrisma } from "@/lib/db";

export async function GET(request: Request) {
  return withApiAuth(request, async (user) => {
    const apiKeys = await listApiKeys(getPrisma(), user.id);
    return NextResponse.json({ apiKeys });
  });
}

export async function POST(request: Request) {
  return withApiAuth(request, async (user) => {
    const body = await readJsonBody(request);
    const created = await createApiKey(getPrisma(), user.id, body);
    return NextResponse.json(created, { status: 201 });
  });
}
