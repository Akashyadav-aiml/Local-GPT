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
import { initMessageMarksSchema } from "./message-marks.js";

// Lock TTL: how long an unrefreshed lock stays held. Short enough that a
// crashed tab doesn't pin a chat, long enough that brief network blips
// don't drop the lock from under an actively-typing operator. The frontend
// heartbeats via socket every LOCK_HEARTBEAT_MS while a chat is open.
export const LOCK_TTL_MS = 90_000;
export const LOCK_HEARTBEAT_MS = 30_000;
const ACTIVITY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const SKIP_DB = process.env.SKIP_DB === "1";

// ---------------------------------------------------------------------------
// Pending portal-sender attribution registry.
//
// Why: `_persistIncomingMessage` ingests every outbound WhatsApp echo
// (Baileys → messages.upsert) and writes the row via insertMessage with
// `ON CONFLICT DO NOTHING`. Without a way to know that this outgoing row
// originated from a specific portal user, the row lands with NULL
// sender_role / sender_name / replied_by_user_id. The historical fix was
// a post-hoc UPDATE (attributeOutgoingMessage) racing the echo with one
// 1.5s retry — slow networks, server-side delays, or a backend restart
// mid-flight all caused permanent attribution loss.
//
// This registry breaks the race: the send route registers the resolved
// profile keyed by the generated WAMessage id BEFORE the Baileys upload
// finishes. Persistence pipeline consumes the entry at insert time so
// attribution is baked into the row on the very first INSERT, not patched
// in afterwards.
//
// Process-local Map + 5-min TTL bounds growth. A missed entry (entry GC'd
// before the echo lands) still falls back to attributeOutgoingMessage's
// belt-and-braces UPDATE plus the boot-time backfill, so attribution is
// recoverable in every reasonable failure mode.
// ---------------------------------------------------------------------------
const PENDING_ATTRIBUTION_TTL_MS = 5 * 60_000;
const PENDING_ATTRIBUTION_MAX = 5000;
const pendingAttribution = new Map(); // msgId -> { profile, expiresAt }

function evictExpiredAttribution(now = Date.now()) {
  if (pendingAttribution.size < PENDING_ATTRIBUTION_MAX) return;
  for (const [id, entry] of pendingAttribution) {
    if (entry.expiresAt <= now) pendingAttribution.delete(id);
  }
  if (pendingAttribution.size >= PENDING_ATTRIBUTION_MAX) {
    // Hard cap reached even after expiry sweep — drop oldest (insertion
    // order). Caller fallback paths still recover attribution via the
    // post-hoc UPDATE and boot backfill.
    const oldest = pendingAttribution.keys().next().value;
    if (oldest !== undefined) pendingAttribution.delete(oldest);
  }
}

/**
 * Register a portal user's attribution for an outgoing WAMessage id.
 * Call from the send route the moment Baileys hands back the id.
 * Idempotent — re-registering the same id refreshes the TTL.
 */
export function registerPendingAttribution(msgId, profile) {
  if (!msgId || !profile?.userId) return;
  evictExpiredAttribution();
  pendingAttribution.set(msgId, {
    profile: {
      userId: profile.userId,
      role: profile.role || null,
      displayName: profile.displayName || null,
    },
    expiresAt: Date.now() + PENDING_ATTRIBUTION_TTL_MS,
  });
}

/**
 * Look up + remove the pending attribution for a WAMessage id.
 * Returns the profile or null. Called from `_persistIncomingMessage`
 * exactly once per id so a duplicate echo doesn't re-pay the lookup
 * (the row already has attribution after the first insert).
 */
export function consumePendingAttribution(msgId) {
  if (!msgId) return null;
  const entry = pendingAttribution.get(msgId);
  if (!entry) return null;
  pendingAttribution.delete(msgId);
  if (entry.expiresAt < Date.now()) return null;
  return entry.profile;
}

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

    -- Structured teammate @mentions for a note (additive, nullable). Holds a
    -- JSON array of { userId, displayName } resolved + sanitized server-side at
    -- write time. Pre-existing notes stay NULL and render as plain text. Never
    -- read by the WhatsApp pipeline — internal-notes surface only.
    ALTER TABLE internal_notes
      ADD COLUMN IF NOT EXISTS mentions JSONB;

    -- Per-user-per-chat preferences. Lets each agent independently mute /
    -- pin / archive a chat without affecting how other agents see the
    -- shared inbox. The push fan-out reads muted_until per user to
    -- suppress the lock-screen alert (in-app sound still fires unless
    -- the user also flipped notification_settings).
    CREATE TABLE IF NOT EXISTS chat_user_prefs (
      session_id   TEXT    NOT NULL,
      chat_id      TEXT    NOT NULL,
      user_id      INTEGER NOT NULL,
      muted_until  BIGINT,
      pinned_at    BIGINT,
      archived_at  BIGINT,
      updated_at   BIGINT  NOT NULL,
      PRIMARY KEY (session_id, chat_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_user_prefs_user
      ON chat_user_prefs (user_id);
    CREATE INDEX IF NOT EXISTS idx_chat_user_prefs_muted
      ON chat_user_prefs (session_id, chat_id, muted_until)
      WHERE muted_until IS NOT NULL;

    -- Attribution column on the existing messages table. The send route
    -- writes this for outgoing messages so we can report which agent sent
    -- which reply. Nullable — pre-existing rows and inbound messages have
    -- no responder.
    ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS replied_by_user_id INTEGER;

    -- Per-employee read marker (additive). Stamps the highest message ts an
    -- individual agent has marked read for a chat, so unread is tracked PER
    -- USER instead of the shared chats.unread. The shared columns/broadcasts
    -- are left untouched — this is a parallel layer read only by the
    -- /chats/unread endpoint. Default 0 → falls back to the per-user baseline
    -- in notification_settings.unread_baseline_ts.
    ALTER TABLE chat_user_prefs
      ADD COLUMN IF NOT EXISTS last_read_ts BIGINT NOT NULL DEFAULT 0;

    -- Custom chat lists ("+" chips above the chat list): private per user,
    -- scoped to the session. Members reach their session through the list.
    CREATE TABLE IF NOT EXISTS chat_lists (
      id          SERIAL  PRIMARY KEY,
      session_id  TEXT    NOT NULL,
      user_id     INTEGER NOT NULL,
      name        TEXT    NOT NULL,
      created_at  BIGINT  NOT NULL,
      updated_at  BIGINT  NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_chat_lists_user_name
      ON chat_lists (session_id, user_id, lower(name));
    CREATE TABLE IF NOT EXISTS chat_list_members (
      list_id   INTEGER NOT NULL REFERENCES chat_lists(id) ON DELETE CASCADE,
      chat_id   TEXT    NOT NULL,
      added_at  BIGINT  NOT NULL,
      PRIMARY KEY (list_id, chat_id)
    );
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
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chat_user_prefs_session_fk'
      ) THEN
        ALTER TABLE chat_user_prefs
          ADD CONSTRAINT chat_user_prefs_session_fk
          FOREIGN KEY (session_id) REFERENCES whatsapp_sessions(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chat_user_prefs_user_fk'
      ) THEN
        ALTER TABLE chat_user_prefs
          ADD CONSTRAINT chat_user_prefs_user_fk
          FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chat_lists_session_fk'
      ) THEN
        ALTER TABLE chat_lists
          ADD CONSTRAINT chat_lists_session_fk
          FOREIGN KEY (session_id) REFERENCES whatsapp_sessions(id) ON DELETE CASCADE;
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'chat_lists_user_fk'
      ) THEN
        ALTER TABLE chat_lists
          ADD CONSTRAINT chat_lists_user_fk
          FOREIGN KEY (user_id) REFERENCES auth_users(id) ON DELETE CASCADE;
      END IF;
    END $$;
  `);

  // Message pins (WhatsApp) and per-user stars: message-marks.js.
  await initMessageMarksSchema();
}

// ---------- chat_user_prefs accessors ----------

export async function getChatUserPrefs(sessionId, chatId, userId) {
  if (SKIP_DB || !sessionId || !chatId || !userId) return null;
  const { rows } = await pool.query(
    `SELECT muted_until, pinned_at, archived_at, updated_at
       FROM chat_user_prefs
      WHERE session_id = $1 AND chat_id = $2 AND user_id = $3`,
    [sessionId, chatId, userId]
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    mutedUntil: r.muted_until ? Number(r.muted_until) : null,
    pinnedAt: r.pinned_at ? Number(r.pinned_at) : null,
    archivedAt: r.archived_at ? Number(r.archived_at) : null,
    updatedAt: Number(r.updated_at),
  };
}

export async function setChatUserPrefs(sessionId, chatId, userId, patch) {
  if (SKIP_DB || !sessionId || !chatId || !userId) return null;
  const now = Date.now();
  // Upsert pattern — INSERT defaults; UPDATE on conflict only the fields
  // the caller provided. Sending `null` in `patch.mutedUntil` clears the
  // mute (intentional — same shape as the notification_settings PATCH).
  const fields = ["muted_until", "pinned_at", "archived_at"];
  const apiToCol = {
    mutedUntil: "muted_until",
    pinnedAt: "pinned_at",
    archivedAt: "archived_at",
  };
  const setClauses = [];
  const insertVals = { muted_until: null, pinned_at: null, archived_at: null };
  for (const [api, col] of Object.entries(apiToCol)) {
    if (!(api in (patch || {}))) continue;
    const raw = patch[api];
    const val =
      raw === null
        ? null
        : Number.isFinite(Number(raw)) && Number(raw) > 0
          ? Number(raw)
          : null;
    insertVals[col] = val;
    setClauses.push(`${col} = EXCLUDED.${col}`);
  }
  setClauses.push("updated_at = EXCLUDED.updated_at");
  await pool.query(
    `INSERT INTO chat_user_prefs
       (session_id, chat_id, user_id, muted_until, pinned_at, archived_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (session_id, chat_id, user_id) DO UPDATE SET
       ${setClauses.join(", ")}`,
    [
      sessionId,
      chatId,
      userId,
      insertVals.muted_until,
      insertVals.pinned_at,
      insertVals.archived_at,
      now,
    ]
  );
  return getChatUserPrefs(sessionId, chatId, userId);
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
// 5s grace beyond expires_at so the sweep cannot race a heartbeat that
// just refreshed the lock — without it, a heartbeat at T+89.9s and a
// sweep tick at T+90.1s can fight over a lock the holder still believes
// is theirs.
const LOCK_SWEEP_GRACE_MS = 5_000;

export async function sweepExpiredLocks(now = Date.now()) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `DELETE FROM conversation_locks
      WHERE expires_at <= $1
      RETURNING session_id, chat_id, user_id`,
    [now - LOCK_SWEEP_GRACE_MS]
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

export async function addNote(sessionId, chatId, userId, body, mentions = null) {
  if (SKIP_DB) return null;
  const now = Date.now();
  // `mentions` is an optional pre-sanitized array of { userId, displayName }.
  // Stored as JSONB; NULL when the note has no teammate mentions (keeps
  // pre-existing call shape intact — back-compat for any caller passing four args).
  const mentionsJson =
    Array.isArray(mentions) && mentions.length ? JSON.stringify(mentions) : null;
  const { rows } = await pool.query(
    `INSERT INTO internal_notes (session_id, chat_id, user_id, body, mentions, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     RETURNING id, session_id, chat_id, user_id, body, mentions, created_at, updated_at`,
    [sessionId, chatId, userId, body, mentionsJson, now]
  );
  return rows[0] || null;
}

export async function listNotes(sessionId, chatId, limit = 100) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `SELECT n.id, n.session_id, n.chat_id, n.user_id, n.body, n.mentions,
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
 * Resolve a set of candidate user ids to the subset that may actually be
 * @mentioned, with the canonical display name + role re-derived from the DB.
 * Used by the note-create route to validate + sanitize client-supplied mentions:
 * unknown / disabled / outside-workspace ids are dropped, and the displayName is
 * rebuilt server-side (never trust the client's label). Mirrors the audience set
 * used by the notification fan-out (enabled auth_users).
 *
 * Returns a Map<userId(number), { userId, displayName, role }>.
 */
export async function resolveMentionableUsers(userIds) {
  const ids = Array.from(
    new Set((Array.isArray(userIds) ? userIds : []).map((n) => Number(n)).filter(Number.isInteger))
  );
  if (SKIP_DB || ids.length === 0) return new Map();
  const { rows } = await pool.query(
    `SELECT u.id, u.role, COALESCE(e.name, u.username) AS name
       FROM auth_users u
       LEFT JOIN hr_employees e ON e.user_id = u.id
      WHERE u.enabled = TRUE AND u.id = ANY($1::int[])`,
    [ids]
  );
  const out = new Map();
  for (const r of rows) {
    out.set(Number(r.id), {
      userId: Number(r.id),
      displayName: r.name || `User ${r.id}`,
      role: r.role || null,
    });
  }
  return out;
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
  // Mirror into the pending-attribution registry so the persistence pipeline
  // can resolve attribution at INSERT time if the Baileys echo hasn't landed
  // yet. Guards against the historical race window where the UPDATE below
  // ran before the row existed and the row was therefore born without
  // attribution. Safe to register multiple times (TTL refresh).
  if (userId) {
    registerPendingAttribution(msgId, { userId, role, displayName });
  }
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

/**
 * Portal users who are "members" of a chat — i.e. agents who have actually
 * worked THIS conversation: replied in it (`messages.replied_by_user_id`), left
 * an internal note, recorded any collab activity (claim / lock / send / note via
 * `agent_activity`), or currently own the claim (`chats.claimed_by_user_id`).
 * Used to scope the @mention picker to the conversation instead of the whole
 * portal directory. Read-only union over existing tables — no schema change.
 *
 * Returns rows shaped for the mention dropdown: id, role, name, username,
 * photo_url, status (presence). Only enabled users; deduped; name-sorted.
 */
export async function getActiveChatAgents(sessionId, chatId) {
  if (SKIP_DB || !chatId) return [];
  const { rows } = await pool.query(
    `WITH active AS (
       SELECT replied_by_user_id AS uid
         FROM messages
        WHERE session_id = $1 AND chat_id = $2 AND replied_by_user_id IS NOT NULL
       UNION
       SELECT user_id FROM internal_notes WHERE session_id = $1 AND chat_id = $2
       UNION
       SELECT user_id FROM agent_activity
        WHERE session_id = $1 AND chat_id = $2 AND user_id IS NOT NULL
       UNION
       SELECT claimed_by_user_id
         FROM chats
        WHERE session_id = $1 AND id = $2 AND claimed_by_user_id IS NOT NULL
     )
     SELECT u.id, u.role, COALESCE(e.name, u.username) AS name, u.username,
            e.photo_url, COALESCE(p.status, 'offline') AS status
       FROM active a
       JOIN auth_users u ON u.id = a.uid AND u.enabled = TRUE
       LEFT JOIN hr_employees e ON e.user_id = u.id
       LEFT JOIN user_presence p ON p.user_id = u.id
      WHERE a.uid IS NOT NULL
      ORDER BY name`,
    [sessionId, chatId]
  );
  return rows;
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
