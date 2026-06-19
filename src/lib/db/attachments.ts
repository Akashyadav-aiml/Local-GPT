/**
 * SERVER-ONLY repository for `attachments`.
 *
 * Attachments are stored per-message (FK -> messages.id ON DELETE CASCADE).
 * Images keep their `data:<mime>;base64,...` URL in `data_url`; documents keep
 * their extracted text in `text`. Both columns are nullable.
 */

import { getDb } from "@/lib/db/client";
import { toAttachment, type DbRow } from "@/lib/serialize";
import type { Attachment } from "@/types";

/**
 * Insert all `attachments` for `messageId`. Intended to run inside the caller's
 * transaction (e.g. appendMessages); also wraps its own BEGIN/COMMIT when no
 * transaction is active so it is safe to call standalone.
 */
export function insertAttachments(
  messageId: string,
  attachments: Attachment[],
): void {
  if (attachments.length === 0) return;

  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO attachments
       (id, message_id, kind, name, mime, size, data_url, text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const now = Date.now();
  const run = (): void => {
    for (const att of attachments) {
      insert.run(
        att.id,
        messageId,
        att.kind,
        att.name,
        att.mime,
        att.size,
        att.dataUrl ?? null,
        att.text ?? null,
        now,
      );
    }
  };

  // Only open a transaction if the caller hasn't already done so — node:sqlite
  // throws on a nested BEGIN, so detect and defer to the outer transaction.
  if (db.isTransaction) {
    run();
    return;
  }

  db.exec("BEGIN");
  try {
    run();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/**
 * Fetch attachments for many messages at once, grouped by message_id and
 * ordered created_at ASC (then id ASC for stability). Messages with no
 * attachments are simply absent from the map.
 */
export function getAttachmentsByMessageIds(
  ids: string[],
): Map<string, Attachment[]> {
  const grouped = new Map<string, Attachment[]>();
  if (ids.length === 0) return grouped;

  const db = getDb();
  // Chunk the IN-clause so we never exceed SQLite's bound-variable limit
  // (~32766) on a large history — that would 500 the whole conversation list.
  const CHUNK = 500;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const slice = ids.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT * FROM attachments
         WHERE message_id IN (${placeholders})
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...slice) as DbRow[];

    for (const row of rows) {
      const key = String(row.message_id ?? "");
      const bucket = grouped.get(key);
      if (bucket) {
        bucket.push(toAttachment(row));
      } else {
        grouped.set(key, [toAttachment(row)]);
      }
    }
  }

  return grouped;
}
