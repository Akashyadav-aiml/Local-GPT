/**
 * SERVER-ONLY DB route: /api/conversations/:id/messages/:messageId
 *
 *   PATCH  body {content?, model?, stats?} -> Message (bump conversation.updated_at)
 *   DELETE                                 -> {ok:true}
 */

import { NextResponse } from "next/server";

import {
  deleteMessage,
  updateMessage,
  type MessagePatch,
} from "@/lib/db/messages";
import type { GenerationStats } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string; messageId: string }>;
}

interface PatchBody {
  content?: unknown;
  model?: unknown;
  stats?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export async function PATCH(
  request: Request,
  context: RouteContext,
): Promise<Response> {
  const { id, messageId } = await context.params;

  let body: PatchBody;
  try {
    body = (await request.json()) as PatchBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  if (body.content !== undefined && typeof body.content !== "string") {
    return NextResponse.json(
      { error: "`content` must be a string." },
      { status: 400 },
    );
  }
  if (body.model !== undefined && typeof body.model !== "string") {
    return NextResponse.json(
      { error: "`model` must be a string." },
      { status: 400 },
    );
  }
  if (body.stats !== undefined && !isRecord(body.stats)) {
    return NextResponse.json(
      { error: "`stats` must be an object." },
      { status: 400 },
    );
  }

  const patch: MessagePatch = {};
  if (body.content !== undefined) patch.content = body.content;
  if (body.model !== undefined) patch.model = body.model;
  if (body.stats !== undefined) patch.stats = body.stats as GenerationStats;

  try {
    const updated = updateMessage(id, messageId, patch);
    if (!updated) {
      return NextResponse.json(
        { error: "Message not found." },
        { status: 404 },
      );
    }
    return NextResponse.json(updated);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(
  _request: Request,
  context: RouteContext,
): Promise<Response> {
  const { id, messageId } = await context.params;

  try {
    const removed = deleteMessage(id, messageId);
    if (!removed) {
      return NextResponse.json(
        { error: "Message not found." },
        { status: 404 },
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
