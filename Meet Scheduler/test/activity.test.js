'use strict';
// The admin panel's record of who booked what: all/search views, the activity feed and the CSV export.
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');

async function slots(s) {
  const r = await s.call('GET', `/api/public/availability?type=${s.slug}&from=${plusDays(today(), 1)}&to=${plusDays(today(), 14)}&tz=Asia/Kolkata`);
  return Object.values(r.body.days).flat();
}

// Two link bookings (one later cancelled by the client), one admin booking and one emailed link.
async function fixture(s) {
  const open = await slots(s);
  const a = await s.call('POST', '/api/public/bookings', { type: s.slug, start: open[0], name: 'Asha Rao', email: 'asha@gmail.com', notes: 'Pricing for 20 seats', timezone: 'Europe/London' });
  const b = await s.call('POST', '/api/public/bookings', { type: s.slug, start: open[4], name: '=HYPERLINK("x")', email: 'eve@example.com', notes: 'Demo', timezone: 'Asia/Kolkata' });
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  await s.call('POST', `/api/public/bookings/${a.body.cancelUrl.split('/').pop()}/cancel`);
  const type = s.db.prepare('SELECT id FROM meeting_types WHERE slug = ?').get(s.slug);
  const c = await s.call('POST', '/api/admin/bookings', { typeId: type.id, start: open[8], name: 'Ravi Kumar', email: 'ravi@example.com', timezone: 'Asia/Kolkata' });
  assert.equal(c.status, 201, JSON.stringify(c.body));
  await s.call('POST', `/api/admin/types/${type.id}/send-link`, { email: 'lead@example.com', name: 'Lead' });
}

test('activity, all bookings and the CSV need an admin session', async () => {
  const s = await start();
  try {
    for (const url of ['/api/admin/activity', '/api/admin/bookings?view=all', '/api/admin/bookings.csv'])
      assert.equal((await s.signIn(null)('GET', url)).status, 401, url);
  } finally { await s.close(); }
});

test('the activity feed lists bookings, cancellations and emailed links, newest first', async () => {
  const s = await start();
  try {
    await fixture(s);
    const r = await s.call('GET', '/api/admin/activity');
    assert.equal(r.status, 200);
    const seen = r.body.map(e => `${e.kind}:${e.by}:${e.email}`);
    for (const want of ['booked:link:asha@gmail.com', 'booked:link:eve@example.com', 'cancelled:client:asha@gmail.com', 'booked:admin:ravi@example.com', 'link_sent:admin:lead@example.com'])
      assert.ok(seen.includes(want), `${want} missing from ${seen.join(', ')}`);
    const times = r.body.map(e => Date.parse(e.at));
    assert.deepEqual(times, [...times].sort((x, y) => y - x));
    const asha = r.body.find(e => e.kind === 'booked' && e.email === 'asha@gmail.com');
    assert.equal(asha.reason, 'Pricing for 20 seats');
    assert.ok(asha.start && asha.end && asha.title);
  } finally { await s.close(); }
});

test('"all" shows every booking with when it was booked and cancelled; search narrows it', async () => {
  const s = await start();
  try {
    await fixture(s);
    const all = (await s.call('GET', '/api/admin/bookings?view=all')).body;
    assert.equal(all.length, 3);
    const asha = all.find(b => b.clientEmail === 'asha@gmail.com');
    assert.equal(asha.status, 'cancelled');
    assert.ok(asha.createdAt && asha.cancelledAt);
    const hits = (await s.call('GET', '/api/admin/bookings?view=all&q=PRICING')).body;
    assert.deepEqual(hits.map(b => b.clientEmail), ['asha@gmail.com']);
    // LIKE wildcards are matched literally.
    assert.equal((await s.call('GET', '/api/admin/bookings?view=all&q=%25')).body.length, 0);
  } finally { await s.close(); }
});

test('the CSV has every booking and neutralises spreadsheet formulas', async () => {
  const s = await start();
  try {
    await fixture(s);
    const res = await s.call.get('/api/admin/bookings.csv');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/csv/);
    const text = await res.text();
    const lines = text.replace(/^﻿/, '').trim().split('\r\n');
    assert.match(lines[0], /^"Meeting date","Start","End","Meeting type","Client name","Client email"/);
    assert.equal(lines.length, 4);
    assert.ok(text.includes('"\'=HYPERLINK(""x"")"'), 'formula not neutralised');
    assert.ok(text.includes('"Pricing for 20 seats"'));
  } finally { await s.close(); }
});
