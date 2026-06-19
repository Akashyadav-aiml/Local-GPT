/**
 * SERVER-ONLY DB route: /api/conversations/:id
 *
 *   PATCH  body {title?} -> Chat
 *   DELETE                -> {ok:true}
 */

import { NextResponse } from "next/server";

import {
  deleteConversation,
  renameConversation,
  setConversationPinned,
} from "@/lib/db/conversations";
import type { Chat } from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface PatchBody {
  title?: unknown;
  pinned?: unknown;
}

export async function PATCH(
  request: Request,
  context: RouteContext,
): Promise<Response> {
  const { id } = await context.params;

  let body: PatchBody;
  try {
    body = (await request.json()) as PatchBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  const hasTitle = typeof body.title === "string" && body.title.length > 0;
  const hasPinned = typeof body.pinned === "boolean";

  if (!hasTitle && !hasPinned) {
    return NextResponse.json(
      { error: "Provide a non-empty `title` and/or a boolean `pinned`." },
      { status: 400 },
    );
  }

  try {
    let chat: Chat | null = null;
    if (hasTitle) chat = renameConversation(id, body.title as string);
    if (hasPinned) chat = setConversationPinned(id, body.pinned as boolean);
    if (!chat) {
      return NextResponse.json(
        { error: "Conversation not found." },
        { status: 404 },
      );
    }
    return NextResponse.json(chat);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(
  _request: Request,
  context: RouteContext,
): Promise<Response> {
  const { id } = await context.params;

  try {
    const removed = deleteConversation(id);
    if (!removed) {
      return NextResponse.json(
        { error: "Conversation not found." },
        { status: 404 },
      );
    }
    return NextResponse.json({ ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
