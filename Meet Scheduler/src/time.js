'use strict';
// Timezone math with the built-in Intl API only. All instants are UTC milliseconds.

// Keyed on the zone string as given. Intl accepts any letter case ('asia/kolkata'), so a client could
// send endless variants of one zone; the cache is emptied when it grows past what real use needs.
const dtfCache = new Map();
const DTF_CACHE_MAX = 200;
function dtf(tz) {
  if (!dtfCache.has(tz)) {
    if (dtfCache.size >= DTF_CACHE_MAX) dtfCache.clear();
    dtfCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }));
  }
  return dtfCache.get(tz);
}

function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function parts(utcMs, tz) {
  const out = {};
  for (const p of dtf(tz).formatToParts(new Date(utcMs))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out; // year, month, day, hour, minute, second
}

// Offset of tz from UTC at the given instant, in ms (e.g. +19800000 for Asia/Kolkata).
function offsetMs(utcMs, tz) {
  const p = parts(utcMs, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

// Wall-clock date (YYYY-MM-DD) + minutes after midnight in tz -> UTC ms.
function zonedToUtc(dateStr, minutes, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const naive = Date.UTC(y, m - 1, d) + minutes * 60000;
  let utc = naive - offsetMs(naive, tz);
  const second = naive - offsetMs(utc, tz);
  if (second !== utc) utc = second; // DST edge correction
  return utc;
}

// False for wall-clock times skipped by a spring-forward change (e.g. 02:30 on the US change day).
// zonedToUtc still returns an instant for those, but it is an hour away from what was asked.
function existsInTz(dateStr, minutes, tz) {
  const utc = zonedToUtc(dateStr, minutes, tz);
  return dateInTz(utc, tz) === dateStr && minutesInTz(utc, tz) === minutes % 1440;
}

function dateInTz(utcMs, tz) {
  const p = parts(utcMs, tz);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

function minutesInTz(utcMs, tz) {
  const p = parts(utcMs, tz);
  return p.hour * 60 + p.minute;
}

function isDateStr(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

function weekday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
}

function formatForHuman(utcMs, tz, opts = {}) {
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(utcMs);
  const time = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).format(utcMs);
  return opts.timeOnly ? time : `${date}, ${time}`;
}

// ---------- Email wording (server only; the browser formats with MS.fmtDate / MS.fmtTime) ----------
// Built from formatToParts, so ICU's choice of spaces and commas cannot change the emails.
const DATE_PARTS = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' };
const SHORT_PARTS = { weekday: 'short', day: 'numeric', month: 'short' };
function dateParts(utcMs, tz, opts) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-GB', { timeZone: tz, ...opts }).formatToParts(utcMs)) p[x.type] = x.value;
  return p;
}
// "Friday, 16 October 2026"
function longDate(utcMs, tz) { const p = dateParts(utcMs, tz, DATE_PARTS); return `${p.weekday}, ${p.day} ${p.month} ${p.year}`; }
// "Fri 16 Oct" (sep ', ': "Fri, 16 Oct")
function shortDate(utcMs, tz, sep = ' ') { const p = dateParts(utcMs, tz, SHORT_PARTS); return `${p.weekday}${sep}${p.day} ${p.month}`; }
// { time: '1:30', period: 'pm' }
function clock(utcMs, tz) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(utcMs)) p[x.type] = x.value;
  return { time: `${p.hour}:${p.minute}`, period: String(p.dayPeriod).toLowerCase() };
}
const clockStr = (utcMs, tz) => { const c = clock(utcMs, tz); return `${c.time} ${c.period}`; };
// "1:00 – 1:30 pm", or "11:30 am – 12:30 pm" when the period changes. sep: ' – ' or '–'.
function timeRange(startUtc, endUtc, tz, sep = ' – ') {
  const a = clock(startUtc, tz), b = clock(endUtc, tz);
  return a.period === b.period ? `${a.time}${sep}${b.time} ${b.period}` : `${a.time} ${a.period}${sep}${b.time} ${b.period}`;
}
// A readable abbreviation for the zone at that instant: "IST", "BST", "EDT"; otherwise "GMT+4".
// ICU only names a zone in locales that use it (Kolkata is "IST" in en-IN, "GMT+5:30" in en-US).
const ABBR_LOCALES = ['en-US', 'en-GB', 'en-IN', 'en-AU'];
function tzAbbr(utcMs, tz) {
  let fallback = '';
  for (const loc of ABBR_LOCALES) {
    const name = new Intl.DateTimeFormat(loc, { timeZone: tz, timeZoneName: 'short' }).formatToParts(utcMs).find(x => x.type === 'timeZoneName')?.value || '';
    if (name && !/^(GMT|UTC)[+\-−]/.test(name)) return name;
    fallback ||= name;
  }
  return fallback || tz;
}
// "Friday, 16 October 2026, 1:00 – 1:30 pm IST (Asia/Kolkata)"; a meeting across midnight names both dates.
function formatRange(startUtc, endUtc, tz) {
  const zone = `${tzAbbr(startUtc, tz)} (${tz})`;
  if (dateInTz(startUtc, tz) !== dateInTz(endUtc - 1, tz)) return `${longDate(startUtc, tz)}, ${clockStr(startUtc, tz)} – ${longDate(endUtc, tz)}, ${clockStr(endUtc, tz)} ${zone}`;
  return `${longDate(startUtc, tz)}, ${timeRange(startUtc, endUtc, tz)} ${zone}`;
}

function toHHMM(min) { return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`; }
function fromHHMM(s) {
  if (typeof s !== 'string' || !/^\d{2}:\d{2}$/.test(s)) return null;
  const [h, m] = s.split(':').map(Number);
  if (h > 24 || m > 59 || (h === 24 && m !== 0)) return null;
  return h * 60 + m;
}

module.exports = {
  isValidTimeZone, offsetMs, zonedToUtc, existsInTz, dateInTz, minutesInTz, isDateStr, addDays, weekday, formatForHuman, toHHMM, fromHHMM,
  longDate, shortDate, clockStr, timeRange, tzAbbr, formatRange,
};
