'use strict';
// The emails (src/mailer.js): notes reach every client email escaped and with their line breaks, the
// greeting and "with" line name the right people, times are ranges in the client's zone, replies go to
// the right person, and invite.ics is attached only while Google sends no invitation of its own.
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const config = require('../src/config');
const google = require('../src/google');
const mailer = require('../src/mailer');

// 16 October 2026, 13:00 to 13:30 in Kolkata.
const booking = (over = {}) => ({
  id: 7, user_id: null, title: 'Introductory call', source: 'link', status: 'confirmed',
  client_name: 'Asha Rao', client_email: 'asha@example.com', client_timezone: 'Asia/Kolkata',
  start_utc: Date.parse('2026-10-16T07:30:00Z'), end_utc: Date.parse('2026-10-16T08:00:00Z'),
  meet_link: 'https://meet.google.com/abc-defg-hij', cancel_token: 'tok123', link_key: 'abcdef123456', slug: 'intro-abcdef123456',
  notes: '', created_at: Date.parse('2026-10-01T00:00:00Z'), ...over,
});
const settings = { timezone: 'Asia/Kolkata', reminder_offsets: [60, 0], host_name: 'Akash Yadav', notify_email: 'akash@host.example' };
const CLIENT_KINDS = ['client_confirmation', 'client_reminder', 'client_rescheduled', 'client_cancelled'];

test('notes are trimmed, HTML-escaped, keep their line breaks, and reach every client email', () => {
  const notes = '  <script>alert("x")</script>\nPricing & plans, Q4  ';
  for (const kind of CLIENT_KINDS) {
    const m = mailer.render(kind, booking({ notes, cancelled_by: 'client' }), settings, { from: Date.parse('2026-10-15T07:30:00Z') });
    assert.match(m.html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;<br>Pricing &amp; plans, Q4</, kind);
    assert.doesNotMatch(m.html, /<script/, kind);
    assert.match(m.text, /Your notes:\n {2}<script>alert\("x"\)<\/script>\n {2}Pricing & plans, Q4\n/, kind);
  }
  // The host's copy has them too, with the client's details.
  const h = mailer.render('host_new_booking', booking({ notes }), settings);
  assert.match(h.text, /Notes:\n {2}<script>/);
  assert.match(h.text, /Client: Asha Rao\nClient email: asha@example\.com\nClient time zone: Asia\/Kolkata/);
  // Notes written by the admin in the panel are the meeting's agenda.
  assert.match(mailer.render('client_confirmation', booking({ notes: 'Walk through the demo', source: 'admin' }), settings).text, /Agenda:\n {2}Walk through the demo/);
});

test('empty, blank and missing notes leave no notes row', () => {
  for (const notes of ['', '   \n  ', null, undefined]) {
    for (const kind of [...CLIENT_KINDS, 'host_new_booking']) {
      const m = mailer.render(kind, booking({ notes, cancelled_by: 'admin' }), settings);
      assert.doesNotMatch(m.text, /Your notes|Agenda|Notes:/, `${kind} with ${JSON.stringify(notes)}`);
      assert.doesNotMatch(m.html, />(Your notes|Agenda|Notes)</, `${kind} with ${JSON.stringify(notes)}`);
    }
  }
});

test('the greeting is the client\'s name and the "with" line is the host and company, never an email', () => {
  let m = mailer.render('client_confirmation', booking(), settings);
  assert.match(m.text, /Hi Asha Rao, your Google Meet call with Akash Yadav \(4XBO\) is confirmed\./);
  m = mailer.render('client_confirmation', booking({ client_name: '  ' }), settings);
  assert.match(m.text, /Hi there, your Google Meet call/);
  // A "Your name" that is an email address falls back to the company, as does a blank one.
  for (const host_name of ['akash.yadav@4xbo.com', '']) {
    m = mailer.render('client_confirmation', booking(), { ...settings, host_name });
    assert.match(m.text, /your Google Meet call with 4XBO is confirmed/, host_name);
    assert.doesNotMatch(m.text, /call with akash\.yadav/);
  }
  // The host block names the host, the company and where to write.
  assert.match(mailer.render('client_confirmation', booking(), settings).text, /Your host\nAkash Yadav, 4XBO\nakash@host\.example/);
});

test('subject, preheader and times: a range in the client\'s zone, plus the host\'s when it differs', () => {
  let m = mailer.render('client_confirmation', booking(), settings);
  assert.equal(m.subject, 'Confirmed: Introductory call with 4XBO – Fri, 16 Oct, 1:00 pm IST');
  assert.match(m.html, /Introductory call · Fri 16 Oct, 1:00–1:30 pm IST/);
  assert.match(m.text, /When: Friday, 16 October 2026, 1:00 – 1:30 pm IST \(Asia\/Kolkata\)\n/);
  assert.doesNotMatch(m.text, /Host's time/, 'same zone: one line');
  m = mailer.render('client_confirmation', booking({ client_timezone: 'Europe/London' }), settings);
  assert.match(m.text, /When: Friday, 16 October 2026, 8:30 – 9:00 am BST \(Europe\/London\)\nHost's time: Friday, 16 October 2026, 1:00 – 1:30 pm IST \(Asia\/Kolkata\)/);
  // The Meet link as the button and as a plain link to copy; the Add-to-calendar links in UTC.
  assert.match(m.html, /Or copy this link: <a href="https:\/\/meet\.google\.com\/abc-defg-hij"/);
  assert.match(m.html, /calendar\.google\.com\/calendar\/render\?action=TEMPLATE&amp;text=Introductory%20call%20with%20Akash%20Yadav%20\(4XBO\)&amp;dates=20261016T073000Z%2F20261016T080000Z/);
  assert.match(m.text, /Add to Outlook: https:\/\/outlook\.live\.com\/calendar\/0\/deeplink\/compose\?/);
  // Reschedule and cancel by the booking's token, on the clients' address.
  assert.match(m.text, /Reschedule \(http:\/\/test\.local\/reschedule\/tok123\) or cancel this booking \(http:\/\/test\.local\/cancel\/tok123\)/);
});

test('client replies go to the host, the host\'s replies to the client', () => {
  assert.equal(mailer.render('client_confirmation', booking(), settings).replyTo, 'akash@host.example');
  assert.equal(mailer.render('host_new_booking', booking(), settings).replyTo, 'asha@example.com');
  // No address to give: no Reply-To at all, and a placeholder address is never used.
  assert.equal(mailer.render('client_confirmation', booking(), { ...settings, notify_email: 'portal-user-9@portal.local' }).replyTo, undefined);
});

test('the footer shows only the company name, plus the support contact when set', () => {
  const before = config.supportEmail;
  try {
    let m = mailer.render('client_confirmation', booking(), settings);
    assert.doesNotMatch(m.text, /Questions\?/);
    assert.match(m.text, /\n4XBO\s*$/);
    config.supportEmail = 'support@example.com';
    m = mailer.render('client_confirmation', booking(), settings);
    assert.match(m.text, /\n4XBO\nQuestions\? Write to support@example\.com\./);
  } finally { config.supportEmail = before; }
});

test('invite.ics is attached only while Google sends no invitation, and follows RFC 5545', () => {
  assert.deepEqual(mailer.render('client_confirmation', booking(), settings).attachments, [], 'Google invites on: no second invitation');
  const before = config.google.sendInvites;
  config.google.sendInvites = false;
  try {
    const notes = 'Agenda; pricing, plans\nand a very long line that has to be folded because iCalendar lines stop at seventy-five octets';
    const [file] = mailer.render('client_confirmation', booking({ notes }), settings).attachments;
    assert.equal(file.filename, 'invite.ics');
    assert.equal(file.contentType, 'text/calendar; method=REQUEST; charset=UTF-8');
    const ics = file.content;
    for (const line of ics.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
    const unfolded = ics.replace(/\r\n /g, '');
    assert.match(unfolded, /METHOD:REQUEST/);
    assert.match(unfolded, /UID:booking-7@test\.local/);
    assert.match(unfolded, /SEQUENCE:0/);
    assert.match(unfolded, /DTSTART:20261016T073000Z\r\nDTEND:20261016T080000Z/);
    assert.match(unfolded, /LOCATION:https:\/\/meet\.google\.com\/abc-defg-hij/);
    assert.match(unfolded, /DESCRIPTION:Google Meet: https:\/\/meet\.google\.com\/abc-defg-hij\\n\\nNotes: Agenda\\; pricing\\, plans\\nand a very long/);
    assert.match(unfolded, /ORGANIZER;CN=Akash Yadav \(4XBO\):mailto:akash@host\.example/);
    assert.match(unfolded, /ATTENDEE;CN=Asha Rao;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:asha@example\.com/);
    // A name with a comma is quoted, so it cannot end the parameter early.
    const quoted = mailer.render('client_confirmation', booking({ client_name: 'Rao, Asha' }), settings).attachments[0].content.replace(/\r\n /g, '');
    assert.match(quoted, /ATTENDEE;CN="Rao, Asha";ROLE=/);
    // A moved meeting is the same UID with a higher SEQUENCE; a cancelled one is METHOD:CANCEL.
    const moved = mailer.render('client_rescheduled', booking({ rescheduled_at: Date.parse('2026-10-02T00:00:00Z') }), settings, { from: 0 }).attachments[0].content;
    assert.match(moved, /UID:booking-7@test\.local\r\nSEQUENCE:86400/);
    const cancelled = mailer.render('client_cancelled', booking({ status: 'cancelled', cancelled_by: 'client', cancelled_at: Date.parse('2026-10-03T00:00:00Z') }), settings).attachments[0].content;
    assert.match(cancelled, /METHOD:CANCEL/);
    assert.match(cancelled, /STATUS:CANCELLED/);
  } finally { config.google.sendInvites = before; }
});

test('the MIME message carries Reply-To and the attachment, and refuses header injection', () => {
  const mime = google.buildMime({ to: 'a@x.com', subject: 'Hi', text: 't', html: '<p>h</p>', replyTo: 'host@x.com',
    attachments: [{ filename: 'invite.ics', contentType: 'text/calendar; method=REQUEST; charset=UTF-8', content: 'BEGIN:VCALENDAR' }] });
  assert.match(mime, /\r\nReply-To: host@x\.com\r\n/);
  assert.match(mime, /Content-Type: multipart\/mixed; boundary="m_/);
  assert.match(mime, /Content-Type: multipart\/alternative; boundary="b_/);
  assert.match(mime, /Content-Type: text\/calendar; method=REQUEST; charset=UTF-8; name="invite\.ics"/);
  assert.match(mime, new RegExp(Buffer.from('BEGIN:VCALENDAR').toString('base64')));
  const plain = google.buildMime({ to: 'a@x.com', subject: 'Hi', text: 't', html: 'h', replyTo: 'x@y.com\r\nBcc: evil@z.com' });
  assert.doesNotMatch(plain, /Bcc|Reply-To/);
  assert.match(plain, /Content-Type: multipart\/alternative/, 'no attachment: the message is as before');
});

test('the panel can schedule without the client\'s email: the meeting is made, only the host is emailed', async () => {
  const s = await start();
  const sent = [], events = [];
  const orig = { sendEmail: google.sendEmail, createMeetEvent: google.createMeetEvent };
  google.sendEmail = async (userId, msg) => { sent.push(msg); return { simulated: true }; };
  google.createMeetEvent = async (userId, ev) => { events.push(ev); return { simulated: true, eventId: null, meetLink: null }; };
  try {
    const r = await s.call('GET', `/api/public/availability?type=${s.slug}&from=${plusDays(today(), 2)}&to=${plusDays(today(), 16)}&tz=Asia/Kolkata`);
    const slots = Object.values(r.body.days).flat();
    const typeId = s.db.prepare('SELECT id FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(s.userId).id;
    const b = await s.call('POST', '/api/admin/bookings', { typeId, start: slots[0], name: 'Walk-in', email: '  ', notes: 'By phone', timezone: 'Asia/Kolkata' });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    assert.equal(b.body.clientEmail, '');
    assert.deepEqual(events[0].attendees, [], 'no guest, so Google invites nobody');
    assert.match(events[0].description, /Client: Walk-in\n/);
    const id = s.db.prepare('SELECT id FROM bookings ORDER BY id DESC LIMIT 1').get().id;
    assert.deepEqual(s.db.prepare('SELECT kind FROM notifications WHERE booking_id = ?').all(id).map(n => n.kind), ['host_new_booking'], 'no confirmation or reminders');
    await mailer.processDue(s.db);
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, /Walk-in booked .*\. No client email was given, so the client gets no emails\./);
    assert.doesNotMatch(sent[0].text, /Client email:|mailto/);
    assert.equal(sent[0].replyTo, undefined);
    // Moving and cancelling it email nobody either.
    assert.equal((await s.call('POST', `/api/admin/bookings/${id}/reschedule`, { start: slots[1] })).status, 200);
    assert.equal((await s.call('POST', `/api/admin/bookings/${id}/cancel`)).status, 200);
    assert.deepEqual(s.db.prepare('SELECT kind FROM notifications WHERE booking_id = ? ORDER BY id').all(id).map(n => n.kind), ['host_new_booking']);
    // A badly typed email is still refused, and a booking link still needs one.
    assert.equal((await s.call('POST', '/api/admin/bookings', { typeId, start: slots[2], name: 'X', email: 'not-an-email', timezone: 'Asia/Kolkata' })).status, 422);
    const link = await s.call('POST', '/api/public/bookings', { type: s.slug, start: slots[2], name: 'X', email: '', notes: 'Hi', timezone: 'Asia/Kolkata' });
    assert.equal(link.status, 422);
    assert.ok(link.body.fields.email);
  } finally { Object.assign(google, orig); await s.close(); }
});

test('a meeting booked with notes in the panel: the notes are in the client\'s and the host\'s email, HTML and text', async () => {
  const s = await start();
  const sent = [];
  const orig = google.sendEmail;
  google.sendEmail = async (userId, msg) => { sent.push(msg); return { simulated: true }; };
  try {
    const r = await s.call('GET', `/api/public/availability?type=${s.slug}&from=${plusDays(today(), 2)}&to=${plusDays(today(), 16)}&tz=Asia/Kolkata`);
    const startIso = Object.values(r.body.days).flat()[0];
    const typeId = s.db.prepare('SELECT id FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(s.userId).id;
    const notes = 'Please bring:\n<b>the Q4 numbers</b> & questions';
    const b = await s.call('POST', '/api/admin/bookings', { typeId, start: startIso, name: 'Ravi Kumar', email: 'ravi@example.com', notes, timezone: 'Europe/London' });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    await mailer.processDue(s.db);

    const confirmation = sent.find(m => m.to === 'ravi@example.com' && /^Confirmed:/.test(m.subject));
    assert.ok(confirmation, 'the client got a confirmation');
    assert.match(confirmation.html, /Please bring:<br>&lt;b&gt;the Q4 numbers&lt;\/b&gt; &amp; questions/);
    assert.match(confirmation.text, /Agenda:\n {2}Please bring:\n {2}<b>the Q4 numbers<\/b> & questions/);
    assert.match(confirmation.text, /Hi Ravi Kumar, your Google Meet call with 4XBO is confirmed\./);
    assert.match(confirmation.text, /\(Europe\/London\)/);
    assert.equal(confirmation.replyTo, 'owner@test.local');

    const hostCopy = sent.find(m => m.to === 'owner@test.local');
    assert.ok(hostCopy, 'the host got a copy');
    assert.match(hostCopy.html, /Please bring:<br>&lt;b&gt;the Q4 numbers&lt;\/b&gt; &amp; questions/);
    assert.match(hostCopy.text, /Client: Ravi Kumar\nClient email: ravi@example\.com\nClient time zone: Europe\/London\nNotes:\n {2}Please bring:/);
    assert.equal(hostCopy.replyTo, 'ravi@example.com');
  } finally { google.sendEmail = orig; await s.close(); }
});
