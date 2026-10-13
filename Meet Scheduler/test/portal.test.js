'use strict';
// The 4XBO Portal sign-in (src/crm.js) is the only sign-in. A session here is tied to the portal cookie
// it was made with, so a portal sign-out or another portal user in the same browser never sees the
// previous person's dashboard; a portal user's first Connect Google links them to that account's
// dashboard. The portal is the stand-in from helpers.js; Google is stubbed as in google-connect.test.js.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { start, portal } = require('./helpers');
const config = require('../src/config');
const google = require('../src/google');

test('without a portal sign-in there is no panel, only a pointer to the portal', async () => {
  const s = await start();
  try {
    const b = s.signIn(null);
    assert.equal((await b('GET', '/api/admin/overview')).status, 401);
    const page = await b.get('/admin');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    const html = await page.text();
    assert.match(html, /Sign in to 4XBO Portal/);
    assert.match(html, /href="\/login\?next=%2Fmeetings" target="_top"/);
    assert.doesNotMatch(html, /\/js\/admin\.js/);
    assert.equal(b.jar.size, 0);
  } finally { await s.close(); }
});

test('signed in: the panel, a hashed server-side session, and the overview', async () => {
  const s = await start();
  try {
    const b = s.call;
    const page = await b.get('/admin');
    assert.match(page.headers.getSetCookie().join('\n'), /ms_admin=[^;]+; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax/);
    assert.match(await page.text(), /\/js\/admin\.js/, 'signed in: the panel');
    const cookie = b.jar.get('ms_admin');
    assert.doesNotMatch(JSON.stringify(s.db.prepare('SELECT * FROM sessions').all()), new RegExp(cookie), 'only a hash is stored');
    const o = (await b('GET', '/api/admin/overview')).body;
    assert.deepEqual([o.me, o.portal], [{ email: 'owner@test.local', userId: s.userId, crmUserId: 'u-owner' }, undefined]);
    // Without a Google client the panel works in simulation mode, no Connect Google step.
    assert.deepEqual([o.google.required, o.googleConnected], [false, false]);
  } finally { await s.close(); }
});

test('a simulation-mode portal user gets their own dashboard, and the portal is asked once per portal cookie', async () => {
  const s = await start();
  try {
    const b = s.signIn('u-alice');
    const first = await b('GET', '/api/admin/overview');
    assert.equal(first.status, 200);
    assert.notEqual(first.body.me.userId, s.userId, 'not the owner\'s dashboard');
    assert.equal(first.body.me.email, 'portal-user-u-alice@portal.local');
    assert.equal(first.body.google.required, false, 'simulation mode needs no Connect Google');
    const calls = portal.calls;
    assert.equal((await b('GET', '/api/admin/types')).status, 200);
    assert.equal(portal.calls, calls, 'a checked session does not ask the portal again');
    const again = s.signIn('u-alice');
    assert.equal((await again('GET', '/api/admin/overview')).body.me.userId, first.body.me.userId, 'same portal user, same dashboard');
  } finally { await s.close(); }
});

test('another portal user in the same browser ends the session; a portal sign-out does too, and a copied cookie stops working', async () => {
  const s = await start();
  try {
    const b = s.signIn('u-alice');
    const alice = (await b('GET', '/api/admin/overview')).body.me.userId;
    const aliceSession = b.jar.get('ms_admin');
    b.as('u-bob');
    const bob = await b('GET', '/api/admin/overview');
    assert.equal(bob.status, 200);
    assert.notEqual(bob.body.me.userId, alice);
    assert.notEqual(b.jar.get('ms_admin'), aliceSession);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE crm_user_id = ?').get('u-alice').n, 0, "Alice's session row is gone");

    const copy = s.signIn('u-bob'); copy.jar.set('ms_admin', b.jar.get('ms_admin'));
    b.as(null);
    assert.equal((await b('GET', '/api/admin/overview')).status, 401);
    assert.equal(b.jar.has('ms_admin'), false);
    assert.match(await (await b.get('/admin')).text(), /Sign in to 4XBO Portal/);
    copy.as(null);
    assert.equal((await copy('GET', '/api/admin/overview')).status, 401, 'the ended session is gone on the server');
  } finally { await s.close(); }
});

test('a session from the cookie of another portal session does not carry over', async () => {
  const s = await start();
  try {
    const alice = s.signIn('u-alice');
    await alice('GET', '/api/admin/overview');
    // Alice's panel cookie copied next to Bob's portal cookie: Bob's, not Alice's, dashboard.
    const mixed = s.signIn('u-bob'); mixed.jar.set('ms_admin', alice.jar.get('ms_admin'));
    const r = await mixed('GET', '/api/admin/overview');
    assert.equal(r.status, 200);
    assert.equal(s.db.prepare('SELECT crm_user_id FROM crm_users WHERE user_id = ?').get(r.body.me.userId).crm_user_id, 'u-bob');
  } finally { await s.close(); }
});

test('a portal outage answers 503 and keeps a checked session', async () => {
  const s = await start();
  try {
    await s.call('GET', '/api/admin/overview');
    portal.down = true;
    assert.equal((await s.signIn('u-bob')('GET', '/api/admin/overview')).status, 503);
    assert.equal((await s.signIn('u-bob').get('/admin')).status, 503);
    assert.equal((await s.call('GET', '/api/admin/overview')).status, 200, 'a session already tied to this portal cookie needs no check');
  } finally { portal.down = false; await s.close(); }
});

test('a session lasts 30 days and is renewed while it is used; on this computer pages open at one host', async () => {
  const s = await start();
  const base = config.publicBaseUrl;
  try {
    const b = s.call;
    await b('GET', '/api/admin/overview');
    const DAY = 864e5;
    const row = () => s.db.prepare('SELECT expires_at FROM sessions WHERE crm_user_id = ?').get('u-owner');
    assert.ok(Math.abs(row().expires_at - (Date.now() + 30 * DAY)) < 60000);

    // Used within a day of the last renewal: nothing rewritten.
    let r = await b('GET', '/api/admin/overview');
    assert.equal(r.status, 200);
    assert.deepEqual(r.r.headers.getSetCookie(), []);
    // Used two days later: 30 days from now again, in the database and in the cookie.
    s.db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() + 28 * DAY);
    const page = await b.get('/admin');
    assert.match(await page.text(), /\/js\/admin\.js/, 'still signed in');
    assert.match(page.headers.getSetCookie().join('\n'), /ms_admin=[^;]+; Max-Age=2592000;/);
    assert.ok(row().expires_at > Date.now() + 29 * DAY);
    // Expired: the portal is asked again and a new session replaces it.
    const old = b.jar.get('ms_admin');
    s.db.prepare('UPDATE sessions SET expires_at = ?').run(Date.now() - 1);
    assert.equal((await b('GET', '/api/admin/overview')).status, 200);
    assert.notEqual(b.jar.get('ms_admin'), old);

    // PUBLIC_BASE_URL on localhost: 127.0.0.1 pages go there, where the session cookie is. The API does not move.
    const port = new URL(s.base).port;
    config.publicBaseUrl = `http://localhost:${port}`;
    r = await fetch(`http://127.0.0.1:${port}/admin?x=1#settings`, { redirect: 'manual' });
    assert.deepEqual([r.status, r.headers.get('location')], [302, `http://localhost:${port}/admin?x=1`]);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/public/config`, { redirect: 'manual' })).status, 200);
    config.publicBaseUrl = 'https://meetings.example.com';
    assert.equal((await fetch(`http://127.0.0.1:${port}/admin`, { redirect: 'manual' })).status, 200, 'never towards another machine');
  } finally { config.publicBaseUrl = base; await s.close(); }
});

test("a portal user's first Connect Google opens that account's dashboard and links them to it, even when the portal cookie is not sent back", async () => {
  const CLIENT = '123-abc.apps.googleusercontent.com';
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const idToken = claims => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
    const body = b64({ iss: 'https://accounts.google.com', aud: CLIENT, azp: CLIENT, iat: now, exp: now + 3600, email_verified: true, sub: '2002', ...claims });
    return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
  };
  const env = { ...config.google };
  const orig = { exchangeCode: google.exchangeCode, checkConnection: google.checkConnection, revokeToken: google.revokeToken };
  const realFetch = globalThis.fetch;
  Object.assign(config.google, { clientId: CLIENT, clientSecret: 'GOCSPX-x' });
  globalThis.fetch = async (url, opts) => (String(url) === 'https://www.googleapis.com/oauth2/v3/certs'
    ? new Response(JSON.stringify({ keys: [JWK] }), { status: 200 }) : realFetch(url, opts));
  const s = await start();
  try {
    const b = s.signIn('u-alice');
    const before = await b('GET', '/api/admin/overview');
    assert.equal(before.body.google.required, true);
    assert.equal(before.body.me.userId, null);
    assert.equal((await b('GET', '/api/admin/types')).body.code, 'google_required');

    const started = await b.get('/auth/google?r=1');
    assert.equal(started.status, 302);
    const q = new URL(started.headers.get('location')).searchParams;
    google.exchangeCode = async () => ({ access_token: 'at', refresh_token: 'rt', scope: ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', ...google.SCOPES].join(' '), id_token: idToken({ email: 'alice@4xbo.com', nonce: q.get('nonce') }) });
    google.checkConnection = async () => ({ ok: true });
    google.revokeToken = async () => {};
    // Google's redirect back carries no SameSite=Strict portal cookie.
    b.as(null);
    const back = await b.get(`/auth/google/callback?state=${q.get('state')}&code=c`);
    assert.equal(back.status, 302);
    assert.equal(back.headers.get('location'), '/meetings?google=connected&welcome=new');
    b.as('u-alice');
    const after = await b('GET', '/api/admin/overview');
    assert.equal(after.body.me.email, 'alice@4xbo.com');
    assert.equal(after.body.google.required, false);
    assert.equal(s.db.prepare('SELECT user_id FROM crm_users WHERE crm_user_id = ?').get('u-alice').user_id, after.body.me.userId);
    // Bob is not Alice: no dashboard until he connects his own Google account.
    assert.equal((await s.signIn('u-bob')('GET', '/api/admin/overview')).body.me.userId, null);
  } finally {
    Object.assign(config.google, env); Object.assign(google, orig); globalThis.fetch = realFetch;
    await s.close();
  }
});
