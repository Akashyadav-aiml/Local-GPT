'use strict';
// Availability is reachable only through a booking link, and link bookings need a reason.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, today, plusDays } = require('./helpers');
const dbm = require('../src/db');

const range = () => `from=${plusDays(today(), 1)}&to=${plusDays(today(), 14)}&tz=Asia/Kolkata`;
async function firstSlot(s) {
  const r = await s.call('GET', `/api/public/availability?type=${s.slug}&${range()}`);
  return Object.values(r.body.days)[0][0];
}

test('booking links carry a private key and the public config lists no meeting types', async () => {
  const s = await start();
  try {
    assert.match(s.slug, /^intro-call-[0-9a-f]{12}$/);
    const cfg = await s.call('GET', '/api/public/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.types, undefined);
    assert.doesNotMatch(JSON.stringify(cfg.body), /intro-call/);

    // The readable name alone is not a link.
    assert.equal((await s.call('GET', '/api/public/types/intro-call')).status, 404);
    assert.equal((await s.call('GET', `/api/public/availability?type=intro-call&${range()}`)).status, 404);
    // The full link works.
    assert.equal((await s.call('GET', `/api/public/types/${s.slug}`)).status, 200);
    assert.equal((await s.call('GET', `/api/public/availability?type=${s.slug}&${range()}`)).status, 200);
  } finally { await s.close(); }
});

test('the site root opens the admin panel and client pages do not link to it', async () => {
  const s = await start();
  try {
    const root = await fetch(s.base + '/', { redirect: 'manual' });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get('location'), '/admin');
    for (const url of [`/book/${s.slug}`, '/cancel/x', '/terms', '/privacy', '/no-such-page']) {
      const html = await (await fetch(s.base + url)).text();
      assert.ok(!html.includes('href="/"'), `${url} links to the site root`);
    }
  } finally { await s.close(); }
});

test('a link booking needs a reason; an admin booking does not', async () => {
  const s = await start();
  try {
    const at = await firstSlot(s);
    const client = { name: 'Asha Rao', email: 'asha@gmail.com', timezone: 'Asia/Kolkata' };
    const missing = await s.call('POST', '/api/public/bookings', { type: s.slug, start: at, ...client, notes: '   ' });
    assert.equal(missing.status, 422);
    assert.ok(missing.body.fields.notes);
    const ok = await s.call('POST', '/api/public/bookings', { type: s.slug, start: at, ...client, notes: 'Pricing for 20 seats' });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));

    const type = s.db.prepare('SELECT id FROM meeting_types WHERE slug = ?').get(s.slug);
    const later = new Date(Date.parse(at) + 3 * 3600000).toISOString();
    const admin = await s.call('POST', '/api/admin/bookings', { typeId: type.id, start: later, ...client, email: 'b@gmail.com' });
    assert.equal(admin.status, 201, JSON.stringify(admin.body));
  } finally { await s.close(); }
});

test('editing a link keeps its key; new meeting types get their own key', async () => {
  const s = await start();
  try {
    const [intro] = (await s.call('GET', '/api/admin/types')).body;
    const key = s.slug.split('-').pop();
    assert.equal(intro.linkName, 'intro-call');

    const renamed = await s.call('PUT', `/api/admin/types/${intro.id}`, { title: 'Intro', slug: 'sales', durationMin: 30, bufferMin: 10, description: '', active: true });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    assert.equal(renamed.body.slug, `sales-${key}`);
    assert.equal(renamed.body.linkName, 'sales');
    assert.equal(renamed.body.url, `http://test.local/sales-${key}`, 'the new ending shows in the link');
    // The link sent before the rename still opens the same meeting type, and books it.
    assert.equal((await s.call('GET', `/api/public/types/${s.slug}`)).body.id, intro.id);
    const at = Object.values((await s.call('GET', `/api/public/availability?type=${s.slug}&${range()}`)).body.days)[0][0];
    assert.equal((await s.call('POST', '/api/public/bookings', { type: s.slug, start: at, name: 'Asha', email: 'asha@example.com', notes: 'Hi', timezone: 'Asia/Kolkata' })).status, 201);
    // Sending the full slug back (as an older panel would) does not add the key twice.
    const again = await s.call('PUT', `/api/admin/types/${intro.id}`, { title: 'Intro', slug: `sales-${key}`, durationMin: 30, bufferMin: 10, description: '', active: true });
    assert.equal(again.body.slug, `sales-${key}`);

    const demo = await s.call('POST', '/api/admin/types', { title: 'Product demo', durationMin: 60, bufferMin: 0 });
    assert.equal(demo.status, 201);
    assert.match(demo.body.slug, /^product-demo-[0-9a-f]{12}$/);
    assert.notEqual(demo.body.slug.split('-').pop(), key);
  } finally { await s.close(); }
});

test('an existing database gets keys added to its links on start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-'));
  const file = path.join(dir, 'old.db');
  try {
    let db = dbm.open(file);
    dbm.createUser(db, { email: 'host@example.com' });
    db.exec(`UPDATE meeting_types SET slug = 'old-link', link_key = NULL`);
    db.close();
    db = dbm.open(file);
    const t = db.prepare('SELECT slug, link_key FROM meeting_types').get();
    db.close();
    assert.match(t.link_key, /^[0-9a-f]{12}$/);
    assert.equal(t.slug, `old-link-${t.link_key}`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('deleting a created link kills it but keeps its bookings; the starter link cannot be deleted', async () => {
  const s = await start();
  try {
    const created = (await s.call('POST', '/api/admin/types', { title: 'Demo', durationMin: 30, bufferMin: 0 })).body;
    const listed = (await s.call('GET', '/api/admin/types')).body;
    assert.deepEqual(listed.map(t => [t.title, t.deletable]), [['Introductory call', false], ['Demo', true]]);

    const slot = (await s.call('GET', `/api/public/availability?type=${created.slug}&${range()}`)).body;
    const start1 = Object.values(slot.days)[0][0];
    const booked = await s.call('POST', '/api/public/bookings', { type: created.slug, start: start1, name: 'Ravi', email: 'ravi@example.com', notes: 'Demo please', timezone: 'Asia/Kolkata' });
    assert.equal(booked.status, 201);

    assert.equal((await s.call('DELETE', `/api/admin/types/${created.id}`)).status, 200);
    assert.deepEqual((await s.call('GET', '/api/admin/types')).body.map(t => t.title), ['Introductory call']);
    assert.equal((await s.call('GET', `/api/public/types/${created.slug}`)).status, 404);
    assert.equal((await s.call('PUT', `/api/admin/types/${created.id}`, { ...created, active: true })).status, 404);
    assert.equal((await s.call('POST', '/api/admin/bookings', { typeId: created.id, start: Object.values(slot.days)[0][1], name: 'X', email: 'x@example.com' })).status, 404);
    assert.equal((await s.call('DELETE', `/api/admin/types/${created.id}`)).status, 404);
    // The booking made through it is still there, with its title.
    const upcoming = (await s.call('GET', '/api/admin/bookings?view=upcoming')).body;
    const rows = upcoming.bookings ?? upcoming;
    assert.ok(rows.some(b => b.clientEmail === 'ravi@example.com' && b.title === 'Demo' && b.status === 'confirmed'));

    const starter = listed.find(t => !t.deletable);
    assert.equal((await s.call('DELETE', `/api/admin/types/${starter.id}`)).status, 409);
  } finally { await s.close(); }
});
