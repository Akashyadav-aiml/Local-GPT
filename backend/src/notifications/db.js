// Per-user notification preferences for the shared inbox.
//
// Persisted server-side so a sound rule set on one device is honored on
// every other device the same user is logged in on. Defaults are
// `soundEnabled=true, volume=80` — a fresh login chimes by default.
//
// The (rare) write traffic is one PATCH per settings toggle. Read traffic
// is one GET per page-load by NotificationProvider; cache it in a
// process-local Map if that volume ever becomes a concern (today: not).

import { pool } from "../../db.js";

const SKIP_DB = process.env.SKIP_DB === "1";

export async function initNotificationSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notification_settings (
      user_id           INTEGER PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
      sound_enabled     BOOLEAN NOT NULL DEFAULT TRUE,
      desktop_enabled   BOOLEAN NOT NULL DEFAULT TRUE,
      volume            INTEGER NOT NULL DEFAULT 80,
      mute_until        BIGINT,
      quiet_hours_start SMALLINT,
      quiet_hours_end   SMALLINT,
      updated_at        BIGINT  NOT NULL
    );
  `);
  // Added after the table shipped — existing rows need the column backfilled
  // with the same default. No migration tool here (see CLAUDE.md), so the
  // ALTER lives inline next to the CREATE.
  await pool.query(
    `ALTER TABLE notification_settings
       ADD COLUMN IF NOT EXISTS desktop_enabled BOOLEAN NOT NULL DEFAULT TRUE`
  );
  // The time zone the quiet hours were set in (IANA name, e.g. "Asia/Kolkata"),
  // sent by the client with them. The push gate reads the hour there, not in
  // the server's own clock zone (UTC on a VPS). NULL on rows saved before it
  // existed: the server's local hour, as before.
  await pool.query(
    `ALTER TABLE notification_settings
       ADD COLUMN IF NOT EXISTS time_zone TEXT`
  );
  // Per-employee unread baseline (additive). The floor below which inbound
  // messages are NOT counted as unread for this user — set to "now" the first
  // time the user's settings row is created. This bounds the initial unread at
  // feature launch (history before the baseline reads as already-seen) and
  // keeps each agent's count independent: one agent reading a chat advances
  // only their own chat_user_prefs.last_read_ts, never another agent's floor.
  await pool.query(
    `ALTER TABLE notification_settings
       ADD COLUMN IF NOT EXISTS unread_baseline_ts BIGINT`
  );
  // Backfill existing rows once so current users start "caught up" at launch
  // rather than seeing the entire message history as unread.
  await pool.query(
    `UPDATE notification_settings
        SET unread_baseline_ts = $1
      WHERE unread_baseline_ts IS NULL`,
    [Date.now()]
  );
  // A custom chime the user uploaded (Settings → Notification sound). One per
  // user, kept in Postgres so it follows them to every device and is in the
  // nightly DB backup. Small by design (NOTIFICATION_SOUND_MAX_BYTES).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS notification_sounds (
      user_id    INTEGER PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
      name       TEXT    NOT NULL,
      mime       TEXT    NOT NULL,
      size       INTEGER NOT NULL,
      data       BYTEA   NOT NULL,
      updated_at BIGINT  NOT NULL
    );
  `);
}

function rowToApi(r) {
  if (!r) return null;
  return {
    soundEnabled: !!r.sound_enabled,
    desktopEnabled: !!r.desktop_enabled,
    volume: Number(r.volume),
    muteUntil: r.mute_until == null ? null : Number(r.mute_until),
    quietHoursStart: r.quiet_hours_start == null ? null : Number(r.quiet_hours_start),
    quietHoursEnd: r.quiet_hours_end == null ? null : Number(r.quiet_hours_end),
    timeZone: r.time_zone || null,
    // The uploaded chime (never its bytes): the client plays
    // GET /api/notification-settings/sound?v=<updatedAt>. null = default chime.
    customSound:
      r.sound_name == null ? null : { name: r.sound_name, updatedAt: Number(r.sound_updated_at) },
    updatedAt: Number(r.updated_at),
  };
}

/**
 * Insert defaults if missing, return the row. Idempotent — every caller
 * lands on a usable settings object even on a brand-new user.
 */
export async function getOrCreateSettings(userId) {
  if (SKIP_DB) {
    return {
      soundEnabled: true,
      desktopEnabled: true,
      volume: 80,
      muteUntil: null,
      quietHoursStart: null,
      quietHoursEnd: null,
      timeZone: null,
      customSound: null,
      updatedAt: Date.now(),
    };
  }
  const now = Date.now();
  await pool.query(
    `INSERT INTO notification_settings (user_id, sound_enabled, volume, updated_at, unread_baseline_ts)
     VALUES ($1, TRUE, 80, $2, $2)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, now]
  );
  const { rows } = await pool.query(
    `SELECT ns.*, s.name AS sound_name, s.updated_at AS sound_updated_at
       FROM notification_settings ns
       LEFT JOIN notification_sounds s ON s.user_id = ns.user_id
      WHERE ns.user_id = $1`,
    [userId]
  );
  return rowToApi(rows[0]);
}

// API field → column. Anything not in this map is silently ignored so a
// future client sending unknown fields can't write garbage.
const FIELD_MAP = {
  soundEnabled: "sound_enabled",
  desktopEnabled: "desktop_enabled",
  volume: "volume",
  muteUntil: "mute_until",
  quietHoursStart: "quiet_hours_start",
  quietHoursEnd: "quiet_hours_end",
  timeZone: "time_zone",
};

// An IANA zone name this runtime knows ("Asia/Kolkata"), else null.
function validTimeZone(raw) {
  if (typeof raw !== "string" || !raw || raw.length > 64) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: raw });
    return raw;
  } catch {
    return null;
  }
}

function coerce(api, raw) {
  if (api === "soundEnabled" || api === "desktopEnabled") return !!raw;
  if (api === "volume") {
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(100, n));
  }
  if (api === "muteUntil") {
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  }
  if (api === "quietHoursStart" || api === "quietHoursEnd") {
    if (raw === null) return null;
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n)) return null;
    return Math.max(0, Math.min(23, n));
  }
  if (api === "timeZone") return validTimeZone(raw);
  return raw;
}

/**
 * Partial update. Caller hands in any subset of API field names; the
 * stored row is updated in place. Returns the refreshed row.
 */
export async function updateSettings(userId, patch) {
  if (SKIP_DB) return getOrCreateSettings(userId);
  // Ensure a row exists so the UPDATE below always lands.
  await getOrCreateSettings(userId);

  const sets = [];
  const params = [userId];
  let i = 2;
  for (const [api, col] of Object.entries(FIELD_MAP)) {
    if (!(api in (patch || {}))) continue;
    const value = coerce(api, patch[api]);
    sets.push(`${col} = $${i++}`);
    params.push(value);
  }
  if (sets.length === 0) return getOrCreateSettings(userId);
  sets.push(`updated_at = $${i++}`);
  params.push(Date.now());
  await pool.query(
    `UPDATE notification_settings SET ${sets.join(", ")} WHERE user_id = $1`,
    params
  );
  return getOrCreateSettings(userId);
}

// ---- Custom notification sound ----

export const NOTIFICATION_SOUND_MAX_BYTES = 1024 * 1024;

/**
 * The audio type from the file's first bytes, or null when it isn't one of
 * the formats browsers play (WAV, MP3, OGG/Opus, WebM, M4A/AAC/MP4, FLAC).
 * The browser-supplied Content-Type and file name are never trusted.
 */
export function sniffAudioMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  const ascii = (start, end) => buf.toString("latin1", start, end);
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(0, 3) === "ID3") return "audio/mpeg";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 4) === "fLaC") return "audio/flac";
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return "audio/webm";
  if (ascii(4, 8) === "ftyp") return "audio/mp4";
  if (buf[0] === 0xff) {
    // Raw AAC (ADTS): 12 sync bits, layer 00.
    if ((buf[1] & 0xf6) === 0xf0) return "audio/aac";
    // MPEG audio frame: 11 sync bits, layer not "reserved".
    if ((buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0) return "audio/mpeg";
  }
  return null;
}

/** A display name for the uploaded file: no control characters or folders, ≤ 100 chars. */
export function cleanSoundName(raw) {
  const base = String(raw || "")
    .split(/[\\/]/)
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 100);
  return base || "Custom sound";
}

// Bumps the settings row's updated_at so every device's "newer than mine"
// check accepts the change pushed over the socket.
async function touchSettings(userId) {
  await getOrCreateSettings(userId);
  await pool.query(`UPDATE notification_settings SET updated_at = $2 WHERE user_id = $1`, [userId, Date.now()]);
}

export async function saveCustomSound(userId, { name, mime, data }) {
  await pool.query(
    `INSERT INTO notification_sounds (user_id, name, mime, size, data, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id) DO UPDATE
       SET name = EXCLUDED.name, mime = EXCLUDED.mime, size = EXCLUDED.size,
           data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
    [userId, name, mime, data.length, data, Date.now()]
  );
  await touchSettings(userId);
  return getOrCreateSettings(userId);
}

/** The caller's own sound: `{ mime, data, updatedAt }`, or null. */
export async function getCustomSound(userId) {
  const { rows } = await pool.query(
    `SELECT mime, data, updated_at FROM notification_sounds WHERE user_id = $1`,
    [userId]
  );
  const r = rows[0];
  return r ? { mime: r.mime, data: r.data, updatedAt: Number(r.updated_at) } : null;
}

export async function deleteCustomSound(userId) {
  await pool.query(`DELETE FROM notification_sounds WHERE user_id = $1`, [userId]);
  await touchSettings(userId);
  return getOrCreateSettings(userId);
}
