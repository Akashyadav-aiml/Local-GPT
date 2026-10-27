import { pool } from "../../db.js";

export function getPool() {
  if (!pool) {
    throw new Error(
      "auth requires DATABASE_URL — set it in backend/.env (SKIP_DB is incompatible with auth)"
    );
  }
  return pool;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS auth_users (
  id                     SERIAL PRIMARY KEY,
  username               TEXT NOT NULL,
  username_lc            TEXT NOT NULL UNIQUE,
  password_hash          TEXT NOT NULL,
  role                   TEXT NOT NULL CHECK (role IN ('admin','operator','viewer')),
  enabled                BOOLEAN NOT NULL DEFAULT TRUE,
  must_change_password   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at             BIGINT NOT NULL,
  last_login_at          BIGINT,
  previous_login_at      BIGINT,
  last_login_ip          TEXT,
  previous_login_ip      TEXT,
  disabled_at            BIGINT
);

ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS previous_login_at BIGINT;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS last_login_ip TEXT;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS previous_login_ip TEXT;
-- Set when an admin permanently deletes a terminated employee: the row stays
-- (history keeps its user id) but the username is renamed to free it and
-- every list hides the login.
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS deleted_at BIGINT;

CREATE TABLE IF NOT EXISTS auth_sessions (
  sid            TEXT PRIMARY KEY,
  user_id        INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  csrf_token     TEXT NOT NULL,
  created_at     BIGINT NOT NULL,
  last_seen_at   BIGINT NOT NULL,
  absolute_exp   BIGINT NOT NULL,
  revoked_at     BIGINT,
  source_ip      TEXT,
  user_agent     TEXT
);
CREATE INDEX IF NOT EXISTS ix_sessions_user_active ON auth_sessions(user_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  id            SERIAL PRIMARY KEY,
  username_lc   TEXT NOT NULL,
  source_ip     TEXT,
  success       BOOLEAN NOT NULL,
  attempted_at  BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_login_attempts_user_ts
  ON auth_login_attempts(username_lc, attempted_at DESC);
CREATE INDEX IF NOT EXISTS ix_login_attempts_ip_ts
  ON auth_login_attempts(source_ip, attempted_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id               SERIAL PRIMARY KEY,
  ts               BIGINT NOT NULL,
  event_type       TEXT NOT NULL,
  actor_user_id    INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
  actor_username   TEXT,
  target_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
  target_username  TEXT,
  source_ip        TEXT,
  outcome          TEXT NOT NULL CHECK (outcome IN ('success','failure')),
  detail_json      JSONB
);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit_log(ts DESC);
CREATE INDEX IF NOT EXISTS ix_audit_event_ts ON audit_log(event_type, ts DESC);
CREATE INDEX IF NOT EXISTS ix_audit_actor_ts ON audit_log(actor_user_id, ts DESC);
`;

export async function initAuthSchema() {
  const p = getPool();
  await p.query(SCHEMA_SQL);
}
