// Telegram inbox storage (docs/telegram-inbox-plan.md §5).
//
// Self-contained: owns the tg_* tables and only READS auth_users + hr_employees
// to name the portal user who sent a message. Every row is scoped by
// account_id, the Telegram counterpart of WhatsApp's session_id: never write a
// query without it. Schema auto-creates on boot (CREATE TABLE IF NOT EXISTS),
// per the repo's no-migration-tool convention; rollback: down.sql.
//
//   tg_accounts  the paired company account; the session string is
//                AES-256-GCM encrypted (TELEGRAM_ENC_KEY, AAD "tg:<id>") and
//                decrypted only by accountSession()
//   tg_peers     users, groups and channels (access hash, title, unread state)
//   tg_messages  one row per Telegram message; deletes set deleted_at, never
//                remove the row
//
// Ids from Telegram are 64-bit: they live in BIGINT columns and travel as
// strings (pg returns BIGINT as a string), never as JS numbers.

import { pool } from "../../db.js";
import { encryptValue, decryptValue } from "../credentials/crypto.js";
import { telegramKey, setPortalAppCredentials } from "./config.js";
import { logger } from "../util/logger.js";

const SKIP_DB = process.env.SKIP_DB === "1";

/** Strips what Postgres UTF8 rejects (NUL, lone surrogates), like db.js safeText. */
export function cleanText(s) {
  if (typeof s !== "string" || !s) return "";
  return s
    .replace(/\u0000/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

export async function initTelegramSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tg_accounts (
      id                    SERIAL PRIMARY KEY,
      tg_user_id            BIGINT NOT NULL UNIQUE,
      display_name          TEXT NOT NULL DEFAULT '',
      username              TEXT,
      phone                 TEXT,
      session_encrypted     BYTEA,
      session_iv            BYTEA,
      session_tag           BYTEA,
      status                TEXT NOT NULL DEFAULT 'disconnected',
      connected_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      connected_at          BIGINT,
      created_at            BIGINT NOT NULL,
      updated_at            BIGINT NOT NULL,
      CONSTRAINT tg_accounts_status_chk
        CHECK (status IN ('disconnected','connected','logged_out','replaced'))
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tg_peers (
      account_id          INTEGER NOT NULL REFERENCES tg_accounts(id) ON DELETE CASCADE,
      peer_id             BIGINT NOT NULL,
      kind                TEXT NOT NULL,
      access_hash         TEXT,
      title               TEXT NOT NULL DEFAULT '',
      username            TEXT,
      phone               TEXT,
      is_bot              BOOLEAN NOT NULL DEFAULT FALSE,
      has_photo           BOOLEAN NOT NULL DEFAULT FALSE,
      last_message_id     BIGINT,
      last_message_at     BIGINT,
      unread_count        INTEGER NOT NULL DEFAULT 0,
      read_inbox_max_id   BIGINT,
      read_outbox_max_id  BIGINT,
      pinned              BOOLEAN NOT NULL DEFAULT FALSE,
      archived            BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at          BIGINT NOT NULL,
      PRIMARY KEY (account_id, peer_id),
      CONSTRAINT tg_peers_kind_chk CHECK (kind IN ('user','group','channel'))
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_tg_peers_recent ON tg_peers (account_id, last_message_at DESC NULLS LAST)`
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tg_messages (
      account_id        INTEGER NOT NULL,
      peer_id           BIGINT NOT NULL,
      msg_id            BIGINT NOT NULL,
      from_id           BIGINT,
      from_name         TEXT,
      from_me           BOOLEAN NOT NULL DEFAULT FALSE,
      ts                BIGINT NOT NULL,
      text              TEXT NOT NULL DEFAULT '',
      entities          JSONB NOT NULL DEFAULT '[]'::jsonb,
      type              TEXT NOT NULL DEFAULT 'text',
      has_media         BOOLEAN NOT NULL DEFAULT FALSE,
      media_mime        TEXT,
      media_size        BIGINT,
      media_name        TEXT,
      media_width       INTEGER,
      media_height      INTEGER,
      media_duration    INTEGER,
      media_path        TEXT,
      reply_to_msg_id   BIGINT,
      forwarded_from    TEXT,
      edited_at         BIGINT,
      deleted_at        BIGINT,
      status            TEXT,
      client_id         UUID,
      sent_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at        BIGINT NOT NULL,
      PRIMARY KEY (account_id, peer_id, msg_id),
      FOREIGN KEY (account_id, peer_id) REFERENCES tg_peers(account_id, peer_id) ON DELETE CASCADE
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_tg_messages_chat_ts ON tg_messages (account_id, peer_id, ts DESC)`
  );
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_tg_messages_client
       ON tg_messages (account_id, client_id) WHERE client_id IS NOT NULL`
  );
  // Non-channel message ids are unique per account (Telegram numbers them per
  // account), which is how a delete update without a peer finds its rows.
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_tg_messages_msg ON tg_messages (account_id, msg_id)`
  );
  // The portal's Telegram app (api_id + encrypted api_hash), entered once on
  // the Telegram page by an admin. Ignored while TELEGRAM_API_ID/_HASH are set.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS tg_app (
      id                  INTEGER PRIMARY KEY DEFAULT 1,
      api_id              INTEGER NOT NULL,
      api_hash_encrypted  BYTEA NOT NULL,
      api_hash_iv         BYTEA NOT NULL,
      api_hash_tag        BYTEA NOT NULL,
      updated_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      updated_at          BIGINT NOT NULL,
      CONSTRAINT tg_app_single_row CHECK (id = 1)
    );
  `);
  await loadAppCredentials();
}

// ── The portal's Telegram app ──────────────────────────────────────────────

const APP_AAD = Buffer.from("tg-app", "utf8");

/** Reads tg_app into config.js (setPortalAppCredentials). A row the key can't open counts as none. */
export async function loadAppCredentials() {
  if (SKIP_DB || !telegramKey()) return setPortalAppCredentials(null);
  const { rows } = await pool.query(`SELECT * FROM tg_app WHERE id = 1`);
  const r = rows[0];
  if (!r) return setPortalAppCredentials(null);
  try {
    const apiHash = decryptValue(
      { ciphertext: r.api_hash_encrypted, iv: r.api_hash_iv, tag: r.api_hash_tag },
      APP_AAD,
      telegramKey()
    );
    setPortalAppCredentials({ apiId: r.api_id, apiHash });
  } catch {
    logger.warn({}, "telegram_app_unreadable");
    setPortalAppCredentials(null);
  }
}

/** Stores the app (api_hash encrypted) and makes it the one in use. */
export async function saveAppCredentials(apiId, apiHash, byUserId) {
  const enc = encryptValue(String(apiHash).toLowerCase(), APP_AAD, telegramKey());
  await pool.query(
    `INSERT INTO tg_app (id, api_id, api_hash_encrypted, api_hash_iv, api_hash_tag, updated_by_user_id, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE
       SET api_id = EXCLUDED.api_id, api_hash_encrypted = EXCLUDED.api_hash_encrypted,
           api_hash_iv = EXCLUDED.api_hash_iv, api_hash_tag = EXCLUDED.api_hash_tag,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = EXCLUDED.updated_at`,
    [Number(apiId), enc.ciphertext, enc.iv, enc.tag, byUserId ?? null, Date.now()]
  );
  setPortalAppCredentials({ apiId: Number(apiId), apiHash: String(apiHash).toLowerCase() });
}

// ── Accounts ────────────────────────────────────────────────────────────────

function aad(id) {
  return Buffer.from(`tg:${id}`, "utf8");
}

function mapAccount(r) {
  if (!r) return null;
  return {
    id: r.id,
    tgUserId: String(r.tg_user_id),
    name: r.display_name || r.username || r.phone || "Telegram",
    username: r.username || null,
    phone: r.phone || null,
    status: r.status,
    hasSession: !!r.session_encrypted,
    connectedAt: r.connected_at == null ? null : Number(r.connected_at),
  };
}

const ACCOUNT_COLS = `id, tg_user_id, display_name, username, phone, status, connected_at,
                      session_encrypted IS NOT NULL AS session_encrypted`;

/** The account the portal shows: the newest one that wasn't replaced. Never carries the session. */
export async function currentAccount() {
  const { rows } = await pool.query(
    `SELECT ${ACCOUNT_COLS} FROM tg_accounts WHERE status <> 'replaced' ORDER BY id DESC LIMIT 1`
  );
  return mapAccount(rows[0]);
}

/** Decrypts the session string. The one place it is read; never log or return it. */
export async function accountSession(id) {
  const { rows } = await pool.query(
    `SELECT session_encrypted, session_iv, session_tag FROM tg_accounts WHERE id = $1`,
    [id]
  );
  const r = rows[0];
  if (!r?.session_encrypted) return null;
  return decryptValue(
    { ciphertext: r.session_encrypted, iv: r.session_iv, tag: r.session_tag },
    aad(id),
    telegramKey()
  );
}

/**
 * Stores a freshly paired account (same Telegram user → same row, so its chats
 * carry on; a different user → a new row, and the older one becomes
 * 'replaced', its data kept). Returns the account.
 */
export async function saveConnectedAccount({ tgUserId, name, username, phone, session, byUserId }) {
  const client = await pool.connect();
  const now = Date.now();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO tg_accounts (tg_user_id, display_name, username, phone, status,
                                connected_by_user_id, connected_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'connected', $5, $6, $6, $6)
       ON CONFLICT (tg_user_id) DO UPDATE
         SET display_name = EXCLUDED.display_name, username = EXCLUDED.username,
             phone = EXCLUDED.phone, status = 'connected',
             connected_by_user_id = EXCLUDED.connected_by_user_id,
             connected_at = EXCLUDED.connected_at, updated_at = EXCLUDED.updated_at
       RETURNING id`,
      [tgUserId, cleanText(name), username || null, phone || null, byUserId ?? null, now]
    );
    const id = rows[0].id;
    const enc = encryptValue(session, aad(id), telegramKey());
    await client.query(
      `UPDATE tg_accounts SET session_encrypted = $2, session_iv = $3, session_tag = $4 WHERE id = $1`,
      [id, enc.ciphertext, enc.iv, enc.tag]
    );
    await client.query(
      `UPDATE tg_accounts
          SET status = 'replaced', session_encrypted = NULL, session_iv = NULL, session_tag = NULL,
              updated_at = $2
        WHERE id <> $1 AND status <> 'replaced'`,
      [id, now]
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return currentAccount();
}

/** Sets the status; `clearSession` wipes the stored session (disconnect, remote logout). Data stays. */
export async function setAccountStatus(id, status, { clearSession = false } = {}) {
  await pool.query(
    `UPDATE tg_accounts
        SET status = $2, updated_at = $3
            ${clearSession ? ", session_encrypted = NULL, session_iv = NULL, session_tag = NULL" : ""}
      WHERE id = $1`,
    [id, status, Date.now()]
  );
}

export async function updateAccountProfile(id, { name, username, phone }) {
  await pool.query(
    `UPDATE tg_accounts SET display_name = $2, username = $3, phone = $4, updated_at = $5 WHERE id = $1`,
    [id, cleanText(name), username || null, phone || null, Date.now()]
  );
}

/** Deletes everything stored for the account, then the account row. */
export async function deleteAccountData(id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const m = await client.query(`DELETE FROM tg_messages WHERE account_id = $1`, [id]);
    const p = await client.query(`DELETE FROM tg_peers WHERE account_id = $1`, [id]);
    await client.query(`DELETE FROM tg_accounts WHERE id = $1`, [id]);
    await client.query("COMMIT");
    return { chats: p.rowCount, messages: m.rowCount };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ── Peers ───────────────────────────────────────────────────────────────────

/** Saves a user/group/channel. A null access hash never overwrites a known one. */
export async function upsertPeer(accountId, p) {
  await pool.query(
    `INSERT INTO tg_peers (account_id, peer_id, kind, access_hash, title, username, phone,
                           is_bot, has_photo, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (account_id, peer_id) DO UPDATE
       SET kind = EXCLUDED.kind,
           access_hash = COALESCE(EXCLUDED.access_hash, tg_peers.access_hash),
           title = CASE WHEN EXCLUDED.title <> '' THEN EXCLUDED.title ELSE tg_peers.title END,
           username = COALESCE(EXCLUDED.username, tg_peers.username),
           phone = COALESCE(EXCLUDED.phone, tg_peers.phone),
           is_bot = EXCLUDED.is_bot, has_photo = EXCLUDED.has_photo,
           updated_at = EXCLUDED.updated_at`,
    [
      accountId,
      p.peerId,
      p.kind,
      p.accessHash ?? null,
      cleanText(p.title || ""),
      p.username || null,
      p.phone || null,
      !!p.isBot,
      !!p.hasPhoto,
      Date.now(),
    ]
  );
}

/** Inserts a bare peer row if none exists (an update from a chat not seen yet). */
export async function ensurePeer(accountId, peerId, kind) {
  await pool.query(
    `INSERT INTO tg_peers (account_id, peer_id, kind, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (account_id, peer_id) DO NOTHING`,
    [accountId, peerId, kind, Date.now()]
  );
}

export async function getPeer(accountId, peerId) {
  const { rows } = await pool.query(
    `SELECT * FROM tg_peers WHERE account_id = $1 AND peer_id = $2`,
    [accountId, peerId]
  );
  return rows[0] || null;
}

/** Unread/pin/archive/read cursors as the dialog list reports them. */
export async function setDialogState(accountId, peerId, d) {
  await pool.query(
    `UPDATE tg_peers
        SET unread_count = $3, pinned = $4, archived = $5,
            read_inbox_max_id = $6, read_outbox_max_id = GREATEST(COALESCE(read_outbox_max_id, 0), $7),
            updated_at = $8
      WHERE account_id = $1 AND peer_id = $2`,
    [accountId, peerId, d.unreadCount | 0, !!d.pinned, !!d.archived, d.readInboxMaxId ?? null, d.readOutboxMaxId ?? 0, Date.now()]
  );
}

/** Moves the chat's last message forward (never back). */
export async function touchPeerLast(accountId, peerId, msgId, ts) {
  await pool.query(
    `UPDATE tg_peers SET last_message_id = $3, last_message_at = $4, updated_at = $5
      WHERE account_id = $1 AND peer_id = $2
        AND (last_message_at IS NULL OR last_message_at < $4
             OR (last_message_at = $4 AND COALESCE(last_message_id, 0) < $3))`,
    [accountId, peerId, msgId, ts, Date.now()]
  );
}

export async function bumpUnread(accountId, peerId) {
  await pool.query(
    `UPDATE tg_peers SET unread_count = unread_count + 1 WHERE account_id = $1 AND peer_id = $2`,
    [accountId, peerId]
  );
}

export async function setUnread(accountId, peerId, n, readInboxMaxId = null) {
  await pool.query(
    `UPDATE tg_peers SET unread_count = $3, read_inbox_max_id = COALESCE($4, read_inbox_max_id), updated_at = $5
      WHERE account_id = $1 AND peer_id = $2`,
    [accountId, peerId, Math.max(0, n | 0), readInboxMaxId, Date.now()]
  );
}

const CHAT_SELECT = `
  SELECT p.*, lm.msg_id AS lm_msg_id, lm.text AS lm_text, lm.type AS lm_type,
         lm.from_me AS lm_from_me, lm.ts AS lm_ts, lm.deleted_at AS lm_deleted_at
    FROM tg_peers p
    LEFT JOIN tg_messages lm
      ON lm.account_id = p.account_id AND lm.peer_id = p.peer_id AND lm.msg_id = p.last_message_id`;

export function mapChat(r) {
  return {
    peerId: String(r.peer_id),
    kind: r.kind,
    title: r.title || r.username || r.phone || "Telegram chat",
    username: r.username || null,
    unreadCount: r.unread_count | 0,
    pinned: !!r.pinned,
    archived: !!r.archived,
    hasPhoto: !!r.has_photo,
    lastMessageAt: r.last_message_at == null ? null : Number(r.last_message_at),
    lastMessage:
      r.lm_msg_id == null
        ? null
        : {
            msgId: String(r.lm_msg_id),
            text: r.lm_text || "",
            type: r.lm_type,
            fromMe: !!r.lm_from_me,
            ts: Number(r.lm_ts),
            deleted: r.lm_deleted_at != null,
          },
  };
}

/** Chat list: pinned first, then newest. Only chats that have a message. */
export async function listChats(accountId, { q = "", limit = 300 } = {}) {
  const params = [accountId, Math.min(Math.max(limit | 0 || 300, 1), 1000)];
  let where = `p.account_id = $1 AND p.last_message_id IS NOT NULL`;
  const term = String(q || "").trim();
  if (term) {
    params.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where += ` AND (p.title ILIKE $3 OR p.username ILIKE $3 OR p.phone ILIKE $3)`;
  }
  const { rows } = await pool.query(
    `${CHAT_SELECT} WHERE ${where}
      ORDER BY p.pinned DESC, p.last_message_at DESC NULLS LAST LIMIT $2`,
    params
  );
  return rows.map(mapChat);
}

export async function getChat(accountId, peerId) {
  const { rows } = await pool.query(`${CHAT_SELECT} WHERE p.account_id = $1 AND p.peer_id = $2`, [
    accountId,
    peerId,
  ]);
  return rows[0] ? mapChat(rows[0]) : null;
}

export async function unreadTotals(accountId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(unread_count), 0)::int AS total, COUNT(*) FILTER (WHERE unread_count > 0)::int AS chats
       FROM tg_peers WHERE account_id = $1 AND NOT archived`,
    [accountId]
  );
  return { total: rows[0].total, chats: rows[0].chats };
}

// ── Messages ────────────────────────────────────────────────────────────────

const MESSAGE_SELECT = `
  SELECT m.*, COALESCE(e.name, u.username) AS sent_by_name
    FROM tg_messages m
    LEFT JOIN auth_users u ON u.id = m.sent_by_user_id
    LEFT JOIN hr_employees e ON e.user_id = m.sent_by_user_id`;

export function mapMessage(r) {
  const n = (v) => (v == null ? null : Number(v));
  return {
    peerId: String(r.peer_id),
    msgId: String(r.msg_id),
    fromId: r.from_id == null ? null : String(r.from_id),
    fromName: r.from_name || null,
    fromMe: !!r.from_me,
    ts: Number(r.ts),
    text: r.text || "",
    entities: Array.isArray(r.entities) ? r.entities : [],
    type: r.type,
    media: r.has_media
      ? {
          mime: r.media_mime || null,
          size: n(r.media_size),
          name: r.media_name || null,
          width: n(r.media_width),
          height: n(r.media_height),
          duration: n(r.media_duration),
          downloaded: !!r.media_path,
        }
      : null,
    replyToMsgId: r.reply_to_msg_id == null ? null : String(r.reply_to_msg_id),
    forwardedFrom: r.forwarded_from || null,
    editedAt: n(r.edited_at),
    deletedAt: n(r.deleted_at),
    status: r.from_me ? r.status || "sent" : null,
    clientId: r.client_id || null,
    sentBy: r.sent_by_user_id == null ? null : { id: r.sent_by_user_id, name: r.sent_by_name || "Unknown" },
  };
}

/** The message a portal send with this clientId produced, if any. */
export async function getMessageByClientId(accountId, clientId) {
  const { rows } = await pool.query(
    `${MESSAGE_SELECT} WHERE m.account_id = $1 AND m.client_id = $2`,
    [accountId, clientId]
  );
  return rows[0] || null;
}

export async function getMessage(accountId, peerId, msgId) {
  const { rows } = await pool.query(
    `${MESSAGE_SELECT} WHERE m.account_id = $1 AND m.peer_id = $2 AND m.msg_id = $3`,
    [accountId, peerId, msgId]
  );
  return rows[0] || null;
}

const CONTENT_COLS = [
  "from_id", "from_name", "from_me", "ts", "text", "entities", "type", "has_media", "media_mime",
  "media_size", "media_name", "media_width", "media_height", "media_duration", "reply_to_msg_id",
  "forwarded_from", "edited_at",
];

/**
 * Idempotent upsert of one normalized message (normalize.js messageRow).
 * Content fields follow Telegram; deleted_at, media_path and a 'read' status
 * are never undone by a replay; client_id / sent_by_user_id are filled once.
 * Returns { row, inserted, changed } (row = raw DB row, with sent_by_name).
 */
export async function upsertMessage(m) {
  const now = Date.now();
  const vals = [
    m.accountId, m.peerId, m.msgId, m.fromId ?? null, m.fromName ? cleanText(m.fromName) : null,
    !!m.fromMe, m.ts, cleanText(m.text || ""), JSON.stringify(m.entities || []), m.type,
    !!m.hasMedia, m.media?.mime ?? null, m.media?.size ?? null, m.media?.name ? cleanText(m.media.name) : null,
    m.media?.width ?? null, m.media?.height ?? null, m.media?.duration ?? null, m.replyToMsgId ?? null,
    m.forwardedFrom ? cleanText(m.forwardedFrom) : null, m.editedAt ?? null,
    m.fromMe ? m.status || "sent" : null, m.clientId ?? null, m.sentByUserId ?? null, now,
  ];
  const changedWhen = CONTENT_COLS.map((c) => `tg_messages.${c} IS DISTINCT FROM EXCLUDED.${c}`)
    .concat([
      "(EXCLUDED.client_id IS NOT NULL AND tg_messages.client_id IS NULL)",
      "(EXCLUDED.sent_by_user_id IS NOT NULL AND tg_messages.sent_by_user_id IS NULL)",
    ])
    .join(" OR ");
  const { rows } = await pool.query(
    `INSERT INTO tg_messages (account_id, peer_id, msg_id, from_id, from_name, from_me, ts, text,
                              entities, type, has_media, media_mime, media_size, media_name,
                              media_width, media_height, media_duration, reply_to_msg_id,
                              forwarded_from, edited_at, status, client_id, sent_by_user_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
     ON CONFLICT (account_id, peer_id, msg_id) DO UPDATE
       SET ${CONTENT_COLS.filter((c) => c !== "from_name").map((c) => `${c} = EXCLUDED.${c}`).join(", ")},
           from_name = COALESCE(EXCLUDED.from_name, tg_messages.from_name),
           client_id = COALESCE(tg_messages.client_id, EXCLUDED.client_id),
           sent_by_user_id = COALESCE(tg_messages.sent_by_user_id, EXCLUDED.sent_by_user_id)
       WHERE ${changedWhen}
     RETURNING (xmax = 0) AS inserted`,
    vals
  );
  const row = await getMessage(m.accountId, m.peerId, m.msgId);
  if (!rows[0]) return { row, inserted: false, changed: false };
  return { row, inserted: !!rows[0].inserted, changed: true };
}

/** A page of a chat, oldest → newest, plus whether the DB holds older rows. */
export async function listMessages(accountId, peerId, { before = null, limit = 50 } = {}) {
  const lim = Math.min(Math.max(limit | 0 || 50, 1), 200);
  const params = [accountId, peerId, lim + 1];
  let where = `m.account_id = $1 AND m.peer_id = $2`;
  if (before != null) {
    params.push(before);
    where += ` AND m.msg_id < $4`;
  }
  const { rows } = await pool.query(
    `${MESSAGE_SELECT} WHERE ${where} ORDER BY m.msg_id DESC LIMIT $3`,
    params
  );
  const hasMore = rows.length > lim;
  return { rows: rows.slice(0, lim).reverse(), hasMore };
}

export async function maxMsgId(accountId, peerId) {
  const { rows } = await pool.query(
    `SELECT MAX(msg_id) AS v FROM tg_messages WHERE account_id = $1 AND peer_id = $2`,
    [accountId, peerId]
  );
  return rows[0].v == null ? 0 : Number(rows[0].v);
}

/**
 * Marks messages deleted on Telegram. With a peer (channels and supergroups)
 * only that chat; without one (users, basic groups) by id across the
 * account's non-channel chats: marked channel ids are ≤ -1000000000000, and
 * only non-channel message ids are account-wide. Returns the changed rows.
 */
export async function markDeleted(accountId, peerId, ids, ts = Date.now()) {
  if (!ids.length) return [];
  const params = [accountId, ids.map(String), ts];
  const scope = peerId != null ? (params.push(peerId), `m.peer_id = $4`) : `m.peer_id > -1000000000000`;
  const { rows } = await pool.query(
    `UPDATE tg_messages m SET deleted_at = $3
      WHERE m.account_id = $1 AND m.msg_id = ANY($2::bigint[]) AND m.deleted_at IS NULL AND ${scope}
      RETURNING m.peer_id, m.msg_id`,
    params
  );
  return refetch(accountId, rows);
}

/** Outgoing messages up to maxId were read by the other side. Returns changed rows (max 200). */
export async function markOutgoingRead(accountId, peerId, maxId) {
  await pool.query(
    `UPDATE tg_peers SET read_outbox_max_id = GREATEST(COALESCE(read_outbox_max_id, 0), $3)
      WHERE account_id = $1 AND peer_id = $2`,
    [accountId, peerId, maxId]
  );
  const { rows } = await pool.query(
    `UPDATE tg_messages m SET status = 'read'
      WHERE m.account_id = $1 AND m.peer_id = $2 AND m.from_me AND m.msg_id <= $3
        AND m.status IS DISTINCT FROM 'read'
      RETURNING m.peer_id, m.msg_id`,
    [accountId, peerId, maxId]
  );
  return refetch(accountId, rows.slice(-200));
}

export async function setMediaPath(accountId, peerId, msgId, relPath) {
  await pool.query(
    `UPDATE tg_messages SET media_path = $4 WHERE account_id = $1 AND peer_id = $2 AND msg_id = $3`,
    [accountId, peerId, msgId, relPath]
  );
  return getMessage(accountId, peerId, msgId);
}

async function refetch(accountId, keys) {
  if (!keys.length) return [];
  const { rows } = await pool.query(
    `${MESSAGE_SELECT}
      WHERE m.account_id = $1
        AND (m.peer_id, m.msg_id) IN (SELECT * FROM unnest($2::bigint[], $3::bigint[]))`,
    [accountId, keys.map((k) => String(k.peer_id)), keys.map((k) => String(k.msg_id))]
  );
  return rows;
}
