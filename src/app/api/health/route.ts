import { NextResponse } from "next/server";
import { getPrisma } from "@/lib/db";
import { createLogger } from "@/lib/logger";

const healthLogger = createLogger("health");
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

/**
 * Web health check: PostgreSQL only. Vercel never connects to Redis.
 * Public responses stay generic so connection details are never leaked.
 */
export async function GET(): Promise<Response> {
  try {
    await getPrisma().$queryRaw`SELECT 1`;
    return NextResponse.json(
      { ok: true, postgres: "ok" },
      { headers: NO_STORE_HEADERS },
    );
  } catch (error) {
    healthLogger.error("web_health_check_failed", { error });
    return NextResponse.json(
      { ok: false, postgres: "error" },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
