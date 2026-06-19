/**
 * SERVER-ONLY DB route: /api/settings
 *
 *   GET   -> Settings  (upserts the singleton with DEFAULT_SETTINGS if absent)
 *   PATCH body Partial<Settings> -> Settings
 */

import { NextResponse } from "next/server";

import { getSettings, updateSettings } from "@/lib/db/settings";
import type { Settings } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    return NextResponse.json(getSettings());
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

interface PatchBody {
  temperature?: unknown;
  topP?: unknown;
  maxTokens?: unknown;
  selectedModel?: unknown;
  systemPrompt?: unknown;
}

export async function PATCH(request: Request): Promise<Response> {
  let body: PatchBody;
  try {
    body = (await request.json()) as PatchBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  if (!body || typeof body !== "object") {
    return NextResponse.json(
      { error: "Request body must be an object." },
      { status: 400 },
    );
  }

  const patch: Partial<Settings> = {};

  if (body.temperature !== undefined) {
    if (typeof body.temperature !== "number" || !Number.isFinite(body.temperature)) {
      return NextResponse.json(
        { error: "`temperature` must be a number." },
        { status: 400 },
      );
    }
    patch.temperature = body.temperature;
  }
  if (body.topP !== undefined) {
    if (typeof body.topP !== "number" || !Number.isFinite(body.topP)) {
      return NextResponse.json(
        { error: "`topP` must be a number." },
        { status: 400 },
      );
    }
    patch.topP = body.topP;
  }
  if (body.maxTokens !== undefined) {
    if (typeof body.maxTokens !== "number" || !Number.isFinite(body.maxTokens)) {
      return NextResponse.json(
        { error: "`maxTokens` must be a number." },
        { status: 400 },
      );
    }
    patch.maxTokens = body.maxTokens;
  }
  if (body.selectedModel !== undefined) {
    if (typeof body.selectedModel !== "string") {
      return NextResponse.json(
        { error: "`selectedModel` must be a string." },
        { status: 400 },
      );
    }
    patch.selectedModel = body.selectedModel;
  }
  if (body.systemPrompt !== undefined) {
    if (typeof body.systemPrompt !== "string") {
      return NextResponse.json(
        { error: "`systemPrompt` must be a string." },
        { status: 400 },
      );
    }
    patch.systemPrompt = body.systemPrompt;
  }

  try {
    const settings = updateSettings(patch);
    return NextResponse.json(settings);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
