'use strict';
// The client moves their own meeting from the reschedule link in their emails (/reschedule/<token>):
// only to a time the booking link would offer, only before the meeting starts, and the host hears of it.
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const mailer = require('../src/mailer');
const dbm = require('../src/db');
const T = require('../src/time');

const TZ = 'Asia/Kolkata';
const client = { name: 'Asha Rao', email: 'asha@example.com', notes: 'Discuss onboarding', timezone: 'Europe/London' };

async function setup() {
  const s = await start();
  const r = await s.call('GET', `/api/public/availability?type=${s.slug}&from=${plusDays(today(), 2)}&to=${plusDays(today(), 16)}&tz=${TZ}`);
  const date = Object.keys(r.body.days).sort()[0];
  const slots = r.body.days[date];
  const b = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[4], ...client });
  assert.equal(b.status, 201, JSON.stringify(b.body));
  const id = s.db.prepare('SELECT id FROM bookings ORDER BY id DESC LIMIT 1').get().id;
  return { s, date, slots, id, token: b.body.cancelUrl.split('/').pop(), view: b.body };
}

test('the client moves the meeting to another open time; client and host are emailed', async () => {
  const { s, date, slots, id, token, view } = await setup();
  try {
    assert.equal(view.rescheduleUrl, `http://test.local/reschedule/${token}`);
    assert.equal((await s.call('GET', `/reschedule/${token}`)).status, 200);

    const av = await s.call('GET', `/api/public/bookings/${token}/availability?from=${date}&to=${date}&tz=${TZ}`);
    assert.equal(av.status, 200, JSON.stringify(av.body));
    assert.ok(av.body.days[date].includes(slots[5]), 'the slot right after its own time is offered');
    assert.ok(av.body.days[date].includes(slots[4]), 'its own time does not block itself');
    assert.equal(av.body.outside, undefined, 'clients never get the admin\'s outside-hours times');

    const before = s.db.prepare(`SELECT id FROM notifications WHERE booking_id = ? AND kind = 'client_reminder'`).all(id).map(n => n.id);
    const r = await s.call('POST', `/api/public/bookings/${token}/reschedule`, { start: slots[5] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.start, slots[5]);
    const row = s.db.prepare('SELECT start_utc, previous_start_utc, rescheduled_by FROM bookings WHERE id = ?').get(id);
    assert.deepEqual([row.start_utc, row.previous_start_utc, row.rescheduled_by], [Date.parse(slots[5]), Date.parse(slots[4]), 'client']);

    const n = s.db.prepare('SELECT * FROM notifications WHERE booking_id = ? ORDER BY id').all(id);
    for (const old of n.filter(x => before.includes(x.id))) assert.equal(old.status, 'skipped', 'reminders for the old time are dropped');
    const toClient = n.find(x => x.kind === 'client_rescheduled');
    assert.deepEqual(JSON.parse(toClient.payload), { from: Date.parse(slots[4]), by: 'client' });
    assert.ok(n.some(x => x.kind === 'host_rescheduled' && x.to_email === 'owner@test.local'), 'the host is told');

    const b = mailer.loadBooking(s.db, id), settings = dbm.getSettings(s.db, s.userId);
    const mail = mailer.render('client_rescheduled', b, settings, JSON.parse(toClient.payload));
    assert.match(mail.text, /is moved to the new time below\. The Meet link is the same\./);
    assert.match(mail.text, /Was: /);
    assert.match(mail.text, /Your notes:\n {2}Discuss onboarding/);
    const host = mailer.render('host_rescheduled', b, settings, { from: Date.parse(slots[4]) });
    assert.match(host.subject, /^Moved by client: Asha Rao, /);
    assert.match(host.text, /Notes:\n {2}Discuss onboarding/);
    await mailer.processDue(s.db);
    assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE booking_id = ? AND kind IN ('client_rescheduled','host_rescheduled') AND status = 'sent'`).get(id).n, 2);

    const act = (await s.call('GET', '/api/admin/activity')).body;
    assert.ok(act.some(a => a.kind === 'rescheduled' && a.bookingId === id && a.by === 'client'), 'activity says the client moved it');
  } finally { await s.close(); }
});

test('the client cannot move it outside published hours or onto another booking', async () => {
  const { s, date, slots, token } = await setup();
  try {
    // 03:00 in the host's zone: free, but outside published hours (an admin could; a client cannot).
    const night = new Date(T.zonedToUtc(date, 180, dbm.getSettings(s.db, s.userId).timezone)).toISOString();
    let r = await s.call('POST', `/api/public/bookings/${token}/reschedule`, { start: night });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'slot_taken');
    // Another client's meeting.
    const other = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[0], ...client, email: 'other@example.com' });
    assert.equal(other.status, 201);
    r = await s.call('POST', `/api/public/bookings/${token}/reschedule`, { start: slots[0] });
    assert.equal(r.status, 409);
    // Nothing changed.
    assert.equal(s.db.prepare('SELECT rescheduled_by FROM bookings WHERE cancel_token = ?').get(token).rescheduled_by, null);
  } finally { await s.close(); }
});

test('the reschedule link stops working once the meeting starts or is cancelled, and needs the real token', async () => {
  const { s, date, slots, id, token } = await setup();
  try {
    assert.equal((await s.call('GET', `/api/public/bookings/not-a-token/availability?from=${date}&to=${date}&tz=${TZ}`)).status, 404);
    assert.equal((await s.call('POST', '/api/public/bookings/not-a-token/reschedule', { start: slots[5] })).status, 404);

    // Started five minutes ago.
    const now = Date.now();
    s.db.prepare('UPDATE bookings SET start_utc = ?, end_utc = ? WHERE id = ?').run(now - 5 * 60000, now + 25 * 60000, id);
    let r = await s.call('POST', `/api/public/bookings/${token}/reschedule`, { start: slots[5] });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'started');
    assert.equal((await s.call('GET', `/api/public/bookings/${token}/availability?from=${date}&to=${date}&tz=${TZ}`)).body.code, 'started');

    // Cancelled.
    s.db.prepare("UPDATE bookings SET start_utc = ?, end_utc = ?, status = 'cancelled' WHERE id = ?").run(Date.parse(slots[4]), Date.parse(slots[4]) + 30 * 60000, id);
    r = await s.call('POST', `/api/public/bookings/${token}/reschedule`, { start: slots[5] });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'not_confirmed');
  } finally { await s.close(); }
});
