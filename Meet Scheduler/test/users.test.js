'use strict';
// Dashboards: every user has their own links, hours, settings, bookings, activity and email log, works
// on their own calendar, and can never see or change another user's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, today, plusDays } = require('./helpers');
const dbm = require('../src/db');
const crm = require('../src/crm');
const google = require('../src/google');

// Two portal users with their own dashboards, each signed in in their own browser.
async function twoUsers(s) {
  const out = {};
  for (const name of ['alice', 'bob']) {
    const user = dbm.createUser(s.db, { email: `${name}@example.com`, hostName: name[0].toUpperCase() + name.slice(1) });
    crm.link(`u-${name}`, user.id);
    const call = s.signIn(`u-${name}`);
    const [type] = (await call('GET', '/api/admin/types')).body;
    out[name] = { user, call, type };
  }
  return out;
}

const range = () => `from=${today()}&to=${plusDays(today(), 13)}&tz=Asia/Kolkata`;
const firstSlot = async (s, slug) => Object.values((await s.call('GET', `/api/public/availability?type=${slug}&${range()}`)).body.days)[0][0];
const book = (s, slug, start, name) => s.call('POST', '/api/public/bookings', { type: slug, start, name, email: `${name.toLowerCase()}@client.com`, notes: 'A reason', timezone: 'Asia/Kolkata' });

test('each dashboard sees and changes only its own links, hours, settings, bookings, activity and emails', async () => {
  const s = await start();
  const sent = [];
  const orig = google.sendEmail;
  google.sendEmail = async (userId, msg) => { sent.push([userId, msg.to]); return { simulated: true }; };
  try {
    const { alice, bob } = await twoUsers(s);
    assert.notEqual(alice.type.id, bob.type.id);
    assert.deepEqual((await alice.call('GET', '/api/admin/types')).body.map(t => t.id), [alice.type.id]);

    // Bob's link, booking and settings are out of Alice's reach.
    const slot = await firstSlot(s, bob.type.slug);
    const booked = await book(s, bob.type.slug, slot, 'Ravi');
    assert.equal(booked.status, 201, JSON.stringify(booked.body));
    const bobBooking = (await bob.call('GET', '/api/admin/bookings?view=all')).body[0];
    assert.equal(bobBooking.clientName, 'Ravi');
    assert.deepEqual((await alice.call('GET', '/api/admin/bookings?view=all')).body, []);
    assert.deepEqual((await alice.call('GET', '/api/admin/activity')).body, []);
    assert.deepEqual((await alice.call('GET', '/api/admin/emails')).body, []);
    assert.doesNotMatch((await alice.call('GET', '/api/admin/bookings.csv')).text, /Ravi/);
    assert.match((await bob.call('GET', '/api/admin/bookings.csv')).text, /Ravi/);
    for (const [method, url, body] of [
      ['POST', `/api/admin/bookings/${bobBooking.id}/cancel`],
      ['POST', `/api/admin/bookings/${bobBooking.id}/reschedule`, { start: slot }],
      ['GET', `/api/admin/bookings/${bobBooking.id}/availability?${range()}`],
      ['PUT', `/api/admin/types/${bob.type.id}`, { title: 'Mine now', durationMin: 30, bufferMin: 0 }],
      ['DELETE', `/api/admin/types/${bob.type.id}`],
      ['POST', `/api/admin/types/${bob.type.id}/send-link`, { email: 'x@example.com' }],
      ['GET', `/api/admin/availability?typeId=${bob.type.id}&${range()}`],
      ['POST', '/api/admin/bookings', { typeId: bob.type.id, start: slot, name: 'X', email: 'x@example.com' }],
    ]) assert.equal((await alice.call(method, url, body)).status, 404, `${method} ${url}`);
    assert.equal((await bob.call('GET', '/api/admin/bookings?view=upcoming')).body[0].status, 'confirmed', 'still booked');

    // Bob's emails went out from Bob's Gmail and show only in his Email activity.
    await new Promise(r => setTimeout(r, 50));
    assert.ok(sent.length && sent.every(([uid]) => uid === bob.user.id), JSON.stringify(sent));
    assert.ok((await bob.call('GET', '/api/admin/emails')).body.length >= 1);
    assert.equal((await bob.call('GET', '/api/admin/activity')).body[0].name, 'Ravi');

    // Settings, hours and blocked dates are per dashboard.
    assert.equal((await alice.call('PUT', '/api/admin/settings', { timezone: 'Europe/London', host_name: 'Alice A.' })).status, 200);
    assert.equal((await alice.call('PUT', '/api/admin/weekly-hours', { hours: [{ weekday: 6, start: '09:00', end: '12:00' }] })).status, 200);
    assert.equal((await alice.call('PUT', `/api/admin/overrides/${plusDays(today(), 3)}`, { blocked: true })).status, 200);
    const bobView = (await bob.call('GET', '/api/admin/overview')).body;
    assert.deepEqual([bobView.settings.timezone, bobView.settings.host_name], ['Asia/Kolkata', 'Bob']);
    assert.equal((await bob.call('GET', '/api/admin/weekly-hours')).body.length, 5);
    assert.deepEqual((await bob.call('GET', '/api/admin/overrides')).body, []);
    assert.equal((await s.call('GET', `/api/public/types/${alice.type.slug}`)).body.hostName, 'Alice A.', 'the booking page shows whose link it is');
    assert.equal((await s.call('GET', `/api/public/types/${bob.type.slug}`)).body.hostName, 'Bob');
    // "Your name" set to just the company name is no person: the page falls back to the Google account's name.
    const origAccount = google.account;
    google.account = uid => (uid === bob.user.id ? { email: 'bob@gmail.com', name: 'Bob Builder' } : origAccount(uid));
    try {
      assert.equal((await bob.call('PUT', '/api/admin/settings', { host_name: '4xbo' })).status, 200);
      assert.equal((await s.call('GET', `/api/public/types/${bob.type.slug}`)).body.hostName, 'Bob Builder');
    } finally { google.account = origAccount; }
  } finally { google.sendEmail = orig; await s.close(); }
});

test("a co-host's dashboard lists the host's meeting read-only; nobody else sees it", async () => {
  const s = await start();
  try {
    const { alice, bob } = await twoUsers(s);
    const carol = dbm.createUser(s.db, { email: 'carol@example.com', hostName: 'Carol' });
    crm.link('u-carol', carol.id);
    const carolCall = s.signIn('u-carol');
    const slot = await firstSlot(s, bob.type.slug);
    // Bob schedules from his panel and invites Alice's Google account (any case) as a co-host.
    const made = await bob.call('POST', '/api/admin/bookings', { typeId: bob.type.id, start: slot, name: 'Ravi', email: 'ravi@client.com',
      notes: 'Account review', timezone: 'Asia/Kolkata', cohosts: ['Alice@Example.com', 'outsider@other.com'] });
    assert.equal(made.status, 201, JSON.stringify(made.body));

    const [seen] = (await alice.call('GET', '/api/admin/bookings?view=upcoming')).body;
    assert.deepEqual([seen.id, seen.clientName, seen.cohosted, seen.host.name], [made.body.id, 'Ravi', true, 'Bob']);
    assert.equal((await bob.call('GET', '/api/admin/bookings?view=upcoming')).body[0].cohosted, undefined, "the host's own row");
    assert.equal((await alice.call('GET', '/api/admin/bookings?view=upcoming&q=review')).body.length, 1, 'search covers it');
    assert.match((await alice.call('GET', '/api/admin/bookings.csv')).text, /"Co-host \(host: Bob, bob@example\.com\)"\r\n/);
    assert.deepEqual((await carolCall('GET', '/api/admin/bookings?view=all')).body, [], 'not invited');
    // Read-only: only the host moves or cancels it.
    for (const [method, url, body] of [
      ['POST', `/api/admin/bookings/${seen.id}/cancel`],
      ['POST', `/api/admin/bookings/${seen.id}/reschedule`, { start: slot }],
      ['GET', `/api/admin/bookings/${seen.id}/availability?${range()}`],
    ]) assert.equal((await alice.call(method, url, body)).status, 404, `${method} ${url}`);
    // It never blocks the co-host's own calendar (a dashboard is one person's links and hours).
    assert.ok(Object.values((await s.call('GET', `/api/public/availability?type=${alice.type.slug}&${range()}`)).body.days).flat().includes(slot));

    // The host's cancel moves it to the co-host's Cancelled list too.
    assert.equal((await bob.call('POST', `/api/admin/bookings/${seen.id}/cancel`)).status, 200);
    assert.deepEqual((await alice.call('GET', '/api/admin/bookings?view=upcoming')).body, []);
    assert.equal((await alice.call('GET', '/api/admin/bookings?view=cancelled')).body[0].id, seen.id);
  } finally { await s.close(); }
});

test('two dashboards can have meetings at the same time; one dashboard never double-books', async () => {
  const s = await start();
  try {
    const { alice, bob } = await twoUsers(s);
    const slot = await firstSlot(s, bob.type.slug);
    assert.equal((await book(s, bob.type.slug, slot, 'Ravi')).status, 201);
    assert.equal((await book(s, alice.type.slug, slot, 'Meera')).status, 201, 'another calendar');
    assert.equal((await book(s, bob.type.slug, slot, 'Sam')).status, 409, 'same calendar');
    assert.ok(!Object.values((await s.call('GET', `/api/public/availability?type=${bob.type.slug}&${range()}`)).body.days).flat().includes(slot));
    // A second link of Bob's is blocked by his own meeting, not by Alice's.
    const demo = (await bob.call('POST', '/api/admin/types', { title: 'Demo', durationMin: 30, bufferMin: 0 })).body;
    assert.equal((await book(s, demo.slug, slot, 'Kim')).status, 409);
    const rows = s.db.prepare(`SELECT user_id FROM bookings WHERE status = 'confirmed' ORDER BY id`).all().map(r => r.user_id);
    assert.deepEqual(rows, [bob.user.id, alice.user.id]);
  } finally { await s.close(); }
});

test('an existing database drops the password tables, old sessions and queued code emails on start', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meet-'));
  const file = path.join(dir, 'old.db');
  let db;
  try {
    db = dbm.open(file);
    const uid = dbm.createUser(db, { email: 'owner@4xbo.com' }).id;
    // What the password sign-in left: its code table, a password session and a code email in the queue.
    db.exec(`
      CREATE TABLE password_resets (email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      INSERT INTO password_resets VALUES ('owner@4xbo.com', 'h', 1, 0, 1);
      INSERT INTO sessions (id_hash, email, user_id, fingerprint, created_at, expires_at) VALUES ('old', 'owner@4xbo.com', ${uid}, 'f', 1, 9999999999999);
      INSERT INTO sessions (id_hash, email, fingerprint, created_at, expires_at, crm_user_id, crm_bind) VALUES ('portal', '', 'f', 1, 9999999999999, 'u-1', 'b');
      INSERT INTO notifications (user_id, kind, to_email, send_at, payload) VALUES (${uid}, 'password_code', 'owner@4xbo.com', 1, '{"code":"123456"}');
    `);
    db.close();
    for (let i = 0; i < 2; i++) { // opening it again changes nothing
      db = dbm.open(file);
      assert.equal(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'password_resets'`).get(), undefined);
      assert.deepEqual(db.prepare('SELECT id_hash FROM sessions').all().map(r => r.id_hash), ['portal']);
      assert.deepEqual({ ...db.prepare(`SELECT status, payload FROM notifications WHERE kind = 'password_code'`).get() }, { status: 'skipped', payload: null });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
      db.close();
    }
  } finally {
    try { db?.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
