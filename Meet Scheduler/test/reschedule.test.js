'use strict';
// The admin moves a booked meeting earlier or later.
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const google = require('../src/google');
const mailer = require('../src/mailer');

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
  return { s, date, slots, id };
}

test('moving a meeting later or earlier keeps it, moves the reminders and emails the client', async () => {
  const { s, date, slots, id } = await setup();
  try {
    // Its own buffer does not block the slot right next to it.
    const av = await s.call('GET', `/api/admin/bookings/${id}/availability?from=${date}&to=${date}&tz=${TZ}`);
    assert.equal(av.status, 200, JSON.stringify(av.body));
    assert.ok(av.body.days[date].includes(slots[5]), 'the next slot is offered when moving');

    const before = s.db.prepare(`SELECT id FROM notifications WHERE booking_id = ? AND kind = 'client_reminder'`).all(id).map(n => n.id);
    assert.ok(before.length);
    let r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[5] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.start, slots[5]);
    assert.equal(r.body.previousStart, slots[4]);
    assert.equal(Date.parse(r.body.end) - Date.parse(r.body.start), 30 * 60000, 'same length');

    const n = s.db.prepare('SELECT * FROM notifications WHERE booking_id = ? ORDER BY id').all(id);
    for (const old of n.filter(x => before.includes(x.id))) assert.equal(old.status, 'skipped');
    const moved = n.find(x => x.kind === 'client_rescheduled');
    assert.ok(moved, 'the client is told');
    const fresh = n.filter(x => x.kind === 'client_reminder' && x.status === 'pending');
    assert.deepEqual(fresh.map(x => x.send_at).sort(), [Date.parse(slots[5]) - 60 * 60000, Date.parse(slots[5])].sort());
    await mailer.processDue(s.db);
    const mail = mailer.render('client_rescheduled', mailer.loadBooking(s.db, id), { timezone: TZ, reminder_offsets: [60, 0] }, { from: Date.parse(slots[4]) });
    assert.match(mail.text, /new time/i);
    assert.match(mail.text, /Was:/);

    // Earlier, back to the first slot of the day.
    r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[0] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(s.db.prepare('SELECT start_utc FROM bookings WHERE id = ?').get(id).start_utc, Date.parse(slots[0]));

    const act = (await s.call('GET', '/api/admin/activity')).body;
    assert.ok(act.some(a => a.kind === 'rescheduled' && a.bookingId === id));
  } finally { await s.close(); }
});

test('the admin can move a meeting outside published hours, to any free half hour of any day', async () => {
  const { s, date, slots, id } = await setup();
  try {
    const at = hhmm => new Date(`${date}T${hhmm}:00+05:30`).toISOString();
    const other = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[8], ...client, email: 'other@example.com' });
    assert.equal(other.status, 201);
    const times = async () => (await s.call('GET', `/api/admin/bookings/${id}/availability?from=${date}&to=${date}&tz=${TZ}`)).body;

    let av = await times();
    const outside = av.outside[date];
    assert.ok(outside.includes(at('07:00')) && outside.includes(at('21:30')), 'early and late times are offered');
    assert.ok(outside.every(t => !av.days[date].includes(t)), 'open times are not repeated');
    assert.ok(outside.every(t => new Date(t).getUTCMinutes() % 30 === 0), 'every half hour');
    assert.ok([slots[7], slots[8], slots[9]].every(t => !outside.includes(t) && !av.days[date].includes(t)), 'never on another meeting or its gap');

    // A day with no published hours at all still has every free time.
    s.db.prepare('DELETE FROM weekly_hours WHERE user_id = ?').run(s.userId);
    av = await times();
    assert.deepEqual(av.days, {});
    assert.ok(av.outside[date].includes(at('11:00')));
    const r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: at('07:00') });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.start, at('07:00'));

    // Clients still see only published hours.
    const pub = (await s.call('GET', `/api/public/availability?type=${s.slug}&from=${date}&to=${date}&tz=${TZ}`)).body;
    assert.deepEqual([pub.days, pub.outside], [{}, undefined]);
  } finally { await s.close(); }
});

test('moving never lands on another meeting, in the past, or after a cancel; a Google failure keeps the old time', async () => {
  const { s, slots, id } = await setup();
  try {
    const other = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[8], ...client, email: 'other@example.com' });
    assert.equal(other.status, 201);
    for (const t of [slots[8], slots[7], slots[9]]) {
      const r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: t });
      assert.deepEqual([r.status, r.body.code], [409, 'slot_taken'], t);
    }
    let r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: new Date(Date.now() - 3600000).toISOString() });
    assert.equal(r.status, 422);
    r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[4] });
    assert.deepEqual([r.status, r.body.code], [422, 'same_time']);

    const orig = google.moveEvent;
    google.moveEvent = async () => { throw new Error('Google is down'); };
    try {
      r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[1] });
      assert.deepEqual([r.status, r.body.code], [502, 'calendar_failed']);
    } finally { google.moveEvent = orig; }
    const row = s.db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    assert.equal(row.start_utc, Date.parse(slots[4]), 'back at the old time');
    assert.equal(row.rescheduled_at, null);
    assert.equal(s.db.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE kind = 'client_rescheduled'`).get().n, 0);

    assert.equal((await s.call('POST', `/api/admin/bookings/${id}/cancel`)).status, 200);
    r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[1] });
    assert.deepEqual([r.status, r.body.code], [409, 'not_confirmed']);
  } finally { await s.close(); }
});

test('with Google connected the event itself is moved', async () => {
  const { s, slots, id } = await setup();
  const orig = { moveEvent: google.moveEvent };
  const moves = [];
  google.moveEvent = async (userId, eventId, a, b) => { moves.push([userId, eventId, a, b]); return { simulated: false }; };
  try {
    s.db.prepare(`UPDATE bookings SET calendar_event_id = 'ev-1' WHERE id = ?`).run(id);
    const r = await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[6] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(moves, [[s.userId, 'ev-1', Date.parse(slots[6]), Date.parse(slots[6]) + 30 * 60000]], 'on the calendar of the booking\'s dashboard');
  } finally { Object.assign(google, orig); await s.close(); }
});
