// Multi-agent collaboration layer for the shared company WhatsApp inbox.
//
// Three concerns, intentionally co-located because they share schema and
// query patterns:
//
//   1. conversation_locks — single-writer lock per (session_id, chat_id).
//      Only one agent at a time can hold the lock; others see AGENT_ACTIVE
//      / LOCK_ACQUIRED events on the wa:<sessionId> room and know not to
//      reply. Lock auto-expires after LOCK_TTL_MS so a crashed/closed tab
//      can't pin a chat forever. Heartbeat refresh extends TTL while the
//      agent is actively typing or viewing.
//
//   2. agent_activity — append-only audit of typing/viewing/send/lock
//      events. Backs the activity feed and lets ops trace who replied
//      when. Capped via a janitor that prunes rows older than RETENTION_MS.
//
//   3. internal_notes — agent-only annotations attached to a chat. Never
//      sent to WhatsApp; visible only to operator+admin via REST.
//
// Tables follow the existing `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD
// COLUMN IF NOT EXISTS` migration pattern used by the rest of the backend
// (no Prisma yet — this stays raw `pg` for parity with `db.js`).
//
// All session_id columns FK whatsapp_sessions(id) ON DELETE CASCADE so
// purging a session cleans up locks/notes/activity atomically.

import { pool } from "../../db.js";

// Lock TTL: how long an unrefreshed lock stays held. Short enough that a
// crashed tab doesn't pin a chat, long enough that brief network blips
// don't drop the lock from under an actively-typing operator. The frontend
// heartbeats via socket every LOCK_HEARTBEAT_MS while a chat is open.
export const LOCK_TTL_MS = 90_000;
export const LOCK_HEARTBEAT_MS = 30_000;
const ACTIVITY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const SKIP_DB = process.env.SKIP_DB === "1";

export async function initCollabSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS conversation_locks (
      session_id   TEXT   NOT NULL,
      chat_id      TEXT   NOT NULL,
      user_id      INTEGER NOT NULL,
      acquired_at  BIGINT  NOT NULL,
      expires_at   BIGINT  NOT NULL,
      refreshed_at BIGINT  NOT NULL,
      PRIMARY KEY (session_id, chat_id)
    );
    CREATE INDEX IF NOT EXISTS idx_locks_expires
      ON conversation_locks (expires_at);
    CREATE INDEX IF NOT EXISTS idx_locks_user
      ON conversation_locks (user_id);

    CREATE TABLE IF NOT EXISTS agent_activity (
      id          BIGSERIAL PRIMARY KEY,
      session_id  TEXT    NOT NULL,
      chat_id     TEXT,
      user_id     INTEGER NOT NULL,
      kind        TEXT    NOT NULL,
      payload     JSONB,
      created_at  BIGINT  NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_activity_session_created
      ON agent_activity (session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_activity_chat_created
      ON agent_activity (session_id, chat_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS internal_notes (
      id          BIGSERIAL PRIMARY KEY,
      session_id  TEXT    NOT NULL,
      chat_id     TEXT    NOT NULL,
      user_id     INTEGER NOT NULL,
      body        TEXT    NOT NULL,
      created_at  BIGINT  NOT NULL,
      updated_at  BIGINT  NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_notes_chat_created
      ON internal_notes (session_id, chat_id, created_at DESC);

    -- Attribution column on the existing messages table. The send route
    -- writes this for outgoing messages so we can report which agent sent
    -- which reply. Nullable — pre-existing rows and inbound messages have
    -- no responder.
    ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS replied_by_user_id INTEGER;
  `);

  // FK additions are wrapped in DO $$ blocks so re-running the schema init
  // doesn't error if the constraint already exists. The ALTER form has no
  // IF NOT EXISTS variant in PG <16, hence the catalog probe.
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'conversation_locks_session_fk'
      ) THEN
        ALTER TABLE conversation_locks
          ADD CONSTRAINT conversation_locks_session_fk
          FOREIGN KEY (session_id) REFERENCES whatsapp_sessions(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'agent_activity_session_fk'
      ) THEN
        ALTER TABLE agent_activity
          ADD CONSTRAINT agent_activity_session_fk
          FOREIGN KEY (session_id) REFERENCES whatsapp_sessions(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'internal_notes_session_fk'
      ) THEN
        ALTER TABLE internal_notes
          ADD CONSTRAINT internal_notes_session_fk
          FOREIGN KEY (session_id) REFERENCES whatsapp_sessions(id) ON DELETE CASCADE;
      END IF;
    END $$;
  `);
}

/**
 * Acquire (or refresh) the lock for a chat. Returns the resulting lock row
 * plus a `holderChanged` flag so the caller knows whether to emit
 * LOCK_ACQUIRED (new owner) or just an expiry refresh (same owner).
 *
 * Semantics:
 *   - If no lock row → insert, holderChanged = true.
 *   - If lock held by same user → refresh expiry, holderChanged = false.
 *   - If lock held by another user but expired → take over, holderChanged = true.
 *   - If lock held by another user and still valid → no-op, returns existing
 *     row with `acquired = false`.
 *
 * Single SQL round-trip (INSERT … ON CONFLICT DO UPDATE WHERE …) so two
 * concurrent acquirers can't both win. PG serializes the row write.
 */
export async function acquireLock(sessionId, chatId, userId, now = Date.now()) {
  if (SKIP_DB) return { acquired: true, holderChanged: true, lock: null };
  const expiresAt = now + LOCK_TTL_MS;
  const { rows } = await pool.query(
    `INSERT INTO conversation_locks
        (session_id, chat_id, user_id, acquired_at, expires_at, refreshed_at)
     VALUES ($1, $2, $3, $4, $5, $4)
     ON CONFLICT (session_id, chat_id) DO UPDATE
        SET user_id = EXCLUDED.user_id,
            acquired_at = CASE
              WHEN conversation_locks.user_id = EXCLUDED.user_id
                THEN conversation_locks.acquired_at
              ELSE EXCLUDED.acquired_at
            END,
            expires_at = EXCLUDED.expires_at,
            refreshed_at = EXCLUDED.refreshed_at
        WHERE conversation_locks.user_id = EXCLUDED.user_id
           OR conversation_locks.expires_at <= EXCLUDED.refreshed_at
     RETURNING session_id, chat_id, user_id, acquired_at, expires_at, refreshed_at,
               (xmax = 0) AS inserted`,
    [sessionId, chatId, userId, now, expiresAt]
  );
  if (!rows[0]) {
    // ON CONFLICT WHERE failed — lock is held by a different user and still
    // valid. Return the existing row so the caller can emit a denial.
    const { rows: existing } = await pool.query(
      `SELECT session_id, chat_id, user_id, acquired_at, expires_at, refreshed_at
       FROM conversation_locks
       WHERE session_id=$1 AND chat_id=$2`,
      [sessionId, chatId]
    );
    return { acquired: false, holderChanged: false, lock: existing[0] || null };
  }
  const lock = rows[0];
  const holderChanged = !!lock.inserted || lock.acquired_at === now;
  delete lock.inserted;
  return { acquired: true, holderChanged, lock };
}

export async function refreshLock(sessionId, chatId, userId, now = Date.now()) {
  if (SKIP_DB) return { ok: true, lock: null };
  const expiresAt = now + LOCK_TTL_MS;
  const { rows } = await pool.query(
    `UPDATE conversation_locks
        SET expires_at = $4, refreshed_at = $3
      WHERE session_id=$1 AND chat_id=$2 AND user_id=$3
            AND expires_at > $5
      RETURNING session_id, chat_id, user_id, acquired_at, expires_at, refreshed_at`,
    [sessionId, chatId, userId, expiresAt, now]
  );
  // No row updated = lock was lost (expired or taken over). Caller should
  // re-acquire if user is still actively typing/viewing.
  return { ok: rows.length > 0, lock: rows[0] || null };
}

export async function releaseLock(sessionId, chatId, userId) {
  if (SKIP_DB) return { released: true };
  const { rowCount } = await pool.query(
    `DELETE FROM conversation_locks
      WHERE session_id=$1 AND chat_id=$2 AND user_id=$3`,
    [sessionId, chatId, userId]
  );
  return { released: rowCount > 0 };
}

export async function getLockForChat(sessionId, chatId, now = Date.now()) {
  if (SKIP_DB) return null;
  const { rows } = await pool.query(
    `SELECT session_id, chat_id, user_id, acquired_at, expires_at, refreshed_at
     FROM conversation_locks
     WHERE session_id=$1 AND chat_id=$2 AND expires_at > $3`,
    [sessionId, chatId, now]
  );
  return rows[0] || null;
}

export async function listActiveLocks(sessionId, now = Date.now()) {
  if (SKIP_DB) return [];
  // user_name resolves from the HR row when present (richer display name),
  // falling back to the auth_users.username so a user without an HR profile
  // still renders a label instead of a numeric id.
  const { rows } = await pool.query(
    `SELECT l.session_id, l.chat_id, l.user_id, l.acquired_at, l.expires_at,
            l.refreshed_at, u.username, u.role,
            COALESCE(e.name, u.username) AS user_name,
            e.email
     FROM conversation_locks l
     LEFT JOIN auth_users u ON u.id = l.user_id
     LEFT JOIN hr_employees e ON e.user_id = l.user_id
     WHERE l.session_id=$1 AND l.expires_at > $2
     ORDER BY l.acquired_at DESC`,
    [sessionId, now]
  );
  return rows;
}

/**
 * Best-effort sweep of expired locks. Runs on a timer (see server.js) so
 * a crashed/abandoned tab can't pin a chat forever even if the lock
 * record stays in the DB. Returns rows that were actually released so
 * the caller can emit LOCK_RELEASED for each.
 */
export async function sweepExpiredLocks(now = Date.now()) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `DELETE FROM conversation_locks
      WHERE expires_at <= $1
      RETURNING session_id, chat_id, user_id`,
    [now]
  );
  return rows;
}

/**
 * Drop every lock held by a user. Called when the last socket for that
 * user disconnects (debounced by the same OFFLINE_DEBOUNCE_MS as presence
 * so a brief reconnect doesn't churn LOCK_RELEASED events). Returns rows
 * for fan-out.
 */
export async function releaseAllLocksForUser(userId) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `DELETE FROM conversation_locks
      WHERE user_id = $1
      RETURNING session_id, chat_id, user_id`,
    [userId]
  );
  return rows;
}

export async function recordActivity(sessionId, chatId, userId, kind, payload) {
  if (SKIP_DB) return;
  await pool.query(
    `INSERT INTO agent_activity
        (session_id, chat_id, user_id, kind, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [sessionId, chatId || null, userId, kind, payload || null, Date.now()]
  );
}

export async function pruneActivity(now = Date.now()) {
  if (SKIP_DB) return 0;
  const { rowCount } = await pool.query(
    `DELETE FROM agent_activity WHERE created_at < $1`,
    [now - ACTIVITY_RETENTION_MS]
  );
  return rowCount;
}

export async function addNote(sessionId, chatId, userId, body) {
  if (SKIP_DB) return null;
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO internal_notes (session_id, chat_id, user_id, body, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     RETURNING id, session_id, chat_id, user_id, body, created_at, updated_at`,
    [sessionId, chatId, userId, body, now]
  );
  return rows[0] || null;
}

export async function listNotes(sessionId, chatId, limit = 100) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `SELECT n.id, n.session_id, n.chat_id, n.user_id, n.body,
            n.created_at, n.updated_at,
            COALESCE(e.name, u.username) AS user_name,
            e.email
     FROM internal_notes n
     LEFT JOIN auth_users u ON u.id = n.user_id
     LEFT JOIN hr_employees e ON e.user_id = n.user_id
     WHERE n.session_id=$1 AND n.chat_id=$2
     ORDER BY n.created_at DESC
     LIMIT $3`,
    [sessionId, chatId, Math.min(Math.max(Number(limit) || 100, 1), 500)]
  );
  return rows;
}

/**
 * Tag an outgoing message with the agent who sent it. Race-safe against
 * Baileys' `messages.upsert` arrival: the send route calls this right after
 * `sock.sendMessage` returns, but the upsert may not have written the row
 * yet. Retry once after a short delay; if the row still isn't there we
 * give up silently — attribution is auxiliary metadata, not load-bearing.
 *
 * Accepts an extended profile object so the role and display name are frozen
 * at send time (history stays correct after a user is renamed/demoted/
 * removed). Back-compat: if a bare userId is passed, role/name fields stay
 * NULL and the frontend falls back to a generic label.
 */
export async function attributeOutgoingMessage(sessionId, chatId, msgId, profile) {
  if (SKIP_DB || !msgId) return false;
  const userId = typeof profile === "object" ? profile?.userId : profile;
  const role = typeof profile === "object" ? profile?.role || null : null;
  const displayName =
    typeof profile === "object" ? profile?.displayName || null : null;
  const attempt = async () =>
    pool.query(
      `UPDATE messages
          SET replied_by_user_id = $4,
              sender_role        = $5,
              sender_name        = $6
        WHERE session_id=$1 AND chat_id=$2 AND id=$3
              AND replied_by_user_id IS NULL`,
      [sessionId, chatId, msgId, userId || null, role, displayName]
    );
  let r = await attempt();
  if (r.rowCount > 0) return true;
  await new Promise((res) => setTimeout(res, 1500));
  r = await attempt();
  return r.rowCount > 0;
}

export async function deleteNote(sessionId, chatId, noteId, userId, isAdmin) {
  if (SKIP_DB) return false;
  const cond = isAdmin
    ? `id=$3 AND session_id=$1 AND chat_id=$2`
    : `id=$3 AND session_id=$1 AND chat_id=$2 AND user_id=$4`;
  const params = isAdmin ? [sessionId, chatId, noteId] : [sessionId, chatId, noteId, userId];
  const { rowCount } = await pool.query(`DELETE FROM internal_notes WHERE ${cond}`, params);
  return rowCount > 0;
}
