// Message pins and stars.
//
//   message_pins   WhatsApp's own "Pin message". One row per pinned (or once
//                  pinned) message. A pin is real WhatsApp state: the portal
//                  sends it (sessionManager.pinMessage) and every pin/unpin
//                  made on WhatsApp, the phone included, arrives as a
//                  pinInChatMessage that applyPinAction() records. The row
//                  keeps the newest action only (action_ts), so history sync
//                  replaying old pin/unpin envelopes out of order cannot undo a
//                  newer one. A pin ends at expires_at (24 h / 7 d / 30 d).
//   message_stars  "Star message", private to each portal user (WhatsApp's
//                  star is per account, and here one account is shared by the
//                  whole team). Never sent to WhatsApp.
//
// Schema is created from initCollabSchema(). Every query scopes by session_id.

import { pool, resolveMentionsForText } from "../../db.js";

// WhatsApp keeps at most this many pins per chat; a fourth replaces the oldest.
export const MAX_PINS_PER_CHAT = 3;
// The pin lengths WhatsApp offers.
export const PIN_DURATIONS_SECS = [86_400, 604_800, 2_592_000];
// A pin envelope without a length (older clients): WhatsApp's default, 7 days.
const DEFAULT_PIN_SECS = 604_800;

export async function initMessageMarksSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS message_pins (
      session_id     TEXT    NOT NULL REFERENCES whatsapp_sessions(id) ON DELETE CASCADE,
      chat_id        TEXT    NOT NULL,
      message_id     TEXT    NOT NULL,
      pinned         BOOLEAN NOT NULL,
      action_ts      BIGINT  NOT NULL,
      expires_at     BIGINT,
      actor_jid      TEXT,
      actor_user_id  INTEGER,
      PRIMARY KEY (session_id, chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_message_pins_active
      ON message_pins (session_id, chat_id) WHERE pinned;

    CREATE TABLE IF NOT EXISTS message_stars (
      session_id  TEXT    NOT NULL REFERENCES whatsapp_sessions(id) ON DELETE CASCADE,
      chat_id     TEXT    NOT NULL,
      message_id  TEXT    NOT NULL,
      user_id     INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      starred_at  BIGINT  NOT NULL,
      PRIMARY KEY (session_id, chat_id, message_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_message_stars_user
      ON message_stars (session_id, user_id, starred_at DESC);
  `);
}

/**
 * Pull a pin/unpin out of a raw WAMessage, or null. `message` is already
 * unwrapped (ephemeral / deviceSent envelopes removed); the pin length rides
 * in messageContextInfo beside it.
 */
export function extractPinAction(rawMessage, message) {
  const p = message?.pinInChatMessage;
  if (!p?.key?.id) return null;
  // Baileys decodes the enum as a number (1 pin, 2 unpin); some protobufjs
  // builds give the name.
  const type = p.type === 1 || p.type === "PIN_FOR_ALL" ? 1 : p.type === 2 || p.type === "UNPIN_FOR_ALL" ? 2 : 0;
  if (!type) return null;
  // Timestamps may arrive as protobuf Long objects, which Number() turns into NaN.
  const num = (v) => (v && typeof v === "object" && typeof v.toNumber === "function" ? v.toNumber() : Number(v));
  const tsMs =
    num(p.senderTimestampMs) ||
    num(rawMessage?.messageTimestamp) * 1000 ||
    Date.now();
  const secs =
    Number(
      message?.messageContextInfo?.messageAddOnDurationInSecs ??
        rawMessage?.message?.messageContextInfo?.messageAddOnDurationInSecs
    ) || DEFAULT_PIN_SECS;
  return {
    targetId: p.key.id,
    targetRemoteJid: p.key.remoteJid || null,
    pinned: type === 1,
    actionTs: tsMs,
    durationSecs: secs,
    actorJid: rawMessage?.key?.fromMe
      ? null
      : rawMessage?.key?.participant || rawMessage?.key?.remoteJid || null,
  };
}

/**
 * The stored chat of a message id in this session, or null. Pin envelopes can
 * name the chat in LID form while the row lives under the phone JID.
 */
export async function chatIdOfMessage(sessionId, messageId) {
  const { rows } = await pool.query(
    `SELECT chat_id FROM messages WHERE session_id = $1 AND id = $2 LIMIT 1`,
    [sessionId, messageId]
  );
  return rows[0]?.chat_id || null;
}

/**
 * The WhatsApp key of a stored message, as a pin must name it: in a group, a
 * member's message also needs its author (`participant`). Null when the row
 * doesn't exist.
 */
export async function messageKeyFor(sessionId, chatId, messageId) {
  const { rows } = await pool.query(
    `SELECT from_me, sender, raw_message->'key'->>'participant' AS participant,
            deleted_for_everyone_at
       FROM messages WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
    [sessionId, chatId, messageId]
  );
  const r = rows[0];
  if (!r) return null;
  const fromMe = !!r.from_me;
  const inGroup = chatId.endsWith("@g.us");
  return {
    key: {
      remoteJid: chatId,
      id: messageId,
      fromMe,
      participant: fromMe || !inGroup ? undefined : r.participant || r.sender || undefined,
    },
    deleted: !!r.deleted_for_everyone_at,
  };
}

/**
 * Record a pin or unpin. Ignored when a newer action for the same message is
 * already stored. Pinning beyond MAX_PINS_PER_CHAT unpins the oldest, as
 * WhatsApp does. Returns true when anything changed.
 */
export async function applyPinAction(
  sessionId,
  chatId,
  messageId,
  { pinned, actionTs, durationSecs = DEFAULT_PIN_SECS, actorJid = null, actorUserId = null }
) {
  const expiresAt = pinned ? actionTs + durationSecs * 1000 : null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `INSERT INTO message_pins
         (session_id, chat_id, message_id, pinned, action_ts, expires_at, actor_jid, actor_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (session_id, chat_id, message_id) DO UPDATE SET
         pinned = EXCLUDED.pinned,
         action_ts = EXCLUDED.action_ts,
         expires_at = EXCLUDED.expires_at,
         actor_jid = EXCLUDED.actor_jid,
         -- WhatsApp's echo of a portal pin names no portal user: keep the one
         -- the portal recorded when the state didn't change.
         actor_user_id = CASE
           WHEN EXCLUDED.actor_user_id IS NULL AND message_pins.pinned = EXCLUDED.pinned
             THEN message_pins.actor_user_id
           ELSE EXCLUDED.actor_user_id
         END
       WHERE message_pins.action_ts < EXCLUDED.action_ts
          OR (message_pins.action_ts = EXCLUDED.action_ts AND message_pins.pinned IS DISTINCT FROM EXCLUDED.pinned)`,
      [sessionId, chatId, messageId, pinned, actionTs, expiresAt, actorJid, actorUserId]
    );
    if (rowCount && pinned) {
      await client.query(
        `UPDATE message_pins SET pinned = false, expires_at = NULL
          WHERE session_id = $1 AND chat_id = $2 AND pinned
            AND (expires_at IS NULL OR expires_at > $3)
            AND message_id NOT IN (
              SELECT message_id FROM message_pins
               WHERE session_id = $1 AND chat_id = $2 AND pinned
                 AND (expires_at IS NULL OR expires_at > $3)
               ORDER BY action_ts DESC
               LIMIT ${MAX_PINS_PER_CHAT}
            )`,
        [sessionId, chatId, Date.now()]
      );
    }
    await client.query("COMMIT");
    return rowCount > 0;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Columns shared by the pin and star lists: enough to draw a one-line preview
// and name its author.
const MESSAGE_COLS = `
  m.id AS message_id, m.chat_id, m.ts, m.type, m.text, m.preview, m.filename,
  m.from_me, m.sender, m.push_name, m.sender_name, m.deleted_for_everyone_at`;

async function withMentions(sessionId, items) {
  const token = /@\d{8,15}\b/;
  for (const it of items) {
    const body = it.text || it.preview || "";
    if (!token.test(body)) continue;
    try {
      it.mentions = await resolveMentionsForText(sessionId, body, it.chatId);
    } catch {
      // A failed lookup still shows the message, with the digits.
    }
  }
  return items;
}

function mapMessage(r) {
  return {
    messageId: r.message_id,
    chatId: r.chat_id,
    ts: r.ts == null ? null : Number(r.ts),
    type: r.type || null,
    text: r.text || "",
    preview: r.preview || "",
    filename: r.filename || null,
    fromMe: !!r.from_me,
    senderName: r.from_me ? r.sender_name || null : r.push_name || null,
    sender: r.sender || null,
    deleted: !!r.deleted_for_everyone_at,
  };
}

/** Pins still in force for one chat, newest first (WhatsApp's banner order). */
export async function listActivePins(sessionId, chatId) {
  const { rows } = await pool.query(
    `SELECT p.message_id AS pin_message_id, p.action_ts, p.expires_at, p.actor_user_id,
            u.username AS actor_username, ${MESSAGE_COLS}
       FROM message_pins p
       LEFT JOIN messages m
         ON m.session_id = p.session_id AND m.chat_id = p.chat_id AND m.id = p.message_id
       LEFT JOIN auth_users u ON u.id = p.actor_user_id
      WHERE p.session_id = $1 AND p.chat_id = $2 AND p.pinned
        AND (p.expires_at IS NULL OR p.expires_at > $3)
      ORDER BY p.action_ts DESC
      LIMIT ${MAX_PINS_PER_CHAT}`,
    [sessionId, chatId, Date.now()]
  );
  const items = rows.map((r) => ({
    ...mapMessage(r),
    messageId: r.pin_message_id,
    chatId,
    found: !!r.message_id,
    pinnedAt: Number(r.action_ts),
    expiresAt: r.expires_at == null ? null : Number(r.expires_at),
    pinnedBy: r.actor_username || null,
  }));
  return withMentions(sessionId, items);
}

/** Whether a message is pinned right now. */
export async function isPinned(sessionId, chatId, messageId) {
  const { rows } = await pool.query(
    `SELECT 1 FROM message_pins
      WHERE session_id = $1 AND chat_id = $2 AND message_id = $3 AND pinned
        AND (expires_at IS NULL OR expires_at > $4)`,
    [sessionId, chatId, messageId, Date.now()]
  );
  return rows.length > 0;
}

/** Star or unstar a message for one user. Returns true when it changed. */
export async function setStar(sessionId, chatId, messageId, userId, starred) {
  if (starred) {
    const exists = await pool.query(
      `SELECT 1 FROM messages WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
      [sessionId, chatId, messageId]
    );
    if (!exists.rows.length) {
      throw Object.assign(new Error("message not found"), { status: 404 });
    }
    const { rowCount } = await pool.query(
      `INSERT INTO message_stars (session_id, chat_id, message_id, user_id, starred_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [sessionId, chatId, messageId, userId, Date.now()]
    );
    return rowCount > 0;
  }
  const { rowCount } = await pool.query(
    `DELETE FROM message_stars
      WHERE session_id = $1 AND chat_id = $2 AND message_id = $3 AND user_id = $4`,
    [sessionId, chatId, messageId, userId]
  );
  return rowCount > 0;
}

/** Ids of the messages this user starred in one chat. */
export async function listStarIds(sessionId, chatId, userId) {
  const { rows } = await pool.query(
    `SELECT message_id FROM message_stars
      WHERE session_id = $1 AND chat_id = $2 AND user_id = $3`,
    [sessionId, chatId, userId]
  );
  return rows.map((r) => r.message_id);
}

/**
 * This user's starred messages, newest star first: one chat, or every chat
 * when chatId is null. Rows whose message is gone are skipped.
 */
export async function listStarred(sessionId, userId, { chatId = null, limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT s.starred_at, ${MESSAGE_COLS},
            c.name AS chat_name, c.is_group AS chat_is_group,
            COALESCE(ct.custom_name, ct.push_name, ct.name, ct.verified_name, ct.notify, c.name)
              AS chat_display_name
       FROM message_stars s
       JOIN messages m
         ON m.session_id = s.session_id AND m.chat_id = s.chat_id AND m.id = s.message_id
       LEFT JOIN chats c ON c.session_id = s.session_id AND c.id = s.chat_id
       LEFT JOIN contacts ct ON ct.session_id = s.session_id AND ct.jid = s.chat_id
      WHERE s.session_id = $1 AND s.user_id = $2
        AND ($3::text IS NULL OR s.chat_id = $3)
      ORDER BY s.starred_at DESC
      LIMIT $4`,
    [sessionId, userId, chatId, limit]
  );
  const items = rows.map((r) => ({
    ...mapMessage(r),
    starredAt: Number(r.starred_at),
    chatName: r.chat_display_name || r.chat_name || r.chat_id,
    chatIsGroup: !!r.chat_is_group,
  }));
  return withMentions(sessionId, items);
}
