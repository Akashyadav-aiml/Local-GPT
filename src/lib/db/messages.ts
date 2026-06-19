/**
 * SERVER-ONLY repository for `messages`.
 *
 * Inserts are atomic (BEGIN/COMMIT, ROLLBACK on throw) and always bump the
 * owning conversation's updated_at so the sidebar re-sorts. Transient flags
 * (isStreaming/error) are never persisted; stats is JSON-encoded.
 */

import {
  getAttachmentsByMessageIds,
  insertAttachments,
} from "@/lib/db/attachments";
import { getDb } from "@/lib/db/client";
import { toMessage, type DbRow } from "@/lib/serialize";
import type { Attachment, GenerationStats, Message, Role } from "@/types";

/** Shape accepted from the API when inserting messages. */
export interface IncomingMessage {
  id: string;
  role: Role;
  content: string;
  model?: string;
  stats?: GenerationStats;
  createdAt: number;
  /** Files attached to this (user) message. */
  attachments?: Attachment[];
}

/** Patch shape for updating a single message in place. */
export interface MessagePatch {
  content?: string;
  model?: string;
  stats?: GenerationStats;
}

function getMessageRow(
  conversationId: string,
  messageId: string,
): DbRow | undefined {
  return getDb()
    .prepare(
      "SELECT * FROM messages WHERE id = ? AND conversation_id = ?",
    )
    .get(messageId, conversationId) as DbRow | undefined;
}

/**
 * Insert all `messages` for `conversationId` atomically, bumping the
 * conversation's updated_at to the latest message createdAt. Returns the
 * inserted messages as domain objects.
 */
export function appendMessages(
  conversationId: string,
  messages: IncomingMessage[],
): Message[] {
  const db = getDb();
  if (messages.length === 0) return [];

  const insert = db.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, model, stats, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  db.exec("BEGIN");
  try {
    for (const message of messages) {
      const stats = message.stats ? JSON.stringify(message.stats) : null;
      insert.run(
        message.id,
        conversationId,
        message.role,
        message.content,
        message.model ?? null,
        stats,
        message.createdAt,
      );
      // Persist this message's attachments in the same transaction so an
      // attachment failure rolls back the message too.
      if (message.attachments && message.attachments.length > 0) {
        insertAttachments(message.id, message.attachments);
      }
    }
    // Bump to the wall clock (never backward) so the chat rises to the top of
    // the sidebar — appending messages with historical timestamps (e.g. the
    // legacy import) must not regress the conversation's sort position.
    db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(
      Date.now(),
      conversationId,
    );
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const ids = new Set(messages.map((m) => m.id));
  const inserted = messages
    .map((m) => getMessageRow(conversationId, m.id))
    .filter((row): row is DbRow => row !== undefined && ids.has(String(row.id)))
    .map(toMessage);

  // Re-attach the freshly stored attachments so the response mirrors a read.
  const attachmentsByMessage = getAttachmentsByMessageIds(
    inserted.map((m) => m.id),
  );
  for (const message of inserted) {
    const attachments = attachmentsByMessage.get(message.id);
    if (attachments && attachments.length > 0) {
      message.attachments = attachments;
    }
  }
  return inserted;
}

/**
 * Update only the provided fields of a single message and bump the
 * conversation's updated_at. Returns the updated message, or null if it does
 * not exist within this conversation.
 */
export function updateMessage(
  conversationId: string,
  messageId: string,
  patch: MessagePatch,
): Message | null {
  const db = getDb();

  const existing = getMessageRow(conversationId, messageId);
  if (!existing) return null;

  const assignments: string[] = [];
  const values: Array<string | null> = [];

  if (patch.content !== undefined) {
    assignments.push("content = ?");
    values.push(patch.content);
  }
  if (patch.model !== undefined) {
    assignments.push("model = ?");
    values.push(patch.model);
  }
  if (patch.stats !== undefined) {
    assignments.push("stats = ?");
    values.push(patch.stats ? JSON.stringify(patch.stats) : null);
  }

  const now = Date.now();

  db.exec("BEGIN");
  try {
    if (assignments.length > 0) {
      db.prepare(
        `UPDATE messages SET ${assignments.join(", ")} WHERE id = ? AND conversation_id = ?`,
      ).run(...values, messageId, conversationId);
    }
    db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(
      now,
      conversationId,
    );
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  const updated = getMessageRow(conversationId, messageId);
  return updated ? toMessage(updated) : null;
}

/** Delete a single message. Returns whether a row was removed. */
export function deleteMessage(
  conversationId: string,
  messageId: string,
): boolean {
  const db = getDb();
  const result = db
    .prepare("DELETE FROM messages WHERE id = ? AND conversation_id = ?")
    .run(messageId, conversationId);
  return result.changes > 0;
}
