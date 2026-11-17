// Face unlock persistence: encrypted templates, per-session daily unlocks and
// the admin "required for everyone" switch.
//
// Templates are AES-256-GCM encrypted with FACE_ENC_KEY (AAD binds each one
// to its user). They hold only SFace embeddings, never images, and are only
// decrypted inside loadTemplate() for a match.
//
// The backend runs as one process (PM2 fork, instances 1), so the in-memory
// caches below are authoritative between writes; short TTLs only guard
// against hand edits in psql.

import { getPool } from "../auth/db.js";
import { encryptValue, decryptValue } from "../credentials/crypto.js";
import { faceKey } from "./config.js";

export const MODEL_VERSION = "yunet-2023mar+sface-2021dec";
export const UNLOCK_METHODS = new Set(["face", "password", "login", "enroll", "carryover"]);

const CACHE_TTL_MS = 60_000;
const ACTIVITY_WRITE_MS = 60_000;
const KEEP_UNLOCKS_MS = 7 * 24 * 3_600_000;

const enrollCache = new Map(); // userId -> { enrolled, enrolledAt, at }
const unlockCache = new Map(); // `${sid}|${day}` -> { row, at }
const activityWrittenAt = new Map(); // `${sid}|${day}` -> ms
let settingsCache = null; // { requiredForAll, at }
let lastPruneAt = 0;

export async function initFaceSchema() {
  const p = getPool();
  await p.query(`
    CREATE TABLE IF NOT EXISTS face_enrollments (
      user_id        INTEGER PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
      template_ct    BYTEA   NOT NULL,
      template_iv    BYTEA   NOT NULL,
      template_tag   BYTEA   NOT NULL,
      model_version  TEXT    NOT NULL,
      enrolled_at    BIGINT  NOT NULL
    );
    CREATE TABLE IF NOT EXISTS face_session_unlocks (
      sid            TEXT    NOT NULL REFERENCES auth_sessions(sid) ON DELETE CASCADE,
      unlock_day     TEXT    NOT NULL,
      user_id        INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      method         TEXT    NOT NULL,
      unlocked_at    BIGINT  NOT NULL,
      last_active_at BIGINT  NOT NULL,
      PRIMARY KEY (sid, unlock_day)
    );
    CREATE INDEX IF NOT EXISTS ix_face_unlocks_user_day ON face_session_unlocks(user_id, unlock_day);
    CREATE TABLE IF NOT EXISTS face_settings (
      id               SMALLINT PRIMARY KEY CHECK (id = 1),
      required_for_all BOOLEAN  NOT NULL DEFAULT FALSE,
      updated_at       BIGINT,
      updated_by       INTEGER
    );
    INSERT INTO face_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
  `);
}

function fresh(entry, now = Date.now()) {
  return entry && now - entry.at < CACHE_TTL_MS;
}

// ── Enrollment ────────────────────────────────────────────────────────────

export async function enrollmentOf(userId) {
  const hit = enrollCache.get(userId);
  if (fresh(hit)) return hit;
  const { rows } = await getPool().query(
    `SELECT enrolled_at FROM face_enrollments WHERE user_id = $1`,
    [userId]
  );
  const entry = {
    enrolled: !!rows[0],
    enrolledAt: rows[0] ? Number(rows[0].enrolled_at) : null,
    at: Date.now(),
  };
  enrollCache.set(userId, entry);
  return entry;
}

function aad(userId) {
  return Buffer.from(`face:${userId}`, "utf8");
}

/** Stores (or replaces) a user's template: an array of Float32Array embeddings. */
export async function saveTemplate(userId, embeddings, now = Date.now()) {
  const plain = JSON.stringify({
    v: 1,
    e: embeddings.map((e) => Buffer.from(e.buffer, e.byteOffset, e.byteLength).toString("base64")),
  });
  const { ciphertext, iv, tag } = encryptValue(plain, aad(userId), faceKey());
  await getPool().query(
    `INSERT INTO face_enrollments (user_id, template_ct, template_iv, template_tag, model_version, enrolled_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE
        SET template_ct = EXCLUDED.template_ct, template_iv = EXCLUDED.template_iv,
            template_tag = EXCLUDED.template_tag, model_version = EXCLUDED.model_version,
            enrolled_at = EXCLUDED.enrolled_at`,
    [userId, ciphertext, iv, tag, MODEL_VERSION, now]
  );
  enrollCache.set(userId, { enrolled: true, enrolledAt: now, at: Date.now() });
  return now;
}

/** The decrypted embeddings, or null when the user has none (or another model made them). */
export async function loadTemplate(userId) {
  const { rows } = await getPool().query(
    `SELECT template_ct, template_iv, template_tag, model_version FROM face_enrollments WHERE user_id = $1`,
    [userId]
  );
  const r = rows[0];
  if (!r || r.model_version !== MODEL_VERSION) return null;
  const plain = decryptValue({ ciphertext: r.template_ct, iv: r.template_iv, tag: r.template_tag }, aad(userId), faceKey());
  const parsed = JSON.parse(plain);
  return parsed.e.map((b64) => {
    const buf = Buffer.from(b64, "base64");
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  });
}

/** Deletes a user's template. Returns true when one existed. */
export async function deleteTemplate(userId, client = getPool()) {
  const { rowCount } = await client.query(`DELETE FROM face_enrollments WHERE user_id = $1`, [userId]);
  enrollCache.delete(userId);
  return rowCount > 0;
}

/** Enrolled flag + date for every non-deleted login. */
export async function listEnrollments() {
  const { rows } = await getPool().query(
    `SELECT u.id, u.username, u.role, u.enabled, e.name AS display_name, f.enrolled_at
       FROM auth_users u
       LEFT JOIN hr_employees e ON e.user_id = u.id
       LEFT JOIN face_enrollments f ON f.user_id = u.id
      WHERE u.deleted_at IS NULL
      ORDER BY lower(u.username)`
  );
  return rows.map((r) => ({
    id: r.id,
    username: r.username,
    role: r.role,
    displayName: r.display_name || r.username,
    enabled: !!r.enabled,
    enrolled: r.enrolled_at != null,
    enrolledAt: r.enrolled_at != null ? Number(r.enrolled_at) : null,
  }));
}

// ── Settings ──────────────────────────────────────────────────────────────

export async function requiredForAll() {
  if (fresh(settingsCache)) return settingsCache.requiredForAll;
  const { rows } = await getPool().query(`SELECT required_for_all FROM face_settings WHERE id = 1`);
  settingsCache = { requiredForAll: !!rows[0]?.required_for_all, at: Date.now() };
  return settingsCache.requiredForAll;
}

export async function setRequiredForAll(value, actorId) {
  await getPool().query(
    `INSERT INTO face_settings (id, required_for_all, updated_at, updated_by) VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET required_for_all = $1, updated_at = $2, updated_by = $3`,
    [!!value, Date.now(), actorId ?? null]
  );
  settingsCache = { requiredForAll: !!value, at: Date.now() };
}

// ── Daily unlocks ─────────────────────────────────────────────────────────

/** Today's unlock row for a session ({ method, unlockedAt, lastActiveAt }) or null. */
export async function unlockOf(sid, day) {
  const key = `${sid}|${day}`;
  const hit = unlockCache.get(key);
  if (fresh(hit)) return hit.row;
  const { rows } = await getPool().query(
    `SELECT method, unlocked_at, last_active_at FROM face_session_unlocks WHERE sid = $1 AND unlock_day = $2`,
    [sid, day]
  );
  const row = rows[0]
    ? { method: rows[0].method, unlockedAt: Number(rows[0].unlocked_at), lastActiveAt: Number(rows[0].last_active_at) }
    : null;
  if (unlockCache.size > 20_000) unlockCache.clear();
  unlockCache.set(key, { row, at: Date.now() });
  return row;
}

/** Marks a session unlocked for `day`. A later method replaces an earlier one. */
export async function recordUnlock({ sid, userId, day, method, now = Date.now() }) {
  if (!UNLOCK_METHODS.has(method)) throw new Error(`bad unlock method ${method}`);
  await getPool().query(
    `INSERT INTO face_session_unlocks (sid, unlock_day, user_id, method, unlocked_at, last_active_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (sid, unlock_day) DO UPDATE
        SET method = EXCLUDED.method, unlocked_at = EXCLUDED.unlocked_at, last_active_at = EXCLUDED.last_active_at`,
    [sid, day, userId, method, now]
  );
  const key = `${sid}|${day}`;
  unlockCache.set(key, { row: { method, unlockedAt: now, lastActiveAt: now }, at: Date.now() });
  activityWrittenAt.set(key, now);
  if (now - lastPruneAt > 6 * 3_600_000) {
    lastPruneAt = now;
    getPool()
      .query(`DELETE FROM face_session_unlocks WHERE unlocked_at < $1`, [now - KEEP_UNLOCKS_MS])
      .catch(() => {});
  }
}

/**
 * Notes that an unlocked session did something. Kept in memory on every call,
 * written to the DB at most once a minute; only carry-over decisions read it.
 */
export function noteActivity(sid, day, now = Date.now()) {
  const key = `${sid}|${day}`;
  const hit = unlockCache.get(key);
  if (hit?.row) hit.row.lastActiveAt = now;
  const last = activityWrittenAt.get(key) || 0;
  if (now - last < ACTIVITY_WRITE_MS) return;
  activityWrittenAt.set(key, now);
  if (activityWrittenAt.size > 20_000) activityWrittenAt.clear();
  getPool()
    .query(
      `UPDATE face_session_unlocks SET last_active_at = GREATEST(last_active_at, $3) WHERE sid = $1 AND unlock_day = $2`,
      [sid, day, now]
    )
    .catch(() => {});
}

/**
 * True when any live session of the user passes today's check. A session
 * signed in today counts only when `loginCounts` (users without Face unlock).
 */
export async function userHasUnlockedSession(userId, { day, dayStartMs, loginCounts, now, idleGraceMs }) {
  const { rows } = await getPool().query(
    `SELECT 1
       FROM auth_sessions s
       LEFT JOIN face_session_unlocks f ON f.sid = s.sid AND f.unlock_day = $2
      WHERE s.user_id = $1 AND s.revoked_at IS NULL
        AND (($5 AND s.created_at >= $3)
             OR (f.sid IS NOT NULL AND (f.method <> 'carryover' OR f.last_active_at >= $4)))
      LIMIT 1`,
    [userId, day, dayStartMs, now - idleGraceMs, !!loginCounts]
  );
  return rows.length > 0;
}

/** Test hook: forget every cached value. */
export function _resetFaceCaches() {
  enrollCache.clear();
  unlockCache.clear();
  activityWrittenAt.clear();
  settingsCache = null;
}
