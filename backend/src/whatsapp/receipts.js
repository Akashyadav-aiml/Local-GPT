// Per-recipient delivery / read receipts for OUTGOING messages — the data
// behind the bubble menu's "Message info" ("Read by" / "Delivered to").
//
// `messages.status` only holds the single furthest tick, so on its own it
// can't say WHO saw a group message or WHEN. This table keeps one row per
// (message, recipient) with the earliest delivered / read / played time.
//
// Sources (sessionManager):
//   - groups: Baileys `message-receipt.update`, one event per participant
//             receipt (`receipt.userJid` + receiptTimestamp | readTimestamp).
//   - 1:1:    Baileys `messages.update` status 3/4/5; the recipient is the
//             chat itself and `messageTimestamp` is the receipt time.
//
// Only rows for an existing from_me message are written (INSERT … SELECT),
// so read-self receipts on inbound messages and receipts racing ahead of the
// outbound row never create orphans. The FK cascades with the message row,
// so every existing purge / chat-id remap keeps working unchanged.
//
// Receipts are captured from the moment this ships; older messages have no
// rows and the UI falls back to the message's stored status.

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

const SKIP_DB = process.env.SKIP_DB === "1";

// Runs in Phase 2 AFTER initSchema (needs the messages PK for the FK).
export async function initReceiptsSchema() {
  if (SKIP_DB || !pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS message_receipts (
      session_id   TEXT   NOT NULL,
      chat_id      TEXT   NOT NULL,
      message_id   TEXT   NOT NULL,
      user_jid     TEXT   NOT NULL,
      delivered_at BIGINT,
      read_at      BIGINT,
      played_at    BIGINT,
      PRIMARY KEY (session_id, chat_id, message_id, user_jid),
      FOREIGN KEY (session_id, chat_id, message_id)
        REFERENCES messages (session_id, chat_id, id)
        ON DELETE CASCADE ON UPDATE CASCADE
    );
  `);
}

/** Strip a Baileys device suffix: `9198…:12@s.whatsapp.net` → `9198…@s.whatsapp.net`. */
export function bareJid(jid) {
  return jid ? String(jid).replace(/:\d+(?=@)/, "") : null;
}

/**
 * Record one recipient's receipt for an outgoing message. Timestamps are epoch
 * ms; pass only the ones this receipt carries. Repeats and out-of-order
 * arrivals converge on the EARLIEST time per column (LEAST ignores NULLs).
 * Never throws — a receipt write must never disturb the WhatsApp event loop.
 */
export async function recordReceipt(
  sessionId,
  chatId,
  messageId,
  userJid,
  { deliveredAt = null, readAt = null, playedAt = null } = {}
) {
  if (SKIP_DB || !pool) return;
  if (!sessionId || !chatId || !messageId || !userJid) return;
  if (deliveredAt == null && readAt == null && playedAt == null) return;
  try {
    await pool.query(
      `INSERT INTO message_receipts
         (session_id, chat_id, message_id, user_jid, delivered_at, read_at, played_at)
       SELECT $1, $2, $3, $4, $5::bigint, $6::bigint, $7::bigint
         FROM messages
        WHERE session_id = $1 AND chat_id = $2 AND id = $3 AND from_me
       ON CONFLICT (session_id, chat_id, message_id, user_jid) DO UPDATE SET
         delivered_at = LEAST(message_receipts.delivered_at, EXCLUDED.delivered_at),
         read_at      = LEAST(message_receipts.read_at, EXCLUDED.read_at),
         played_at    = LEAST(message_receipts.played_at, EXCLUDED.played_at)`,
      [sessionId, chatId, messageId, bareJid(userJid), deliveredAt, readAt, playedAt]
    );
  } catch (e) {
    logger.warn(
      { err: e?.message, sessionId, chatId, messageId },
      "wa_receipt_record_failed"
    );
  }
}

/** All stored receipts for one message, oldest activity first. */
export async function listReceipts(sessionId, chatId, messageId) {
  if (SKIP_DB || !pool) return [];
  const { rows } = await pool.query(
    `SELECT user_jid, delivered_at, read_at, played_at
       FROM message_receipts
      WHERE session_id = $1 AND chat_id = $2 AND message_id = $3`,
    [sessionId, chatId, messageId]
  );
  return rows.map((r) => ({
    userJid: r.user_jid,
    deliveredAt: r.delivered_at == null ? null : Number(r.delivered_at),
    readAt: r.read_at == null ? null : Number(r.read_at),
    playedAt: r.played_at == null ? null : Number(r.played_at),
  }));
}
