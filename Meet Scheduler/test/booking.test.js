'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const mailer = require('../src/mailer');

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
  assert.match(m.text, /6:30 am \(Europe\/London\)/);
  assert.match(m.text, /11:00 am \(Asia\/Kolkata\)/);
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
