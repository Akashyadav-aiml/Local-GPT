'use strict';
// Connect Google for a portal user: until a Google account is connected (once the client is in .env)
// the panel API answers google_required; the round trip through /auth/google and /auth/google/callback
// checks the state, the ID token and the permissions, opens (or makes) that account's dashboard, seals
// the refresh token and makes that account the one its meetings and emails use. Google is stubbed: a key
// pair made here signs the ID tokens, fetch answers for Google's key list, and the code exchange is
// replaced on the google module.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { start } = require('./helpers');
const config = require('../src/config');
const google = require('../src/google');

const CLIENT = '123-abc.apps.googleusercontent.com';
const SECRET = 'GOCSPX-test-secret-1';
const FULL_SCOPE = ['openid', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile', ...google.SCOPES].join(' ');
const NO_GMAIL = FULL_SCOPE.replace(' https://www.googleapis.com/auth/gmail.send', '');

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';
const JWK = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(claims, { key = privateKey, kid = KID, alg = 'RS256' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg, kid, typ: 'JWT' });
  const body = b64({ iss: 'https://accounts.google.com', aud: CLIENT, azp: CLIENT, iat: now, exp: now + 3600, email_verified: true, sub: '1001', ...claims });
  return `${head}.${body}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}

// The OAuth client set, and Google's key list served by the fetch stub.
async function withGoogle(fn) {
  const env = { ...config.google };
  const realFetch = globalThis.fetch;
  Object.assign(config.google, { clientId: CLIENT, clientSecret: SECRET });
  globalThis.fetch = async (url, opts) => {
    if (String(url) === 'https://www.googleapis.com/oauth2/v3/certs') return new Response(JSON.stringify({ keys: [JWK] }), { status: 200, headers: { 'cache-control': 'public, max-age=3600' } });
    return realFetch(url, opts);
  };
  try { return await fn(); }
  finally { Object.assign(config.google, env); globalThis.fetch = realFetch; }
}

// A new portal user (no dashboard yet), signed in in their own browser.
let people = 0;
const newUser = s => s.signIn(`u-person-${++people}`);
const where = r => new URL(r.headers.get('location'), 'http://x');

// One Connect Google round trip in browser b. claims change the ID token; answer changes the token endpoint's reply.
async function connect(b, { email = 'founder@4xbo.com', claims = {}, answer = {} } = {}) {
  const started = await b.get('/auth/google?r=1');
  assert.equal(started.status, 302);
  const url = new URL(started.headers.get('location'));
  const q = url.searchParams;
  const orig = { exchangeCode: google.exchangeCode, checkConnection: google.checkConnection, revokeToken: google.revokeToken };
  const seen = { revoked: [], setCookie: started.headers.getSetCookie() };
  google.exchangeCode = async args => {
    seen.exchange = args;
    return { access_token: 'at-1', refresh_token: 'rt-1', scope: FULL_SCOPE, id_token: idToken({ email, nonce: q.get('nonce'), ...claims }), ...answer };
  };
  google.checkConnection = async () => ({ ok: true });
  google.revokeToken = async t => { seen.revoked.push(t); };
  try {
    const cb = await b.get(`/auth/google/callback?${new URLSearchParams({ state: q.get('state'), code: 'code-1' })}`);
    assert.equal(cb.status, 302);
    return { url, q, seen, to: where(cb), result: where(cb).searchParams.get('google') };
  } finally { Object.assign(google, orig); }
}

test('with Google set up, a portal user has no dashboard until they connect Google; then that account\'s dashboard opens', () => withGoogle(async () => {
  const s = await start();
  try {
    const b = newUser(s);
    let o = (await b('GET', '/api/admin/overview')).body;
    assert.deepEqual([o.me.email, o.me.userId, o.google.required, o.googleConnected, o.google.account], [null, null, true, false, null]);
    for (const [method, path] of [['GET', '/api/admin/types'], ['GET', '/api/admin/bookings'], ['POST', '/api/admin/bookings'], ['PUT', '/api/admin/settings']]) {
      const r = await b(method, path, method === 'GET' ? undefined : {});
      assert.deepEqual([r.status, r.body.code], [409, 'google_required'], `${method} ${path}`);
    }

    const r = await connect(b, { email: 'Owner@Gmail.com', claims: { name: 'Owner Person' } });
    const q = r.q;
    assert.equal(r.url.origin, 'https://accounts.google.com');
    assert.equal(q.get('client_id'), CLIENT);
    assert.equal(q.get('redirect_uri'), 'http://test.local/auth/google/callback');
    assert.equal(q.get('response_type'), 'code');
    assert.equal(q.get('access_type'), 'offline');
    assert.equal(q.get('prompt'), 'select_account consent');
    assert.equal(q.get('code_challenge_method'), 'S256');
    assert.equal(q.get('hd'), null);
    for (const sc of ['openid', 'email', 'profile', ...google.SCOPES]) assert.ok(q.get('scope').split(' ').includes(sc), sc);
    assert.ok(q.get('state') && q.get('nonce'));
    assert.equal(crypto.createHash('sha256').update(r.seen.exchange.verifier).digest('base64url'), q.get('code_challenge'));
    assert.match(r.seen.setCookie.join('\n'), /ms_oauth=[^;]+; Max-Age=600; Path=\/auth\/google; HttpOnly; SameSite=Lax/);
    assert.equal(r.to.pathname, '/meetings', 'back to the portal page that holds the panel');
    assert.deepEqual([r.result, r.to.searchParams.get('welcome')], ['connected', 'new']);

    o = (await b('GET', '/api/admin/overview')).body;
    assert.deepEqual([o.me.email, o.google.required, o.googleConnected, o.google.tokenFrom, o.google.account], ['owner@gmail.com', false, true, 'google', 'owner@gmail.com']);
    assert.deepEqual([o.settings.host_name, o.settings.notify_email], ['Owner Person', 'owner@gmail.com']);
    assert.doesNotMatch(JSON.stringify(o), /rt-1|GOCSPX/);
    assert.deepEqual((await b('GET', '/api/admin/types')).body.map(t => t.title), ['Introductory call'], 'a new dashboard starts with its own link');
    assert.equal((await b('GET', '/api/admin/weekly-hours')).body.length, 5);
    const row = s.db.prepare('SELECT * FROM google_connections WHERE email = ?').get('owner@gmail.com');
    assert.equal(row.user_id, o.me.userId);
    assert.match(row.token_enc, /^v1\./);
    assert.doesNotMatch(JSON.stringify(row), /rt-1/, 'the refresh token is sealed');

    // The state works once: the same callback again has no state cookie left.
    const again = await b.get(`/auth/google/callback?${new URLSearchParams({ state: q.get('state'), code: 'code-1' })}`);
    assert.equal(where(again).searchParams.get('google'), 'expired');
  } finally { await s.close(); }
}));

test('Connect Google with an account that has a dashboard opens it; Change account to another dashboard\'s account is refused', () => withGoogle(async () => {
  const s = await start();
  try {
    const alice = newUser(s);
    await connect(alice, { email: 'alice@gmail.com' });
    const bob = newUser(s);
    await connect(bob, { email: 'bob@gmail.com' });
    const id = b => b('GET', '/api/admin/overview').then(r => r.body.me.userId);
    const aliceId = await id(alice), bobId = await id(bob);
    assert.notEqual(aliceId, bobId);

    // Another portal user connecting Alice's account: her dashboard, not a second one, and nothing revoked.
    const mate = newUser(s);
    const r = await connect(mate, { email: 'alice@gmail.com', answer: { refresh_token: 'rt-alice-2' } });
    assert.deepEqual([r.result, r.to.searchParams.get('welcome'), r.seen.revoked], ['connected', 'back', []]);
    assert.equal(await id(mate), aliceId);
    assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE email IN ('alice@gmail.com', 'bob@gmail.com')`).get().n, 2);

    // Alice cannot move her dashboard onto Bob's Google account, and Bob's grant is not touched.
    const taken = await connect(alice, { email: 'bob@gmail.com', answer: { refresh_token: 'rt-bob-2' } });
    assert.deepEqual([taken.to.searchParams.get('google'), taken.seen.revoked], ['taken', []]);
    const o = (await alice('GET', '/api/admin/overview')).body;
    assert.equal(o.google.account, 'alice@gmail.com');
    assert.match(o.google.setupError, /another dashboard/);
    assert.equal(google.status(bobId).account, 'bob@gmail.com');
  } finally { await s.close(); }
}));

test('a portal user whose account\'s dashboard already works on another Google account keeps it', () => withGoogle(async () => {
  const s = await start();
  try {
    const a = newUser(s);
    assert.equal((await connect(a, { email: 'founder@4xbo.com' })).result, 'connected');
    // Change account: the dashboard made with founder@ now runs on calendar@.
    assert.equal((await connect(a, { email: 'calendar@4xbo.com', answer: { refresh_token: 'rt-cal' } })).result, 'connected');
    // Another portal user connecting founder@: that dashboard opens, its working calendar is kept and the
    // new grant (from an account no dashboard runs on) is handed back.
    const b = newUser(s);
    const r = await connect(b, { email: 'founder@4xbo.com' });
    assert.deepEqual([r.to.pathname + r.to.search, r.seen.revoked], ['/meetings?welcome=back', ['rt-1']]);
    const o = (await b('GET', '/api/admin/overview')).body;
    assert.deepEqual([o.me.email, o.google.account], ['founder@4xbo.com', 'calendar@4xbo.com']);
  } finally { await s.close(); }
}));

test('the ID token is checked: signature, key, issuer, audience, expiry and nonce', () => withGoogle(async () => {
  const s = await start();
  try {
    const nonce = 'n-1', now = Math.floor(Date.now() / 1000);
    assert.equal((await google.verifyIdToken(idToken({ email: 'a@4xbo.com', nonce }), { nonce })).email, 'a@4xbo.com');
    const bad = [
      [idToken({ nonce }, { key: other.privateKey }), /signature/],
      [idToken({ nonce }, { kid: 'unknown' }), /unknown key/],
      [idToken({ nonce }, { alg: 'HS256' }), /RS256/],
      [idToken({ nonce, iss: 'https://evil.example' }), /not from Google/],
      [idToken({ nonce, aud: 'other.apps.googleusercontent.com' }), /another client/],
      [idToken({ nonce, azp: 'other.apps.googleusercontent.com' }), /another client/],
      [idToken({ nonce, exp: now - 3600, iat: now - 7200 }), /expired/],
      [idToken({ nonce: 'other' }), /does not belong/],
      ['not.a-token', /malformed/],
    ];
    for (const [t, re] of bad) await assert.rejects(google.verifyIdToken(t, { nonce }), re);

    // Through the callback: a token signed by someone else connects nothing.
    const b = newUser(s);
    const r = await connect(b, { answer: { id_token: idToken({ email: 'founder@4xbo.com', nonce: 'x' }, { key: other.privateKey }) } });
    assert.equal(r.result, 'failed');
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM google_connections').get().n, 0);
    assert.equal((await b('GET', '/api/admin/overview')).body.google.required, true);
  } finally { await s.close(); }
}));

test('an unverified or partial grant connects nothing; another account replaces the first; Disconnect locks the panel again', () => withGoogle(async () => {
  const s = await start();
  try {
    const b = newUser(s);
    let r = await connect(b, { claims: { email_verified: false } });
    assert.equal(r.result, 'unverified');
    assert.deepEqual(r.seen.revoked, ['rt-1'], 'what Google granted is handed back');
    r = await connect(b, { answer: { scope: NO_GMAIL } });
    assert.equal(r.result, 'partial');
    assert.deepEqual(r.seen.revoked, ['rt-1']);
    let o = (await b('GET', '/api/admin/overview')).body;
    assert.equal(o.google.required, true);
    assert.match(o.google.setupError, /tick all the boxes/);

    r = await connect(b, { email: 'first@4xbo.com', answer: { refresh_token: 'rt-first' } });
    assert.equal(r.result, 'connected');
    assert.equal((await b('GET', '/api/admin/overview')).body.google.setupError, null);
    // The connected account granting less: nothing revoked (that could end its whole grant), still connected.
    r = await connect(b, { email: 'first@4xbo.com', answer: { scope: NO_GMAIL, refresh_token: 'rt-partial' } });
    assert.deepEqual([r.result, r.seen.revoked], ['partial', []]);
    assert.equal((await b('GET', '/api/admin/overview')).body.google.account, 'first@4xbo.com');

    // Change account: the new one replaces it and the old account's token is revoked.
    r = await connect(b, { email: 'second@gmail.com', answer: { refresh_token: 'rt-second' } });
    assert.deepEqual([r.result, r.seen.revoked], ['connected', ['rt-first']]);
    // The same account again: its new token replaces the old one, nothing revoked.
    r = await connect(b, { email: 'second@gmail.com', answer: { refresh_token: 'rt-second-2' } });
    assert.deepEqual([r.result, r.seen.revoked], ['connected', []]);
    assert.equal((await b('GET', '/api/admin/overview')).body.google.account, 'second@gmail.com');

    const revoke = google.revokeToken, revoked = [];
    google.revokeToken = async t => { revoked.push(t); };
    try { o = (await b('POST', '/api/admin/google/disconnect')).body; }
    finally { google.revokeToken = revoke; }
    assert.deepEqual(revoked, ['rt-second-2']);
    assert.deepEqual([o.connected, o.required, o.account, o.problem], [false, true, 'second@gmail.com', 'no-token']);
    assert.equal((await b('GET', '/api/admin/types')).body.code, 'google_required');
    assert.equal((await s.call('GET', '/api/public/config')).body.googleConnected, false);
  } finally { await s.close(); }
}));

test('Calendar uses the connected token; a changed TOKEN_KEY or client locks the panel until Google is connected again', () => withGoogle(async () => {
  const s = await start();
  const key = config.tokenKey;
  const realFetch = globalThis.fetch;
  try {
    const b = newUser(s);
    await connect(b);
    const used = [];
    const stubbed = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u === 'https://oauth2.googleapis.com/token') { used.push(new URLSearchParams(opts.body).get('refresh_token')); return new Response(JSON.stringify({ access_token: 'at', expires_in: 3600 }), { status: 200 }); }
      if (u.startsWith('https://www.googleapis.com/calendar/v3/freeBusy')) return new Response(JSON.stringify({ calendars: { primary: { busy: [] } } }), { status: 200 });
      return stubbed(url, opts);
    };
    await google.freeBusy(google.userOfAccount('founder@4xbo.com'), Date.now(), Date.now() + 3600000);
    assert.deepEqual(used, ['rt-1']);
    globalThis.fetch = stubbed;

    config.tokenKey = 'cd'.repeat(32);
    let o = (await b('GET', '/api/admin/overview')).body;
    assert.deepEqual([o.googleConnected, o.google.required, o.google.problem], [false, true, 'unreadable']);
    config.tokenKey = key;
    config.google.clientId = 'new-client.apps.googleusercontent.com';
    o = (await b('GET', '/api/admin/overview')).body;
    assert.deepEqual([o.googleConnected, o.google.required, o.google.problem], [false, true, 'other-client']);
    config.google.clientId = CLIENT;
    assert.equal((await b('GET', '/api/admin/overview')).body.google.required, false);

    // Without TOKEN_KEY nothing can be saved, so the round trip does not even start.
    config.tokenKey = '';
    assert.equal(where(await b.get('/auth/google?r=1')).searchParams.get('google'), 'no-key');
  } finally { config.tokenKey = key; globalThis.fetch = realFetch; await s.close(); }
}));

test('/auth/google: no client, the hop to PUBLIC_BASE_URL, the account hint, a lost or cancelled round trip, signed out', () => withGoogle(async () => {
  const s = await start();
  try {
    const b = newUser(s);
    // The test server is at 127.0.0.1 while PUBLIC_BASE_URL is test.local: one hop there first.
    let r = await b.get('/auth/google?hint=founder@4xbo.com');
    assert.equal(r.headers.get('location'), 'http://test.local/auth/google?hint=founder%404xbo.com&r=1');
    r = await b.get('/auth/google?hint=founder@4xbo.com&r=1');
    assert.equal(new URL(r.headers.get('location')).searchParams.get('login_hint'), 'founder@4xbo.com');
    r = await b.get('/auth/google?hint=not an email&r=1');
    assert.equal(new URL(r.headers.get('location')).searchParams.get('login_hint'), null);

    const result = async path => where(await b.get(path)).searchParams.get('google');
    assert.equal(await result('/auth/google/callback?state=made-up&code=x'), 'expired');
    let started = new URL((await b.get('/auth/google?r=1')).headers.get('location'));
    assert.equal(await result(`/auth/google/callback?state=${started.searchParams.get('state')}&error=access_denied`), 'denied');

    // Signed out of the portal: neither route starts or finishes anything, both go to the portal sign-in.
    const out = s.signIn(null);
    assert.equal((await out.get('/auth/google?r=1')).headers.get('location'), '/login?next=%2Fmeetings');
    started = new URL((await b.get('/auth/google?r=1')).headers.get('location'));
    b.jar.delete('ms_admin'); b.as(null);
    const exchange = google.exchangeCode;
    let exchanged = false;
    google.exchangeCode = async () => { exchanged = true; throw new Error('should not be called'); };
    try {
      assert.equal((await b.get(`/auth/google/callback?state=${started.searchParams.get('state')}&code=x`)).headers.get('location'), '/login?next=%2Fmeetings');
    } finally { google.exchangeCode = exchange; }
    assert.equal(exchanged, false);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM google_connections').get().n, 0);

    config.google.clientId = '';
    assert.equal(where(await s.call.get('/auth/google?r=1')).searchParams.get('google'), 'no-client');
  } finally { await s.close(); }
}));

test('Google refusing the saved sign-in shows in Settings until a call works again', () => withGoogle(async () => {
  const s = await start();
  const realFetch = globalThis.fetch;
  try {
    const b = newUser(s);
    await connect(b);
    let tokenReply = { status: 400, body: { error: 'invalid_grant' } };
    const stubbed = globalThis.fetch;
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u === 'https://oauth2.googleapis.com/token') return new Response(JSON.stringify(tokenReply.body), { status: tokenReply.status });
      if (u.startsWith('https://www.googleapis.com/calendar/v3/freeBusy')) return new Response(JSON.stringify({ calendars: { primary: { busy: [] } } }), { status: 200 });
      return stubbed(url, opts);
    };
    await assert.rejects(google.freeBusy(google.userOfAccount('founder@4xbo.com'), Date.now(), Date.now() + 3600000));
    let o = (await b('GET', '/api/admin/overview')).body;
    assert.equal(o.googleConnected, true);
    assert.equal(o.google.required, false, 'the panel stays open; Settings says to reconnect');
    assert.match(o.google.authError, /no longer accepts the saved sign-in/);

    tokenReply = { status: 200, body: { access_token: 'at', expires_in: 3600 } };
    const r = await b('POST', '/api/admin/google/check');
    assert.equal(r.body.ok, true);
    o = (await b('GET', '/api/admin/overview')).body;
    assert.equal(o.google.authError, null);
    assert.equal(o.google.setupError, null);
  } finally { globalThis.fetch = realFetch; await s.close(); }
}));
