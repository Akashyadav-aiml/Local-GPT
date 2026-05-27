import crypto from "crypto";
import { getPool } from "./db.js";
import { cacheGet, cacheSet, cacheInvalidate, cacheInvalidateUser } from "./sessionCache.js";

// Idle expiry: how long a session may sit untouched before loadSession refuses
// it. Defaults to ~10 years so the only sign-out path in practice is the
// explicit /api/auth/logout call. Tighter envelopes can be enforced via
// SESSION_IDLE_MS env override (e.g. 43_200_000 = 12h, 2_592_000_000 = 30d).
const IDLE_MS = Math.max(60_000, Number(process.env.SESSION_IDLE_MS) || 10 * 365 * 24 * 60 * 60 * 1000);
// Absolute expiry: hard ceiling regardless of activity. Same default as
// IDLE_MS so a stale-but-active session is never force-logged-out mid-use.
// Override with SESSION_ABS_MS for stricter rotation.
const ABS_MS = Math.max(60_000, Number(process.env.SESSION_ABS_MS) || 10 * 365 * 24 * 60 * 60 * 1000);

// Throttle last_seen_at writes — we don't need DB-level precision for liveness.
// Threshold ms below which we skip the UPDATE; aligns with the cache TTL so a
// touched session stays warm in cache without DB chatter.
const TOUCH_MIN_MS = Math.max(1000, Number(process.env.SESSION_TOUCH_MIN_MS) || 15_000);
const lastTouchedAt = new Map(); // sid -> ms

function rid(n = 32) {
  return crypto.randomBytes(n).toString("hex");
}

export async function createSession({ userId, sourceIp, userAgent }) {
  const sid = rid(32);
  const csrf = rid(24);
  const now = Date.now();
  await getPool().query(
    `INSERT INTO auth_sessions
       (sid, user_id, csrf_token, created_at, last_seen_at, absolute_exp, source_ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [sid, userId, csrf, now, now, now + ABS_MS, sourceIp || null, userAgent || null]
  );
  return { sid, csrf };
}

export async function loadSession(sid) {
  if (!sid) return null;
  const cached = cacheGet(sid);
  if (cached !== undefined) {
    // Cached object includes absExp/idleExp so we re-validate without a DB hit.
    const now = Date.now();
    if (now <= cached._absExp && now <= cached._idleExp) {
      return cached.session;
    }
    cacheInvalidate(sid);
  }
  const { rows } = await getPool().query(
    `SELECT s.sid, s.csrf_token, s.last_seen_at, s.absolute_exp, s.revoked_at, s.created_at AS session_started_at,
            u.id AS u_id, u.username, u.role, u.enabled, u.must_change_password,
            u.last_login_at, u.previous_login_at, u.last_login_ip, u.previous_login_ip
       FROM auth_sessions s
       JOIN auth_users u ON u.id = s.user_id
      WHERE s.sid = $1`,
    [sid]
  );
  if (!rows[0]) return null;
  const r = rows[0];
  const now = Date.now();
  const idleExp = Number(r.last_seen_at) + IDLE_MS;
  const absExp = Number(r.absolute_exp);
  if (r.revoked_at || !r.enabled || now > absExp || now > idleExp) return null;
  const session = {
    sid: r.sid,
    csrf: r.csrf_token,
    user: {
      id: r.u_id,
      username: r.username,
      role: r.role,
      mustChangePassword: !!r.must_change_password,
      sessionStartedAt: r.session_started_at ? Number(r.session_started_at) : null,
      lastLoginAt: r.last_login_at ? Number(r.last_login_at) : null,
      previousLoginAt: r.previous_login_at ? Number(r.previous_login_at) : null,
      lastLoginIp: r.last_login_ip || null,
      previousLoginIp: r.previous_login_ip || null,
    },
  };
  cacheSet(sid, { session, _absExp: absExp, _idleExp: idleExp });
  return session;
}

export async function touchSession(sid) {
  if (!sid) return;
  // Skip the write when we just touched this sid — protects DB from hot paths
  // (every authenticated REST call would otherwise hit auth_sessions).
  const last = lastTouchedAt.get(sid) || 0;
  const now = Date.now();
  if (now - last < TOUCH_MIN_MS) return;
  lastTouchedAt.set(sid, now);
  await getPool().query(
    `UPDATE auth_sessions SET last_seen_at = $2 WHERE sid = $1 AND revoked_at IS NULL`,
    [sid, now]
  );
}

export async function revokeSession(sid) {
  await getPool().query(
    `UPDATE auth_sessions SET revoked_at = $2 WHERE sid = $1 AND revoked_at IS NULL`,
    [sid, Date.now()]
  );
  cacheInvalidate(sid);
  lastTouchedAt.delete(sid);
}

export async function revokeAllForUser(userId) {
  await getPool().query(
    `UPDATE auth_sessions SET revoked_at = $2 WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId, Date.now()]
  );
  cacheInvalidateUser(userId);
}
