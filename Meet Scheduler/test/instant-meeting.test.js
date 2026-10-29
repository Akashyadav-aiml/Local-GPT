'use strict';
// POST /api/admin/instant-meeting: a Google Meet that starts now, for the host to join and share.
// Never a fake link (invariant 3), never a booking (no emails), and no event left behind when Google
// gives no link. It is kept in instant_meetings and listed with the bookings, one dashboard's only.
const test = require('node:test');
const assert = require('node:assert');
const { start } = require('./helpers');
const google = require('../src/google');
const dbm = require('../src/db');
const crm = require('../src/crm');

const LINK = 'https://meet.google.com/abc-defg-hij';

// Pretends the owner's dashboard has Google connected and records what reaches Google.
function liveGoogle(s, { meetLink = LINK, fetched = null } = {}) {
  const orig = { connected: google.connected, create: google.createMeetEvent, fetch: google.fetchMeetLink, cancel: google.cancelEvent };
  const seen = { created: [], cancelled: [] };
  google.connected = uid => uid === s.userId;
  google.createMeetEvent = async (uid, ev) => { seen.created.push({ uid, ...ev }); return { simulated: false, eventId: 'ev-instant', meetLink }; };
  google.fetchMeetLink = async () => fetched;
  google.cancelEvent = async (uid, id) => { seen.cancelled.push(id); return { simulated: false }; };
  seen.restore = () => { google.connected = orig.connected; google.createMeetEvent = orig.create; google.fetchMeetLink = orig.fetch; google.cancelEvent = orig.cancel; };
  return seen;
}

test('simulation mode refuses an instant meeting instead of inventing a link', async () => {
  const s = await start();
  try {
    const r = await s.call('POST', '/api/admin/instant-meeting');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'simulation');
    assert.equal(r.body.meetLink, undefined);
  } finally { await s.close(); }
});

test('an instant meeting starts now on the host calendar with no client, and sends nothing', async () => {
  const s = await start();
  const g = liveGoogle(s);
  try {
    const before = Date.now();
    const r = await s.call('POST', '/api/admin/instant-meeting');
    assert.equal(r.status, 201);
    assert.equal(r.body.meetLink, LINK);
    assert.equal(g.created.length, 1);
    const ev = g.created[0];
    assert.equal(ev.uid, s.userId);
    assert.equal(ev.attendeeEmail, undefined);
    assert.ok(ev.startUtc >= before && ev.startUtc <= Date.now());
    assert.equal(ev.endUtc - ev.startUtc, 60 * 60000);
    assert.equal(Date.parse(r.body.start), ev.startUtc);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n, 0);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, 0);
  } finally { g.restore(); await s.close(); }
});

test('an instant meeting is listed as upcoming until it ends, and a search never finds it', async () => {
  const s = await start();
  const g = liveGoogle(s);
  try {
    const made = (await s.call('POST', '/api/admin/instant-meeting')).body;
    const up = (await s.call('GET', '/api/admin/instant-meetings?view=upcoming')).body;
    assert.equal(up.length, 1);
    assert.deepEqual({ id: up[0].id, kind: up[0].kind, link: up[0].meetLink, start: up[0].start, end: up[0].end, status: up[0].status },
      { id: made.id, kind: 'instant', link: LINK, start: made.start, end: made.end, status: 'confirmed' });
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=past')).body.length, 0);
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=upcoming&q=instant')).body.length, 0);
    // Once its hour is over it moves to Past.
    s.db.prepare('UPDATE instant_meetings SET start_utc = start_utc - 7200000, end_utc = end_utc - 7200000').run();
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=upcoming')).body.length, 0);
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=past')).body[0].id, made.id);
  } finally { g.restore(); await s.close(); }
});

test('cancelling an instant meeting deletes its Calendar event once and keeps it under Cancelled', async () => {
  const s = await start();
  const g = liveGoogle(s);
  try {
    const { id } = (await s.call('POST', '/api/admin/instant-meeting')).body;
    const r = await s.call('POST', `/api/admin/instant-meetings/${id}/cancel`);
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'cancelled');
    assert.deepEqual(g.cancelled, ['ev-instant']);
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=upcoming')).body.length, 0);
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=cancelled')).body[0].id, id);
    const again = await s.call('POST', `/api/admin/instant-meetings/${id}/cancel`);
    assert.equal(again.status, 409);
    assert.deepEqual(g.cancelled, ['ev-instant']);
  } finally { g.restore(); await s.close(); }
});

test("another dashboard never sees or cancels a user's instant meeting", async () => {
  const s = await start();
  const g = liveGoogle(s);
  try {
    const { id } = (await s.call('POST', '/api/admin/instant-meeting')).body;
    const bob = dbm.createUser(s.db, { email: 'bob@example.com' });
    crm.link('u-bob', bob.id);
    const asBob = s.signIn('u-bob');
    assert.equal((await asBob('GET', '/api/admin/instant-meetings?view=all')).body.length, 0);
    const r = await asBob('POST', `/api/admin/instant-meetings/${id}/cancel`);
    assert.equal(r.status, 404);
    assert.deepEqual(g.cancelled, []);
    assert.equal((await s.call('GET', '/api/admin/instant-meetings?view=upcoming')).body.length, 1);
  } finally { g.restore(); await s.close(); }
});

test('a Meet link that arrives on the second look is still returned', async () => {
  const s = await start();
  const g = liveGoogle(s, { meetLink: null, fetched: LINK });
  try {
    const r = await s.call('POST', '/api/admin/instant-meeting');
    assert.equal(r.status, 201);
    assert.equal(r.body.meetLink, LINK);
    assert.deepEqual(g.cancelled, []);
  } finally { g.restore(); await s.close(); }
});

test('an event Google gives no Meet link for is deleted, and the host is told to try again', async () => {
  const s = await start();
  const g = liveGoogle(s, { meetLink: null, fetched: null });
  try {
    const r = await s.call('POST', '/api/admin/instant-meeting');
    assert.equal(r.status, 502);
    assert.equal(r.body.code, 'meet_pending');
    assert.deepEqual(g.cancelled, ['ev-instant']);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM instant_meetings').get().n, 0);
  } finally { g.restore(); await s.close(); }
});

test('signed out of the portal, no instant meeting is made', async () => {
  const s = await start();
  const g = liveGoogle(s);
  try {
    const r = await s.signIn(null)('POST', '/api/admin/instant-meeting');
    assert.equal(r.status, 401);
    assert.equal(g.created.length, 0);
  } finally { g.restore(); await s.close(); }
});
