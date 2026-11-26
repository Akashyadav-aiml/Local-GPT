// Slack inbox storage. Self-contained: owns the slack_* tables and only READS
// auth_users + hr_employees to name the portal user who sent a message. Every
// row is scoped by workspace_id, the Slack counterpart of WhatsApp's session_id
// and Telegram's account_id: never write a query without it. Schema auto-creates
// on boot (CREATE TABLE IF NOT EXISTS), per the repo's no-migration convention;
// rollback: down.sql.
//
//   slack_app         the app's bot + app-level tokens, AES-256-GCM encrypted
//                     (SLACK_ENC_KEY, AAD "slack-app"); decrypted only by loadTokens
//   slack_workspaces  the connected workspace (team id, name, bot user id, status)
//   slack_channels    channels, private groups and DMs the bot is in
//   slack_messages    one row per Slack message; deletes set deleted_at

import { pool } from "../../db.js";
import { encryptValue, decryptValue } from "../credentials/crypto.js";
import { slackKey, setPortalTokens } from "./config.js";
import { logger } from "../util/logger.js";

const SKIP_DB = process.env.SKIP_DB === "1";

/** Strips what Postgres UTF8 rejects (NUL, lone surrogates), like db.js safeText. */
export function cleanText(s) {
  if (typeof s !== "string" || !s) return "";
  return s
    .replace(/\u0000/g, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

export async function initSlackSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS slack_workspaces (
      id                    SERIAL PRIMARY KEY,
      team_id               TEXT NOT NULL UNIQUE,
      team_name             TEXT NOT NULL DEFAULT '',
      bot_user_id           TEXT,
      status                TEXT NOT NULL DEFAULT 'disconnected',
      connected_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      connected_at          BIGINT,
      created_at            BIGINT NOT NULL,
      updated_at            BIGINT NOT NULL,
      CONSTRAINT slack_workspaces_status_chk
        CHECK (status IN ('disconnected','connected','logged_out','replaced'))
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS slack_channels (
      workspace_id        INTEGER NOT NULL REFERENCES slack_workspaces(id) ON DELETE CASCADE,
      channel_id          TEXT NOT NULL,
      kind                TEXT NOT NULL,
      name                TEXT NOT NULL DEFAULT '',
      is_member           BOOLEAN NOT NULL DEFAULT TRUE,
      is_private          BOOLEAN NOT NULL DEFAULT FALSE,
      user_id             TEXT,
      user_name           TEXT,
      last_message_ts     TEXT,
      last_message_at     BIGINT,
      unread_count        INTEGER NOT NULL DEFAULT 0,
      updated_at          BIGINT NOT NULL,
      PRIMARY KEY (workspace_id, channel_id),
      CONSTRAINT slack_channels_kind_chk CHECK (kind IN ('channel','group','im'))
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_slack_channels_recent ON slack_channels (workspace_id, last_message_at DESC NULLS LAST)`
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS slack_messages (
      workspace_id      INTEGER NOT NULL,
      channel_id        TEXT NOT NULL,
      ts                TEXT NOT NULL,
      thread_ts         TEXT,
      from_id           TEXT,
      from_name         TEXT,
      from_me           BOOLEAN NOT NULL DEFAULT FALSE,
      ts_ms             BIGINT NOT NULL,
      text              TEXT NOT NULL DEFAULT '',
      type              TEXT NOT NULL DEFAULT 'text',
      has_media         BOOLEAN NOT NULL DEFAULT FALSE,
      files             JSONB NOT NULL DEFAULT '[]'::jsonb,
      media_path        TEXT,
      edited_at         BIGINT,
      deleted_at        BIGINT,
      client_id         UUID,
      sent_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at        BIGINT NOT NULL,
      PRIMARY KEY (workspace_id, channel_id, ts),
      FOREIGN KEY (workspace_id, channel_id) REFERENCES slack_channels(workspace_id, channel_id) ON DELETE CASCADE
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_slack_messages_chat_ts ON slack_messages (workspace_id, channel_id, ts_ms DESC)`
  );
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_slack_messages_client
       ON slack_messages (workspace_id, client_id) WHERE client_id IS NOT NULL`
  );
  // The app's tokens (bot + app-level), entered once on the Slack page by an
  // admin. Ignored while SLACK_BOT_TOKEN/SLACK_APP_TOKEN are set in .env.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS slack_app (
      id                   INTEGER PRIMARY KEY DEFAULT 1,
      bot_token_encrypted  BYTEA NOT NULL,
      bot_token_iv         BYTEA NOT NULL,
      bot_token_tag        BYTEA NOT NULL,
      app_token_encrypted  BYTEA NOT NULL,
      app_token_iv         BYTEA NOT NULL,
      app_token_tag        BYTEA NOT NULL,
      updated_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      updated_at           BIGINT NOT NULL,
      CONSTRAINT slack_app_single_row CHECK (id = 1)
    );
  `);
  await loadTokens();
}

// ── The app's tokens ───────────────────────────────────────────────────────

const APP_AAD = Buffer.from("slack-app", "utf8");

/** Reads slack_app into config.js (setPortalTokens). A row the key can't open counts as none. */
export async function loadTokens() {
  if (SKIP_DB || !slackKey()) return setPortalTokens(null);
  const { rows } = await pool.query(`SELECT * FROM slack_app WHERE id = 1`);
  const r = rows[0];
  if (!r) return setPortalTokens(null);
  try {
    const botToken = decryptValue({ ciphertext: r.bot_token_encrypted, iv: r.bot_token_iv, tag: r.bot_token_tag }, APP_AAD, slackKey());
    const appToken = decryptValue({ ciphertext: r.app_token_encrypted, iv: r.app_token_iv, tag: r.app_token_tag }, APP_AAD, slackKey());
    setPortalTokens({ botToken, appToken });
  } catch {
    logger.warn({}, "slack_app_unreadable");
    setPortalTokens(null);
  }
}

/** Stores the tokens (encrypted) and makes them the ones in use. */
export async function saveTokens(botToken, appToken, byUserId) {
  const bot = encryptValue(String(botToken), APP_AAD, slackKey());
  const app = encryptValue(String(appToken), APP_AAD, slackKey());
  await pool.query(
    `INSERT INTO slack_app (id, bot_token_encrypted, bot_token_iv, bot_token_tag,
                            app_token_encrypted, app_token_iv, app_token_tag, updated_by_user_id, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (id) DO UPDATE
       SET bot_token_encrypted = EXCLUDED.bot_token_encrypted, bot_token_iv = EXCLUDED.bot_token_iv,
           bot_token_tag = EXCLUDED.bot_token_tag, app_token_encrypted = EXCLUDED.app_token_encrypted,
           app_token_iv = EXCLUDED.app_token_iv, app_token_tag = EXCLUDED.app_token_tag,
           updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = EXCLUDED.updated_at`,
    [bot.ciphertext, bot.iv, bot.tag, app.ciphertext, app.iv, app.tag, byUserId ?? null, Date.now()]
  );
  setPortalTokens({ botToken: String(botToken), appToken: String(appToken) });
}

/** Removes the stored tokens (admin "clear tokens"). */
export async function clearTokens() {
  await pool.query(`DELETE FROM slack_app WHERE id = 1`);
  setPortalTokens(null);
}

// ── Workspace ───────────────────────────────────────────────────────────────

function mapWorkspace(r) {
  if (!r) return null;
  return {
    id: r.id,
    teamId: r.team_id,
    name: r.team_name || "Slack",
    botUserId: r.bot_user_id || null,
    status: r.status,
    connectedAt: r.connected_at == null ? null : Number(r.connected_at),
  };
}

/** The workspace the portal shows: the newest one not replaced. */
export async function currentWorkspace() {
  const { rows } = await pool.query(
    `SELECT * FROM slack_workspaces WHERE status <> 'replaced' ORDER BY id DESC LIMIT 1`
  );
  return mapWorkspace(rows[0]);
}

/** Stores a connected workspace (same team id → same row, so its chats carry on). */
export async function saveConnectedWorkspace({ teamId, name, botUserId, byUserId }) {
  const now = Date.now();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO slack_workspaces (team_id, team_name, bot_user_id, status,
                                     connected_by_user_id, connected_at, created_at, updated_at)
       VALUES ($1, $2, $3, 'connected', $4, $5, $5, $5)
       ON CONFLICT (team_id) DO UPDATE
         SET team_name = EXCLUDED.team_name, bot_user_id = EXCLUDED.bot_user_id, status = 'connected',
             connected_by_user_id = EXCLUDED.connected_by_user_id,
             connected_at = EXCLUDED.connected_at, updated_at = EXCLUDED.updated_at
       RETURNING id`,
      [teamId, cleanText(name || ""), botUserId || null, byUserId ?? null, now]
    );
    const id = rows[0].id;
    await client.query(
      `UPDATE slack_workspaces SET status = 'replaced', updated_at = $2 WHERE id <> $1 AND status <> 'replaced'`,
      [id, now]
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return currentWorkspace();
}

export async function setWorkspaceStatus(id, status) {
  await pool.query(`UPDATE slack_workspaces SET status = $2, updated_at = $3 WHERE id = $1`, [id, status, Date.now()]);
}

/** Deletes everything stored for the workspace, then the workspace row. */
export async function deleteWorkspaceData(id) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const m = await client.query(`DELETE FROM slack_messages WHERE workspace_id = $1`, [id]);
    const c = await client.query(`DELETE FROM slack_channels WHERE workspace_id = $1`, [id]);
    await client.query(`DELETE FROM slack_workspaces WHERE id = $1`, [id]);
    await client.query("COMMIT");
    return { chats: c.rowCount, messages: m.rowCount };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// ── Channels ──────────────────────────────────────────────────────────────

/** Saves a channel/group/DM. Empty name/user never overwrites a known one. */
export async function upsertChannel(workspaceId, c) {
  await pool.query(
    `INSERT INTO slack_channels (workspace_id, channel_id, kind, name, is_member, is_private, user_id, user_name, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (workspace_id, channel_id) DO UPDATE
       SET kind = EXCLUDED.kind,
           name = CASE WHEN EXCLUDED.name <> '' THEN EXCLUDED.name ELSE slack_channels.name END,
           is_member = EXCLUDED.is_member, is_private = EXCLUDED.is_private,
           user_id = COALESCE(EXCLUDED.user_id, slack_channels.user_id),
           user_name = COALESCE(EXCLUDED.user_name, slack_channels.user_name),
           updated_at = EXCLUDED.updated_at`,
    [workspaceId, c.channelId, c.kind, cleanText(c.name || ""), c.isMember !== false, !!c.isPrivate, c.userId || null, c.userName ? cleanText(c.userName) : null, Date.now()]
  );
}

/** Inserts a bare channel row if none exists (a message from a channel not seen yet). */
export async function ensureChannel(workspaceId, channelId, kind) {
  await pool.query(
    `INSERT INTO slack_channels (workspace_id, channel_id, kind, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (workspace_id, channel_id) DO NOTHING`,
    [workspaceId, channelId, kind, Date.now()]
  );
}

export async function getChannel(workspaceId, channelId) {
  const { rows } = await pool.query(
    `SELECT * FROM slack_channels WHERE workspace_id = $1 AND channel_id = $2`,
    [workspaceId, channelId]
  );
  return rows[0] || null;
}

/** Moves the chat's last message forward (never back). */
export async function touchChannelLast(workspaceId, channelId, ts, tsMs) {
  await pool.query(
    `UPDATE slack_channels SET last_message_ts = $3, last_message_at = $4, updated_at = $5
      WHERE workspace_id = $1 AND channel_id = $2
        AND (last_message_at IS NULL OR last_message_at < $4)`,
    [workspaceId, channelId, ts, tsMs, Date.now()]
  );
}

export async function bumpUnread(workspaceId, channelId) {
  await pool.query(
    `UPDATE slack_channels SET unread_count = unread_count + 1 WHERE workspace_id = $1 AND channel_id = $2`,
    [workspaceId, channelId]
  );
}

export async function setUnread(workspaceId, channelId, n) {
  await pool.query(
    `UPDATE slack_channels SET unread_count = $3, updated_at = $4 WHERE workspace_id = $1 AND channel_id = $2`,
    [workspaceId, channelId, Math.max(0, n | 0), Date.now()]
  );
}

const CHAT_SELECT = `
  SELECT c.*, lm.ts AS lm_ts, lm.text AS lm_text, lm.type AS lm_type,
         lm.from_me AS lm_from_me, lm.ts_ms AS lm_ts_ms, lm.deleted_at AS lm_deleted_at
    FROM slack_channels c
    LEFT JOIN slack_messages lm
      ON lm.workspace_id = c.workspace_id AND lm.channel_id = c.channel_id AND lm.ts = c.last_message_ts`;

export function mapChat(r) {
  return {
    channelId: r.channel_id,
    kind: r.kind,
    title: r.name || r.user_name || (r.kind === "im" ? "Direct message" : "Slack channel"),
    isPrivate: !!r.is_private,
    unreadCount: r.unread_count | 0,
    lastMessageAt: r.last_message_at == null ? null : Number(r.last_message_at),
    lastMessage:
      r.lm_ts == null
        ? null
        : {
            ts: r.lm_ts,
            text: r.lm_text || "",
            type: r.lm_type,
            fromMe: !!r.lm_from_me,
            at: Number(r.lm_ts_ms),
            deleted: r.lm_deleted_at != null,
          },
  };
}

/** Chat list: newest first. Only chats that have a message. */
export async function listChats(workspaceId, { q = "", limit = 300 } = {}) {
  const params = [workspaceId, Math.min(Math.max(limit | 0 || 300, 1), 1000)];
  let where = `c.workspace_id = $1 AND c.last_message_ts IS NOT NULL`;
  const term = String(q || "").trim();
  if (term) {
    params.push(`%${term.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`);
    where += ` AND (c.name ILIKE $3 OR c.user_name ILIKE $3)`;
  }
  const { rows } = await pool.query(
    `${CHAT_SELECT} WHERE ${where} ORDER BY c.last_message_at DESC NULLS LAST LIMIT $2`,
    params
  );
  return rows.map(mapChat);
}

export async function getChat(workspaceId, channelId) {
  const { rows } = await pool.query(`${CHAT_SELECT} WHERE c.workspace_id = $1 AND c.channel_id = $2`, [workspaceId, channelId]);
  return rows[0] ? mapChat(rows[0]) : null;
}

export async function unreadTotals(workspaceId) {
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(unread_count), 0)::int AS total, COUNT(*) FILTER (WHERE unread_count > 0)::int AS chats
       FROM slack_channels WHERE workspace_id = $1`,
    [workspaceId]
  );
  return { total: rows[0].total, chats: rows[0].chats };
}

// ── Messages ──────────────────────────────────────────────────────────────

const MESSAGE_SELECT = `
  SELECT m.*, COALESCE(e.name, u.username) AS sent_by_name
    FROM slack_messages m
    LEFT JOIN auth_users u ON u.id = m.sent_by_user_id
    LEFT JOIN hr_employees e ON e.user_id = m.sent_by_user_id`;

export function mapMessage(r) {
  const n = (v) => (v == null ? null : Number(v));
  const files = Array.isArray(r.files) ? r.files : [];
  return {
    channelId: r.channel_id,
    ts: r.ts,
    threadTs: r.thread_ts || null,
    fromId: r.from_id || null,
    fromName: r.from_name || null,
    fromMe: !!r.from_me,
    at: Number(r.ts_ms),
    text: r.text || "",
    type: r.type,
    files: files.map((f) => ({ id: f.id, name: f.name, mime: f.mime || null, size: f.size ?? null, width: f.width ?? null, height: f.height ?? null })),
    media: r.has_media ? { count: files.length, downloaded: !!r.media_path } : null,
    editedAt: n(r.edited_at),
    deletedAt: n(r.deleted_at),
    clientId: r.client_id || null,
    sentBy: r.sent_by_user_id == null ? null : { id: r.sent_by_user_id, name: r.sent_by_name || "Unknown" },
  };
}

export async function getMessage(workspaceId, channelId, ts) {
  const { rows } = await pool.query(
    `${MESSAGE_SELECT} WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.ts = $3`,
    [workspaceId, channelId, ts]
  );
  return rows[0] || null;
}

export async function getMessageByClientId(workspaceId, clientId) {
  const { rows } = await pool.query(`${MESSAGE_SELECT} WHERE m.workspace_id = $1 AND m.client_id = $2`, [workspaceId, clientId]);
  return rows[0] || null;
}

const CONTENT_COLS = ["thread_ts", "from_id", "from_me", "ts_ms", "text", "type", "has_media", "files", "edited_at"];

/**
 * Idempotent upsert of one normalized message (normalize.js messageRow).
 * deleted_at, media_path and client_id / sent_by_user_id are never undone by a
 * replay. Returns { row, inserted, changed } (row = raw DB row + sent_by_name).
 */
export async function upsertMessage(m) {
  const now = Date.now();
  const vals = [
    m.workspaceId, m.channelId, m.ts, m.threadTs ?? null, m.fromId ?? null, m.fromName ? cleanText(m.fromName) : null,
    !!m.fromMe, m.tsMs, cleanText(m.text || ""), m.type, !!m.hasMedia, JSON.stringify(m.files || []),
    m.editedAt ?? null, m.clientId ?? null, m.sentByUserId ?? null, now,
  ];
  const changedWhen = CONTENT_COLS.map((c) => `slack_messages.${c} IS DISTINCT FROM EXCLUDED.${c}`)
    .concat([
      "(EXCLUDED.client_id IS NOT NULL AND slack_messages.client_id IS NULL)",
      "(EXCLUDED.sent_by_user_id IS NOT NULL AND slack_messages.sent_by_user_id IS NULL)",
    ])
    .join(" OR ");
  const { rows } = await pool.query(
    `INSERT INTO slack_messages (workspace_id, channel_id, ts, thread_ts, from_id, from_name, from_me, ts_ms,
                                 text, type, has_media, files, edited_at, client_id, sent_by_user_id, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16)
     ON CONFLICT (workspace_id, channel_id, ts) DO UPDATE
       SET ${CONTENT_COLS.map((c) => `${c} = EXCLUDED.${c}`).join(", ")},
           from_name = COALESCE(EXCLUDED.from_name, slack_messages.from_name),
           client_id = COALESCE(slack_messages.client_id, EXCLUDED.client_id),
           sent_by_user_id = COALESCE(slack_messages.sent_by_user_id, EXCLUDED.sent_by_user_id)
       WHERE ${changedWhen}
     RETURNING (xmax = 0) AS inserted`,
    vals
  );
  const row = await getMessage(m.workspaceId, m.channelId, m.ts);
  if (!rows[0]) return { row, inserted: false, changed: false };
  return { row, inserted: !!rows[0].inserted, changed: true };
}

/** A page of a chat, oldest → newest, plus whether the DB holds older rows. */
export async function listMessages(workspaceId, channelId, { before = null, limit = 50 } = {}) {
  const lim = Math.min(Math.max(limit | 0 || 50, 1), 200);
  const params = [workspaceId, channelId, lim + 1];
  let where = `m.workspace_id = $1 AND m.channel_id = $2`;
  if (before != null) {
    params.push(before);
    where += ` AND m.ts_ms < $4`;
  }
  const { rows } = await pool.query(
    `${MESSAGE_SELECT} WHERE ${where} ORDER BY m.ts_ms DESC LIMIT $3`,
    params
  );
  const hasMore = rows.length > lim;
  return { rows: rows.slice(0, lim).reverse(), hasMore };
}

export async function maxTsMs(workspaceId, channelId) {
  const { rows } = await pool.query(
    `SELECT MAX(ts_ms) AS v FROM slack_messages WHERE workspace_id = $1 AND channel_id = $2`,
    [workspaceId, channelId]
  );
  return rows[0].v == null ? 0 : Number(rows[0].v);
}

/** Marks a message deleted on Slack. Returns the changed raw rows. */
export async function markDeleted(workspaceId, channelId, ts, at = Date.now()) {
  const { rows } = await pool.query(
    `UPDATE slack_messages m SET deleted_at = $4
      WHERE m.workspace_id = $1 AND m.channel_id = $2 AND m.ts = $3 AND m.deleted_at IS NULL
      RETURNING m.channel_id, m.ts`,
    [workspaceId, channelId, ts, at]
  );
  return refetch(workspaceId, rows);
}

export async function setMediaPath(workspaceId, channelId, ts, relPath) {
  await pool.query(
    `UPDATE slack_messages SET media_path = $4 WHERE workspace_id = $1 AND channel_id = $2 AND ts = $3`,
    [workspaceId, channelId, ts, relPath]
  );
  return getMessage(workspaceId, channelId, ts);
}

async function refetch(workspaceId, keys) {
  if (!keys.length) return [];
  const { rows } = await pool.query(
    `${MESSAGE_SELECT}
      WHERE m.workspace_id = $1
        AND (m.channel_id, m.ts) IN (SELECT * FROM unnest($2::text[], $3::text[]))`,
    [workspaceId, keys.map((k) => String(k.channel_id)), keys.map((k) => String(k.ts))]
  );
  return rows;
}
