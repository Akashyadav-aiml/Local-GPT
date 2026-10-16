'use strict';
// Calendar entries for client emails: the "Add to Google Calendar" and "Add to Outlook" links, and the
// invite.ics file. The file is attached only while Google is not sending its own invitation
// (GOOGLE_SEND_INVITES=false): Google's invitation already is a METHOD:REQUEST invite for the same
// meeting, and a second one with another UID would put the meeting in the client's calendar twice.

// 2026-10-16T07:30:00.000Z -> 20261016T073000Z
const stamp = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const qs = o => Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');

function googleCalendarUrl({ title, startUtc, endUtc, details, location }) {
  return `https://calendar.google.com/calendar/render?${qs({ action: 'TEMPLATE', text: title, dates: `${stamp(startUtc)}/${stamp(endUtc)}`, details, location })}`;
}

function outlookUrl({ title, startUtc, endUtc, details, location }) {
  return `https://outlook.live.com/calendar/0/deeplink/compose?${qs({
    path: '/calendar/action/compose', rru: 'addevent', subject: title,
    startdt: new Date(startUtc).toISOString(), enddt: new Date(endUtc).toISOString(), body: details, location,
  })}`;
}

// RFC 5545 TEXT escaping, and parameter values (CN) quoted when they hold , ; or :.
const text = s => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const param = s => { const v = String(s ?? '').replace(/["\r\n]/g, ''); return /[,;:]/.test(v) ? `"${v}"` : v; };
// Lines longer than 75 octets continue on the next line after a space, never inside a UTF-8 character.
function fold(line) {
  const out = [];
  let cur = '', bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (bytes + n > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch; bytes += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}

/**
 * One meeting as an iCalendar file. method: 'REQUEST' (new or moved) or 'CANCEL'. sequence must grow
 * with every change of the same uid, or calendars ignore the update.
 */
function buildIcs({ method, uid, sequence, now, startUtc, endUtc, title, description, location, url, organizer, attendee }) {
  const lines = [
    'BEGIN:VCALENDAR', 'PRODID:-//4XBO//Meet Scheduler//EN', 'VERSION:2.0', 'CALSCALE:GREGORIAN', `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${uid}`, `SEQUENCE:${sequence}`, `DTSTAMP:${stamp(now)}`, `DTSTART:${stamp(startUtc)}`, `DTEND:${stamp(endUtc)}`,
    `SUMMARY:${text(title)}`,
    description && `DESCRIPTION:${text(description)}`,
    location && `LOCATION:${text(location)}`,
    url && `URL:${url}`,
    `ORGANIZER;CN=${param(organizer.name)}:mailto:${organizer.email}`,
    `ATTENDEE;CN=${param(attendee.name)};ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=${method === 'REQUEST' ? 'TRUE' : 'FALSE'}:mailto:${attendee.email}`,
    `STATUS:${method === 'CANCEL' ? 'CANCELLED' : 'CONFIRMED'}`, 'TRANSP:OPAQUE',
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean);
  return lines.map(fold).join('\r\n') + '\r\n';
}

module.exports = { googleCalendarUrl, outlookUrl, buildIcs, stamp };
