import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { getAuth } from "@/lib/auth";
import { getPrisma } from "@/lib/db";
import { getServerEnv } from "@/lib/env";
import { AppError } from "@/lib/errors";
import { createLogger } from "@/lib/logger";

const apiLogger = createLogger("api");

export interface ApiUser {
  id: string;
  email: string;
  name: string;
  isDemo: boolean;
}

const MAX_MANAGEMENT_BODY_BYTES = 16 * 1024;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * CSRF defense in depth for session-authenticated API mutations. Better Auth
 * checks Origin for its own auth endpoints via trustedOrigins; this applies the
 * same APP_URL-origin rule to management routes (browsers send Origin on
 * cross-origin and same-origin mutating fetches).
 */
export function assertTrustedOrigin(request: Request): void {
  if (!MUTATING_METHODS.has(request.method.toUpperCase())) return;

  const origin = request.headers.get("origin");
  const trustedOrigin = new URL(getServerEnv().APP_URL).origin;
  if (!origin || origin === "null" || origin !== trustedOrigin) {
    throw new AppError(403, "invalid_origin", "Request origin is not allowed.");
  }
}

/**
 * Wraps a management route handler with Better Auth session lookup, demo
 * read-only enforcement, Origin validation for mutations, and safe JSON error
 * responses. All tenant-scoped routes must still filter by user.id
 * (cross-tenant IDs return 404).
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
    if (user.isDemo && MUTATING_METHODS.has(request.method.toUpperCase())) {
      throw new AppError(403, "demo_read_only", "Demo accounts are read-only.");
    }

    assertTrustedOrigin(request);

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

export function getRequestId(request: Request): string {
  const existing = request.headers.get("x-request-id")?.trim();
  return existing && existing.length <= 128 ? existing : randomUUID();
}

export function apiErrorResponse(error: unknown, requestId?: string): NextResponse {
  if (error instanceof AppError) {
    const res = NextResponse.json(
      { error: { code: error.code, message: error.message } },
      { status: error.status },
    );
    if (requestId) res.headers.set("x-request-id", requestId);
    return res;
  }

  apiLogger.error("unhandled_api_error", { requestId, error });
  const res = NextResponse.json(
    { error: { code: "internal_error", message: "Unexpected server error." } },
    { status: 500 },
  );
  if (requestId) res.headers.set("x-request-id", requestId);
  return res;
}
