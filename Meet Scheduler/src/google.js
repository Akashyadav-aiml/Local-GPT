'use strict';
// Google Calendar + Gmail over plain HTTPS (no SDK), and the round trip that connects them. Each user
// connects one Google account (their google_connections row): their meetings go on its calendar and
// their emails are sent from its Gmail. Every call takes the user's id first. When that user's Google is
// not connected the call runs in simulation mode and says so in its return value.
const crypto = require('node:crypto');
const config = require('./config');
const vault = require('./vault');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };
// Connect Google asks which account it is (the ID token's verified email) and what the app needs to run
// the meetings with it.
const IDENTITY_SCOPES = ['openid', 'email', 'profile'];
const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',   // create and delete meeting events with Meet links
  'https://www.googleapis.com/auth/calendar.freebusy', // read busy times so bookings avoid other meetings
  'https://www.googleapis.com/auth/gmail.send',        // send confirmations and reminders
];

// A hung Google call would otherwise hold a booking slot and its HTTP request open indefinitely.
const TIMEOUT_MS = 15000;

class GoogleError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

// ---------- Credentials ----------
// The client comes from .env; each refresh token is a user's connected account's, sealed in
// google_connections. createApp (and server.js, before the mail worker starts) hands over the database.
let store = null;
// Per user: the access token, the last token vault.open() returned (so calls do not decrypt every time),
// authError (Google refused the saved sign-in during normal use; cleared by the next working call),
// setupError (why the last Connect Google or Check connection did not work) and the freeBusy cache.
const states = new Map();
function state(userId) {
  let st = states.get(userId);
  if (!st) states.set(userId, st = { cached: { token: null, expires: 0, key: '' }, opened: { sealed: null, key: null, value: null }, authError: null, setupError: null, busy: { key: '', at: 0, data: [] } });
  return st;
}
function resetCaches(userId) {
  const st = state(userId);
  Object.assign(st, { cached: { token: null, expires: 0, key: '' }, opened: { sealed: null, key: null, value: null }, authError: null });
  clearBusyCache(userId);
}
function useDb(db) { store = db; states.clear(); keys = { list: null, until: 0 }; }
const connection = userId => (userId == null ? null : store?.prepare('SELECT * FROM google_connections WHERE user_id = ?').get(userId) || null);
// The connected Google account's address and display name (from its ID token), for emails. No token.
const account = userId => { const r = connection(userId); return r ? { email: r.email, name: r.name || '' } : null; };
// Which dashboard a Google account is connected to, if any.
const userOfAccount = email => store?.prepare('SELECT user_id FROM google_connections WHERE email = ?').get(String(email || '').toLowerCase())?.user_id ?? null;

// The connected account's refresh token, or why it cannot be used: 'no-token' (disconnected),
// 'other-client' (GOOGLE_CLIENT_ID changed since it connected; a token works with no other client) or
// 'unreadable' (TOKEN_KEY changed).
function connectionToken(row) {
  if (!row?.token_enc) return { problem: 'no-token' };
  if (row.token_client_id !== (config.google.clientId || '')) return { problem: 'other-client' };
  const st = state(row.user_id);
  if (st.opened.sealed !== row.token_enc || st.opened.key !== config.tokenKey) st.opened = { sealed: row.token_enc, key: config.tokenKey, value: vault.open(row.token_enc, row.email) };
  return st.opened.value ? { token: st.opened.value } : { problem: 'unreadable' };
}

function credentials(userId) {
  const clientId = config.google.clientId || '', clientSecret = config.google.clientSecret || '';
  const row = connection(userId);
  const t = row ? connectionToken(row) : {};
  return { clientId, clientSecret, account: row?.email ?? null, refreshToken: t.token || '', tokenFrom: t.token ? 'google' : null, problem: t.problem || null, connectedAt: t.token ? row.connected_at : null };
}
function connected(userId) { const c = credentials(userId); return Boolean(c.clientId && c.clientSecret && c.refreshToken); }
// Whether any dashboard has real Calendar and Gmail (the public config's googleConnected).
const anyConnected = () => hasClient() && (store?.prepare('SELECT user_id FROM google_connections WHERE token_enc IS NOT NULL').all() || []).some(r => connected(r.user_id));
const hasClient = () => Boolean(config.google.clientId && config.google.clientSecret);
// Once the client is in .env, a dashboard is usable only with a Google account connected through it.
// A portal user who has not connected Google yet (no dashboard) always needs one.
const required = userId => hasClient() && credentials(userId).tokenFrom !== 'google';

// What the admin panel may see: never the client secret or a token.
function status(userId) {
  const c = credentials(userId);
  const st = state(userId);
  return {
    connected: connected(userId), required: required(userId), hasClient: hasClient(), clientId: c.clientId,
    tokenKey: vault.hasKey(), account: c.account, tokenFrom: c.tokenFrom, problem: c.problem,
    connectedAt: c.connectedAt ? new Date(c.connectedAt).toISOString() : null,
    redirectUri: redirectUri(), authError: st.authError, setupError: st.setupError,
  };
}

// Connects the account that just came back from Google to this user, replacing the one before. Returns
// the previous account's token when it was a different account, so the caller can revoke it. The same
// account's old token is not returned: revoking it can end the app's whole grant for that account, the
// new token included. The caller makes sure the account is not another dashboard's (userOfAccount).
function saveConnection(userId, { email, sub, name, refreshToken }) {
  const before = connection(userId);
  const previous = before && before.email !== email ? connectionToken(before).token || null : null;
  store.prepare(`INSERT INTO google_connections (user_id, email, google_sub, name, token_enc, token_client_id, connected_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, google_sub = excluded.google_sub, name = excluded.name,
                   token_enc = excluded.token_enc, token_client_id = excluded.token_client_id, connected_at = excluded.connected_at`)
    .run(userId, email, sub || null, name || null, vault.seal(refreshToken, email), config.google.clientId, Date.now());
  resetCaches(userId); state(userId).setupError = null;
  return previous;
}

// Disconnect: drops the token and returns it so the caller can revoke it. The row stays (with its email);
// the dashboard is in simulation mode and the panel asks to connect a Google account.
function forgetToken(userId) {
  const row = connection(userId);
  const token = row ? connectionToken(row).token || null : null;
  if (row) store.prepare('UPDATE google_connections SET token_enc = NULL, token_client_id = NULL WHERE user_id = ?').run(userId);
  resetCaches(userId);
  return token;
}

function setSetupError(userId, message) { state(userId).setupError = message || null; }

// Google's error codes in words the admin can act on.
function describeAuthError(body, status) {
  const code = body?.error;
  if (code === 'invalid_grant') return 'Google no longer accepts the saved sign-in (it expired or access was removed). Click Reconnect in Settings.';
  if (code === 'unauthorized_client') return 'The saved sign-in belongs to a different Google client. Click Reconnect in Settings.';
  if (code === 'invalid_client') return 'Google does not accept GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET. Copy both again from Google Cloud into .env and restart.';
  return `Google refused the sign-in: ${body?.error_description || code || status}.`;
}

async function accessToken(userId) {
  const c = credentials(userId);
  const st = state(userId);
  const key = `${c.clientId}|${c.refreshToken}`;
  if (st.cached.token && st.cached.key === key && Date.now() < st.cached.expires - 60000) return st.cached.token;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: FORM,
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken, grant_type: 'refresh_token' }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 400 || res.status === 401) st.authError = describeAuthError(body, res.status);
    throw new GoogleError(`Google sign-in failed: ${body.error_description || body.error || res.status}`, res.status, body);
  }
  st.authError = null;
  st.cached = { token: body.access_token, expires: Date.now() + body.expires_in * 1000, key };
  return st.cached.token;
}

// ---------- Connect Google ----------
// Where Google sends the admin back. It must be listed under the OAuth client's authorized redirect URIs
// in Google Cloud; Settings shows it with a Copy button.
const redirectUri = () => `${config.publicBaseUrl}/auth/google/callback`;

function authUrl({ state, nonce, challenge, loginHint }) {
  const p = {
    client_id: config.google.clientId, redirect_uri: redirectUri(), response_type: 'code',
    scope: [...IDENTITY_SCOPES, ...SCOPES].join(' '),
    // offline + consent: Google returns a refresh token every time. select_account: the admin picks the
    // account, so Connect Google can also switch to another one.
    access_type: 'offline', prompt: 'select_account consent',
    state, nonce, code_challenge: challenge, code_challenge_method: 'S256',
  };
  if (loginHint) p.login_hint = loginHint;
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams(p);
}

async function exchangeCode({ code, verifier }) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: FORM,
    body: new URLSearchParams({ code, client_id: config.google.clientId, client_secret: config.google.clientSecret, redirect_uri: redirectUri(), grant_type: 'authorization_code', code_verifier: verifier }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new GoogleError(`Google sign-in failed: ${body.error_description || body.error || res.status}`, res.status, body);
  return body;
}

// Google's signing keys, kept as long as Google's Cache-Control allows (at most a day).
let keys = { list: null, until: 0 };
async function googleKeys(force) {
  if (!force && keys.list && Date.now() < keys.until) return keys.list;
  const res = await fetch(CERTS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new GoogleError(`Could not load Google's signing keys (${res.status}).`, res.status);
  const body = await res.json();
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') || '')?.[1] || 3600);
  keys = { list: Array.isArray(body.keys) ? body.keys : [], until: Date.now() + Math.min(maxAge, 86400) * 1000 };
  return keys.list;
}

class IdTokenError extends Error {}

// Checks an ID token from Google's token endpoint: RS256 signature against Google's published keys,
// issuer, audience (this client), expiry and the nonce this sign-in sent. Returns the claims.
// email_verified is the caller's.
async function verifyIdToken(idToken, { nonce, now = Date.now() }) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new IdTokenError('The ID token is malformed.');
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { throw new IdTokenError('The ID token is malformed.'); }
  if (header.alg !== 'RS256' || !header.kid) throw new IdTokenError('The ID token is not signed with RS256.');
  let jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk) jwk = (await googleKeys(true)).find(k => k.kid === header.kid); // Google rotates its keys
  if (!jwk) throw new IdTokenError('The ID token is signed with an unknown key.');
  let ok = false;
  try { ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url')); }
  catch { ok = false; }
  if (!ok) throw new IdTokenError('The ID token signature is not valid.');
  if (!['https://accounts.google.com', 'accounts.google.com'].includes(claims.iss)) throw new IdTokenError('The ID token is not from Google.');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!config.google.clientId || !aud.includes(config.google.clientId) || (claims.azp && claims.azp !== config.google.clientId)) throw new IdTokenError('The ID token is for another client.');
  const skew = 5 * 60 * 1000;
  if (!(Number(claims.exp) * 1000 > now - skew) || Number(claims.iat || 0) * 1000 > now + skew) throw new IdTokenError('The ID token has expired.');
  if (!nonce || claims.nonce !== nonce) throw new IdTokenError('The ID token does not belong to this sign-in.');
  return claims;
}

async function revokeToken(token) {
  await fetch('https://oauth2.googleapis.com/revoke', { method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), headers: FORM, body: new URLSearchParams({ token }) });
}

// Reads one hour of busy times: proves the sign-in works, the Calendar API is on and the calendar exists.
// Gmail cannot be checked without sending an email; Email activity shows the first real send.
async function checkConnection(userId) {
  let message = null;
  if (!connected(userId)) message = 'Google is not connected.';
  else {
    try {
      const now = Date.now();
      const body = await api(userId, 'POST', 'https://www.googleapis.com/calendar/v3/freeBusy', {
        timeMin: new Date(now).toISOString(), timeMax: new Date(now + 3600000).toISOString(), items: [{ id: config.google.calendarId }],
      });
      const errors = Object.values(body.calendars || {}).flatMap(c => c.errors || []);
      if (errors.length) message = `Google cannot read the calendar "${config.google.calendarId}" (${errors.map(e => e.reason).join(', ')}). Check GOOGLE_CALENDAR_ID.`;
    } catch (e) { message = state(userId).authError || e.message; }
  }
  state(userId).setupError = message;
  return { ok: !message, message };
}

async function api(userId, method, url, json) {
  const res = await fetch(url, {
    method,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Authorization: `Bearer ${await accessToken(userId)}`, ...(json ? { 'Content-Type': 'application/json' } : {}) },
    body: json ? JSON.stringify(json) : undefined,
  });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new GoogleError(`Google API ${method} ${new URL(url).pathname} failed: ${body.error?.message || res.status}`, res.status, body);
  return body;
}

const cal = () => `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(config.google.calendarId)}`;

// Busy time on the user's Google Calendar (meetings booked outside this app).
async function freeBusy(userId, fromUtc, toUtc) {
  if (!connected(userId)) return [];
  const key = `${fromUtc}-${toUtc}`;
  const st = state(userId);
  if (st.busy.key === key && Date.now() - st.busy.at < 60000) return st.busy.data;
  const body = await api(userId, 'POST', 'https://www.googleapis.com/calendar/v3/freeBusy', {
    timeMin: new Date(fromUtc).toISOString(),
    timeMax: new Date(toUtc).toISOString(),
    items: [{ id: config.google.calendarId }],
  });
  const busy = Object.values(body.calendars || {}).flatMap(c => c.busy || [])
    .map(b => ({ start: Date.parse(b.start), end: Date.parse(b.end) }));
  st.busy = { key, at: Date.now(), data: busy };
  return busy;
}
function clearBusyCache(userId) { state(userId).busy = { key: '', at: 0, data: [] }; }

// meet: false (an in-person meeting) makes a plain event at location, with no Meet link.
async function createMeetEvent(userId, { title, description, startUtc, endUtc, attendees = [], meet = true, location = '' }) {
  if (!connected(userId)) return { simulated: true, eventId: null, meetLink: null };
  const send = config.google.sendInvites ? 'all' : 'none';
  let ev = await api(userId, 'POST', `${cal()}/events?${meet ? 'conferenceDataVersion=1&' : ''}sendUpdates=${send}`, {
    summary: title,
    description,
    start: { dateTime: new Date(startUtc).toISOString() },
    end: { dateTime: new Date(endUtc).toISOString() },
    ...(location ? { location } : {}),
    // An instant meeting has no guests: the host shares the link instead.
    ...(attendees.length ? { attendees } : {}),
    reminders: { useDefault: true },
    ...(meet ? { conferenceData: { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } } } : {}),
  });
  clearBusyCache(userId);
  if (!meet) return { simulated: false, eventId: ev.id, meetLink: null };
  // Meet creation is occasionally asynchronous; poll briefly for the link. The event (and Google's
  // invitation) already exists, so a failed poll keeps the booking; the mail worker fetches the
  // link later (fetchMeetLink) instead of the client being told nothing was booked.
  try {
    for (let i = 0; i < 4 && !ev.hangoutLink && ev.conferenceData?.createRequest?.status?.statusCode === 'pending'; i++) {
      await new Promise(r => setTimeout(r, 1000));
      ev = await api(userId, 'GET', `${cal()}/events/${encodeURIComponent(ev.id)}`);
    }
  } catch (e) { console.error('[google] Meet link poll failed', e.message); }
  return { simulated: false, eventId: ev.id, meetLink: ev.hangoutLink || null };
}

async function fetchMeetLink(userId, eventId) {
  if (!connected(userId) || !eventId) return null;
  const ev = await api(userId, 'GET', `${cal()}/events/${encodeURIComponent(eventId)}`);
  return ev.hangoutLink || null;
}

async function cancelEvent(userId, eventId) {
  if (!connected(userId) || !eventId) return { simulated: !connected(userId) };
  const send = config.google.sendInvites ? 'all' : 'none';
  try { await api(userId, 'DELETE', `${cal()}/events/${encodeURIComponent(eventId)}?sendUpdates=${send}`); }
  catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
  clearBusyCache(userId);
  return { simulated: false };
}

// Reschedule: the same event (and Meet link) at a new time. Google updates the client's invitation.
async function moveEvent(userId, eventId, startUtc, endUtc) {
  if (!connected(userId) || !eventId) return { simulated: !connected(userId) };
  const send = config.google.sendInvites ? 'all' : 'none';
  await api(userId, 'PATCH', `${cal()}/events/${encodeURIComponent(eventId)}?sendUpdates=${send}`, {
    start: { dateTime: new Date(startUtc).toISOString() },
    end: { dateTime: new Date(endUtc).toISOString() },
  });
  clearBusyCache(userId);
  return { simulated: false };
}

function encodeHeader(s) { return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`; }

// No From header: Gmail sends as the authenticated account, using its display name. replyTo: where the
// recipient's reply goes (one address; anything with a line break is dropped, so it cannot add headers).
// attachments: [{ filename, contentType, content }], e.g. invite.ics; with any, the text and HTML parts
// go inside a multipart/mixed message.
function buildMime({ to, subject, text, html, replyTo, attachments = [] }) {
  const boundary = `b_${crypto.randomBytes(12).toString('hex')}`;
  const b64 = s => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  const reply = replyTo && !/[\r\n]/.test(replyTo) ? [`Reply-To: ${replyTo}`] : [];
  const body = [
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    b64(html),
    `--${boundary}--`,
  ];
  const head = [`To: ${to}`, ...reply, `Subject: ${encodeHeader(subject)}`, 'MIME-Version: 1.0'];
  if (!attachments.length) return [...head, `Content-Type: multipart/alternative; boundary="${boundary}"`, '', ...body, ''].join('\r\n');
  const mixed = `m_${crypto.randomBytes(12).toString('hex')}`;
  const safeName = s => String(s).replace(/[^\w.-]/g, '_');
  return [
    ...head,
    `Content-Type: multipart/mixed; boundary="${mixed}"`,
    '',
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    ...body,
    ...attachments.flatMap(a => [
      `--${mixed}`,
      `Content-Type: ${a.contentType}; name="${safeName(a.filename)}"`,
      `Content-Disposition: attachment; filename="${safeName(a.filename)}"`,
      'Content-Transfer-Encoding: base64',
      '',
      b64(a.content),
    ]),
    `--${mixed}--`,
    '',
  ].join('\r\n');
}

async function sendEmail(userId, msg) {
  if (!connected(userId)) {
    console.log(`[email:simulated] to=${msg.to} subject="${msg.subject}"`);
    return { simulated: true };
  }
  const raw = Buffer.from(buildMime(msg), 'utf8').toString('base64url');
  await api(userId, 'POST', 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { raw });
  return { simulated: false };
}

module.exports = {
  freeBusy, createMeetEvent, fetchMeetLink, cancelEvent, moveEvent, sendEmail, buildMime, GoogleError, IdTokenError,
  SCOPES, useDb, connected, anyConnected, hasClient, required, status, account, saveConnection, forgetToken, setSetupError, userOfAccount,
  authUrl, exchangeCode, verifyIdToken, revokeToken, checkConnection,
};
