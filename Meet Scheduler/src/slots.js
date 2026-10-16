'use strict';
const T = require('./time');

const MIN = 60000;

// One user's availability windows (minutes after midnight, their tz) for a date in their tz.
function windowsForDate(db, userId, dateStr) {
  const overrides = db.prepare('SELECT blocked, start_min, end_min FROM date_overrides WHERE user_id = ? AND date = ? ORDER BY start_min').all(userId, dateStr);
  if (overrides.length) {
    if (overrides.some(o => o.blocked)) return [];
    return overrides.map(o => ({ start: o.start_min, end: o.end_min }));
  }
  return db.prepare('SELECT start_min AS start, end_min AS end FROM weekly_hours WHERE user_id = ? AND weekday = ? ORDER BY start_min')
    .all(userId, T.weekday(dateStr)).map(r => ({ start: r.start, end: r.end }));
}

// One user's confirmed bookings (any of their meeting types) touching the range. The user is one
// person with one calendar, so each of their bookings blocks all their meeting types; other users'
// bookings never do.
function bookedIntervals(db, userId, fromUtc, toUtc, excludeId = null) {
  return db.prepare(`SELECT id, start_utc, end_utc, buffer_min FROM bookings
                     WHERE user_id = ? AND status = 'confirmed' AND start_utc < ? AND end_utc > ?`)
    .all(userId, toUtc + 24 * 60 * MIN, fromUtc - 24 * 60 * MIN)
    .filter(b => b.id !== excludeId)
    .map(b => ({ start: b.start_utc, end: b.end_utc, buffer: b.buffer_min }));
}

// True when [start, end) plus the larger of the two buffers overlaps an existing interval.
function conflicts(start, end, buffer, intervals) {
  return intervals.some(iv => {
    const gap = Math.max(buffer, iv.buffer || 0) * MIN;
    return start < iv.end + gap && iv.start < end + gap;
  });
}

// Google busy blocks minus one booking's own time. Moving a meeting must not be blocked by its own
// calendar event; freeBusy can merge it with a neighbour, so it is cut out rather than dropped.
function withoutOwnTime(busy, start, end) {
  return busy.flatMap(b => (b.end <= start || b.start >= end ? [b]
    : [b.start < start && { start: b.start, end: start }, b.end > end && { start: end, end: b.end }].filter(Boolean)));
}

// How many of the intervals start on each date in tz. Counts a user's bookings against their
// meetings-per-day limit (settings.daily_limits, by weekday).
function startsPerDay(intervals, tz) {
  const n = {};
  for (const iv of intervals) { const d = T.dateInTz(iv.start, tz); n[d] = (n[d] || 0) + 1; }
  return n;
}

// Step of the whole-day grid an admin move can use outside published hours.
const ALL_DAY_STEP = 30;

/**
 * Bookable start times for a meeting type, on its user's hours, bookings and settings.
 * Returns { [viewerDate]: [isoStart, ...] } for viewer dates in [fromDate, toDate].
 * excludeBookingId: a booking being moved, which does not block its own new time.
 * allDay: ignore published hours and offer every free start of the whole day, every half hour.
 *   It also ignores the meetings-per-day limit (an admin move may go outside the published rules).
 * A host date already holding settings.daily_limits[weekday] confirmed bookings offers nothing.
 */
function computeSlots({ db, type, settings, fromDate, toDate, viewerTz, now = Date.now(), externalBusy = [], excludeBookingId = null, allDay = false }) {
  const userId = type.user_id;
  const hostTz = settings.timezone;
  const earliest = now + settings.min_notice_min * MIN;
  const latest = now + settings.window_days * 24 * 60 * MIN;
  const duration = type.duration_min;
  const step = allDay ? ALL_DAY_STEP : Math.max(5, settings.slot_interval_min || duration);

  // Host dates that could map onto the viewer range (timezones differ by at most ~26h).
  const hostFrom = T.addDays(fromDate, -1);
  const hostTo = T.addDays(toDate, 1);
  const rangeStart = T.zonedToUtc(hostFrom, 0, hostTz);
  const rangeEnd = T.zonedToUtc(T.addDays(hostTo, 1), 0, hostTz);
  const booked = bookedIntervals(db, userId, rangeStart, rangeEnd, excludeBookingId);
  const perDay = startsPerDay(booked, hostTz);
  const limits = allDay ? {} : settings.daily_limits || {};
  const taken = booked.concat(externalBusy.map(b => ({ start: b.start, end: b.end, buffer: 0 })));

  const out = {};
  for (let d = hostFrom; d <= hostTo; d = T.addDays(d, 1)) {
    const cap = limits[T.weekday(d)];
    if (cap && (perDay[d] || 0) >= cap) continue;
    for (const w of allDay ? [{ start: 0, end: 1440 }] : windowsForDate(db, userId, d)) {
      // Window end as a real instant: on a DST-change day the clock arithmetic below is off by an hour.
      const windowEnd = T.zonedToUtc(d, w.end, hostTz);
      for (let m = w.start; m + duration <= w.end; m += step) {
        if (!T.existsInTz(d, m, hostTz)) continue;
        const start = T.zonedToUtc(d, m, hostTz);
        const end = start + duration * MIN;
        if (end > windowEnd) continue;
        if (start < earliest || start > latest) continue;
        if (conflicts(start, end, type.buffer_min, taken)) continue;
        const vDate = T.dateInTz(start, viewerTz);
        if (vDate < fromDate || vDate > toDate) continue;
        (out[vDate] ||= []).push(new Date(start).toISOString());
      }
    }
  }
  for (const k of Object.keys(out)) out[k] = [...new Set(out[k])].sort();
  return out;
}

// Re-check a single requested start time using exactly the same rules the calendar shows.
// excludeBookingId: a booking the client is moving, which does not block its own new time.
function isBookable({ db, type, settings, startUtc, now = Date.now(), externalBusy = [], excludeBookingId = null }) {
  const hostDate = T.dateInTz(startUtc, settings.timezone);
  const slots = computeSlots({ db, type, settings, fromDate: hostDate, toDate: hostDate, viewerTz: settings.timezone, now, externalBusy, excludeBookingId });
  return (slots[hostDate] || []).includes(new Date(startUtc).toISOString());
}

module.exports = { windowsForDate, bookedIntervals, conflicts, withoutOwnTime, computeSlots, isBookable };
