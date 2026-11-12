'use strict';
// Safe settings before anything from src/ loads: no .env, no Google client, fixed secrets.
process.env.SKIP_DOTENV = '1';
process.env.SESSION_SECRET = 'test-secret';
process.env.GOOGLE_CLIENT_ID = '';
process.env.GOOGLE_CLIENT_SECRET = '';
process.env.TOKEN_KEY = 'ab'.repeat(32);
process.env.PUBLIC_BASE_URL = 'http://test.local';
process.env.REMINDER_POLL_MS = '3600000';
// No requests to OpenStreetMap's geocoder from tests; test/places.test.js points it at a local stand-in.
process.env.GEOCODER_URL = '';
const origLog = console.log; console.log = (...a) => { if (!String(a[0]).startsWith('[email:simulated]')) origLog(...a); };

const http = require('node:http');
const dbm = require('../src/db');
const config = require('../src/config');
const crm = require('../src/crm');
const { createApp } = require('../src/server');

// A stand-in for 4XBO Portal's /api/auth/me: the cookie portal_session=<id> is portal user <id>; no
// cookie is 401. portal.down makes it answer 500 (an outage); portal.calls counts the questions.
// /api/employees answers portal.employees filtered by ?q= (name or email, any case) and ?page_size=,
// like the portal's Employees list, to a signed-in cookie only; portal.employeeAsks records each ask.
const portal = {
  down: false,
  calls: 0,
  employees: [
    { name: 'Akash Yadav', email: 'Akash@4xbo.com' },
    { name: 'Meera Iyer', email: 'meera@4xbo.com' },
    { name: 'Owner Person', email: 'owner@test.local' },
    { name: 'No Email', email: '' },
  ],
  employeeAsks: [],
};
const portalServer = http.createServer((req, res) => {
  portal.calls++;
  if (portal.down) { res.writeHead(500); return res.end(); }
  const m = /(?:^|;\s*)portal_session=([^;]*)/.exec(req.headers.cookie || '');
  const url = new URL(req.url, 'http://portal.test');
  if (url.pathname === '/api/employees') {
    if (!m) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"error":"unauthenticated"}'); }
    const q = (url.searchParams.get('q') || '').toLowerCase();
    portal.employeeAsks.push({ as: decodeURIComponent(m[1]), q, pageSize: url.searchParams.get('page_size') });
    const items = portal.employees.filter(e => !q || e.name.toLowerCase().includes(q) || e.email.toLowerCase().includes(q))
      .slice(0, Number(url.searchParams.get('page_size')) || 25);
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ items, page: 1, page_size: items.length, total: items.length }));
  }
  const id = req.url === '/api/auth/me' && m ? decodeURIComponent(m[1]) : '';
  res.writeHead(id ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(id ? { user: { id, username: id, role: 'operator' } } : { error: 'unauthenticated' }));
});
const portalReady = new Promise(r => portalServer.listen(0, '127.0.0.1', () => {
  config.crm.apiUrl = `http://127.0.0.1:${portalServer.address().port}`;
  portalServer.unref();
  r();
}));

// A browser on base: keeps this app's cookies, sends portal_session=<crmUserId> (none for null), does
// not follow redirects. call(method, url, body, headers) -> { status, body, text, r }; raw() -> Response.
function client(base, crmUserId) {
  const jar = new Map();
  let portalId = crmUserId;
  async function raw(method, url, body, headers = {}) {
    const cookies = [...jar].map(([k, v]) => `${k}=${v}`);
    if (portalId != null) cookies.push(`portal_session=${encodeURIComponent(portalId)}`);
    const r = await fetch(base + url, { method, redirect: 'manual', headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookies.length ? { cookie: cookies.join('; ') } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    for (const c of r.headers.getSetCookie()) {
      const [k, ...v] = c.split(';')[0].split('=');
      if (/Max-Age=0/.test(c)) jar.delete(k); else jar.set(k, v.join('='));
    }
    return r;
  }
  async function call(method, url, body, headers) {
    const r = await raw(method, url, body, headers);
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: r.status, body: json, text, r };
  }
  return Object.assign(call, { jar, raw, get: url => raw('GET', url), as: id => { portalId = id; } });
}

async function start() {
  await portalReady;
  portal.down = false;
  const db = dbm.open(':memory:');
  const userId = dbm.createUser(db, { email: 'owner@test.local' }).id;
  const server = createApp(db).listen(0);
  crm.link('u-owner', userId);
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const slug = db.prepare('SELECT slug FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(userId).slug; // starter type, with its private key
  return { db, base, call: client(base, 'u-owner'), slug, userId, signIn: id => client(base, id), close: () => new Promise(r => server.close(r)) };
}

const today = () => new Date().toISOString().slice(0, 10);
const plusDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

module.exports = { start, today, plusDays, portal };
