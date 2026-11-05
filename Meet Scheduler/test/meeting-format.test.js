'use strict';
// Where meetings happen (src/bookings.js resolveFormat): each booking link is Google Meet, In person (at
// its address, or none yet) or Client chooses (the default); the panel may pick either for one meeting.
// An in-person meeting gets a Calendar event at its address with no Meet link, is never "Meet link
// pending", and its emails say where (or that the address will follow).
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const google = require('../src/google');
const mailer = require('../src/mailer');
const dbm = require('../src/db');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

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

test('every link lets the client choose unless set otherwise; the address is optional', async () => {
  const s = await start();
  try {
    const [starter] = (await s.call('GET', '/api/admin/types')).body;
    assert.deepEqual([starter.format, starter.address], ['choice', ''], 'a new dashboard\'s first link offers both');
    const base = { title: 'Office visit', durationMin: 30, bufferMin: 0 };
    assert.equal((await s.call('POST', '/api/admin/types', base)).body.format, 'choice', 'a new link offers both');
    for (const [body, field] of [[{ ...base, format: 'phone' }, 'format'], [{ ...base, format: 'in_person', address: 'x'.repeat(301) }, 'address']]) {
      const r = await s.call('POST', '/api/admin/types', body);
      assert.equal(r.status, 422, JSON.stringify(body));
      assert.ok(r.body.fields[field], JSON.stringify(r.body));
    }
    const noAddress = await s.call('POST', '/api/admin/types', { ...base, format: 'in_person', address: '  ' });
    assert.deepEqual([noAddress.status, noAddress.body.format, noAddress.body.address], [201, 'in_person', ''], 'the host sends the address later');
    const made = await s.call('POST', '/api/admin/types', { ...base, format: 'in_person', address: ` ${OFFICE} ` });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual([made.body.format, made.body.address], ['in_person', OFFICE]);
    // Back to Google Meet only keeps the address for later; the public page sees format and address.
    const back = await s.call('PUT', `/api/admin/types/${made.body.id}`, { ...made.body, format: 'meet' });
    assert.deepEqual([back.body.format, back.body.address], ['meet', OFFICE]);
    const pub = (await s.call('GET', `/api/public/types/${made.body.slug}`)).body;
    assert.deepEqual([pub.format, pub.address], ['meet', OFFICE]);
  } finally { await s.close(); }
});

test('an existing database: Google Meet links offer both once, and one set back to Google Meet stays', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-fmt-'));
  const file = path.join(dir, 'x.db');
  try {
    let db = dbm.open(file);
    dbm.createUser(db, { email: 'host@example.com' });
    // As a database from before: a Google Meet link and no migration done yet.
    db.exec("UPDATE meeting_types SET format = 'meet'; PRAGMA user_version = 0");
    db.close();
    db = dbm.open(file);
    assert.equal(db.prepare('SELECT format FROM meeting_types').get().format, 'choice');
    db.exec("UPDATE meeting_types SET format = 'meet'");
    db.close();
    db = dbm.open(file);
    assert.equal(db.prepare('SELECT format FROM meeting_types').get().format, 'meet', 'the switch runs once');
    db.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('clients book the link\'s format; on a Client chooses link they pick one', async () => {
  const s = await start();
  const g = recordEvents();
  try {
    const meetOnly = (await s.call('POST', '/api/admin/types', { title: 'Video call', durationMin: 30, bufferMin: 0, format: 'meet' })).body;
    const inPerson = (await s.call('POST', '/api/admin/types', { title: 'Office visit', durationMin: 30, bufferMin: 0, format: 'in_person', address: OFFICE })).body;
    const choice = (await s.call('POST', '/api/admin/types', { title: 'First chat', durationMin: 30, bufferMin: 0, format: 'choice', address: OFFICE })).body;
    const noAddress = (await s.call('POST', '/api/admin/types', { title: 'Coffee', durationMin: 30, bufferMin: 0, format: 'choice' })).body;
    const slots = await slotsOf(s, s.slug);

    // A Google Meet only link ignores a format the request carries.
    const meet = await s.call('POST', '/api/public/bookings', { type: meetOnly.slug, start: slots[0], ...client, format: 'in_person' });
    assert.equal(meet.status, 201, JSON.stringify(meet.body));
    assert.deepEqual([meet.body.format, meet.body.location], ['meet', '']);
    assert.deepEqual([g.events[0].meet, g.events[0].location], [true, '']);

    // An in-person link: always at its own address, whatever the client sends (no client address, no pin).
    const visit = await s.call('POST', '/api/public/bookings', { type: inPerson.slug, start: slots[4], ...client, format: 'meet', location: 'My flat', geo: { lat: 1, lng: 2 } });
    assert.equal(visit.status, 201, JSON.stringify(visit.body));
    assert.deepEqual([visit.body.format, visit.body.location, visit.body.locationGeo, visit.body.meetLink], ['in_person', OFFICE, null, null]);
    assert.deepEqual([g.events[1].meet, g.events[1].location], [false, OFFICE], 'a Calendar event at the address, without Meet');

    // Client chooses: a pick is kept; a bad one is refused on the format field; none (a page loaded
    // before the choice existed) is Google Meet.
    const bad = await s.call('POST', '/api/public/bookings', { type: choice.slug, start: slots[8], ...client, format: 'phone' });
    assert.deepEqual([bad.status, Boolean(bad.body.fields?.format)], [422, true]);
    const picked = await s.call('POST', '/api/public/bookings', { type: choice.slug, start: slots[8], ...client, format: 'in_person' });
    assert.deepEqual([picked.status, picked.body.format, picked.body.location], [201, 'in_person', OFFICE]);
    const none = await s.call('POST', '/api/public/bookings', { type: choice.slug, start: slots[12], ...client, email: 'b@example.com' });
    assert.deepEqual([none.status, none.body.format], [201, 'meet']);

    // A link without an address meets at the client's: the page is told to ask for it, and booking in
    // person needs it. Google Meet on the same link needs none.
    const page = slug => s.call('GET', `/api/public/types/${slug}`).then(r => r.body.clientAddress);
    assert.deepEqual([await page(noAddress.slug), await page(choice.slug), await page(inPerson.slug), await page(meetOnly.slug)], [true, false, false, false]);
    const before = g.events.length;
    const missing = await s.call('POST', '/api/public/bookings', { type: noAddress.slug, start: slots[1], ...client, email: 'c@example.com', format: 'in_person', location: '  ' });
    assert.deepEqual([missing.status, Boolean(missing.body.fields?.location)], [422, true], 'no address, no booking');
    for (const geo of [{ lat: 91, lng: 0 }, { lat: '19', lng: '72' }, 'here'])
      assert.equal((await s.call('POST', '/api/public/bookings', { type: noAddress.slug, start: slots[1], ...client, email: 'c@example.com', format: 'in_person', location: 'Flat 4, Pali Hill', geo })).status, 422, JSON.stringify(geo));
    assert.equal(g.events.length, before, 'nothing reached Google');
    const home = await s.call('POST', '/api/public/bookings', { type: noAddress.slug, start: slots[1], ...client, email: 'c@example.com', format: 'in_person', location: ' Flat 4, Pali Hill, Bandra West ', geo: { lat: 19.0679321, lng: 72.8262 } });
    assert.equal(home.status, 201, JSON.stringify(home.body));
    assert.deepEqual([home.body.format, home.body.location, home.body.locationGeo], ['in_person', 'Flat 4, Pali Hill, Bandra West', { lat: 19.067932, lng: 72.8262 }]);
    assert.deepEqual([g.events.at(-1).meet, g.events.at(-1).location], [false, 'Flat 4, Pali Hill, Bandra West'], 'the Calendar event is at the client\'s address');
    assert.ok(g.events.at(-1).description.includes('Map: https://www.google.com/maps/search/?api=1&query=19.067932%2C72.826200'), g.events.at(-1).description);
    const typed = await s.call('POST', '/api/public/bookings', { type: noAddress.slug, start: slots[5], ...client, email: 'd@example.com', format: 'in_person', location: 'Flat 9, Carter Road' });
    assert.deepEqual([typed.status, typed.body.location, typed.body.locationGeo], [201, 'Flat 9, Carter Road', null], 'the pin is optional');
    const online = await s.call('POST', '/api/public/bookings', { type: noAddress.slug, start: slots[9], ...client, email: 'e@example.com', format: 'meet' });
    assert.deepEqual([online.status, online.body.format], [201, 'meet']);
    const csv = (await s.call('GET', '/api/admin/bookings.csv')).text;
    assert.match(csv, /"In person","Flat 4, Pali Hill, Bandra West","https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=19\.067932%2C72\.826200","Host"\r\n/);
  } finally { g.restore(); await s.close(); }
});

test('the panel picks either format for one meeting, at the address typed for it (or none yet)', async () => {
  const s = await start();
  const g = recordEvents();
  try {
    const inPerson = (await s.call('POST', '/api/admin/types', { title: 'Office visit', durationMin: 30, bufferMin: 0, format: 'in_person', address: OFFICE })).body;
    const starter = (await s.call('GET', '/api/admin/types')).body.find(t => t.format === 'choice');
    const slots = await slotsOf(s, s.slug);
    // Default: the link's own format and address; a Client chooses link starts on Google Meet.
    const dflt = await s.call('POST', '/api/admin/bookings', { typeId: inPerson.id, start: slots[0], ...client });
    assert.deepEqual([dflt.status, dflt.body.format, dflt.body.location], [201, 'in_person', OFFICE]);
    const meetDefault = await s.call('POST', '/api/admin/bookings', { typeId: starter.id, start: slots[2], ...client });
    assert.deepEqual([meetDefault.body.format, meetDefault.body.location], ['meet', '']);
    // Held in person elsewhere, and an in-person link's meeting on Meet.
    const cafe = await s.call('POST', '/api/admin/bookings', { typeId: starter.id, start: slots[4], ...client, format: 'in_person', location: 'Blue Tokai, Bandra' });
    assert.deepEqual([cafe.body.format, cafe.body.location], ['in_person', 'Blue Tokai, Bandra']);
    assert.deepEqual([g.events.at(-1).meet, g.events.at(-1).location], [false, 'Blue Tokai, Bandra']);
    const online = await s.call('POST', '/api/admin/bookings', { typeId: inPerson.id, start: slots[8], ...client, format: 'meet' });
    assert.deepEqual([online.body.format, online.body.location], ['meet', '']);
    // In person with no address: booked, the address to follow; too long is refused on that field.
    const blank = await s.call('POST', '/api/admin/bookings', { typeId: starter.id, start: slots[12], ...client, format: 'in_person', location: ' ' });
    assert.deepEqual([blank.status, blank.body.format, blank.body.location], [201, 'in_person', '']);
    const long = await s.call('POST', '/api/admin/bookings', { typeId: starter.id, start: slots[14], ...client, format: 'in_person', location: 'x'.repeat(301) });
    assert.deepEqual([long.status, Boolean(long.body.fields?.location)], [422, true]);
    const csv = (await s.call('GET', '/api/admin/bookings.csv')).text;
    assert.match(csv, /"In person","Blue Tokai, Bandra","","Host"\r\n/, 'a typed address has no map pin');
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

test('the client\'s own address with a map pin: every email and the calendar point at the pin', () => {
  const settings = { timezone: 'Asia/Kolkata', reminder_offsets: [60], host_name: 'Akash Yadav', notify_email: 'akash@host.example' };
  const HOME = 'Flat 4, Pali Hill, Bandra West, Mumbai';
  const b = {
    id: 11, user_id: null, title: 'Coffee', source: 'link', status: 'confirmed', format: 'in_person', location: HOME, location_geo: '19.067932,72.826200',
    client_name: 'Asha Rao', client_email: 'asha@example.com', client_timezone: 'Asia/Kolkata',
    start_utc: Date.parse('2026-10-16T07:30:00Z'), end_utc: Date.parse('2026-10-16T08:00:00Z'),
    meet_link: null, cancel_token: 'tok11', link_key: 'abcdef123458', slug: 'coffee-abcdef123458', notes: '', created_at: Date.parse('2026-10-01T00:00:00Z'),
  };
  const pin = 'https://www.google.com/maps/search/?api=1&query=19.067932%2C72.826200';
  const conf = mailer.render('client_confirmation', b, settings);
  assert.ok(conf.text.includes(`Where: ${HOME} (${pin})`), conf.text);
  assert.ok(conf.html.includes(`href="${pin.replace(/&/g, '&amp;')}"`) && conf.html.includes('Get directions'), 'Get directions opens the pin');
  assert.ok(conf.text.includes(`location=${encodeURIComponent(HOME)}`), 'the calendar links keep the address as Location');
  assert.ok(conf.text.includes(encodeURIComponent(`Where: ${HOME} (${pin})`)), 'and the pin in the details');
  assert.ok(mailer.render('host_new_booking', b, settings).text.includes(`Where: ${HOME} (${pin})`), 'the host gets the address and the pin');
  assert.ok(mailer.render('client_reminder', b, settings, { offset: 60 }).text.includes(`Where: ${HOME} (${pin})`), 'so does the reminder');
});

test('an in-person meeting without an address (scheduled from the panel): the client is told it will follow, the host to send it', () => {
  const settings = { timezone: 'Asia/Kolkata', reminder_offsets: [60], host_name: 'Akash Yadav', notify_email: 'akash@host.example' };
  const b = {
    id: 10, user_id: null, title: 'Coffee', source: 'admin', status: 'confirmed', format: 'in_person', location: '',
    client_name: 'Asha Rao', client_email: 'asha@example.com', client_timezone: 'Asia/Kolkata',
    start_utc: Date.parse('2026-10-16T07:30:00Z'), end_utc: Date.parse('2026-10-16T08:00:00Z'),
    meet_link: null, cancel_token: 'tok10', link_key: 'abcdef123457', slug: 'coffee-abcdef123457', notes: '', created_at: Date.parse('2026-10-01T00:00:00Z'),
  };
  const conf = mailer.render('client_confirmation', b, settings);
  assert.ok(conf.text.includes('Where: In person. The address will be emailed to you before the meeting.'), conf.text);
  assert.ok(!conf.html.includes('Get directions') && !conf.text.includes('google.com/maps'), 'no map for no address');
  assert.doesNotMatch(conf.text, /Google Meet|link will be sent/);
  assert.match(mailer.render('host_new_booking', b, settings).text, /Where: In person\. No address yet: send it to the client\./);
  // An emailed link without an address: the client gives theirs when booking.
  const invite = mailer.render('invite_link', null, settings, { title: 'Coffee', duration: 30, url: 'http://x/coffee-abcdef123457', format: 'in_person', address: '' }, null);
  assert.match(invite.text, /in person at your address, which you add when you book\./);
  assert.match(invite.text, /confirmation with the time and the address as soon as you book/);
});
