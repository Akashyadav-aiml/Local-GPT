/**
 * SERVER-ONLY DB route: /api/conversations
 *
 *   GET  -> Chat[]  (full: each chat includes its messages, ordered created_at
 *           asc; chats ordered updated_at DESC)
 *   POST -> Chat    (create an empty conversation)
 */

import { NextResponse } from "next/server";

import {
  createConversation,
  listConversations,
} from "@/lib/db/conversations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  try {
    return NextResponse.json(listConversations());
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

interface CreateBody {
  id?: unknown;
  model?: unknown;
  title?: unknown;
}

export async function POST(request: Request): Promise<Response> {
  let body: CreateBody;
  try {
    body = (await request.json()) as CreateBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  if (!body || typeof body.model !== "string" || body.model.length === 0) {
    return NextResponse.json(
      { error: "`model` is required." },
      { status: 400 },
    );
  }
  if (body.id !== undefined && typeof body.id !== "string") {
    return NextResponse.json({ error: "`id` must be a string." }, { status: 400 });
  }
  if (body.title !== undefined && typeof body.title !== "string") {
    return NextResponse.json(
      { error: "`title` must be a string." },
      { status: 400 },
    );
  }

  try {
    const chat = createConversation({
      id: body.id,
      model: body.model,
      title: body.title,
    });
    return NextResponse.json(chat, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
