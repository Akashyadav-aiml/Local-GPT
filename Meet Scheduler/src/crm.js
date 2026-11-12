'use strict';
// 4XBO Portal sign-in. The portal proxies this app at <portal>/meet, so the browser sends the portal's
// own session cookie here too. That cookie is the only sign-in: there are no passwords here and no Sign
// in with Google. bridge() runs before every panel route. It keeps this app's session (auth.js)
// tied to the portal cookie it was made for, through crm_bind, an HMAC of that cookie. When the portal
// cookie changes (sign-out, sign-in as someone else), the session ends and the portal is asked again who
// this is (GET <CRM_API_URL>/api/auth/me with that cookie). Each portal user's dashboard is in crm_users:
// set when they connect a Google account (server.js, /auth/google/callback), which opens that account's
// dashboard, made then if new.
const crypto = require('node:crypto');
const config = require('./config');
const dbm = require('./db');
const auth = require('./auth');
const google = require('./google');

let store = null; // the database, from useDb() (createApp calls it)
function useDb(db) { store = db; }

const bindOf = raw => crypto.createHmac('sha256', config.sessionSecret).update(`crm-bind\n${raw}`).digest('base64url');

// Who the portal says owns this cookie: { id, name }, or null when nobody is signed in. Throws when the
// portal cannot be reached or answers with an error, so a portal outage never ends a working session.
async function whoIs(raw) {
  const headers = { accept: 'application/json' };
  if (raw) headers.cookie = `${config.crm.sessionCookie}=${encodeURIComponent(raw)}`;
  const res = await fetch(`${config.crm.apiUrl}/api/auth/me`, { headers, redirect: 'manual', signal: AbortSignal.timeout(5000) });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`the portal answered ${res.status}`);
  const user = (await res.json().catch(() => null))?.user;
  if (user?.id == null) return null;
  return { id: String(user.id), name: String(user.displayName || user.username || '').trim().slice(0, 80) };
}

const dashboardOf = crmUserId => store.prepare('SELECT user_id FROM crm_users WHERE crm_user_id = ?').get(String(crmUserId))?.user_id ?? null;

// From now on this portal user works on dashboard userId.
function link(crmUserId, userId) {
  store.prepare(`INSERT INTO crm_users (crm_user_id, user_id, linked_at) VALUES (?, ?, ?)
                 ON CONFLICT(crm_user_id) DO UPDATE SET user_id = excluded.user_id, linked_at = excluded.linked_at`)
    .run(String(crmUserId), userId, Date.now());
}

// Simulation mode (no Google client) has no Connect Google step, so a portal user gets a dashboard of
// their own straight away, under a placeholder address that never receives email.
function ensureSimulationDashboard(who) {
  if (google.hasClient() || dashboardOf(who.id) != null) return;
  const local = `portal-user-${who.id.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`.slice(0, 60);
  link(who.id, dbm.ensureUser(store, `${local}@portal.local`, { hostName: who.name, notifyEmail: '' }).id);
}

const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The portal's Employees (its Employees page: active and on leave, the portal's own default) whose
// name, email or role matches q, for the Co-hosts field: [{ name, email }], at most `limit`. Asked
// with the signed-in person's own portal cookie (GET <CRM_API_URL>/api/employees), so the portal
// decides what they may see; signed out there means an empty list. Throws when the portal cannot be
// reached or answers with an error.
async function people(raw, q, limit = 8) {
  const params = new URLSearchParams({ page_size: String(limit) });
  if (q) params.set('q', q);
  const res = await fetch(`${config.crm.apiUrl}/api/employees?${params}`, {
    headers: { accept: 'application/json', cookie: `${config.crm.sessionCookie}=${encodeURIComponent(raw)}` },
    redirect: 'manual', signal: AbortSignal.timeout(5000),
  });
  if (res.status === 401 || res.status === 403) return [];
  if (!res.ok) throw new Error(`the portal answered ${res.status}`);
  const items = (await res.json().catch(() => null))?.items;
  return (Array.isArray(items) ? items : [])
    .map(e => ({ name: String(e?.name ?? '').trim().slice(0, 100), email: String(e?.email ?? '').trim().toLowerCase() }))
    .filter(e => EMAIL_OK.test(e.email));
}

async function bridge(req, res, next) {
  const raw = auth.readCookie(req, config.crm.sessionCookie);
  // Google's redirect back to /auth/google/callback is a cross-site navigation, so a portal cookie with
  // SameSite=Strict (the portal's default outside production) is not sent with it. The round trip was
  // started from a checked session (bridge ran on /auth/google), whose own cookie is Lax and does come
  // back; that session still has to pass auth.currentAdmin. A different portal cookie is still checked.
  if (raw == null && req.originalUrl.split('?')[0].endsWith('/auth/google/callback')) return next();
  const bind = bindOf(raw || '');
  const s = auth.sessionRow(req);
  if (s && s.crm_user_id != null && s.crm_bind === bind) return next();
  let who;
  try { who = await whoIs(raw || ''); }
  catch (e) {
    console.error('[portal] could not check the portal sign-in:', e.message);
    const msg = 'Could not reach 4XBO Portal to check your sign-in. Try again in a minute.';
    return req.originalUrl.includes('/api/') ? res.status(503).json({ error: msg }) : res.status(503).type('text').send(msg);
  }
  if (s) auth.endSession(req, res);
  if (who) {
    ensureSimulationDashboard(who);
    auth.createSession(req, res, { crm: { userId: who.id, bind } });
  }
  next();
}

module.exports = { useDb, bridge, link, dashboardOf, people };
