'use strict';
// Regression tests for the races and edge cases found in the 2026-09-23 code review.
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const dbm = require('../src/db');
const google = require('../src/google');
const mailer = require('../src/mailer');
const slots = require('../src/slots');
const { createBooking, cancelBooking } = require('../src/bookings');

const client = { name: 'Asha Rao', email: 'asha@example.com', notes: 'Discuss onboarding', timezone: 'Europe/London' };

async function firstSlot(s) {
  const call = s.call;
  const r = await call('GET', `/api/public/availability?type=${s.slug}&from=${plusDays(today(), 1)}&to=${plusDays(today(), 14)}&tz=Asia/Kolkata`);
  const date = Object.keys(r.body.days).sort()[0];
  return r.body.days[date][0];
}

test('two cancels of the same booking send one cancellation', async () => {
  const s = await start();
  try {
    const b = await createBooking(s.db, { typeSlug: s.slug, start: await firstSlot(s), client, source: 'link' });
    const stale = mailer.loadBooking(s.db, b.id);
    const results = await Promise.allSettled([cancelBooking(s.db, stale, 'admin'), cancelBooking(s.db, stale, 'client')]);
    assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
    const n = s.db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE kind = 'client_cancelled'`).get().n;
    assert.equal(n, 1);
  } finally { await s.close(); }
});

test('a booking cancelled while Google creates its event drops the event and sends no confirmation', async () => {
  const s = await start();
  const orig = { create: google.createMeetEvent, cancel: google.cancelEvent };
  let release; const cancelled = [];
  google.createMeetEvent = () => new Promise(r => { release = () => r({ simulated: false, eventId: 'ev1', meetLink: 'https://meet.google.com/aaa-bbbb-ccc' }); });
  google.cancelEvent = async (userId, id) => { cancelled.push(id); return { simulated: false }; };
  try {
    const pending = createBooking(s.db, { typeSlug: s.slug, start: await firstSlot(s), client, source: 'link' });
    while (!release) await new Promise(r => setImmediate(r));
    const held = s.db.prepare('SELECT id FROM bookings').get();
    await cancelBooking(s.db, mailer.loadBooking(s.db, held.id), 'admin');
    release();
    await assert.rejects(pending, e => e.status === 409);
    assert.deepEqual(cancelled, [null, 'ev1']);
    const kinds = s.db.prepare('SELECT kind FROM notifications').all().map(r => r.kind);
    assert.ok(!kinds.includes('client_confirmation'), kinds.join());
  } finally {
    google.createMeetEvent = orig.create; google.cancelEvent = orig.cancel;
    await s.close();
  }
});

test('admin booking without a meeting type is a 404, not a server error', async () => {
  const s = await start();
  try {
    const r = await s.call('POST', '/api/admin/bookings', { start: await firstSlot(s), name: 'A', email: 'a@example.com' });
    assert.equal(r.status, 404);
  } finally { await s.close(); }
});

test('a malformed session cookie is a 401, and a session that fails its fingerprint check is refused', async () => {
  const s = await start();
  try {
    assert.equal((await s.signIn(null)('GET', '/api/admin/bookings', null, { cookie: 'ms_admin=%E0' })).status, 401);
    assert.equal((await s.call('GET', '/api/admin/bookings')).status, 200);
    s.db.prepare('UPDATE sessions SET fingerprint = ?').run('tampered');
    assert.equal((await s.call('GET', '/api/admin/bookings')).status, 401);
  } finally { await s.close(); }
});

test('send-link reports its own email even while a queue pass is running', async () => {
  const s = await start();
  try {
    const type = s.db.prepare(`SELECT id FROM meeting_types WHERE slug = ?`).get(s.slug);
    // Hold a worker pass open on a slow send, then ask the panel to send a link.
    const orig = google.sendEmail;
    google.sendEmail = async () => { await new Promise(r => setTimeout(r, 150)); return { simulated: true }; };
    try {
      mailer.enqueue(s.db, { kind: 'invite_link', to: 'earlier@example.com', payload: { title: 'Intro', duration: 30, url: 'http://test.local/book/intro-call' } });
      const busy = mailer.processDue(s.db);
      const r = await s.call('POST', `/api/admin/types/${type.id}/send-link`, { email: 'lead@example.com' });
      await busy;
      assert.equal(r.status, 200);
      assert.equal(r.body.status, 'sent', JSON.stringify(r.body));
    } finally { google.sendEmail = orig; }
  } finally { await s.close(); }
});

test('times skipped by a spring-forward change are never offered', () => {
  const db = dbm.open(':memory:');
  const uid = dbm.createUser(db, { email: 'host@example.com' }).id;
  const type = { user_id: uid, duration_min: 30, buffer_min: 0 };
  // US clocks jump from 02:00 to 03:00 on 2027-03-14. Window 01:00 to 04:00 New York time.
  db.prepare('INSERT INTO date_overrides (user_id, date, blocked, start_min, end_min) VALUES (?, ?, 0, ?, ?)').run(uid, '2027-03-14', 60, 240);
  const settings = { timezone: 'America/New_York', min_notice_min: 0, window_days: 3650, slot_interval_min: 30 };
  const out = slots.computeSlots({ db, type, settings, fromDate: '2027-03-14', toDate: '2027-03-14', viewerTz: 'America/New_York', now: Date.parse('2027-01-01T00:00:00Z') });
  // 01:00 and 01:30 EST, then 03:00 and 03:30 EDT. 02:00 and 02:30 do not exist that day.
  assert.deepEqual(out['2027-03-14'], ['2027-03-14T06:00:00.000Z', '2027-03-14T06:30:00.000Z', '2027-03-14T07:00:00.000Z', '2027-03-14T07:30:00.000Z']);

  // A window that opens at 02:00 on the change day must not leak 01:00 or 01:30 EST slots.
  db.prepare('DELETE FROM date_overrides').run();
  db.prepare('INSERT INTO date_overrides (user_id, date, blocked, start_min, end_min) VALUES (?, ?, 0, ?, ?)').run(uid, '2027-03-14', 120, 240);
  const gap = slots.computeSlots({ db, type, settings, fromDate: '2027-03-14', toDate: '2027-03-14', viewerTz: 'America/New_York', now: Date.parse('2027-01-01T00:00:00Z') });
  assert.deepEqual(gap['2027-03-14'], ['2027-03-14T07:00:00.000Z', '2027-03-14T07:30:00.000Z']);
});

test('the plain-text email part has no HTML entities', () => {
  const b = { title: 'Intro', client_name: "Sean O'Brien & Co", client_email: 'a@x.com', client_timezone: 'Asia/Kolkata', start_utc: Date.parse('2026-10-01T05:30:00Z'), end_utc: Date.parse('2026-10-01T06:00:00Z'), meet_link: null, cancel_token: 't', slug: 'intro-call' };
  const m = mailer.render('client_confirmation', b, { timezone: 'Asia/Kolkata', reminder_offsets: [60, 0] });
  assert.match(m.text, /Hi Sean O'Brien & Co,/);
  assert.doesNotMatch(m.text, /&(amp|#39);/);
  assert.match(m.html, /O&#39;Brien &amp; Co/);
});

test('admin changes from another site are refused; the admin page itself is let through', async () => {
  const s = await start();
  try {
    const crossType = await s.call('POST', '/api/admin/types', { title: 'X', durationMin: 30, bufferMin: 0 }, { 'Sec-Fetch-Site': 'cross-site' });
    assert.equal(crossType.status, 403);
    const b = await createBooking(s.db, { typeSlug: s.slug, start: await firstSlot(s), client, source: 'link' });
    const cancel = headers => s.call('POST', `/api/admin/bookings/${b.id}/cancel`, null, headers);
    // A sibling subdomain is "same-site", which SameSite=Lax lets the cookie through for.
    assert.equal((await cancel({ 'Sec-Fetch-Site': 'same-site' })).status, 403);
    assert.equal((await cancel({ Origin: 'https://evil.example' })).status, 403);
    assert.equal(mailer.loadBooking(s.db, b.id).status, 'confirmed');
    // Reads are not affected.
    assert.equal((await s.call('GET', '/api/admin/bookings', null, { 'Sec-Fetch-Site': 'cross-site' })).status, 200);
    assert.equal((await cancel({ 'Sec-Fetch-Site': 'same-origin', Origin: s.base })).status, 200);
    assert.equal(mailer.loadBooking(s.db, b.id).status, 'cancelled');
  } finally { await s.close(); }
});

test('rate limits count one IPv6 /64 as one client and IPv4-mapped addresses as IPv4', () => {
  const { clientKey } = require('../src/auth');
  assert.equal(clientKey('2001:db8:1:2:aaaa::1'), clientKey('2001:db8:1:2:bbbb:cccc:dddd:9'));
  assert.equal(clientKey('2001:db8:1:2::'), clientKey('2001:0db8:0001:0002:ffff:ffff:ffff:ffff'));
  assert.notEqual(clientKey('2001:db8:1:2::1'), clientKey('2001:db8:1:3::1'));
  assert.notEqual(clientKey('2001:db8::1'), clientKey('2001:db9::1'));
  assert.equal(clientKey('::ffff:10.0.0.1'), '10.0.0.1');
  assert.notEqual(clientKey('10.0.0.1'), clientKey('10.0.0.2'));
});
