import { NextResponse } from "next/server";
import { getAuth } from "@/lib/auth";
import { getPrisma } from "@/lib/db";
import { AppError } from "@/lib/errors";

export interface ApiUser {
  id: string;
  email: string;
  name: string;
  isDemo: boolean;
}

const MAX_MANAGEMENT_BODY_BYTES = 16 * 1024;

/**
 * Wraps a management route handler with Better Auth session lookup, demo
 * read-only enforcement, and safe JSON error responses. All tenant-scoped
 * routes must still filter by user.id (cross-tenant IDs return 404).
 */
export async function withApiAuth(
  request: Request,
  handler: (user: ApiUser, request: Request) => Promise<Response>,
): Promise<Response> {
  try {
    const session = await getAuth().api.getSession({ headers: request.headers });
    if (!session) {
      throw new AppError(401, "unauthorized", "Authentication required.");
    }

    const user = await getPrisma().user.findUnique({
      where: { id: session.user.id },
      select: { id: true, email: true, name: true, isDemo: true },
    });
    if (!user) {
      throw new AppError(401, "unauthorized", "Authentication required.");
    }
    if (user.isDemo) {
      throw new AppError(403, "demo_read_only", "Demo accounts are read-only.");
    }

    return await handler(user, request);
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Parses a bounded JSON request body, throwing 400/413 AppErrors on failure. */
export async function readJsonBody(request: Request): Promise<unknown> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    throw new AppError(400, "invalid_json", "Unable to read request body.");
  }

  if (Buffer.byteLength(text, "utf8") > MAX_MANAGEMENT_BODY_BYTES) {
    throw new AppError(413, "payload_too_large", "Request body is too large.");
  }
  if (!text.trim()) {
    throw new AppError(400, "invalid_json", "Request body must be JSON.");
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new AppError(400, "invalid_json", "Request body must be valid JSON.");
  }
}

export function apiErrorResponse(error: unknown): NextResponse {
  if (error instanceof AppError) {
    return NextResponse.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status },
    );
  }

  console.error("Unhandled API route error", error);
  return NextResponse.json(
    { error: { code: "internal_error", message: "Unexpected server error." } },
    { status: 500 },
  );
}
