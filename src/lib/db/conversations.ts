/**
 * SERVER-ONLY repository for `conversations` (and their nested messages on read).
 *
 * Every conversation read returns a full {@link Chat} with its messages inlined
 * (created_at ASC), matching the client's nested domain shape. The list query
 * avoids the N+1 trap by selecting all messages once and grouping them in JS.
 */

import { nanoid } from "nanoid";

import { getAttachmentsByMessageIds } from "@/lib/db/attachments";
import { getDb } from "@/lib/db/client";
import { toConversation, toMessage, type DbRow } from "@/lib/serialize";
import type { Chat, Message } from "@/types";

/**
 * Mutate `messages` in place, attaching each one's stored attachments via a
 * single batched query. Messages without attachments are left untouched.
 */
function attachAttachments(messages: Message[]): void {
  if (messages.length === 0) return;
  const byMessage = getAttachmentsByMessageIds(messages.map((m) => m.id));
  for (const message of messages) {
    const attachments = byMessage.get(message.id);
    if (attachments && attachments.length > 0) {
      message.attachments = attachments;
    }
  }
}

interface CreateConversationInput {
  id?: string;
  model: string;
  title?: string;
}

/** All conversations (updated_at DESC), each with its messages (created_at ASC). */
export function listConversations(): Chat[] {
  const db = getDb();

  const conversationRows = db
    .prepare(
      "SELECT * FROM conversations ORDER BY pinned DESC, updated_at DESC, created_at DESC",
    )
    .all() as DbRow[];

  if (conversationRows.length === 0) return [];

  // One query for every message, grouped in memory by conversation_id.
  const messageRows = db
    .prepare("SELECT * FROM messages ORDER BY created_at ASC, id ASC")
    .all() as DbRow[];

  const grouped = new Map<string, DbRow[]>();
  for (const row of messageRows) {
    const key = String(row.conversation_id ?? "");
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.push(row);
    } else {
      grouped.set(key, [row]);
    }
  }

  const conversations = conversationRows.map((conversationRow) => {
    const id = String(conversationRow.id ?? "");
    const rows = grouped.get(id) ?? [];
    return toConversation(conversationRow, rows.map(toMessage));
  });

  // One batched attachment query across every loaded message.
  attachAttachments(conversations.flatMap((c) => c.messages));

  return conversations;
}

/** Fetch a single conversation with its messages, or null if it does not exist. */
export function getConversation(id: string): Chat | null {
  const db = getDb();

  const conversationRow = db
    .prepare("SELECT * FROM conversations WHERE id = ?")
    .get(id) as DbRow | undefined;

  if (!conversationRow) return null;

  const messageRows = db
    .prepare(
      "SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, id ASC",
    )
    .all(id) as DbRow[];

  const messages = messageRows.map(toMessage);
  attachAttachments(messages);
  return toConversation(conversationRow, messages);
}

/** Create a new (empty) conversation; uses the provided id or generates one. */
export function createConversation(input: CreateConversationInput): Chat {
  const db = getDb();
  const id = input.id ?? nanoid();
  const title = input.title?.trim() ? input.title.trim() : "New Chat";
  const now = Date.now();

  db.prepare(
    `INSERT INTO conversations (id, title, model, pinned, created_at, updated_at)
     VALUES (?, ?, ?, 0, ?, ?)`,
  ).run(id, title, input.model, now, now);

  const created = getConversation(id);
  if (!created) {
    throw new Error("Failed to create conversation.");
  }
  return created;
}

/** Rename a conversation and bump updated_at. Returns null if it does not exist. */
export function renameConversation(id: string, title: string): Chat | null {
  const db = getDb();
  const result = db
    .prepare(
      "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
    )
    .run(title, Date.now(), id);

  if (result.changes === 0) return null;
  return getConversation(id);
}

/**
 * Pin or unpin a conversation. Does NOT touch updated_at, so the chat keeps its
 * recency slot when unpinned and pinned chats hold a stable order. Returns null
 * if the conversation does not exist.
 */
export function setConversationPinned(
  id: string,
  pinned: boolean,
): Chat | null {
  const db = getDb();
  const result = db
    .prepare("UPDATE conversations SET pinned = ? WHERE id = ?")
    .run(pinned ? 1 : 0, id);

  if (result.changes === 0) return null;
  return getConversation(id);
}

/** Delete a conversation (messages cascade). Returns whether a row was removed. */
export function deleteConversation(id: string): boolean {
  const db = getDb();
  const result = db
    .prepare("DELETE FROM conversations WHERE id = ?")
    .run(id);
  return result.changes > 0;
}

/** Bump a conversation's updated_at to `ts` (used after message mutations). */
export function touchConversation(id: string, ts: number): void {
  const db = getDb();
  db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(
    ts,
    id,
  );
}
