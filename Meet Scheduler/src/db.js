'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

// Every user's settings start from these (user_settings). createUser fills in host_name and notify_email.
const DEFAULT_SETTINGS = {
  timezone: 'Asia/Kolkata',
  reminder_offsets: [60, 0],      // minutes before start; 0 = at meeting time
  min_notice_min: 120,            // earliest bookable slot is this far from now
  window_days: 30,                // how far ahead clients can book
  slot_interval_min: 30,          // distance between candidate start times
  notify_email: '',               // where new-booking alerts go
  host_name: '',                  // who clients meet, in emails and on the booking page
  daily_limits: {},               // { weekday (0 = Sunday): most confirmed bookings that day }; saved with the weekly hours
  default_type_id: null,          // the meeting type Schedule a meeting starts on (PUT /api/admin/types/:id/default)
};

// The tables that belong to one user's dashboard (user_id).
const USER_TABLES = ['meeting_types', 'weekly_hours', 'date_overrides', 'bookings', 'notifications', 'cohost_hidden', 'cohost_saved', 'instant_meetings'];

function open(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(`
    -- One row per dashboard. A user is made when a portal user connects a Google account (server.js),
    -- or with a placeholder address when there is no Google client (simulation mode, src/crm.js).
    -- Everything else in a dashboard carries its user_id.
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE, -- lower case: the Google account the dashboard was made with
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Each user's settings as JSON values; missing keys fall back to DEFAULT_SETTINGS.
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id INTEGER NOT NULL REFERENCES users(id),
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS meeting_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      duration_min INTEGER NOT NULL,
      buffer_min INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      -- Set when the admin deletes the link. The row stays so bookings made through it keep their title.
      deleted_at INTEGER
    );

    -- Recurring weekly hours in the user's timezone. Several rows per weekday allowed.
    CREATE TABLE IF NOT EXISTS weekly_hours (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      weekday INTEGER NOT NULL CHECK (weekday BETWEEN 0 AND 6),
      start_min INTEGER NOT NULL,
      end_min INTEGER NOT NULL CHECK (end_min > start_min)
    );

    -- Date-specific availability. If any row exists for a user's date it replaces their weekly hours.
    -- A row with blocked = 1 means the whole date is unavailable.
    CREATE TABLE IF NOT EXISTS date_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      date TEXT NOT NULL,
      blocked INTEGER NOT NULL DEFAULT 0,
      start_min INTEGER,
      end_min INTEGER
    );

    -- user_id: the meeting type's user, kept here for the overlap index below.
    CREATE TABLE IF NOT EXISTS bookings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      meeting_type_id INTEGER NOT NULL REFERENCES meeting_types(id),
      start_utc INTEGER NOT NULL,
      end_utc INTEGER NOT NULL,
      buffer_min INTEGER NOT NULL DEFAULT 0,
      client_name TEXT NOT NULL,
      client_email TEXT NOT NULL,
      client_timezone TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
      source TEXT NOT NULL CHECK (source IN ('link','admin')),
      meet_link TEXT,
      calendar_event_id TEXT,
      cancel_token TEXT NOT NULL UNIQUE,
      cancelled_by TEXT,
      created_at INTEGER NOT NULL,
      cancelled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_bookings_time ON bookings(status, start_utc);

    -- Outgoing email queue: confirmations, host alerts, reminders, cancellations. Sent from the Gmail of
    -- the user the row belongs to.
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      booking_id INTEGER REFERENCES bookings(id),
      kind TEXT NOT NULL,
      to_email TEXT NOT NULL,
      send_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','skipped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      subject TEXT,
      sent_at INTEGER,
      simulated INTEGER NOT NULL DEFAULT 0,
      payload TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_notif_due ON notifications(status, send_at);

    -- Each user's connected Google account: their meetings go on its calendar and their emails are sent
    -- from its Gmail. A Google account serves one dashboard at most. token_enc is its refresh token
    -- sealed by src/vault.js (NULL after Disconnect); read only by google.credentials(), never sent to
    -- the browser.
    CREATE TABLE IF NOT EXISTS google_connections (
      user_id INTEGER PRIMARY KEY REFERENCES users(id),
      email TEXT NOT NULL UNIQUE, -- lower case
      google_sub TEXT,            -- Google's id for the account
      name TEXT,
      token_enc TEXT,
      token_client_id TEXT,       -- the OAuth client the token was issued to; it works with no other
      connected_at INTEGER
    );

    -- Panel sessions, one per portal sign-in (src/auth.js, src/crm.js). The cookie holds a random value;
    -- only its SHA-256 is stored here.
    CREATE TABLE IF NOT EXISTS sessions (
      id_hash TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      user_id INTEGER,
      fingerprint TEXT NOT NULL, -- changes with the portal user, their portal cookie or SESSION_SECRET
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

    -- Which dashboard each portal user works on (src/crm.js). Made when the portal user connects a
    -- Google account; that account's dashboard (made then if new) becomes theirs.
    CREATE TABLE IF NOT EXISTS crm_users (
      crm_user_id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id),
      linked_at INTEGER NOT NULL
    );

    -- Recent co-hosts a dashboard removed from its suggestions (GET /api/admin/cohosts). Bookings keep
    -- their co-hosts; upto_booking_id is the dashboard's newest booking at removal, so inviting the
    -- person to a later meeting suggests them again.
    CREATE TABLE IF NOT EXISTS cohost_hidden (
      user_id INTEGER NOT NULL REFERENCES users(id),
      email TEXT NOT NULL,
      upto_booking_id INTEGER NOT NULL,
      hidden_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, email)
    );

    -- Co-hosts added by hand in Schedule a meeting (Add, Enter, a pasted list), kept as suggestions
    -- before any meeting invites them (POST /api/admin/cohosts). Removing one deletes its row.
    CREATE TABLE IF NOT EXISTS cohost_saved (
      user_id INTEGER NOT NULL REFERENCES users(id),
      email TEXT NOT NULL,
      saved_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, email)
    );

    -- Instant meetings (POST /api/admin/instant-meeting): a Google Meet started now on the user's own
    -- calendar, with no client and no emails. Not bookings (nothing to remind or reschedule), but listed
    -- with them in the panel. meet_link is always a real one (invariant 3): a row is written only once
    -- Google gave it. Cancelling deletes the Calendar event and keeps the row.
    CREATE TABLE IF NOT EXISTS instant_meetings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      calendar_event_id TEXT,
      meet_link TEXT NOT NULL,
      start_utc INTEGER NOT NULL,
      end_utc INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','cancelled')),
      created_at INTEGER NOT NULL,
      cancelled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_instant_user ON instant_meetings(user_id, status, start_utc);

    -- Left by an unreleased build that saved the client secret and refresh token unencrypted from
    -- Settings. Both now come from .env and google_connections.
    DROP TABLE IF EXISTS google_account;
  `);
  migrate(db);
  return db;
}

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
function addColumn(db, table, column, def) {
  if (!columns(db, table).includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
}

// No migration tool: db.open() runs this on every start, and each step does nothing once done.
function migrate(db) {
  ensureLinkKeys(db);
  addColumn(db, 'meeting_types', 'deleted_at', 'INTEGER');
  // When the meeting was last moved to another time (rescheduleBooking), from when, and by whom
  // ('admin' or 'client'; NULL on rows moved before clients could, which were all the admin's).
  addColumn(db, 'bookings', 'rescheduled_at', 'INTEGER');
  addColumn(db, 'bookings', 'previous_start_utc', 'INTEGER');
  addColumn(db, 'bookings', 'rescheduled_by', 'TEXT');
  // Co-host emails of a meeting scheduled from the panel, as a JSON array (src/bookings.js validateCohosts).
  addColumn(db, 'bookings', 'cohosts', "TEXT NOT NULL DEFAULT '[]'");
  // Where meetings happen (src/bookings.js resolveFormat). A link's format: 'meet', 'in_person' (at its
  // address) or 'choice'; a booking's: 'meet' or 'in_person', with location the address it is at. Rows
  // from before are Google Meet.
  addColumn(db, 'meeting_types', 'format', "TEXT NOT NULL DEFAULT 'meet'");
  addColumn(db, 'meeting_types', 'address', "TEXT NOT NULL DEFAULT ''");
  addColumn(db, 'bookings', 'format', "TEXT NOT NULL DEFAULT 'meet'");
  addColumn(db, 'bookings', 'location', "TEXT NOT NULL DEFAULT ''");
  // The client's pin for the address they gave on the booking page (public/js/place-picker.js):
  // "lat,lng", '' when they typed the address without one (and for every other booking).
  addColumn(db, 'bookings', 'location_geo', "TEXT NOT NULL DEFAULT ''");
  // Once (PRAGMA user_version 1): every booking link lets the client pick Google Meet or In person, as the
  // founder asked on 2026-10-16. A link set back to Google Meet only after this stays so.
  if (db.prepare('PRAGMA user_version').get().user_version < 1) {
    db.exec("UPDATE meeting_types SET format = 'choice' WHERE format = 'meet'");
    db.exec('PRAGMA user_version = 1');
  }
  for (const t of USER_TABLES) addColumn(db, t, 'user_id', 'INTEGER REFERENCES users(id)');
  addColumn(db, 'sessions', 'user_id', 'INTEGER');
  // The portal user a session belongs to, and an HMAC of the portal session cookie it was made for.
  // Another portal cookie in the browser (sign-out, another person) ends the session.
  addColumn(db, 'sessions', 'crm_user_id', 'TEXT');
  addColumn(db, 'sessions', 'crm_bind', 'TEXT');
  // Sessions from before the portal sign-in (passwords, the new-user pair) no longer count.
  db.exec('DELETE FROM sessions WHERE crm_user_id IS NULL');
  // Passwords are gone: forgot-password codes, and any code email still in the queue.
  db.exec(`
    DROP TABLE IF EXISTS password_resets;
    UPDATE notifications SET payload = NULL, status = CASE WHEN status = 'pending' THEN 'skipped' ELSE status END
      WHERE kind = 'password_code' AND (payload IS NOT NULL OR status = 'pending');
  `);
  db.exec(`
    DROP TABLE IF EXISTS starter_retired;
    -- Last line of defence: two confirmed bookings of one user can never share a start time. Different
    -- users have different calendars, so their meetings may.
    DROP INDEX IF EXISTS uq_bookings_start;
    CREATE UNIQUE INDEX IF NOT EXISTS uq_bookings_user_start ON bookings(user_id, start_utc) WHERE status = 'confirmed';
    CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id, status, start_utc);
    CREATE INDEX IF NOT EXISTS idx_types_user ON meeting_types(user_id);
    CREATE INDEX IF NOT EXISTS idx_hours_user ON weekly_hours(user_id, weekday);
    DROP INDEX IF EXISTS idx_overrides_date;
    CREATE INDEX IF NOT EXISTS idx_overrides_user_date ON date_overrides(user_id, date);
    CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, status);
  `);
}

// Works inside or outside another transaction.
function savepoint(db, fn) {
  const name = `sp_${crypto.randomBytes(4).toString('hex')}`;
  db.exec(`SAVEPOINT ${name}`);
  try { const r = fn(); db.exec(`RELEASE ${name}`); return r; }
  catch (e) { db.exec(`ROLLBACK TO ${name}`); db.exec(`RELEASE ${name}`); throw e; }
}

// Booking links are private: clients can only see availability through a link the admin sends.
// Each meeting type's public slug is "<readable part>-<link_key>", where link_key is 48 random
// bits, so a link cannot be guessed from the meeting name. Older databases are migrated here;
// their previous links (without the key) stop working.
const newLinkKey = () => crypto.randomBytes(6).toString('hex');
function ensureLinkKeys(db) {
  if (!columns(db, 'meeting_types').includes('link_key')) db.exec('ALTER TABLE meeting_types ADD COLUMN link_key TEXT');
  for (const t of db.prepare('SELECT id, slug FROM meeting_types WHERE link_key IS NULL').all()) {
    const key = newLinkKey();
    db.prepare('UPDATE meeting_types SET slug = ?, link_key = ? WHERE id = ?').run(`${t.slug}-${key}`, key, t.id);
  }
}

// ---------- Users ----------
const getUser = (db, id) => (id == null ? null : db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null);
const userByEmail = (db, email) => db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase()) || null;

// A new dashboard: default settings, Monday to Friday 10:00 to 18:00, and a starter booking link.
function createUser(db, { email, hostName = '', notifyEmail } = {}) {
  const clean = String(email).trim().toLowerCase();
  return savepoint(db, () => {
    const now = Date.now();
    const id = Number(db.prepare('INSERT INTO users (email, created_at, updated_at) VALUES (?, ?, ?)').run(clean, now, now).lastInsertRowid);
    saveSettings(db, id, { ...DEFAULT_SETTINGS, host_name: String(hostName || '').slice(0, 80), notify_email: notifyEmail ?? clean });
    const hours = db.prepare('INSERT INTO weekly_hours (user_id, weekday, start_min, end_min) VALUES (?, ?, ?, ?)');
    for (let d = 1; d <= 5; d++) hours.run(id, d, 600, 1080);
    const key = newLinkKey();
    db.prepare(`INSERT INTO meeting_types (user_id, slug, link_key, title, description, duration_min, buffer_min, format, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'choice', ?)`)
      .run(id, `intro-call-${key}`, key, 'Introductory call', 'A short call to understand what you need and how we can help.', 30, 10, now);
    return getUser(db, id);
  });
}

const ensureUser = (db, email, opts = {}) => userByEmail(db, email) || createUser(db, { ...opts, email });

// ---------- Settings (per user) ----------
function getSettings(db, userId) {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of db.prepare('SELECT key, value FROM user_settings WHERE user_id = ?').all(userId)) out[row.key] = JSON.parse(row.value);
  return out;
}

function saveSettings(db, userId, patch) {
  const up = db.prepare('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(patch)) up.run(userId, k, JSON.stringify(v));
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

module.exports = { open, getSettings, saveSettings, tx, newLinkKey, DEFAULT_SETTINGS, getUser, userByEmail, createUser, ensureUser };
