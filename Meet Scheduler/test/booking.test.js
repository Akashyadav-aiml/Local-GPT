'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays, portal } = require('./helpers');
const mailer = require('../src/mailer');
const google = require('../src/google');
const dbm = require('../src/db');
const crm = require('../src/crm');

const TZ = 'Asia/Kolkata';
const client = { name: 'Asha Rao', email: 'asha@example.com', notes: 'Discuss onboarding', timezone: 'Europe/London' };

async function firstSlots(s, type = s.slug) {
  const call = s.call;
  const r = await call('GET', `/api/public/availability?type=${type}&from=${plusDays(today(), 1)}&to=${plusDays(today(), 14)}&tz=${TZ}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const date = Object.keys(r.body.days).sort()[0];
  return { date, slots: r.body.days[date], all: r.body.days };
}

test('availability follows weekly hours (Mon to Fri, 10:00 to 18:00 host time)', async () => {
  const s = await start();
  try {
    const { all } = await firstSlots(s);
    for (const [date, list] of Object.entries(all)) {
      const wd = new Date(date + 'T00:00:00Z').getUTCDay();
      assert.ok(wd >= 1 && wd <= 5, `weekend date ${date} offered`);
      assert.equal(list[0], new Date(Date.parse(`${date}T10:00:00+05:30`)).toISOString());
      assert.equal(list.at(-1), new Date(Date.parse(`${date}T17:30:00+05:30`)).toISOString());
    }
  } finally { await s.close(); }
});

test('a booked slot disappears and cannot be booked twice', async () => {
  const s = await start();
  try {
    const { date, slots } = await firstSlots(s);
    const r1 = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[2], ...client });
    assert.equal(r1.status, 201, JSON.stringify(r1.body));
    assert.equal(r1.body.meetLink, null, 'simulation mode must not invent a Meet link');

    const r2 = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[2], ...client, email: 'other@example.com' });
    assert.equal(r2.status, 409);

    const after = await firstSlots(s);
    const list = after.all[date];
    assert.ok(!list.includes(slots[2]), 'booked slot still offered');
    // 30 min meeting with 10 min buffer blocks the slot before and after it too.
    assert.ok(!list.includes(slots[1]) && !list.includes(slots[3]), 'buffer not applied');
    assert.ok(list.includes(slots[0]) && list.includes(slots[4]));
  } finally { await s.close(); }
});

test('meetings of different types never overlap each other', async () => {
  const s = await start();
  try {
    const t = await s.call('POST', '/api/admin/types', { title: 'Product demo', durationMin: 60, bufferMin: 0 });
    assert.equal(t.status, 201, JSON.stringify(t.body));
    const { date, slots } = await firstSlots(s);
    // Book the 30-minute intro at 11:00.
    const at11 = new Date(Date.parse(`${date}T11:00:00+05:30`)).toISOString();
    assert.ok(slots.includes(at11));
    assert.equal((await s.call('POST', '/api/public/bookings', { type: s.slug, start: at11, ...client })).status, 201);
    // A 60-minute demo at 10:30 would run into it.
    const demo = await s.call('GET', `/api/public/availability?type=${t.body.slug}&from=${date}&to=${date}&tz=${TZ}`);
    const at1030 = new Date(Date.parse(`${date}T10:30:00+05:30`)).toISOString();
    assert.ok(!demo.body.days[date].includes(at1030));
    const r = await s.call('POST', '/api/public/bookings', { type: t.body.slug, start: at1030, ...client, email: 'b@example.com' });
    assert.equal(r.status, 409);
    // Admin cannot force an overlapping meeting either.
    const forced = await s.call('POST', '/api/admin/bookings', { typeId: t.body.id, start: at1030, ...client, email: 'c@example.com' });
    assert.equal(forced.status, 409);
  } finally { await s.close(); }
});

test('simultaneous requests for one slot: exactly one wins', async () => {
  const s = await start();
  try {
    const { slots } = await firstSlots(s);
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
      s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[5], ...client, email: `p${i}@example.com` })));
    assert.equal(results.filter(r => r.status === 201).length, 1);
    assert.equal(results.filter(r => r.status === 409).length, 7);
  } finally { await s.close(); }
});

test('booking queues confirmation, host alert and day-of reminders; cancel skips reminders', async () => {
  const s = await start();
  try {
    await s.call('PUT', '/api/admin/settings', { notify_email: 'host@company.com', reminder_offsets: [60, 0] });
    const { slots } = await firstSlots(s);
    const b = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[0], ...client });
    await new Promise(r => setTimeout(r, 50));
    const rows = s.db.prepare('SELECT kind, to_email, status, send_at, payload FROM notifications ORDER BY id').all();
    const kinds = rows.map(r => r.kind);
    assert.deepEqual(kinds, ['client_confirmation', 'host_new_booking', 'client_reminder', 'client_reminder']);
    assert.equal(rows[0].status, 'sent');
    assert.equal(rows[1].to_email, 'host@company.com');
    const startMs = Date.parse(slots[0]);
    assert.equal(rows[2].send_at, startMs - 60 * 60000);
    assert.equal(rows[3].send_at, startMs);

    // Reminder fires when due.
    await mailer.processDue(s.db, startMs - 60 * 60000 + 1000);
    assert.equal(s.db.prepare("SELECT status FROM notifications WHERE kind='client_reminder' ORDER BY send_at LIMIT 1").get().status, 'sent');

    // Client cancels via the token link: remaining reminder is skipped, emails go out.
    const token = b.body.cancelUrl.split('/').pop();
    const c = await s.call('POST', `/api/public/bookings/${token}/cancel`);
    assert.equal(c.status, 200);
    assert.equal(c.body.status, 'cancelled');
    const after = s.db.prepare('SELECT kind, status FROM notifications ORDER BY id').all();
    assert.equal(after[3].status, 'skipped');
    assert.ok(after.some(n => n.kind === 'client_cancelled'));
    assert.ok(after.some(n => n.kind === 'host_cancelled'));
    // The slot is free again.
    const again = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[0], ...client, email: 'new@example.com' });
    assert.equal(again.status, 201);
  } finally { await s.close(); }
});

test('reminder emails render the client time zone and host time', () => {
  const b = { title: 'Introductory call', client_name: 'Asha', client_email: 'a@x.com', client_timezone: 'Europe/London', start_utc: Date.parse('2026-10-01T05:30:00Z'), end_utc: Date.parse('2026-10-01T06:00:00Z'), meet_link: 'https://meet.google.com/abc-defg-hij', cancel_token: 't', slug: 'intro-call' };
  const m = mailer.render('client_reminder', b, { timezone: 'Asia/Kolkata', reminder_offsets: [60, 0] }, { offset: 60 });
  assert.match(m.subject, /Reminder: Introductory call 1 hour from now/);
  assert.match(m.text, /When: Thursday, 1 October 2026, 6:30 – 7:00 am BST \(Europe\/London\)/);
  assert.match(m.text, /Host's time: Thursday, 1 October 2026, 11:00 – 11:30 am IST \(Asia\/Kolkata\)/);
  assert.match(m.text, /meet\.google\.com\/abc-defg-hij/);
  assert.doesNotMatch(m.html, /<script/);
});

test('blocked dates and date-specific hours override the weekly schedule', async () => {
  const s = await start();
  try {
    await s.call('POST', '/api/admin/login', { email: 'admin@test.local', password: 'test-password' });
    const { date } = await firstSlots(s);
    assert.equal((await s.call('PUT', `/api/admin/overrides/${date}`, { blocked: true })).status, 200);
    let r = await s.call('GET', `/api/public/availability?type=${s.slug}&from=${date}&to=${date}&tz=${TZ}`);
    assert.equal(r.body.days[date], undefined);

    // Open a Sunday with custom hours.
    let sunday = plusDays(today(), 3); while (new Date(sunday + 'T00:00:00Z').getUTCDay() !== 0) sunday = plusDays(sunday, 1);
    await s.call('PUT', `/api/admin/overrides/${sunday}`, { ranges: [{ start: '14:00', end: '15:00' }] });
    r = await s.call('GET', `/api/public/availability?type=${s.slug}&from=${sunday}&to=${sunday}&tz=${TZ}`);
    assert.equal(r.body.days[sunday].length, 2);
  } finally { await s.close(); }
});

test('meetings per day close a weekday once it holds that many bookings', async () => {
  const s = await start();
  try {
    const { date, slots, all } = await firstSlots(s);
    const wd = new Date(date + 'T00:00:00Z').getUTCDay();
    const hours = [1, 2, 3, 4, 5].map(weekday => ({ weekday, start: '10:00', end: '18:00' }));
    for (const limits of [{ 7: 1 }, { [wd]: 0 }, { [wd]: 1.5 }, [2]])
      assert.equal((await s.call('PUT', '/api/admin/weekly-hours', { hours, limits })).status, 422, JSON.stringify(limits));
    const saved = await s.call('PUT', '/api/admin/weekly-hours', { hours, limits: { [wd]: 2, 6: null } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.deepEqual(saved.body.limits, { [wd]: 2 });
    assert.deepEqual((await s.call('GET', '/api/admin/overview')).body.settings.daily_limits, { [wd]: 2 });

    const day = async d => (await s.call('GET', `/api/public/availability?type=${s.slug}&from=${d}&to=${d}&tz=${TZ}`)).body.days[d];
    assert.equal((await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[0], ...client })).status, 201);
    assert.ok((await day(date)).length, 'one left: the day stays open');
    assert.equal((await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[4], ...client, email: 'b@example.com' })).status, 201);
    assert.equal(await day(date), undefined, 'full: no times that day');
    const third = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[8], ...client, email: 'c@example.com' });
    assert.equal(third.status, 409);
    assert.equal(third.body.code, 'slot_taken');
    // Another date with no limit, or a weekday without one, keeps all its times.
    const other = Object.keys(all).sort().find(d => d !== date && new Date(d + 'T00:00:00Z').getUTCDay() !== wd);
    assert.equal((await day(other)).length, all[other].length);

    // A client moving one of the two within the full day is not blocked by itself.
    const token = s.db.prepare('SELECT cancel_token FROM bookings ORDER BY id LIMIT 1').get().cancel_token;
    const moved = await s.call('POST', `/api/public/bookings/${token}/reschedule`, { start: slots[10] });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));

    // Clearing the limit opens the day again; a save without `limits` keeps what is saved.
    await s.call('PUT', '/api/admin/weekly-hours', { hours, limits: { [wd]: 2 } });
    assert.equal((await s.call('PUT', '/api/admin/weekly-hours', { hours })).body.limits[wd], 2);
    await s.call('PUT', '/api/admin/weekly-hours', { hours, limits: { [wd]: null } });
    assert.ok((await day(date)).length);
  } finally { await s.close(); }
});

test('admin API rejects requests without a session and validates input', async () => {
  const s = await start();
  try {
    assert.equal((await s.signIn(null)('GET', '/api/admin/bookings')).status, 401);
    // The password sign-in is gone: its old routes are the API's 404.
    for (const [method, url] of [['POST', '/api/admin/login'], ['POST', '/api/admin/logout'], ['POST', '/api/admin/password/forgot'], ['POST', '/api/admin/password/reset'], ['PUT', '/api/admin/account/password']])
      assert.equal((await s.call(method, url, { email: 'owner@test.local', password: 'some-password-1' })).status, 404, `${method} ${url}`);
    assert.equal((await s.call('GET', '/api/admin/bookings')).status, 200);
    const bad = await s.call('PUT', '/api/admin/weekly-hours', { hours: [{ weekday: 1, start: '10:00', end: '12:00' }, { weekday: 1, start: '11:00', end: '13:00' }] });
    assert.equal(bad.status, 422);
    const badBooking = await s.call('POST', '/api/public/bookings', { type: s.slug, start: new Date().toISOString(), name: '', email: 'x' });
    assert.equal(badBooking.status, 422);
    assert.ok(badBooking.body.fields.name && badBooking.body.fields.email);
  } finally { await s.close(); }
});

test('co-hosts from the panel are Google guests next to the client, and get no email from the app', async () => {
  const s = await start();
  const events = [];
  const orig = google.createMeetEvent;
  google.createMeetEvent = async (userId, ev) => { events.push(ev); return { simulated: true, eventId: null, meetLink: null }; };
  try {
    const { slots, all } = await firstSlots(s);
    const typeId = s.db.prepare('SELECT id FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(s.userId).id;
    const b = await s.call('POST', '/api/admin/bookings', { typeId, start: slots[0], ...client, cohosts: [' Ravi@Example.com ', 'ravi@example.com', '', 'meera@4xbo.com'] });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.deepEqual(b.body.cohosts, ['ravi@example.com', 'meera@4xbo.com'], 'trimmed, lower case, once each');
    assert.deepEqual(events[0].attendees, [{ email: 'asha@example.com', displayName: 'Asha Rao' }, { email: 'ravi@example.com' }, { email: 'meera@4xbo.com' }]);
    const list = (await s.call('GET', '/api/admin/bookings?q=meera')).body;
    assert.deepEqual(list.map(x => x.cohosts), [['ravi@example.com', 'meera@4xbo.com']], 'listed, and found by a co-host email');
    const to = s.db.prepare('SELECT DISTINCT to_email FROM notifications').all().map(n => n.to_email);
    assert.ok(!to.includes('ravi@example.com') && !to.includes('meera@4xbo.com'), `app emails went to ${to}`);
    assert.match((await s.call('GET', '/api/admin/bookings.csv')).text, /"Co-hosts","Format","Address","Map","Your role"\r\n.*"ravi@example\.com, meera@4xbo\.com","Google Meet","","","Host"\r\n/s);

    // Without a client email only the co-hosts are guests.
    const walkIn = await s.call('POST', '/api/admin/bookings', { typeId, start: slots[2], name: 'Walk-in', email: '', cohosts: ['ravi@example.com'] });
    assert.equal(walkIn.status, 201, JSON.stringify(walkIn.body));
    assert.deepEqual(events[1].attendees, [{ email: 'ravi@example.com' }]);
    // The next meeting's suggestions: each co-host once, most recently used first, and only this dashboard's.
    assert.deepEqual((await s.call('GET', '/api/admin/cohosts')).body, ['ravi@example.com', 'meera@4xbo.com']);
    const other = dbm.createUser(s.db, { email: 'other@example.com', hostName: 'Other' });
    crm.link('u-other', other.id);
    assert.deepEqual((await s.signIn('u-other')('GET', '/api/admin/cohosts')).body, []);

    // Refused, with the reason on the Co-hosts field: a bad address, the client's own, too many, not a list.
    for (const cohosts of [['not-an-email'], ['ASHA@example.com'], Array.from({ length: 11 }, (_, i) => `p${i}@example.com`), 'a@example.com']) {
      const r = await s.call('POST', '/api/admin/bookings', { typeId, start: slots[4], ...client, cohosts });
      assert.equal(r.status, 422, JSON.stringify(cohosts));
      assert.ok(r.body.fields.cohosts, JSON.stringify(r.body));
    }

    // A booking link never adds guests, whatever the request carries.
    const day = Object.keys(all).sort()[1];
    const link = await s.call('POST', '/api/public/bookings', { type: s.slug, start: all[day][0], ...client, cohosts: ['ravi@example.com'] });
    assert.equal(link.status, 201, JSON.stringify(link.body));
    assert.deepEqual(events.at(-1).attendees, [{ email: 'asha@example.com', displayName: 'Asha Rao' }]);
    assert.equal(s.db.prepare('SELECT cohosts FROM bookings ORDER BY id DESC LIMIT 1').get().cohosts, '[]');
  } finally { google.createMeetEvent = orig; await s.close(); }
});

test('a recent co-host can be removed from the suggestions, until it is invited again', async () => {
  const s = await start();
  try {
    const { slots } = await firstSlots(s);
    const typeId = s.db.prepare('SELECT id FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(s.userId).id;
    const book = (start, cohosts) => s.call('POST', '/api/admin/bookings', { typeId, start, name: 'Walk-in', email: '', cohosts });
    assert.equal((await book(slots[0], ['ravi@example.com', 'meera@4xbo.com'])).status, 201);

    // Another dashboard removing it changes nothing here.
    const other = dbm.createUser(s.db, { email: 'other@example.com', hostName: 'Other' });
    crm.link('u-other', other.id);
    assert.deepEqual((await s.signIn('u-other')('DELETE', '/api/admin/cohosts/ravi%40example.com')).body, []);
    assert.deepEqual((await s.call('GET', '/api/admin/cohosts')).body, ['meera@4xbo.com', 'ravi@example.com']);

    // Removed (any case): out of the list, and the meeting keeps its co-hosts.
    const left = await s.call('DELETE', '/api/admin/cohosts/Ravi%40Example.com');
    assert.deepEqual([left.status, left.body], [200, ['meera@4xbo.com']]);
    assert.deepEqual((await s.call('GET', '/api/admin/cohosts')).body, ['meera@4xbo.com']);
    assert.deepEqual((await s.call('GET', '/api/admin/bookings')).body[0].cohosts, ['ravi@example.com', 'meera@4xbo.com']);

    // Invited to a new meeting, it is suggested again, first.
    assert.equal((await book(slots[2], ['ravi@example.com'])).status, 201);
    assert.deepEqual((await s.call('GET', '/api/admin/cohosts')).body, ['ravi@example.com', 'meera@4xbo.com']);
  } finally { await s.close(); }
});

test('a co-host added by hand is suggested at once, before any meeting invites it', async () => {
  const s = await start();
  try {
    const { slots } = await firstSlots(s);
    const typeId = s.db.prepare('SELECT id FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(s.userId).id;
    assert.equal((await s.call('POST', '/api/admin/bookings', { typeId, start: slots[0], name: 'Walk-in', email: '', cohosts: ['meera@4xbo.com'] })).status, 201);
    s.db.prepare('UPDATE bookings SET created_at = created_at - 1000').run(); // the meeting was a second ago

    // Saved (trimmed, lower case) and listed first; only on this dashboard.
    const added = await s.call('POST', '/api/admin/cohosts', { email: ' Ravi@Example.com ' });
    assert.deepEqual([added.status, added.body], [201, ['ravi@example.com', 'meera@4xbo.com']]);
    assert.deepEqual((await s.call('GET', '/api/admin/cohosts')).body, ['ravi@example.com', 'meera@4xbo.com']);
    const other = dbm.createUser(s.db, { email: 'other@example.com', hostName: 'Other' });
    crm.link('u-other', other.id);
    assert.deepEqual((await s.signIn('u-other')('GET', '/api/admin/cohosts')).body, []);

    // Not an email: refused on the Co-hosts field, nothing saved.
    for (const email of ['not-an-email', '', undefined]) {
      const r = await s.call('POST', '/api/admin/cohosts', { email });
      assert.equal(r.status, 422, String(email));
    }
    assert.ok((await s.call('POST', '/api/admin/cohosts', { email: 'x' })).body.fields.cohosts);

    // Removed: gone, saved or invited; adding by hand brings an invited one back.
    assert.deepEqual((await s.call('DELETE', '/api/admin/cohosts/ravi%40example.com')).body, ['meera@4xbo.com']);
    assert.deepEqual((await s.call('DELETE', '/api/admin/cohosts/meera%404xbo.com')).body, []);
    assert.deepEqual((await s.call('POST', '/api/admin/cohosts', { email: 'meera@4xbo.com' })).body, ['meera@4xbo.com']);
  } finally { await s.close(); }
});

test('Team suggestions for Co-hosts come from the portal\'s Employees, asked as the signed-in person', async () => {
  const s = await start();
  try {
    portal.employeeAsks.length = 0;
    // Typing a name finds the employee by name; the email comes back lower case.
    const akash = await s.call('GET', '/api/admin/people?q=aka');
    assert.deepEqual([akash.status, akash.body], [200, [{ name: 'Akash Yadav', email: 'akash@4xbo.com' }]]);
    // Asked with this person's own portal cookie, for a short list.
    assert.deepEqual(portal.employeeAsks.at(-1), { as: 'u-owner', q: 'aka', pageSize: '8' });

    // An empty field lists the team, minus the host's own address and anyone without a valid email.
    const all = await s.call('GET', '/api/admin/people');
    assert.deepEqual(all.body.map(p => p.email), ['akash@4xbo.com', 'meera@4xbo.com']);

    // The portal down: a clear 503, and the Co-hosts field still takes typed emails.
    portal.down = true;
    const down = await s.call('GET', '/api/admin/people?q=meera');
    portal.down = false;
    assert.equal(down.status, 503);
    assert.match(down.body.error, /Type the email instead/);
  } finally { portal.down = false; await s.close(); }
});

test('one booking link can be the default for Schedule a meeting, only while it is on, per dashboard', async () => {
  const s = await start();
  try {
    const defaults = async (call = s.call) => (await call('GET', '/api/admin/types')).body.filter(t => t.isDefault).map(t => t.title);
    const [starter] = (await s.call('GET', '/api/admin/types')).body;
    const second = (await s.call('POST', '/api/admin/types', { title: 'Demo', durationMin: 45, bufferMin: 0 })).body;
    assert.deepEqual(await defaults(), [], 'none until one is chosen');

    assert.equal((await s.call('PUT', `/api/admin/types/${second.id}/default`)).status, 200);
    assert.deepEqual(await defaults(), ['Demo']);
    // Another one replaces it: there is only ever one.
    assert.equal((await s.call('PUT', `/api/admin/types/${starter.id}/default`)).status, 200);
    assert.deepEqual(await defaults(), [starter.title]);

    // Turned off, it is no longer the default (and an off link cannot be made one).
    assert.equal((await s.call('PUT', `/api/admin/types/${starter.id}`, { ...starter, active: false })).status, 200);
    assert.deepEqual(await defaults(), []);
    assert.equal((await s.call('PUT', `/api/admin/types/${starter.id}/default`)).status, 409);

    // Another dashboard's link is a 404 and leaves its own default alone.
    const other = dbm.createUser(s.db, { email: 'other@example.com', hostName: 'Other' });
    crm.link('u-other', other.id);
    const otherCall = s.signIn('u-other');
    assert.equal((await otherCall('PUT', `/api/admin/types/${second.id}/default`)).status, 404);
    assert.deepEqual(await defaults(otherCall), []);
    assert.equal((await s.call('PUT', '/api/admin/types/999999/default')).status, 404);
  } finally { await s.close(); }
});
