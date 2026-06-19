/**
 * SERVER-ONLY DB route: /api/conversations/:id/messages
 *
 *   POST body {messages: Array<{id, role, content, model?, stats?, createdAt}>}
 *        -> Message[]  (insert all atomically, bump conversation.updated_at)
 */

import { NextResponse } from "next/server";

import { getConversation } from "@/lib/db/conversations";
import { appendMessages, type IncomingMessage } from "@/lib/db/messages";
import type {
  Attachment,
  AttachmentKind,
  GenerationStats,
  Role,
} from "@/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

interface PostBody {
  messages?: unknown;
}

const ROLES: ReadonlySet<string> = new Set<Role>([
  "user",
  "assistant",
  "system",
]);

const ATTACHMENT_KINDS: ReadonlySet<string> = new Set<AttachmentKind>([
  "image",
  "document",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Validate + coerce one raw attachment. Returns null when invalid. */
function parseAttachment(raw: unknown): Attachment | null {
  if (!isRecord(raw)) return null;
  const { id, kind, name, mime, size, dataUrl, text } = raw;

  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof kind !== "string" || !ATTACHMENT_KINDS.has(kind)) return null;
  if (typeof name !== "string" || name.length === 0) return null;
  if (typeof mime !== "string") return null;
  if (typeof size !== "number" || !Number.isFinite(size)) return null;
  if (dataUrl !== undefined && typeof dataUrl !== "string") return null;
  if (text !== undefined && typeof text !== "string") return null;

  return {
    id,
    kind: kind as AttachmentKind,
    name,
    mime,
    size,
    dataUrl: typeof dataUrl === "string" ? dataUrl : undefined,
    text: typeof text === "string" ? text : undefined,
  };
}

/**
 * Validate the optional `attachments` field on a message. Returns the parsed
 * array, an empty array when absent, or null when present-but-invalid.
 */
function parseAttachments(raw: unknown): Attachment[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const result: Attachment[] = [];
  for (const item of raw) {
    const attachment = parseAttachment(item);
    if (!attachment) return null;
    result.push(attachment);
  }
  return result;
}

/** Validate + coerce one raw message item. Returns null when invalid. */
function parseMessage(raw: unknown): IncomingMessage | null {
  if (!isRecord(raw)) return null;
  const { id, role, content, model, stats, createdAt, attachments } = raw;

  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof role !== "string" || !ROLES.has(role)) return null;
  if (typeof content !== "string") return null;
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return null;
  if (model !== undefined && typeof model !== "string") return null;
  if (stats !== undefined && !isRecord(stats)) return null;

  const parsedAttachments = parseAttachments(attachments);
  if (parsedAttachments === null) return null;

  return {
    id,
    role: role as Role,
    content,
    model: typeof model === "string" ? model : undefined,
    stats: stats === undefined ? undefined : (stats as GenerationStats),
    createdAt,
    attachments:
      parsedAttachments.length > 0 ? parsedAttachments : undefined,
  };
}

export async function POST(
  request: Request,
  context: RouteContext,
): Promise<Response> {
  const { id } = await context.params;

  let body: PostBody;
  try {
    body = (await request.json()) as PostBody;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body." },
      { status: 400 },
    );
  }

  const rawMessages = body.messages;
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return NextResponse.json(
      { error: "`messages` must be a non-empty array." },
      { status: 400 },
    );
  }

  const parsed: IncomingMessage[] = [];
  for (const raw of rawMessages) {
    const message = parseMessage(raw);
    if (!message) {
      return NextResponse.json(
        { error: "Each message requires a valid id, role, content and createdAt." },
        { status: 400 },
      );
    }
    parsed.push(message);
  }

  try {
    if (!getConversation(id)) {
      return NextResponse.json(
        { error: "Conversation not found." },
        { status: 404 },
      );
    }
    const created = appendMessages(id, parsed);
    return NextResponse.json(created, { status: 201 });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unexpected error.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
