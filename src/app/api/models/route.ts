/**
 * SERVER-ONLY proxy: GET /api/models
 *
 * Forwards to the local Ollama daemon's /api/tags and returns its
 * {@link OllamaTagsResponse} JSON unchanged. Stores nothing.
 */

import { NextResponse } from "next/server";
import type { OllamaTagsResponse } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function ollamaBaseUrl(): string {
  return process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
}

function timeoutMs(): number {
  const raw = process.env.OLLAMA_TIMEOUT_MS;
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30_000;
}

export async function GET(): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs());

  try {
    const upstream = await fetch(`${ollamaBaseUrl()}/api/tags`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });

    if (!upstream.ok) {
      return NextResponse.json(
        { error: `Ollama returned ${upstream.status}.` },
        { status: 502 },
      );
    }

    const data = (await upstream.json()) as OllamaTagsResponse;
    return NextResponse.json(data, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    const message =
      err instanceof Error && err.name === "AbortError"
        ? "Timed out reaching Ollama."
        : err instanceof Error
          ? `Could not reach Ollama: ${err.message}`
          : "Could not reach Ollama.";
    return NextResponse.json({ error: message }, { status: 502 });
  } finally {
    clearTimeout(timer);
  }
}
