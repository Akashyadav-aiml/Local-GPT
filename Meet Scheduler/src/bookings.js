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
// when the admin schedules from the panel.
function validateClient({ name, email, notes, timezone }, { requireReason = false } = {}) {
  const errors = {};
  const cleanName = String(name ?? '').trim();
  const cleanEmail = String(email ?? '').trim().toLowerCase();
  const cleanNotes = String(notes ?? '').trim();
  if (!cleanName) errors.name = 'Enter your name.';
  else if (cleanName.length > 100) errors.name = 'Use 100 characters or fewer.';
  if (!cleanEmail) errors.email = 'Enter your email address.';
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

async function externalBusyAround(userId, startUtc) {
  try { return await google.freeBusy(userId, startUtc - 24 * 60 * MIN, startUtc + 24 * 60 * MIN); }
  catch (e) { console.error('[google] freeBusy failed', e.message); throw new BookingError(503, 'calendar_unavailable', 'We could not check the calendar right now. Try again in a minute.'); }
}

/**
 * Create a booking on the meeting type's user's calendar. The slot is re-validated inside a write
 * transaction so two people submitting the same time cannot both succeed; the unique index is a second
 * guard. userId (admin bookings): the type must be that user's.
 */
async function createBooking(db, { typeId, typeSlug, userId = null, start, client, source, now = Date.now() }) {
  const type = Number.isInteger(typeId) && typeId > 0
    ? db.prepare('SELECT * FROM meeting_types WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(typeId, userId)
    : typeSlug ? db.prepare('SELECT * FROM meeting_types WHERE slug = ? AND active = 1').get(typeSlug) : null;
  if (!type || (source === 'link' && !type.active)) throw new BookingError(404, 'type_not_found', 'This booking link is no longer active.');

  const startUtc = Date.parse(start);
  if (!Number.isFinite(startUtc)) throw new BookingError(422, 'invalid', 'Choose a time.');
  const c = validateClient(client, { requireReason: source === 'link' });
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
      const r = db.prepare(`INSERT INTO bookings (user_id, meeting_type_id, start_utc, end_utc, buffer_min, client_name, client_email, client_timezone, notes, source, cancel_token, created_at)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(owner, type.id, startUtc, endUtc, type.buffer_min, c.name, c.email, clientTz, c.notes, source, token, now);
      return { id: Number(r.lastInsertRowid) };
    });
  } catch (e) {
    if (e instanceof BookingError) throw e;
    if (UNIQUE_START.test(e.message)) throw new BookingError(409, 'slot_taken', 'That time was just taken. Choose another time.');
    throw e;
  }

  // The slot is held. Create the Google Calendar event with a Meet link; release the slot if that fails.
  let ev;
  try {
    ev = await google.createMeetEvent(owner, {
      title: `${type.title}: ${c.name}`,
      description: [`Booked via ${source === 'link' ? 'booking link' : 'admin panel'}.`, `Client: ${c.name} <${c.email}>`, c.notes ? `Reason: ${c.notes}` : ''].filter(Boolean).join('\n'),
      startUtc, endUtc, attendeeEmail: c.email, attendeeName: c.name,
    });
  } catch (e) {
    db.prepare('DELETE FROM bookings WHERE id = ?').run(booking.id);
    console.error('[google] event creation failed', e.message);
    throw new BookingError(502, 'calendar_failed', 'We could not create the Google Meet event. Nothing was booked. Try again.');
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

/**
 * Move a confirmed booking to another time (earlier or later), keeping its length, Meet link and
 * Google event. Same rules as an admin booking: not in the past, not on top of another meeting or a
 * Google busy block. The new time is held inside tx() first; if Google refuses the move, the row goes
 * back to the old time.
 */
async function rescheduleBooking(db, booking, start, now = Date.now()) {
  if (booking.status !== 'confirmed') throw new BookingError(409, 'not_confirmed', 'This booking is cancelled, so it cannot be moved.');
  if (booking.end_utc <= now) throw new BookingError(409, 'ended', 'This meeting has already ended.');
  const startUtc = Date.parse(start);
  if (!Number.isFinite(startUtc)) throw new BookingError(422, 'invalid', 'Choose a new time.');
  if (startUtc === booking.start_utc) throw new BookingError(422, 'same_time', 'That is the current time. Choose a different one.');
  if (startUtc < now) throw new BookingError(422, 'in_past', 'Choose a time in the future.');
  const fromUtc = booking.start_utc, fromEnd = booking.end_utc;
  const endUtc = startUtc + (fromEnd - fromUtc);
  const busy = slots.withoutOwnTime(await externalBusyAround(booking.user_id, startUtc), fromUtc, fromEnd);

  try {
    tx(db, () => {
      const taken = slots.bookedIntervals(db, booking.user_id, startUtc, endUtc, booking.id).concat(busy.map(b => ({ ...b, buffer: 0 })));
      if (slots.conflicts(startUtc, endUtc, booking.buffer_min, taken)) throw new BookingError(409, 'slot_taken', 'That time overlaps another meeting. Choose a different time.');
      const r = db.prepare(`UPDATE bookings SET start_utc = ?, end_utc = ?, rescheduled_at = ?, previous_start_utc = ?
                            WHERE id = ? AND status = 'confirmed' AND start_utc = ?`).run(startUtc, endUtc, now, fromUtc, booking.id, fromUtc);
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
      db.prepare(`UPDATE bookings SET start_utc = ?, end_utc = ?, rescheduled_at = NULL, previous_start_utc = NULL
                  WHERE id = ? AND status = 'confirmed' AND start_utc = ?`).run(fromUtc, fromEnd, booking.id, startUtc);
    } catch (x) { console.error(`[bookings] booking ${booking.id} could not go back to its old time`, x.message); }
    throw new BookingError(502, 'calendar_failed', 'We could not move the Google Calendar event. The meeting keeps its old time. Try again.');
  }

  const full = mailer.loadBooking(db, booking.id);
  // Cancelled while Google was moving it: the cancellation already emailed the client.
  if (full.status !== 'confirmed') throw new BookingError(409, 'cancelled', 'This booking was cancelled while it was being moved.');
  mailer.enqueueForReschedule(db, full, getSettings(db, booking.user_id), fromUtc, Date.now());
  mailer.processDue(db).catch(e => console.error('[email] immediate send failed', e));
  return full;
}

// What a client's page gets back: the cancel link and the booking link (for "Book a new time") are on
// the clients' own address (src/links.js).
function publicView(b, settings) {
  return {
    title: b.title, status: b.status,
    start: new Date(b.start_utc).toISOString(), end: new Date(b.end_utc).toISOString(),
    clientName: b.client_name, clientEmail: b.client_email, clientTimezone: b.client_timezone,
    meetLink: b.meet_link, hostTimezone: settings.timezone,
    cancelUrl: links.cancelUrl(b.cancel_token),
    bookUrl: links.bookingUrl(b),
  };
}

module.exports = { createBooking, cancelBooking, rescheduleBooking, publicView, BookingError, validateClient };
