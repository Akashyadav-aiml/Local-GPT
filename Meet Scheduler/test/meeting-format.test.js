'use strict';
// Where meetings happen (src/bookings.js resolveFormat): each booking link is Google Meet, In person (at
// its address) or Client chooses; the panel may pick either for one meeting. An in-person meeting gets a
// Calendar event at its address with no Meet link, is never "Meet link pending", and its emails say where.
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const google = require('../src/google');
const mailer = require('../src/mailer');

const OFFICE = '4XBO office, 12 Marine Drive, Mumbai';
const client = { name: 'Asha Rao', email: 'asha@example.com', notes: 'Pricing', timezone: 'Asia/Kolkata' };

async function slotsOf(s, slug) {
  const r = await s.call('GET', `/api/public/availability?type=${slug}&from=${plusDays(today(), 1)}&to=${plusDays(today(), 21)}&tz=Asia/Kolkata`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Object.values(r.body.days).flat();
}

// Every Google event the app asks for, with Google itself stubbed.
function recordEvents() {
  const events = [];
  const orig = google.createMeetEvent;
  google.createMeetEvent = async (userId, ev) => { events.push(ev); return { simulated: true, eventId: null, meetLink: null }; };
  return { events, restore: () => { google.createMeetEvent = orig; } };
}

test('a link is Google Meet, In person or Client chooses; in person needs an address', async () => {
  const s = await start();
  try {
    const [starter] = (await s.call('GET', '/api/admin/types')).body;
    assert.deepEqual([starter.format, starter.address], ['meet', ''], 'existing links stay Google Meet');
    const base = { title: 'Office visit', durationMin: 30, bufferMin: 0 };
    for (const [body, field] of [[{ ...base, format: 'in_person' }, 'address'], [{ ...base, format: 'choice', address: '  ' }, 'address'],
      [{ ...base, format: 'phone' }, 'format'], [{ ...base, format: 'in_person', address: 'x'.repeat(301) }, 'address']]) {
      const r = await s.call('POST', '/api/admin/types', body);
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.ok(r.body.fields[field], JSON.stringify(r.body));
    }
    const made = await s.call('POST', '/api/admin/types', { ...base, format: 'in_person', address: ` ${OFFICE} ` });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.format, made.body.address], ['in_person', OFFICE]);
    // Back to Google Meet keeps the address for later; the public page sees format and address.
    const back = await s.call('PUT', `/api/admin/types/${made.body.id}`, { ...made.body, format: 'meet' });
    assert.deepEqual([back.body.format, back.body.address], ['meet', OFFICE]);
    const pub = (await s.call('GET', `/api/public/types/${made.body.slug}`)).body;
    assert.deepEqual([pub.format, pub.address], ['meet', OFFICE]);
  } finally { await s.close(); }
});

test('clients book the link\'s format; on a Client chooses link they must pick one', async () => {
  const s = await start();
  const g = recordEvents();
  try {
    const inPerson = (await s.call('POST', '/api/admin/types', { title: 'Office visit', durationMin: 30, bufferMin: 0, format: 'in_person', address: OFFICE })).body;
    const choice = (await s.call('POST', '/api/admin/types', { title: 'First chat', durationMin: 30, bufferMin: 0, format: 'choice', address: OFFICE })).body;
    const meetSlots = await slotsOf(s, s.slug);

    // A Google Meet link ignores a format the request carries.
    const meet = await s.call('POST', '/api/public/bookings', { type: s.slug, start: meetSlots[0], ...client, format: 'in_person' });
    assert.equal(meet.status, 201, JSON.stringify(meet.body));
    assert.deepEqual([meet.body.format, meet.body.location], ['meet', '']);
    assert.deepEqual([g.events[0].meet, g.events[0].location], [true, '']);

    // An in-person link: always at its own address, whatever the client sends.
    const visit = await s.call('POST', '/api/public/bookings', { type: inPerson.slug, start: meetSlots[4], ...client, format: 'meet' });
    assert.equal(visit.status, 201, JSON.stringify(visit.body));
    assert.deepEqual([visit.body.format, visit.body.location, visit.body.meetLink], ['in_person', OFFICE, null]);
    assert.deepEqual([g.events[1].meet, g.events[1].location], [false, OFFICE], 'a Calendar event at the address, without Meet');

    // Client chooses: no pick is refused on the format field; a pick is kept.
    const none = await s.call('POST', '/api/public/bookings', { type: choice.slug, start: meetSlots[8], ...client });
    assert.equal(none.status, 422);
    assert.ok(none.body.fields.format);
    const picked = await s.call('POST', '/api/public/bookings', { type: choice.slug, start: meetSlots[8], ...client, format: 'in_person' });
    assert.deepEqual([picked.status, picked.body.format, picked.body.location], [201, 'in_person', OFFICE]);
    const pickedMeet = await s.call('POST', '/api/public/bookings', { type: choice.slug, start: meetSlots[12], ...client, email: 'b@example.com', format: 'meet' });
    assert.deepEqual([pickedMeet.status, pickedMeet.body.format], [201, 'meet']);
  } finally { g.restore(); await s.close(); }
});

test('the panel picks either format for one meeting, at the address typed for it', async () => {
  const s = await start();
  const g = recordEvents();
  try {
    const inPerson = (await s.call('POST', '/api/admin/types', { title: 'Office visit', durationMin: 30, bufferMin: 0, format: 'in_person', address: OFFICE })).body;
    const starter = (await s.call('GET', '/api/admin/types')).body.find(t => t.format === 'meet');
    const slots = await slotsOf(s, s.slug);
    // Default: the link's own format and address.
    const dflt = await s.call('POST', '/api/admin/bookings', { typeId: inPerson.id, start: slots[0], ...client });
    assert.deepEqual([dflt.status, dflt.body.format, dflt.body.location], [201, 'in_person', OFFICE]);
    // A Meet link's meeting held in person elsewhere, and an in-person link's meeting on Meet.
    const cafe = await s.call('POST', '/api/admin/bookings', { typeId: starter.id, start: slots[4], ...client, format: 'in_person', location: 'Blue Tokai, Bandra' });
    assert.deepEqual([cafe.body.format, cafe.body.location], ['in_person', 'Blue Tokai, Bandra']);
    assert.deepEqual([g.events.at(-1).meet, g.events.at(-1).location], [false, 'Blue Tokai, Bandra']);
    const online = await s.call('POST', '/api/admin/bookings', { typeId: inPerson.id, start: slots[8], ...client, format: 'meet' });
    assert.deepEqual([online.body.format, online.body.location], ['meet', '']);
    // In person needs an address; the reason is on that field.
    const blank = await s.call('POST', '/api/admin/bookings', { typeId: starter.id, start: slots[12], ...client, format: 'in_person', location: ' ' });
    assert.equal(blank.status, 422);
    assert.ok(blank.body.fields.location);
    const csv = (await s.call('GET', '/api/admin/bookings.csv')).text;
    assert.match(csv, /"In person","Blue Tokai, Bandra"\r\n/);
  } finally { g.restore(); await s.close(); }
});

test('an in-person meeting is never chased for a Meet link', async () => {
  const s = await start();
  const fetched = [];
  const orig = google.fetchMeetLink;
  google.fetchMeetLink = async (userId, eventId) => { fetched.push(eventId); return 'https://meet.google.com/new-link'; };
  try {
    const inPerson = (await s.call('POST', '/api/admin/types', { title: 'Office visit', durationMin: 30, bufferMin: 0, format: 'in_person', address: OFFICE })).body;
    const slots = await slotsOf(s, s.slug);
    await s.call('POST', '/api/admin/bookings', { typeId: inPerson.id, start: slots[0], ...client });
    await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[4], ...client, email: 'b@example.com' });
    // Both have a Calendar event and no Meet link, as when Google is slow to make the link.
    s.db.prepare("UPDATE bookings SET calendar_event_id = 'ev-' || id").run();
    await mailer.processDue(s.db);
    const rows = s.db.prepare('SELECT format, meet_link FROM bookings ORDER BY id').all().map(r => ({ ...r }));
    assert.deepEqual(rows, [{ format: 'in_person', meet_link: null }, { format: 'meet', meet_link: 'https://meet.google.com/new-link' }]);
    assert.equal(fetched.length, 1, 'only the Meet meeting was looked up');
  } finally { google.fetchMeetLink = orig; await s.close(); }
});

test('emails of an in-person meeting say where, link the map, and have no Meet button', () => {
  const settings = { timezone: 'Asia/Kolkata', reminder_offsets: [60], host_name: 'Akash Yadav', notify_email: 'akash@host.example' };
  const b = {
    id: 9, user_id: null, title: 'Office visit', source: 'link', status: 'confirmed', format: 'in_person', location: OFFICE,
    client_name: 'Asha Rao', client_email: 'asha@example.com', client_timezone: 'Asia/Kolkata',
    start_utc: Date.parse('2026-10-16T07:30:00Z'), end_utc: Date.parse('2026-10-16T08:00:00Z'),
    meet_link: null, cancel_token: 'tok9', link_key: 'abcdef123456', slug: 'office-abcdef123456', notes: '', created_at: Date.parse('2026-10-01T00:00:00Z'),
  };
  const maps = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(OFFICE)}`;
  const conf = mailer.render('client_confirmation', b, settings);
  assert.match(conf.text, /your in-person meeting with Akash Yadav \(4XBO\) is confirmed\./);
  assert.ok(conf.text.includes(`Where: ${OFFICE} (${maps})`), conf.text);
  assert.ok(conf.html.includes('Get directions'));
  assert.doesNotMatch(conf.text, /Google Meet|link will be sent/, 'no Meet row, never "pending"');
  assert.ok(conf.text.includes(`location=${encodeURIComponent(OFFICE)}`), 'the calendar links put the address in Location');
  for (const [kind, extra] of [['client_rescheduled', { by: 'client', from: b.start_utc - 3600000 }], ['host_rescheduled', { from: b.start_utc - 3600000 }]])
    assert.match(mailer.render(kind, b, settings, extra).text, /The place is the same\./, kind);
  assert.match(mailer.render('host_new_booking', b, settings).text, /Where: 4XBO office/);
  const invite = mailer.render('invite_link', null, settings, { title: 'Office visit', duration: 30, url: 'http://x/office-abcdef123456', format: 'in_person', address: OFFICE }, null);
  assert.match(invite.text, /The meeting is 30 minutes, in person at 4XBO office, 12 Marine Drive, Mumbai\./);
  assert.match(invite.text, /confirmation with the time and the address/);
});
