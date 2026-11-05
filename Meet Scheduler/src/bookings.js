'use strict';
const crypto = require('node:crypto');
const { getSettings, tx } = require('./db');
const slots = require('./slots');
const google = require('./google');
const mailer = require('./mailer');
const T = require('./time');
const links = require('./links');

const MIN = 60000;

class BookingError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

// The uq_bookings_user_start index refusing a second confirmed booking at one user's start time.
const UNIQUE_START = /UNIQUE constraint failed: bookings\.user_id, bookings\.start_utc/;

const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[a-z]{2,}$/i;

// `notes` holds the client's reason for the meeting: required when booking from a link, optional
// when the admin schedules from the panel. So is the email: a meeting scheduled from the panel may have
// none (stored as ''), and then the client gets no email at all (src/mailer.js); the host still does.
function validateClient({ name, email, notes, timezone }, { requireReason = false, requireEmail = true } = {}) {
  const errors = {};
  const cleanName = String(name ?? '').trim();
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  const cleanNotes = String(notes ?? '').trim();
  if (!cleanName) errors.name = 'Enter your name.';
  else if (cleanName.length > 100) errors.name = 'Use 100 characters or fewer.';
  if (!cleanEmail) { if (requireEmail) errors.email = 'Enter your email address.'; }
  else if (!EMAIL_RE.test(cleanEmail) || cleanEmail.length > 200) errors.email = 'Enter an email address like name@company.com.';
  if (requireReason && !cleanNotes) errors.notes = 'Tell us the reason for the meeting.';
  else if (cleanNotes.length > 1000) errors.notes = 'Use 1000 characters or fewer.';
  if (Object.keys(errors).length) {
    const e = new BookingError(422, 'invalid', 'Check the highlighted fields.');
    e.fields = errors;
    throw e;
  }
  return { name: cleanName, email: cleanEmail, notes: cleanNotes, timezone: T.isValidTimeZone(timezone) ? timezone : null };
}

// Co-hosts: extra guests on the Google event of a meeting scheduled from the panel (never from a booking
// link). Google sends them its invitation with the Meet link, and its updates when the meeting moves or
// is cancelled; this app sends them no email. The host makes them Meet co-hosts in the call.
const MAX_COHOSTS = 10;
function validateCohosts(list, clientEmail) {
  const fail = msg => { const e = new BookingError(422, 'invalid', 'Check the highlighted fields.'); e.fields = { cohosts: msg }; throw e; };
  if (list == null) return [];
  if (!Array.isArray(list)) fail('Send the co-hosts as a list of email addresses.');
  const out = [];
  for (const raw of list) {
    const email = String(raw ?? '').trim().toLowerCase();
    if (!email || out.includes(email)) continue;
    if (!EMAIL_RE.test(email) || email.length > 200) fail(`"${email.slice(0, 60)}" is not an email address like name@company.com.`);
    if (email === clientEmail) fail(`${email} is the client's email. The client is already invited.`);
    out.push(email);
  }
  if (out.length > MAX_COHOSTS) fail(`Add up to ${MAX_COHOSTS} co-hosts.`);
  return out;
}

// Where a meeting happens. A booking link's format is 'meet' (Google Meet), 'in_person' (at the link's
// address) or 'choice' (the client picks one of the two; what every link is unless set otherwise); a
// booking's is 'meet' or 'in_person', with location the address it is at ('' for Meet). From a link: the
// link's format, or the client's pick when it is 'choice' (no pick, as from a page loaded before the
// choice existed, is Google Meet); the address is the link's, or, on a link with none, the client's own
// (required; clientGivesAddress), optionally with the pin they put on the map. From the panel: the
// admin's pick, whatever the link allows (default: the link's own, Meet for 'choice'), at the address
// typed for this meeting (default: the link's). There the address may be blank: the meeting is in person
// and the host sends the address ("address to follow" in emails and pages). An in-person meeting has no
// Meet link at all, never a pending one (src/mailer.js).
const TYPE_FORMATS = ['meet', 'in_person', 'choice'];
const MAX_ADDRESS = 300;
// A link whose in-person meetings are at the client's address: it can be in person and has no address of
// its own. The booking page asks for it, with a map (public/js/place-picker.js, /api/public/places).
const clientGivesAddress = t => (t.format === 'in_person' || t.format === 'choice') && !String(t.address ?? '').trim();
// The client's pin: { lat, lng } (numbers) -> "lat,lng" at 6 decimals; '' when there is none.
function geoOf(v, fail) {
  if (v === undefined || v === null || v === '') return '';
  const ok = typeof v === 'object' && typeof v.lat === 'number' && typeof v.lng === 'number'
    && Number.isFinite(v.lat) && Number.isFinite(v.lng) && Math.abs(v.lat) <= 90 && Math.abs(v.lng) <= 180;
  if (!ok) fail('location', 'Put the pin on the map again.');
  return `${v.lat.toFixed(6)},${v.lng.toFixed(6)}`;
}
// "lat,lng" as the API gives it: { lat, lng } or null.
function geoView(s) {
  const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(s || '');
  return m ? { lat: Number(m[1]), lng: Number(m[2]) } : null;
}
function resolveFormat(type, { format, location, geo } = {}, source) {
  const fail = (field, msg) => { const e = new BookingError(422, 'invalid', 'Check the highlighted fields.'); e.fields = { [field]: msg }; throw e; };
  let f;
  if (source === 'link' && type.format !== 'choice') f = type.format;
  else if (format === 'meet' || format === 'in_person') f = format;
  else if (format === undefined || format === null || format === '') f = type.format === 'in_person' ? 'in_person' : 'meet';
  else fail('format', 'Choose Google Meet or in person.');
  if (f !== 'in_person') return { format: 'meet', location: '', geo: '' };
  const fromClient = source === 'link' && clientGivesAddress(type);
  const where = String((source === 'link' && !fromClient ? type.address : location ?? type.address) ?? '').trim();
  if (fromClient && !where) fail('location', 'Enter the address where we should meet you.');
  if (where.length > MAX_ADDRESS) fail('location', `Use ${MAX_ADDRESS} characters or fewer.`);
  return { format: 'in_person', location: where, geo: fromClient ? geoOf(geo, fail) : '' };
}

async function externalBusyAround(userId, startUtc) {
  try { return await google.freeBusy(userId, startUtc - 24 * 60 * MIN, startUtc + 24 * 60 * MIN); }
  catch (e) { console.error('[google] freeBusy failed', e.message); throw new BookingError(503, 'calendar_unavailable', 'We could not check the calendar right now. Try again in a minute.'); }
}

/**
 * Create a booking on the meeting type's user's calendar. The slot is re-validated inside a write
 * transaction so two people submitting the same time cannot both succeed; the unique index is a second
 * guard. userId (admin bookings): the type must be that user's.
 */
async function createBooking(db, { typeId, typeSlug, userId = null, start, client, cohosts = null, meeting = {}, source, now = Date.now() }) {
  const type = Number.isInteger(typeId) && typeId > 0
    ? db.prepare('SELECT * FROM meeting_types WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(typeId, userId)
    : typeSlug ? db.prepare('SELECT * FROM meeting_types WHERE link_key = ? AND active = 1').get(links.linkKeyOf(typeSlug)) : null;
  if (!type || (source === 'link' && !type.active)) throw new BookingError(404, 'type_not_found', 'This booking link is no longer active.');

  const startUtc = Date.parse(start);
  if (!Number.isFinite(startUtc)) throw new BookingError(422, 'invalid', 'Choose a time.');
  const c = validateClient(client, { requireReason: source === 'link', requireEmail: source === 'link' });
  const co = source === 'admin' ? validateCohosts(cohosts, c.email) : [];
  const m = resolveFormat(type, meeting, source);
  const owner = type.user_id;
  const settings = getSettings(db, owner);
  const clientTz = c.timezone || settings.timezone;
  const endUtc = startUtc + type.duration_min * MIN;
  const busy = await externalBusyAround(owner, startUtc);

  let booking;
  try {
    booking = tx(db, () => {
      // Admins may place a meeting outside published hours, but never on top of another meeting.
      if (source === 'admin') {
        const taken = slots.bookedIntervals(db, owner, startUtc, endUtc).concat(busy.map(b => ({ ...b, buffer: 0 })));
        if (startUtc < now) throw new BookingError(422, 'in_past', 'Choose a time in the future.');
        if (slots.conflicts(startUtc, endUtc, type.buffer_min, taken)) throw new BookingError(409, 'slot_taken', 'That time overlaps another meeting. Choose a different time.');
      } else if (!slots.isBookable({ db, type, settings, startUtc, now, externalBusy: busy })) {
        throw new BookingError(409, 'slot_taken', 'That time was just taken or is no longer available. Choose another time.');
      }
      const token = crypto.randomBytes(24).toString('base64url');
      const r = db.prepare(`INSERT INTO bookings (user_id, meeting_type_id, start_utc, end_utc, buffer_min, client_name, client_email, client_timezone, notes, source, cancel_token, created_at, cohosts, format, location, location_geo)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(owner, type.id, startUtc, endUtc, type.buffer_min, c.name, c.email, clientTz, c.notes, source, token, now, JSON.stringify(co), m.format, m.location, m.geo);
      return { id: Number(r.lastInsertRowid) };
    });
  } catch (e) {
    if (e instanceof BookingError) throw e;
    if (UNIQUE_START.test(e.message)) throw new BookingError(409, 'slot_taken', 'That time was just taken. Choose another time.');
    throw e;
  }

  // The slot is held. Create the Google Calendar event (with a Meet link, or at the address for an
  // in-person meeting); release the slot if that fails.
  let ev;
  try {
    ev = await google.createMeetEvent(owner, {
      title: `${type.title}: ${c.name}`,
      // An in-person meeting's place is the event's Location; the description adds the exact map pin.
      description: [`Booked via ${source === 'link' ? 'booking link' : 'admin panel'}.`, `Client: ${c.name}${c.email ? ` <${c.email}>` : ''}`, c.notes ? `Reason: ${c.notes}` : '',
        m.location ? `Where: ${m.location}\nMap: ${mailer.mapsUrl(m.location, m.geo)}` : ''].filter(Boolean).join('\n'),
      // No client email: the client is no guest, so Google invites only the co-hosts (if any).
      startUtc, endUtc, meet: m.format === 'meet', location: m.location,
      attendees: [...(c.email ? [{ email: c.email, displayName: c.name }] : []), ...co.map(email => ({ email }))],
    });
  } catch (e) {
    db.prepare('DELETE FROM bookings WHERE id = ?').run(booking.id);
    console.error('[google] event creation failed', e.message);
    throw new BookingError(502, 'calendar_failed', `We could not create the Google ${m.format === 'meet' ? 'Meet' : 'Calendar'} event. Nothing was booked. Try again.`);
  }
  // The held row can be cancelled from the panel while Google is working. Then drop the new event
  // instead of attaching it (and mailing a confirmation) to a cancelled booking.
  const attached = db.prepare(`UPDATE bookings SET meet_link = ?, calendar_event_id = ? WHERE id = ? AND status = 'confirmed'`)
    .run(ev.meetLink, ev.eventId, booking.id);
  if (attached.changes !== 1) {
    google.cancelEvent(owner, ev.eventId).catch(e => console.error('[google] cleanup of event for cancelled booking failed', e.message));
    throw new BookingError(409, 'cancelled', 'This booking was cancelled while it was being created.');
  }

  const full = mailer.loadBooking(db, booking.id);
  mailer.enqueueForNewBooking(db, full, settings, Date.now());
  mailer.processDue(db).catch(e => console.error('[email] immediate send failed', e));
  return full;
}

async function cancelBooking(db, booking, by) {
  if (booking.status !== 'confirmed') throw new BookingError(409, 'already_cancelled', 'This booking is already cancelled.');
  try { await google.cancelEvent(booking.user_id, booking.calendar_event_id); }
  catch (e) { console.error('[google] cancel failed', e.message); throw new BookingError(502, 'calendar_failed', 'We could not update Google Calendar. The booking is still active. Try again.'); }
  // Conditional so two cancels racing through the Google call cannot both send cancellation emails.
  const r = db.prepare(`UPDATE bookings SET status = 'cancelled', cancelled_by = ?, cancelled_at = ? WHERE id = ? AND status = 'confirmed'`)
    .run(by, Date.now(), booking.id);
  if (r.changes !== 1) throw new BookingError(409, 'already_cancelled', 'This booking is already cancelled.');
  const full = mailer.loadBooking(db, booking.id);
  mailer.enqueueForCancellation(db, full, getSettings(db, booking.user_id), by);
  mailer.processDue(db).catch(e => console.error('[email] immediate send failed', e));
  return full;
}

// The meeting type a booking is moved within: its own length and gap, which a later edit of the type
// does not change.
function movingType(db, b) {
  const t = db.prepare('SELECT * FROM meeting_types WHERE id = ?').get(b.meeting_type_id);
  return { ...t, duration_min: Math.round((b.end_utc - b.start_utc) / MIN), buffer_min: b.buffer_min };
}

/**
 * Move a confirmed booking to another time (earlier or later), keeping its length, Meet link and
 * Google event. by 'admin': not in the past, not on top of another meeting or a Google busy block, and
 * any time of day. by 'client' (the reschedule link): only before the meeting starts, and only to a time
 * the booking link would offer (published hours, minimum notice, booking window). The new time is held
 * inside tx() first; if Google refuses the move, the row goes back to the old time.
 */
async function rescheduleBooking(db, booking, start, now = Date.now(), { by = 'admin' } = {}) {
  if (booking.status !== 'confirmed') throw new BookingError(409, 'not_confirmed', 'This booking is cancelled, so it cannot be moved.');
  if (booking.end_utc <= now) throw new BookingError(409, 'ended', 'This meeting has already ended.');
  if (by === 'client' && booking.start_utc <= now) throw new BookingError(409, 'started', 'This meeting has already started, so it can no longer be moved here.');
  const startUtc = Date.parse(start);
  if (!Number.isFinite(startUtc)) throw new BookingError(422, 'invalid', 'Choose a new time.');
  if (startUtc === booking.start_utc) throw new BookingError(422, 'same_time', 'That is the current time. Choose a different one.');
  if (startUtc < now) throw new BookingError(422, 'in_past', 'Choose a time in the future.');
  const fromUtc = booking.start_utc, fromEnd = booking.end_utc;
  const endUtc = startUtc + (fromEnd - fromUtc);
  const busy = slots.withoutOwnTime(await externalBusyAround(booking.user_id, startUtc), fromUtc, fromEnd);
  const settings = getSettings(db, booking.user_id);

  try {
    tx(db, () => {
      if (by === 'client') {
        if (!slots.isBookable({ db, type: movingType(db, booking), settings, startUtc, now, externalBusy: busy, excludeBookingId: booking.id }))
          throw new BookingError(409, 'slot_taken', 'That time was just taken or is no longer available. Choose another time.');
      } else {
        const taken = slots.bookedIntervals(db, booking.user_id, startUtc, endUtc, booking.id).concat(busy.map(b => ({ ...b, buffer: 0 })));
        if (slots.conflicts(startUtc, endUtc, booking.buffer_min, taken)) throw new BookingError(409, 'slot_taken', 'That time overlaps another meeting. Choose a different time.');
      }
      const r = db.prepare(`UPDATE bookings SET start_utc = ?, end_utc = ?, rescheduled_at = ?, previous_start_utc = ?, rescheduled_by = ?
                            WHERE id = ? AND status = 'confirmed' AND start_utc = ?`).run(startUtc, endUtc, now, fromUtc, by, booking.id, fromUtc);
      if (r.changes !== 1) throw new BookingError(409, 'changed', 'This booking changed in the meantime. Refresh and try again.');
    });
  } catch (e) {
    if (e instanceof BookingError) throw e;
    if (UNIQUE_START.test(e.message)) throw new BookingError(409, 'slot_taken', 'That time was just taken. Choose another time.');
    throw e;
  }

  try { await google.moveEvent(booking.user_id, booking.calendar_event_id, startUtc, endUtc); }
  catch (e) {
    console.error('[google] moving the event failed', e.message);
    // Back to the old time, only if nothing else changed the row while Google was working.
    try {
      db.prepare(`UPDATE bookings SET start_utc = ?, end_utc = ?, rescheduled_at = NULL, previous_start_utc = NULL, rescheduled_by = NULL
                  WHERE id = ? AND status = 'confirmed' AND start_utc = ?`).run(fromUtc, fromEnd, booking.id, startUtc);
    } catch (x) { console.error(`[bookings] booking ${booking.id} could not go back to its old time`, x.message); }
    throw new BookingError(502, 'calendar_failed', 'We could not move the Google Calendar event. The meeting keeps its old time. Try again.');
  }

  const full = mailer.loadBooking(db, booking.id);
  // Cancelled while Google was moving it: the cancellation already emailed the client.
  if (full.status !== 'confirmed') throw new BookingError(409, 'cancelled', 'This booking was cancelled while it was being moved.');
  mailer.enqueueForReschedule(db, full, settings, fromUtc, Date.now(), by);
  mailer.processDue(db).catch(e => console.error('[email] immediate send failed', e));
  return full;
}

// What a client's page gets back: the cancel, reschedule and booking links (for "Book a new time") are
// on the clients' own address (src/links.js).
function publicView(b, settings) {
  return {
    title: b.title, status: b.status,
    start: new Date(b.start_utc).toISOString(), end: new Date(b.end_utc).toISOString(),
    durationMin: Math.round((b.end_utc - b.start_utc) / MIN),
    clientName: b.client_name, clientEmail: b.client_email, clientTimezone: b.client_timezone,
    meetLink: b.meet_link, format: b.format, location: b.location, locationGeo: geoView(b.location_geo), hostTimezone: settings.timezone, hostName: mailer.hostIdentity(b.user_id, settings).name,
    cancelUrl: links.cancelUrl(b.cancel_token),
    rescheduleUrl: links.rescheduleUrl(b.cancel_token),
    bookUrl: links.bookingUrl(b),
  };
}

module.exports = { createBooking, cancelBooking, rescheduleBooking, movingType, publicView, BookingError, validateClient, validateCohosts, TYPE_FORMATS, MAX_ADDRESS, clientGivesAddress, geoView };
