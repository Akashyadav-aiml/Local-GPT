'use strict';
// Panel sessions. The 4XBO Portal sign-in is the only sign-in (src/crm.js): crm.bridge makes a session
// here for the portal user its cookie belongs to. Every dashboard is a user (the users table); a portal
// user's dashboard is looked up in crm_users on every request, set by their first Connect Google
// (server.js, /auth/google/callback). Sessions are server-side (the sessions table); the cookie holds
// only a random value whose SHA-256 is the row's key. Connect Google uses the round trip whose state
// cookie is at the end of this file.
const crypto = require('node:crypto');
const config = require('./config');
const dbm = require('./db');

const COOKIE = 'ms_admin';
const OAUTH_COOKIE = 'ms_oauth';
// A session lasts 30 days and is renewed (at most once a day) while it is used. It ends sooner when the
// portal cookie it was made for changes (src/crm.js).
const TTL = 30 * 24 * 60 * 60 * 1000;
const RENEW_AFTER = 24 * 60 * 60 * 1000;
const OAUTH_TTL = 10 * 60 * 1000;

let store = null; // the database, from useDb() (createApp calls it)
function useDb(db) { store = db; }

const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
// Compare digests so neither the result nor the timing depends on the input length.
const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
const hmac = s => crypto.createHmac('sha256', config.sessionSecret).update(s).digest('base64url');

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) { try { return decodeURIComponent(v.join('=')); } catch { return null; } }
  }
  return null;
}

// Cookies belong to the path the app is served under (config.basePath, '/meet' behind the portal), so
// they never reach the portal's own pages.
function cookieFlags(req, path = '/') {
  const secure = req.secure || config.publicBaseUrl.startsWith('https://');
  const full = config.basePath ? `${config.basePath}${path === '/' ? '' : path}` : path;
  return `Path=${full}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

// The session cookie value of this request: one made earlier in this same request (createSession sets
// req.msSession, '' after endSession) wins over the cookie the browser sent.
const sessionCookie = req => (req.msSession !== undefined ? req.msSession : readCookie(req, COOKIE));

// ---------- Sessions ----------
// A session remembers the portal user and the portal cookie it was made for (with SESSION_SECRET), so
// changing SESSION_SECRET signs every session out.
const fingerprint = crm => hmac(`crm\n${crm.userId}\n${crm.bind}`);

// crm: { userId, bind }, a portal user (src/crm.js), whose dashboard is looked up in crm_users on every
// request.
function createSession(req, res, { crm }) {
  const now = Date.now();
  store.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  const id = crypto.randomBytes(32).toString('base64url');
  store.prepare('INSERT INTO sessions (id_hash, email, user_id, fingerprint, created_at, expires_at, crm_user_id, crm_bind) VALUES (?, ?, NULL, ?, ?, ?, ?, ?)')
    .run(sha256(id).toString('hex'), '', fingerprint(crm), now, now + TTL, crm.userId, crm.bind);
  res.append('Set-Cookie', `${COOKIE}=${id}; Max-Age=${TTL / 1000}; ${cookieFlags(req)}`);
  req.msSession = id;
}

// Drops this browser's session and its cookie.
function endSession(req, res) {
  const raw = sessionCookie(req);
  if (raw && store) store.prepare('DELETE FROM sessions WHERE id_hash = ?').run(sha256(raw).toString('hex'));
  res.append('Set-Cookie', `${COOKIE}=; Max-Age=0; ${cookieFlags(req)}`);
  req.msSession = '';
}

// This request's session row, unchecked (src/crm.js compares its portal binding), or null.
function sessionRow(req) {
  const raw = sessionCookie(req);
  if (!raw || !store) return null;
  const s = store.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(sha256(raw).toString('hex'));
  return s && s.expires_at > Date.now() ? s : null;
}

// The signed-in person or null: { email, userId, crmUserId }. userId is the dashboard; it and email are
// null for a portal user who has not connected Google yet. With res, a session last renewed over a day
// ago gets another TTL, in the database and in the cookie. Only portal sessions count.
function currentAdmin(req, res = null) {
  const s = sessionRow(req);
  if (!s || s.crm_user_id == null || s.crm_bind == null) return null;
  if (!safeEqual(s.fingerprint, fingerprint({ userId: s.crm_user_id, bind: s.crm_bind }))) return null;
  const now = Date.now();
  if (res && s.expires_at - now < TTL - RENEW_AFTER) {
    store.prepare('UPDATE sessions SET expires_at = ? WHERE id_hash = ?').run(now + TTL, s.id_hash);
    res.append('Set-Cookie', `${COOKIE}=${sessionCookie(req)}; Max-Age=${TTL / 1000}; ${cookieFlags(req)}`);
  }
  const user = dbm.getUser(store, store.prepare('SELECT user_id FROM crm_users WHERE crm_user_id = ?').get(s.crm_user_id)?.user_id);
  return { email: user?.email ?? null, userId: user?.id ?? null, crmUserId: s.crm_user_id };
}

function requireAdmin(req, res, next) {
  const admin = currentAdmin(req, res);
  if (!admin) return res.status(401).json({ error: 'Sign in to continue.' });
  req.admin = admin;
  next();
}

// Rate limits count per client. One IPv6 user usually holds a whole /64, so IPv6 addresses are grouped
// by their first four groups; IPv4 (also IPv4-mapped IPv6) stays as is.
function clientKey(ip) {
  const s = String(ip || '').split('%')[0];
  if (!s.includes(':') || (s.startsWith('::ffff:') && s.includes('.'))) return s.replace(/^::ffff:/, '');
  let groups = s.split(':');
  if (s.includes('::')) {
    const [head, tail] = s.split('::');
    const h = head ? head.split(':') : [], t = tail ? tail.split(':') : [];
    groups = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  }
  return `${groups.slice(0, 4).map(g => (parseInt(g, 16) || 0).toString(16)).join(':')}::/64`;
}

// ---------- Connect Google round trip ----------
// The state Google echoes back, the ID token nonce and the PKCE verifier travel in a short-lived signed
// cookie, so the callback only accepts a round trip this browser started. SameSite=Lax: Google's
// redirect back is a top-level GET, which Lax cookies are sent with.
function startOAuth(req, res) {
  const r = n => crypto.randomBytes(n).toString('base64url');
  const v = { state: r(16), nonce: r(16), verifier: r(48) };
  const body = `${v.state}.${v.nonce}.${v.verifier}.${Date.now() + OAUTH_TTL}`;
  res.append('Set-Cookie', `${OAUTH_COOKIE}=${body}.${hmac(`oauth\n${body}`)}; Max-Age=${OAUTH_TTL / 1000}; ${cookieFlags(req, '/auth/google')}`);
  return v;
}

// Reads and clears the cookie. Returns { nonce, verifier } when it is intact, unexpired and matches state.
function finishOAuth(req, res, state) {
  res.append('Set-Cookie', `${OAUTH_COOKIE}=; Max-Age=0; ${cookieFlags(req, '/auth/google')}`);
  const raw = readCookie(req, OAUTH_COOKIE) || '';
  const parts = raw.split('.');
  if (parts.length !== 5) return null;
  const [s, nonce, verifier, exp, sig] = parts;
  if (!safeEqual(sig, hmac(`oauth\n${parts.slice(0, 4).join('.')}`)) || Number(exp) < Date.now() || !state || !safeEqual(s, state)) return null;
  return { nonce, verifier };
}

module.exports = { useDb, createSession, endSession, sessionRow, readCookie, requireAdmin, currentAdmin, clientKey, startOAuth, finishOAuth };
