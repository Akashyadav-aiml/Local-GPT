/**
 * SERVER-ONLY proxy: GET /api/health
 *
 * Pings the local Ollama daemon (/api/tags) with a short timeout and reports
 * {status:"online"|"offline"}. Always responds 200 so the client treats this
 * as a soft health probe, never an error. Stores nothing.
 */

import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HEALTH_TIMEOUT_MS = 2_500;

function ollamaBaseUrl(): string {
  return process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
}

export async function GET(): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);

  try {
    const upstream = await fetch(`${ollamaBaseUrl()}/api/tags`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    return NextResponse.json(
      { status: upstream.ok ? "online" : "offline" },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { status: "offline" },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    clearTimeout(timer);
  }
}
