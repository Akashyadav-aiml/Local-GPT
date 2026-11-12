'use strict';
const path = require('node:path');
const express = require('express');
const config = require('./config');
const dbm = require('./db');
const T = require('./time');
const slots = require('./slots');
const google = require('./google');
const mailer = require('./mailer');
const auth = require('./auth');
const crm = require('./crm');
const vault = require('./vault');
const links = require('./links');
const { createBooking, cancelBooking, rescheduleBooking, movingType, publicView, BookingError, validateCohosts, TYPE_FORMATS, MAX_ADDRESS, clientGivesAddress, geoView } = require('./bookings');
const geocode = require('./geocode');

const fs = require('node:fs');
const crypto = require('node:crypto');
const MIN = 60000;
const pub = p => path.join(config.root, 'public', p);
// Every address the app writes for the browser starts with the path it is served under (config.js).
const BASE = config.basePath;

const pageCache = new Map();
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Pages are static HTML with the brand filled in on the server. Root-relative href and src get the base
// path, and <html data-base> tells the scripts (MS.url in common.js). kind: 'panel' pages use the
// panel's base path (inside the portal); 'client' pages the clients' (src/links.js: on a host of their
// own when CLIENT_BASE_URL is set); 'auto' (the 404 page) whichever host the request came in on.
const clientPageBase = () => (links.separate() ? links.clientBasePath() : BASE);
function page(name, status = 200, kind = 'panel') {
  return (req, res) => {
    const base = kind === 'client' || (kind === 'auto' && links.isClientRequest(req)) ? clientPageBase() : BASE;
    const key = `${name}|${base}`;
    let html = process.env.NODE_ENV === 'production' ? pageCache.get(key) : null;
    if (!html) {
      html = fs.readFileSync(pub(name), 'utf8')
        .replaceAll('{{COMPANY}}', escHtml(config.companyName))
        .replaceAll('{{HOST}}', escHtml(config.hostName))
        .replace(/\b(href|src)="\/(?!\/)/g, `$1="${base}/`)
        // After the base path: the portal's sign-in is on the portal, not under it.
        .replaceAll('{{PORTAL_LOGIN}}', escHtml(config.crm.loginPath))
        .replace('<html', `<html data-base="${escHtml(base)}"`);
      pageCache.set(key, html);
    }
    res.status(status).type('html').send(html);
  };
}

// The client pages: a booking link (<ending>-<link_key>, the key alone, or the older /book/<slug>), a
// cancel link, a reschedule link, and the legal pages they link to.
const isClientPage = p => /^\/(book|cancel|reschedule)\/[^/]+$/.test(p) || p === '/terms' || p === '/privacy' || Boolean(links.linkKeyOf(p.slice(1)));

function rateLimit({ max, windowMs }) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    // Drop finished windows once the map grows, so one-off clients do not pile up forever.
    if (hits.size > 1000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    const key = auth.clientKey(req.ip);
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return res.status(429).json({ error: 'Too many requests. Wait a few minutes and try again.' });
    next();
  };
}

const slugify = s => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
// The part of a slug the admin chose; the "-<link_key>" suffix is added by the server (see db.js).
const readablePart = t => (t.link_key && t.slug.endsWith(`-${t.link_key}`) ? t.slug.slice(0, -(t.link_key.length + 1)) : t.slug);

function typeView(t) {
  return { id: t.id, slug: t.slug, linkName: readablePart(t), title: t.title, description: t.description, durationMin: t.duration_min, bufferMin: t.buffer_min, active: Boolean(t.active), format: t.format, address: t.address, url: links.bookingUrl(t) };
}

const cohostsOf = b => JSON.parse(b.cohosts || '[]');

function adminBookingView(b, settings) {
  return {
    id: b.id, title: b.title, slug: b.slug, status: b.status, source: b.source,
    start: new Date(b.start_utc).toISOString(), end: new Date(b.end_utc).toISOString(),
    clientName: b.client_name, clientEmail: b.client_email, clientTimezone: b.client_timezone, notes: b.notes, cohosts: cohostsOf(b),
    meetLink: b.meet_link, format: b.format, location: b.location, locationGeo: geoView(b.location_geo), cancelledBy: b.cancelled_by, createdAt: new Date(b.created_at).toISOString(),
    cancelledAt: b.cancelled_at ? new Date(b.cancelled_at).toISOString() : null,
    rescheduledAt: b.rescheduled_at ? new Date(b.rescheduled_at).toISOString() : null,
    previousStart: b.previous_start_utc ? new Date(b.previous_start_utc).toISOString() : null,
    hostTimezone: settings.timezone,
  };
}

// The map tiles' origin, allowed as images (the address picker's map); '' when MAP_TILES_URL is not an
// https template, which leaves the map without tiles rather than opening img-src wider.
const tilesOrigin = (() => {
  try { const u = new URL(config.map.tilesUrl.replace(/\{[a-z]\}/g, '0')); return u.protocol === 'https:' ? u.origin : ''; } catch { return ''; }
})();

function createApp(db) {
  google.useDb(db);
  auth.useDb(db);
  crm.useDb(db);
  const app = express();
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  const csp = `default-src 'self'; img-src 'self' data:${tilesOrigin ? ` ${tilesOrigin}` : ''}; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'`;
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', csp);
    next();
  });
  // The sign-in cookie belongs to one host name, so on this computer every page opens at the host of
  // PUBLIC_BASE_URL: http://127.0.0.1:3100/admin goes to http://localhost:3100/admin (or the other way
  // round), where the person is signed in. Only between loopback names of the same port, so a reverse
  // proxy that passes another Host can never loop.
  const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
  app.use((req, res, next) => {
    if ((req.method !== 'GET' && req.method !== 'HEAD') || req.path.startsWith('/api/')) return next();
    let pub, here;
    try { pub = new URL(config.publicBaseUrl); here = new URL(`${req.protocol}://${req.get('host')}`); } catch { return next(); }
    if (LOOPBACK.has(pub.hostname) && LOOPBACK.has(here.hostname) && pub.hostname !== here.hostname && pub.port === here.port && pub.protocol === here.protocol)
      return res.redirect(302, `${pub.origin}${BASE}${req.originalUrl}`);
    next();
  });
  // Clients' own host (CLIENT_BASE_URL, src/links.js): only the client pages, their files and the public
  // API. Everything else there (the panel, its API, Connect Google, the site root) is a 404, so that
  // address says nothing about the panel or the portal.
  const notFoundPage = page('404.html', 404, 'auto');
  app.use((req, res, next) => {
    if (!links.isClientRequest(req)) return next();
    const p = req.path;
    if (p.startsWith('/api/public/') || /^\/(css|js|img)\//.test(p) || isClientPage(p)) return next();
    return p.startsWith('/api/') ? res.status(404).json({ error: 'Not found.' }) : notFoundPage(req, res);
  });
  // A client page opened at the portal's address (a link sent before CLIENT_BASE_URL was set) moves to
  // the clients' host, so the portal's address does not stay in the client's browser.
  app.use((req, res, next) => {
    if (!links.separate() || links.isClientRequest(req) || (req.method !== 'GET' && req.method !== 'HEAD') || !isClientPage(req.path)) return next();
    res.redirect(302, `${links.clientBase()}${req.originalUrl}`);
  });
  app.use(express.json({ limit: '32kb' }));
  // The 4XBO Portal sign-in decides who uses the panel (src/crm.js).
  app.use(['/admin', '/api/admin', '/auth/google'], crm.bridge);

  // ---------- Public API ----------
  app.get('/api/public/config', (req, res) => {
    // No meeting types and no dashboard here: availability is reachable only through a booking link,
    // which carries its user's details (below). googleConnected: some dashboard has real Calendar and Gmail.
    res.json({ companyName: config.companyName, googleConnected: google.anyConnected() });
  });

  // A booking link's meeting type, by its private key (the link) or its older full slug, with what the
  // booking page shows of its user: who clients meet (mailer.hostIdentity, as in the emails), and whether
  // that user's Google is connected (otherwise the page says Simulation mode).
  app.get('/api/public/types/:slug', (req, res) => {
    const t = db.prepare('SELECT * FROM meeting_types WHERE link_key = ? AND active = 1').get(links.linkKeyOf(req.params.slug));
    if (!t) return res.status(404).json({ error: 'This booking link is not active. Ask the person who sent it for a new one.' });
    const s = dbm.getSettings(db, t.user_id);
    // map: what the address picker needs on a link where the client gives the address (clientAddress).
    res.json({ ...typeView(t), hostName: mailer.hostIdentity(t.user_id, s).name, timezone: s.timezone, googleConnected: google.connected(t.user_id),
      clientAddress: clientGivesAddress(t),
      map: { tiles: tilesOrigin ? config.map.tilesUrl : '', attribution: config.map.attribution, search: Boolean(config.map.geocoderUrl) } });
  });

  // moving: a booking being rescheduled. Its own time (in the app and in Google) does not block it.
  // outside: also list the free half hours outside published hours (an admin move; never a client's).
  async function availability(req, res, { typeRow, ignoreNotice, moving = null, outside = Boolean(moving) }) {
    const { from, to } = req.query;
    const tz = T.isValidTimeZone(req.query.tz) ? req.query.tz : null;
    if (!T.isDateStr(from) || !T.isDateStr(to) || to < from || T.addDays(from, 42) < to || !tz)
      return res.status(400).json({ error: 'Send from and to as YYYY-MM-DD (at most 42 days apart) and a valid tz.' });
    const settings = dbm.getSettings(db, typeRow.user_id);
    const eff = ignoreNotice ? { ...settings, min_notice_min: 0, window_days: 366 } : settings;
    let busy = [];
    try {
      busy = await google.freeBusy(typeRow.user_id, T.zonedToUtc(T.addDays(from, -2), 0, 'UTC'), T.zonedToUtc(T.addDays(to, 3), 0, 'UTC'));
    } catch (e) {
      console.error('[google] freeBusy failed', e.message);
      return res.status(503).json({ error: 'We could not read the calendar right now. Try again in a minute.' });
    }
    if (moving) busy = slots.withoutOwnTime(busy, moving.start_utc, moving.end_utc);
    const args = { db, type: typeRow, settings: eff, fromDate: from, toDate: to, viewerTz: tz, externalBusy: busy, excludeBookingId: moving?.id ?? null };
    const days = slots.computeSlots(args);
    const out = { timezone: tz, hostTimezone: settings.timezone, lastBookableDate: T.dateInTz(Date.now() + eff.window_days * 1440 * MIN, tz), days };
    // A move by the admin can go to any free time: `outside` is every other free half hour of each day.
    if (moving && outside) {
      out.outside = {};
      for (const [d, list] of Object.entries(slots.computeSlots({ ...args, allDay: true }))) {
        const rest = list.filter(s => !(days[d] || []).includes(s));
        if (rest.length) out.outside[d] = rest;
      }
    }
    res.json(out);
  }

  // Each new date range can mean a Google freeBusy call, so this is limited too (well above what a
  // client paging through months needs).
  app.get('/api/public/availability', rateLimit({ max: 120, windowMs: 10 * MIN }), (req, res) => {
    const t = db.prepare('SELECT * FROM meeting_types WHERE link_key = ? AND active = 1').get(links.linkKeyOf(req.query.type));
    if (!t) return res.status(404).json({ error: 'This booking link is not active.' });
    return availability(req, res, { typeRow: t, ignoreNotice: false });
  });

  app.post('/api/public/bookings', rateLimit({ max: 20, windowMs: 10 * MIN }), async (req, res) => {
    const { type, start, name, email, notes, timezone, format, location, geo } = req.body || {};
    const b = await createBooking(db, { typeSlug: String(type || ''), start, client: { name, email, notes, timezone }, meeting: { format, location, geo }, source: 'link' });
    res.status(201).json(publicView(b, dbm.getSettings(db, b.user_id)));
  });

  // The address picker (src/geocode.js): search, and the address at the pin. Only for an active link
  // where the client gives the address, so this is no open geocoder; the service's own limit of one
  // request a second is kept in geocode.js.
  const placesLimit = rateLimit({ max: 60, windowMs: 10 * MIN });
  const addressLink = req => {
    const t = db.prepare('SELECT format, address FROM meeting_types WHERE link_key = ? AND active = 1').get(links.linkKeyOf(String(req.query.type || '')));
    if (!t || !clientGivesAddress(t)) throw new BookingError(404, 'type_not_found', 'This booking link is not active.');
  };
  app.get('/api/public/places', placesLimit, async (req, res) => {
    addressLink(req);
    const q = String(req.query.q ?? '').trim();
    if (q.length < 3 || q.length > 200) throw new BookingError(400, 'bad_query', 'Type at least 3 characters of the address.');
    res.json({ places: await geocode.search(q, geocode.language(req.get('accept-language'))) });
  });
  app.get('/api/public/places/reverse', placesLimit, async (req, res) => {
    addressLink(req);
    const lat = Number(req.query.lat), lng = Number(req.query.lng);
    if (req.query.lat === '' || req.query.lng === '' || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
      throw new BookingError(400, 'bad_point', 'Send lat and lng of a point on the map.');
    res.json({ label: await geocode.reverse(lat, lng, geocode.language(req.get('accept-language'))) });
  });

  const byToken = token => db.prepare(`SELECT b.*, t.title, t.slug, t.link_key FROM bookings b JOIN meeting_types t ON t.id = b.meeting_type_id WHERE b.cancel_token = ?`).get(String(token));

  app.get('/api/public/bookings/:token', (req, res) => {
    const b = byToken(req.params.token);
    if (!b) return res.status(404).json({ error: 'We could not find this booking. Check the link in your confirmation email.' });
    res.json(publicView(b, dbm.getSettings(db, b.user_id)));
  });

  app.post('/api/public/bookings/:token/cancel', rateLimit({ max: 20, windowMs: 10 * MIN }), async (req, res) => {
    const b = byToken(req.params.token);
    if (!b) return res.status(404).json({ error: 'We could not find this booking.' });
    if (b.start_utc < Date.now()) return res.status(409).json({ error: 'This meeting has already started, so it can no longer be cancelled here.' });
    const out = await cancelBooking(db, b, 'client');
    res.json(publicView(out, dbm.getSettings(db, out.user_id)));
  });

  // Reschedule link: the times this booking can move to, on the same rules as its booking link
  // (published hours, minimum notice, booking window; its own time does not block it). Only by the
  // booking's token, and only before the meeting starts.
  const movable = (req, res) => {
    const b = byToken(req.params.token);
    if (!b) { res.status(404).json({ error: 'We could not find this booking. Check the link in your confirmation email.' }); return null; }
    if (b.status !== 'confirmed') { res.status(409).json({ error: 'This meeting is cancelled, so it cannot be moved.', code: 'not_confirmed' }); return null; }
    if (b.start_utc <= Date.now()) { res.status(409).json({ error: 'This meeting has already started, so it can no longer be moved here.', code: 'started' }); return null; }
    return b;
  };
  app.get('/api/public/bookings/:token/availability', rateLimit({ max: 120, windowMs: 10 * MIN }), (req, res) => {
    const b = movable(req, res); if (!b) return;
    return availability(req, res, { typeRow: movingType(db, b), ignoreNotice: false, moving: b, outside: false });
  });
  app.post('/api/public/bookings/:token/reschedule', rateLimit({ max: 20, windowMs: 10 * MIN }), async (req, res) => {
    const b = movable(req, res); if (!b) return;
    const out = await rescheduleBooking(db, b, req.body?.start, Date.now(), { by: 'client' });
    res.json(publicView(out, dbm.getSettings(db, out.user_id)));
  });

  // ---------- Admin API ----------
  // Admin changes only from the admin page itself. Browsers send Sec-Fetch-Site (older ones only
  // Origin) with every POST, PUT and DELETE, so a form or script on another site, including a sibling
  // subdomain that SameSite=Lax lets through, is refused. A request with neither header does not
  // come from a web page, so it cannot ride on the admin's browser cookie.
  const ownOrigin = new URL(config.publicBaseUrl).origin;
  app.use('/api/admin', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const site = req.get('sec-fetch-site'), origin = req.get('origin');
    const ok = site ? site === 'same-origin' : !origin || origin === ownOrigin || origin === `${req.protocol}://${req.get('host')}`;
    if (!ok) return res.status(403).json({ error: 'This request did not come from the admin panel.' });
    next();
  });
  app.use('/api/admin', auth.requireAdmin);

  // Step two after signing in: once the client is in .env, nothing in a dashboard works until its Google
  // account is connected, because its meetings and emails run on it. A portal user has no dashboard
  // until then. The overview (which draws the Connect Google screen) and the Google routes stay open.
  // Every route after this one works on req.admin.userId's dashboard only.
  app.use('/api/admin', (req, res, next) => {
    if (req.path === '/overview' || req.path.startsWith('/google/') || !google.required(req.admin.userId)) return next();
    res.status(409).json({ error: 'Connect your Google account first.', code: 'google_required' });
  });

  app.get('/api/admin/overview', (req, res) => {
    const uid = req.admin.userId;
    res.json({ companyName: config.companyName, me: req.admin, googleConnected: google.connected(uid), google: google.status(uid), sendInvites: config.google.sendInvites, publicBaseUrl: config.publicBaseUrl, clientBaseUrl: links.clientBase(), settings: dbm.getSettings(db, uid) });
  });

  // ---------- Google account (Settings) ----------
  // The client is in .env. Connecting and changing the account go through /auth/google (below).
  const revokeQuietly = token => token && google.revokeToken(token).catch(e => console.error('[google] revoking a sign-in failed', e.message));

  app.post('/api/admin/google/check', async (req, res) => {
    const r = await google.checkConnection(req.admin.userId);
    res.json({ ...r, google: google.status(req.admin.userId) });
  });

  app.post('/api/admin/google/disconnect', async (req, res) => {
    await revokeQuietly(google.forgetToken(req.admin.userId));
    res.json(google.status(req.admin.userId));
  });

  app.put('/api/admin/settings', (req, res) => {
    const b = req.body || {}, patch = {}, fields = {};
    if (b.timezone !== undefined) T.isValidTimeZone(b.timezone) ? patch.timezone = b.timezone : fields.timezone = 'Choose a time zone from the list.';
    if (b.reminder_offsets !== undefined) {
      const arr = Array.isArray(b.reminder_offsets) ? [...new Set(b.reminder_offsets.map(Number))] : null;
      arr && arr.length <= 5 && arr.every(n => intIn(n, 0, 10080)) ? patch.reminder_offsets = arr.sort((x, y) => y - x) : fields.reminder_offsets = 'Use up to 5 reminders, each between 0 minutes and 7 days.';
    }
    if (b.min_notice_min !== undefined) intIn(b.min_notice_min, 0, 20160) ? patch.min_notice_min = b.min_notice_min : fields.min_notice_min = 'Use 0 to 20160 minutes.';
    if (b.window_days !== undefined) intIn(b.window_days, 1, 365) ? patch.window_days = b.window_days : fields.window_days = 'Use 1 to 365 days.';
    if (b.slot_interval_min !== undefined) intIn(b.slot_interval_min, 5, 240) ? patch.slot_interval_min = b.slot_interval_min : fields.slot_interval_min = 'Use 5 to 240 minutes.';
    if (b.notify_email !== undefined) {
      const e = String(b.notify_email).trim();
      !e || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? patch.notify_email = e : fields.notify_email = 'Enter a valid email or leave it blank.';
    }
    if (b.host_name !== undefined) {
      const n = String(b.host_name).trim();
      n.length <= 80 ? patch.host_name = n : fields.host_name = 'Use 80 characters or fewer.';
    }
    if (Object.keys(fields).length) return res.status(422).json({ error: 'Check the highlighted fields.', fields });
    dbm.saveSettings(db, req.admin.userId, patch);
    res.json(dbm.getSettings(db, req.admin.userId));
  });

  app.get('/api/admin/weekly-hours', (req, res) => {
    res.json(db.prepare('SELECT weekday, start_min, end_min FROM weekly_hours WHERE user_id = ? ORDER BY weekday, start_min').all(req.admin.userId)
      .map(r => ({ weekday: r.weekday, start: T.toHHMM(r.start_min), end: T.toHHMM(r.end_min) })));
  });

  function parseRanges(ranges) {
    if (!Array.isArray(ranges)) return null;
    const out = [];
    for (const r of ranges) {
      const s = T.fromHHMM(r?.start), e = T.fromHHMM(r?.end);
      if (s === null || e === null || e <= s) return null;
      out.push({ start: s, end: e, weekday: r.weekday });
    }
    const sorted = [...out].sort((a, b) => (a.weekday ?? 0) - (b.weekday ?? 0) || a.start - b.start);
    for (let i = 1; i < sorted.length; i++) if ((sorted[i].weekday ?? 0) === (sorted[i - 1].weekday ?? 0) && sorted[i].start < sorted[i - 1].end) return null;
    return out;
  }

  // Meetings-per-day limits: { weekday: n } with weekday 0 (Sunday) to 6 and n from 1 to 100; a day
  // left out (or null) has no limit. Returns null when the shape is wrong.
  function parseLimits(limits) {
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return null;
    const out = {};
    for (const [k, v] of Object.entries(limits)) {
      if (!/^[0-6]$/.test(k)) return null;
      if (v === null) continue;
      if (!intIn(v, 1, 100)) return null;
      out[k] = v;
    }
    return out;
  }

  app.put('/api/admin/weekly-hours', (req, res) => {
    const ranges = parseRanges(req.body?.hours);
    if (!ranges || ranges.some(r => !intIn(r.weekday, 0, 6))) return res.status(422).json({ error: 'Each range needs a start before its end, and ranges on the same day cannot overlap.' });
    const limits = req.body?.limits === undefined ? undefined : parseLimits(req.body.limits);
    if (limits === null) return res.status(422).json({ error: 'Meetings per day must be a whole number from 1 to 100, or left blank for no limit.', code: 'bad_limits' });
    const uid = req.admin.userId;
    dbm.tx(db, () => {
      db.prepare('DELETE FROM weekly_hours WHERE user_id = ?').run(uid);
      const ins = db.prepare('INSERT INTO weekly_hours (user_id, weekday, start_min, end_min) VALUES (?, ?, ?, ?)');
      for (const r of ranges) ins.run(uid, r.weekday, r.start, r.end);
      if (limits) dbm.saveSettings(db, uid, { daily_limits: limits });
    });
    res.json({ ok: true, limits: dbm.getSettings(db, uid).daily_limits });
  });

  app.get('/api/admin/overrides', (req, res) => {
    const uid = req.admin.userId;
    const today = T.dateInTz(Date.now(), dbm.getSettings(db, uid).timezone);
    const rows = db.prepare('SELECT date, blocked, start_min, end_min FROM date_overrides WHERE user_id = ? AND date >= ? ORDER BY date, start_min').all(uid, today);
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.date)) map.set(r.date, { date: r.date, blocked: false, ranges: [] });
      const o = map.get(r.date);
      if (r.blocked) o.blocked = true; else o.ranges.push({ start: T.toHHMM(r.start_min), end: T.toHHMM(r.end_min) });
    }
    res.json([...map.values()]);
  });

  app.put('/api/admin/overrides/:date', (req, res) => {
    const date = req.params.date;
    if (!T.isDateStr(date)) return res.status(422).json({ error: 'Choose a valid date.' });
    const blocked = Boolean(req.body?.blocked);
    const ranges = blocked ? [] : parseRanges(req.body?.ranges);
    if (!blocked && (!ranges || !ranges.length)) return res.status(422).json({ error: 'Add at least one time range with the start before the end, or mark the day unavailable.' });
    const uid = req.admin.userId;
    dbm.tx(db, () => {
      db.prepare('DELETE FROM date_overrides WHERE user_id = ? AND date = ?').run(uid, date);
      if (blocked) db.prepare('INSERT INTO date_overrides (user_id, date, blocked) VALUES (?, ?, 1)').run(uid, date);
      else { const ins = db.prepare('INSERT INTO date_overrides (user_id, date, start_min, end_min) VALUES (?, ?, ?, ?)'); for (const r of ranges) ins.run(uid, date, r.start, r.end); }
    });
    res.json({ ok: true });
  });

  app.delete('/api/admin/overrides/:date', (req, res) => {
    db.prepare('DELETE FROM date_overrides WHERE user_id = ? AND date = ?').run(req.admin.userId, req.params.date);
    res.json({ ok: true });
  });

  // A user's first meeting type is the starter link their dashboard was made with. It cannot be deleted,
  // so there is always at least one link; it can be turned off instead.
  const starterTypeId = uid => db.prepare('SELECT MIN(id) AS id FROM meeting_types WHERE user_id = ?').get(uid).id;
  // One of the signed-in user's meeting types (not deleted), or undefined.
  const ownType = (req, id) => db.prepare('SELECT * FROM meeting_types WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(Number(id), req.admin.userId);
  // isDefault: the type Schedule a meeting starts on (settings.default_type_id), only while it is on.
  app.get('/api/admin/types', (req, res) => {
    const starter = starterTypeId(req.admin.userId);
    const def = dbm.getSettings(db, req.admin.userId).default_type_id;
    res.json(db.prepare('SELECT * FROM meeting_types WHERE user_id = ? AND deleted_at IS NULL ORDER BY active DESC, id').all(req.admin.userId)
      .map(t => ({ ...typeView(t), deletable: t.id !== starter, isDefault: Boolean(t.active) && t.id === def })));
  });
  // Make one of this dashboard's links the one Schedule a meeting starts on. It must be on.
  app.put('/api/admin/types/:id/default', (req, res) => {
    const t = ownType(req, req.params.id);
    if (!t) return res.status(404).json({ error: 'Meeting type not found.' });
    if (!t.active) return res.status(409).json({ error: 'Turn this link on before making it the default.', code: 'inactive' });
    dbm.saveSettings(db, req.admin.userId, { default_type_id: t.id });
    res.json({ ok: true });
  });

  function validateType(b, existingId) {
    const fields = {};
    const title = String(b.title ?? '').trim();
    // Keep the type's private key when it is edited, so links already sent keep working.
    const key = (existingId && db.prepare('SELECT link_key FROM meeting_types WHERE id = ?').get(existingId)?.link_key) || dbm.newLinkKey();
    let readable = slugify(b.slug || title);
    if (readable.endsWith(`-${key}`)) readable = readable.slice(0, -(key.length + 1));
    readable = readable.slice(0, 60).replace(/-+$/, '');
    const slug = readable ? `${readable}-${key}` : '';
    if (!title || title.length > 80) fields.title = 'Enter a name up to 80 characters.';
    if (!slug) fields.slug = 'Use letters and numbers for the link.';
    else if (db.prepare('SELECT id FROM meeting_types WHERE slug = ? AND id IS NOT ?').get(slug, existingId ?? null)) fields.slug = 'Another meeting type already uses this link.';
    if (!intIn(b.durationMin, 5, 480)) fields.durationMin = 'Use 5 to 480 minutes.';
    if (!intIn(b.bufferMin ?? 0, 0, 240)) fields.bufferMin = 'Use 0 to 240 minutes.';
    const description = String(b.description ?? '').trim().slice(0, 500);
    // Where its meetings happen (src/bookings.js resolveFormat): 'choice' unless set otherwise. The address
    // is optional (blank: the host sends it) and kept when the link goes back to Google Meet.
    const format = b.format ?? 'choice';
    const address = String(b.address ?? '').trim();
    if (!TYPE_FORMATS.includes(format)) fields.format = 'Choose Google Meet, In person or Client chooses.';
    if (address.length > MAX_ADDRESS) fields.address = `Use ${MAX_ADDRESS} characters or fewer.`;
    return { fields, value: { title, slug, key, description, duration: b.durationMin, buffer: b.bufferMin ?? 0, active: b.active === undefined ? 1 : (b.active ? 1 : 0), format, address } };
  }

  app.post('/api/admin/types', (req, res) => {
    const { fields, value: v } = validateType(req.body || {});
    if (Object.keys(fields).length) return res.status(422).json({ error: 'Check the highlighted fields.', fields });
    const r = db.prepare('INSERT INTO meeting_types (user_id, slug, link_key, title, description, duration_min, buffer_min, active, format, address, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(req.admin.userId, v.slug, v.key, v.title, v.description, v.duration, v.buffer, v.active, v.format, v.address, Date.now());
    res.status(201).json(typeView(db.prepare('SELECT * FROM meeting_types WHERE id = ?').get(r.lastInsertRowid)));
  });

  app.put('/api/admin/types/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!ownType(req, id)) return res.status(404).json({ error: 'Meeting type not found.' });
    const { fields, value: v } = validateType(req.body || {}, id);
    if (Object.keys(fields).length) return res.status(422).json({ error: 'Check the highlighted fields.', fields });
    db.prepare('UPDATE meeting_types SET slug = ?, title = ?, description = ?, duration_min = ?, buffer_min = ?, active = ?, format = ?, address = ? WHERE id = ?')
      .run(v.slug, v.title, v.description, v.duration, v.buffer, v.active, v.format, v.address, id);
    res.json(typeView(db.prepare('SELECT * FROM meeting_types WHERE id = ?').get(id)));
  });

  // Deleting hides the link and turns it off for good. Bookings made through it stay booked and keep
  // their title in Bookings, Activity and emails.
  app.delete('/api/admin/types/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!ownType(req, id)) return res.status(404).json({ error: 'Meeting type not found.' });
    if (id === starterTypeId(req.admin.userId)) return res.status(409).json({ error: 'The first booking link cannot be deleted. Turn it off instead.' });
    db.prepare('UPDATE meeting_types SET active = 0, deleted_at = ? WHERE id = ?').run(Date.now(), id);
    res.json({ ok: true });
  });

  app.post('/api/admin/types/:id/send-link', async (req, res) => {
    const t = ownType(req, req.params.id);
    if (!t || !t.active) return res.status(404).json({ error: 'Turn this meeting type on before sending its link.' });
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(422).json({ error: 'Enter a valid email address.', fields: { email: 'Enter a valid email address.' } });
    const id = mailer.enqueue(db, { userId: req.admin.userId, kind: 'invite_link', to: email, payload: {
      title: t.title, duration: t.duration_min, url: links.bookingUrl(t), format: t.format, address: t.address,
      name: String(req.body?.name ?? '').trim().slice(0, 100), message: String(req.body?.message ?? '').trim().slice(0, 1000),
    } });
    await mailer.processDue(db);
    const n = db.prepare('SELECT status, simulated, last_error FROM notifications WHERE id = ?').get(id);
    res.json({ status: n.status, simulated: Boolean(n.simulated), error: n.last_error });
  });

  app.get('/api/admin/availability', (req, res) => {
    const t = ownType(req, req.query.typeId);
    if (!t) return res.status(404).json({ error: 'Meeting type not found.' });
    return availability(req, res, { typeRow: t, ignoreNotice: true });
  });

  // One user's bookings for the panel: the dashboard's own, plus (read-only) the meetings of other
  // dashboards that invited this dashboard's Google account as a co-host (`cohosted` = 1; its email is
  // `users.email` or the connected account's, either may differ after Change account). `q` searches
  // client name, email, reason and co-host emails.
  function findBookings({ userId, view, q, limit }) {
    const now = Date.now();
    const where = { upcoming: `b.status = 'confirmed' AND b.end_utc >= ${now}`,
                    past: `b.status = 'confirmed' AND b.end_utc < ${now}`,
                    cancelled: `b.status = 'cancelled'`,
                    all: '1 = 1' }[view];
    const order = { upcoming: 'b.start_utc ASC', past: 'b.start_utc DESC', cancelled: 'b.cancelled_at DESC', all: 'b.start_utc DESC' }[view];
    const term = String(q ?? '').trim().toLowerCase().slice(0, 100);
    const like = `%${term.replace(/[\\%_]/g, c => '\\' + c)}%`;
    const search = term ? ` AND (lower(b.client_name) LIKE ? ESCAPE '\\' OR lower(b.client_email) LIKE ? ESCAPE '\\' OR lower(b.notes) LIKE ? ESCAPE '\\' OR lower(b.cohosts) LIKE ? ESCAPE '\\')` : '';
    return db.prepare(`SELECT b.*, t.title, t.slug, (b.user_id <> ?) AS cohosted
                       FROM bookings b JOIN meeting_types t ON t.id = b.meeting_type_id
                       WHERE (b.user_id = ? OR EXISTS (SELECT 1 FROM json_each(b.cohosts) j WHERE j.value IN (
                               SELECT email FROM users WHERE id = ? UNION SELECT email FROM google_connections WHERE user_id = ?)))
                         AND ${where}${search} ORDER BY ${order} LIMIT ${limit}`)
      .all(userId, userId, userId, userId, ...(term ? [like, like, like, like] : []));
  }
  // Who hosts a meeting this dashboard is a co-host of (the row's "Host" line, the CSV's Your role).
  const hostOf = b => mailer.hostIdentity(b.user_id, dbm.getSettings(db, b.user_id));
  function listView(b, settings) {
    const v = adminBookingView(b, settings);
    if (!b.cohosted) return v;
    const { name, email } = hostOf(b);
    return { ...v, cohosted: true, host: { name, email } };
  }
  const bookingViewParam = v => (['upcoming', 'past', 'cancelled', 'all'].includes(v) ? v : 'upcoming');

  app.get('/api/admin/bookings', (req, res) => {
    const s = dbm.getSettings(db, req.admin.userId);
    const rows = findBookings({ userId: req.admin.userId, view: bookingViewParam(req.query.view), q: req.query.q, limit: 500 });
    res.json(rows.map(b => listView(b, s)));
  });

  // The suggestions under the Co-hosts field in Schedule a meeting: the co-hosts of this dashboard's
  // meetings, plus the ones added there by hand (cohost_saved), most recently used or added first.
  app.get('/api/admin/cohosts', (req, res) => res.json(recentCohosts(req.admin.userId)));
  function recentCohosts(uid) {
    // An invited address removed from the suggestions stays out until a newer booking invites it again.
    // Newest use or hand-added first; two bookings in the same millisecond keep booking order.
    return db.prepare(`WITH used AS (
                         SELECT j.value AS email, MAX(b.id) AS last_booking, MAX(b.created_at) AS at FROM bookings b, json_each(b.cohosts) j
                         WHERE b.user_id = ? GROUP BY j.value
                         HAVING last_booking > COALESCE((SELECT h.upto_booking_id FROM cohost_hidden h WHERE h.user_id = ? AND h.email = j.value), 0))
                       SELECT email, MAX(at) AS at, MAX(last_booking) AS last_booking
                       FROM (SELECT email, at, last_booking FROM used UNION ALL SELECT email, saved_at, 0 FROM cohost_saved WHERE user_id = ?)
                       GROUP BY email ORDER BY at DESC, last_booking DESC, email LIMIT 50`).all(uid, uid, uid).map(r => r.email);
  }
  // Teammates for the Co-hosts field: the 4XBO Portal's Employees (name and email) whose name, email or
  // role matches q, asked of the portal with this person's own portal cookie (crm.people). The host's
  // own addresses are left out: a host is never their own co-host.
  app.get('/api/admin/people', async (req, res) => {
    const uid = req.admin.userId;
    const q = String(req.query.q ?? '').trim().slice(0, 60);
    let found;
    try { found = await crm.people(auth.readCookie(req, config.crm.sessionCookie) || '', q); }
    catch (e) {
      console.error('[portal] could not list employees:', e.message);
      return res.status(503).json({ error: 'Could not reach 4XBO Portal for the team list. Type the email instead.' });
    }
    const own = new Set(db.prepare('SELECT email FROM users WHERE id = ? UNION SELECT email FROM google_connections WHERE user_id = ?')
      .all(uid, uid).map(r => String(r.email || '').toLowerCase()));
    res.json(found.filter(p => !own.has(p.email)));
  });
  // Keep an address typed into Co-hosts as a suggestion now, before any meeting invites it. Adding one
  // removed earlier brings it back.
  app.post('/api/admin/cohosts', (req, res) => {
    const uid = req.admin.userId;
    const [email] = validateCohosts([req.body?.email]);
    if (!email) throw new BookingError(422, 'invalid', 'Check the highlighted fields.');
    db.prepare(`INSERT INTO cohost_saved (user_id, email, saved_at) VALUES (?, ?, ?)
                ON CONFLICT (user_id, email) DO UPDATE SET saved_at = excluded.saved_at`).run(uid, email, Date.now());
    db.prepare('DELETE FROM cohost_hidden WHERE user_id = ? AND email = ?').run(uid, email);
    res.status(201).json(recentCohosts(uid));
  });
  // Remove one address from this dashboard's suggestions. Meetings it was invited to are not changed.
  app.delete('/api/admin/cohosts/:email', (req, res) => {
    const uid = req.admin.userId;
    const email = String(req.params.email).trim().toLowerCase();
    const upto = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM bookings WHERE user_id = ?').get(uid).id;
    db.prepare(`INSERT INTO cohost_hidden (user_id, email, upto_booking_id, hidden_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (user_id, email) DO UPDATE SET upto_booking_id = excluded.upto_booking_id, hidden_at = excluded.hidden_at`)
      .run(uid, email, upto, Date.now());
    db.prepare('DELETE FROM cohost_saved WHERE user_id = ? AND email = ?').run(uid, email);
    res.json(recentCohosts(uid));
  });

  // Every booking with every field, for a spreadsheet. Times are in the host time zone.
  app.get('/api/admin/bookings.csv', (req, res) => {
    const s = dbm.getSettings(db, req.admin.userId);
    const tz = s.timezone;
    const when = ms => (ms ? `${T.dateInTz(ms, tz)} ${T.toHHMM(T.minutesInTz(ms, tz))}` : '');
    // Quote every cell; a leading = + - @ is prefixed so spreadsheets do not run it as a formula.
    const cell = v => { let x = String(v ?? ''); if (/^[=+\-@\t\r]/.test(x)) x = `'${x}`; return `"${x.replace(/"/g, '""')}"`; };
    const head = ['Meeting date', 'Start', 'End', 'Meeting type', 'Client name', 'Client email', 'Client time zone', 'Reason', 'Status', 'Booked via', 'Booked at', 'Cancelled by', 'Cancelled at', 'Meet link', 'Co-hosts', 'Format', 'Address', 'Map', 'Your role'];
    const lines = findBookings({ userId: req.admin.userId, view: bookingViewParam(req.query.view || 'all'), q: req.query.q, limit: 100000 }).map(b => [
      T.dateInTz(b.start_utc, tz), T.toHHMM(T.minutesInTz(b.start_utc, tz)), T.toHHMM(T.minutesInTz(b.end_utc, tz)),
      b.title, b.client_name, b.client_email, b.client_timezone, b.notes, b.status,
      b.source === 'link' ? 'Booking link' : 'Admin panel', when(b.created_at), b.cancelled_by || '', when(b.cancelled_at), b.meet_link || '', cohostsOf(b).join(', '),
      b.format === 'in_person' ? 'In person' : 'Google Meet', b.location, b.location_geo ? mailer.mapsUrl(b.location, b.location_geo) : '',
      b.cohosted ? `Co-host (host: ${(h => [h.name, h.email].filter(Boolean).join(', '))(hostOf(b))})` : 'Host',
    ].map(cell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="bookings-${T.dateInTz(Date.now(), tz)}.csv"`);
    // Leading byte-order mark so Excel reads the file as UTF-8 (names with accents, the rupee sign).
    res.send(String.fromCharCode(0xFEFF) + [head.map(cell).join(','), ...lines].join('\r\n') + '\r\n');
  });

  // Activity feed of one dashboard, newest first: bookings made, cancelled and moved, and booking links emailed.
  app.get('/api/admin/activity', (req, res) => {
    const uid = req.admin.userId;
    const s = dbm.getSettings(db, uid);
    const rows = db.prepare(`
      SELECT * FROM (
      SELECT 'booked' AS kind, b.created_at AS at, b.id AS booking_id, b.client_name AS name, b.client_email AS email,
             b.source AS by, b.start_utc, b.end_utc, t.title, b.notes, b.status
        FROM bookings b JOIN meeting_types t ON t.id = b.meeting_type_id WHERE b.user_id = ?
      UNION ALL
      SELECT 'cancelled', b.cancelled_at, b.id, b.client_name, b.client_email, b.cancelled_by, b.start_utc, b.end_utc, t.title, b.notes, b.status
        FROM bookings b JOIN meeting_types t ON t.id = b.meeting_type_id WHERE b.user_id = ? AND b.cancelled_at IS NOT NULL
      UNION ALL
      SELECT 'rescheduled', b.rescheduled_at, b.id, b.client_name, b.client_email, COALESCE(b.rescheduled_by, 'admin'), b.start_utc, b.end_utc, t.title, b.notes, b.status
        FROM bookings b JOIN meeting_types t ON t.id = b.meeting_type_id WHERE b.user_id = ? AND b.rescheduled_at IS NOT NULL
      UNION ALL
      SELECT 'link_sent', n.send_at, NULL, json_extract(n.payload, '$.name'), n.to_email, 'admin', NULL, NULL, json_extract(n.payload, '$.title'), NULL, n.status
        FROM notifications n WHERE n.user_id = ? AND n.kind = 'invite_link'
      ) ORDER BY at DESC, kind = 'cancelled' DESC LIMIT 300`).all(uid, uid, uid, uid);
    res.json(rows.map(r => ({
      kind: r.kind, at: new Date(r.at).toISOString(), bookingId: r.booking_id, name: r.name || '', email: r.email, by: r.by,
      start: r.start_utc ? new Date(r.start_utc).toISOString() : null, end: r.end_utc ? new Date(r.end_utc).toISOString() : null,
      title: r.title, reason: r.notes, status: r.status, hostTimezone: s.timezone,
    })));
  });

  app.post('/api/admin/bookings', async (req, res) => {
    const { typeId, start, name, email, notes, timezone, cohosts, format, location } = req.body || {};
    const b = await createBooking(db, { typeId: Number(typeId), userId: req.admin.userId, start, client: { name, email, notes, timezone }, cohosts, meeting: { format, location }, source: 'admin' });
    res.status(201).json(adminBookingView(b, dbm.getSettings(db, req.admin.userId)));
  });

  // Reschedule: times for moving this booking (published hours, no minimum notice, its own length and
  // gap; plus `outside`, the other free half hours of the day), then the move itself.
  // One of the signed-in user's bookings, or undefined.
  const ownBooking = (req, id) => { const b = mailer.loadBooking(db, Number(id)); return b && b.user_id === req.admin.userId ? b : undefined; };

  app.get('/api/admin/bookings/:id/availability', (req, res) => {
    const b = ownBooking(req, req.params.id);
    if (!b || b.status !== 'confirmed') return res.status(404).json({ error: 'Booking not found.' });
    const t = db.prepare('SELECT * FROM meeting_types WHERE id = ?').get(b.meeting_type_id);
    const typeRow = { ...t, duration_min: Math.round((b.end_utc - b.start_utc) / MIN), buffer_min: b.buffer_min };
    return availability(req, res, { typeRow, ignoreNotice: true, moving: b });
  });

  app.post('/api/admin/bookings/:id/reschedule', async (req, res) => {
    const b = ownBooking(req, req.params.id);
    if (!b) return res.status(404).json({ error: 'Booking not found.' });
    const out = await rescheduleBooking(db, b, req.body?.start);
    res.json(adminBookingView(out, dbm.getSettings(db, req.admin.userId)));
  });

  app.post('/api/admin/bookings/:id/cancel', async (req, res) => {
    const b = ownBooking(req, req.params.id);
    if (!b) return res.status(404).json({ error: 'Booking not found.' });
    const out = await cancelBooking(db, b, 'admin');
    res.json(adminBookingView(out, dbm.getSettings(db, req.admin.userId)));
  });

  // Instant meeting: a Google Meet that starts now on the signed-in user's own calendar, for the host to
  // join and share by hand. Not a booking: no client, no emails, no reminders; it is kept in
  // instant_meetings and listed with the bookings (GET /api/admin/instant-meetings). The event's busy
  // hour keeps that user's booking links off it (freeBusy). Never a fake link (invariant 3): simulation
  // mode refuses, and an event Google gave no link for is deleted rather than left behind.
  const INSTANT_MIN = 60;
  app.post('/api/admin/instant-meeting', async (req, res) => {
    const uid = req.admin.userId;
    if (!google.connected(uid)) throw new BookingError(409, 'simulation', 'Simulation mode: connect a Google account to start an instant meeting.');
    const startUtc = Date.now(), endUtc = startUtc + INSTANT_MIN * MIN;
    let ev;
    try {
      ev = await google.createMeetEvent(uid, { title: 'Instant meeting', description: 'Started from 4XBO Meetings.', startUtc, endUtc });
    } catch (e) {
      console.error('[google] instant meeting failed', e.message);
      throw new BookingError(502, 'calendar_failed', 'We could not create the Google Meet. Try again.');
    }
    const meetLink = ev.meetLink || await google.fetchMeetLink(uid, ev.eventId).catch(() => null);
    if (!meetLink) {
      google.cancelEvent(uid, ev.eventId).catch(e => console.error('[google] cleanup of instant meeting failed', e.message));
      throw new BookingError(502, 'meet_pending', 'Google did not give a Meet link in time. Try again.');
    }
    const id = Number(db.prepare(`INSERT INTO instant_meetings (user_id, calendar_event_id, meet_link, start_utc, end_utc, created_at)
                                   VALUES (?, ?, ?, ?, ?, ?)`).run(uid, ev.eventId ?? null, meetLink, startUtc, endUtc, Date.now()).lastInsertRowid);
    res.status(201).json({ id, meetLink, start: new Date(startUtc).toISOString(), end: new Date(endUtc).toISOString(), durationMin: INSTANT_MIN });
  });

  const instantView = m => ({
    id: m.id, kind: 'instant', meetLink: m.meet_link, status: m.status,
    start: new Date(m.start_utc).toISOString(), end: new Date(m.end_utc).toISOString(),
    createdAt: new Date(m.created_at).toISOString(), cancelledAt: m.cancelled_at ? new Date(m.cancelled_at).toISOString() : null,
  });
  // The instant meetings of one dashboard, in the same views as Bookings. They have no client, name or
  // reason, so a search finds none.
  app.get('/api/admin/instant-meetings', (req, res) => {
    const view = bookingViewParam(req.query.view);
    if (String(req.query.q ?? '').trim()) return res.json([]);
    const now = Date.now();
    const where = { upcoming: `status = 'confirmed' AND end_utc >= ${now}`, past: `status = 'confirmed' AND end_utc < ${now}`,
                    cancelled: `status = 'cancelled'`, all: '1 = 1' }[view];
    const order = { upcoming: 'start_utc ASC', past: 'start_utc DESC', cancelled: 'cancelled_at DESC', all: 'start_utc DESC' }[view];
    res.json(db.prepare(`SELECT * FROM instant_meetings WHERE user_id = ? AND ${where} ORDER BY ${order} LIMIT 500`).all(req.admin.userId).map(instantView));
  });

  // Cancel an instant meeting: its Calendar event is deleted (which frees the hour for booking links)
  // and the row stays, cancelled. Nobody is emailed: it never had guests.
  app.post('/api/admin/instant-meetings/:id/cancel', async (req, res) => {
    const uid = req.admin.userId;
    const m = db.prepare('SELECT * FROM instant_meetings WHERE id = ? AND user_id = ?').get(Number(req.params.id), uid);
    if (!m) return res.status(404).json({ error: 'Meeting not found.' });
    if (m.status !== 'confirmed') throw new BookingError(409, 'already_cancelled', 'This meeting is already cancelled.');
    try { await google.cancelEvent(uid, m.calendar_event_id); }
    catch (e) { console.error('[google] cancel of instant meeting failed', e.message); throw new BookingError(502, 'calendar_failed', 'We could not update Google Calendar. The meeting is still on. Try again.'); }
    // Conditional (invariant 10): another tab may have cancelled it while Google was working.
    db.prepare(`UPDATE instant_meetings SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'confirmed'`).run(Date.now(), m.id);
    res.json(instantView(db.prepare('SELECT * FROM instant_meetings WHERE id = ?').get(m.id)));
  });

  app.get('/api/admin/emails', (req, res) => {
    res.json(db.prepare(`SELECT n.id, n.kind, n.to_email, n.send_at, n.status, n.attempts, n.last_error, n.subject, n.sent_at, n.simulated, n.booking_id
                         FROM notifications n WHERE n.user_id = ? ORDER BY CASE n.status WHEN 'pending' THEN 0 ELSE 1 END, COALESCE(n.sent_at, n.send_at) DESC LIMIT 150`).all(req.admin.userId)
      .map(n => ({ ...n, simulated: Boolean(n.simulated), send_at: new Date(n.send_at).toISOString(), sent_at: n.sent_at ? new Date(n.sent_at).toISOString() : null })));
  });

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // ---------- Pages ----------
  app.use('/css', express.static(pub('css'), { index: false }));
  app.use('/js', express.static(pub('js'), { index: false }));
  app.use('/img', express.static(pub('img'), { index: false }));
  // No public home page: the site root opens the admin panel (on the clients' host it is a 404). Clients
  // only use booking links (<ending>-<link_key>, or the older /book/<slug>) and /cancel/<token> links. 302 (not
  // 301) so browsers do not cache the redirect for good.
  app.get('/', (req, res) => res.redirect(302, `${BASE}/admin`));
  const bookPage = page('book.html', 200, 'client');
  app.get('/book/:slug', bookPage);
  app.get('/cancel/:token', page('cancel.html', 200, 'client'));
  app.get('/reschedule/:token', page('reschedule.html', 200, 'client'));
  // The panel only with a session; otherwise (signed out of the portal) a page that points to the
  // portal's sign-in, at the same address. no-store, so Back after signing out does not show the panel
  // from the browser cache.
  const adminPage = page('admin.html'), portalPage = page('portal.html');
  app.get('/admin', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    (auth.currentAdmin(req, res) ? adminPage : portalPage)(req, res);
  });

  // ---------- Connect Google ----------
  // Step two after signing in: the user picks a Google account and allows Calendar and Gmail. That
  // account then holds their meetings and sends their emails. For a portal user without a dashboard it
  // also says whose dashboard this is: the one made with (or connected to) that Google account, made now
  // the first time. Every outcome goes back to the portal page that holds the panel (CRM_RETURN_PATH) as
  // ?google=<result>, which hands the result on to it. Signed out, both routes go to the portal sign-in.
  const toPanel = (res, query = '') => res.redirect(302, `${config.crm.returnPath}${query}`);
  const googleResult = (res, result) => toPanel(res, `?google=${result}`);
  const authLimit = rateLimit({ max: 30, windowMs: 10 * MIN });
  const NO_KEY = 'TOKEN_KEY is missing (MEET_TOKEN_KEY in the portal\'s backend/.env), so the Google sign-in cannot be saved. Add 64 hex characters, restart, and connect again.';

  app.get('/auth/google', authLimit, (req, res) => {
    if (!google.hasClient()) return googleResult(res, 'no-client');
    const hint = String(req.query.hint || '');
    const loginHint = /^[^\s@]{1,100}@[^\s@]{1,100}$/.test(hint) ? hint : undefined;
    // Google returns to PUBLIC_BASE_URL, so the round trip has to start there or the state cookie would
    // sit on another host (127.0.0.1 instead of localhost). One hop only (r=1), so a proxy that hides the
    // public host cannot cause a redirect loop. The session cookie is per host too, so on the public
    // host the admin may have to sign in once more.
    if (`${req.protocol}://${req.get('host')}` !== ownOrigin && !req.query.r)
      return res.redirect(302, `${config.publicBaseUrl}/auth/google?${new URLSearchParams({ ...(loginHint ? { hint: loginHint } : {}), r: '1' })}`);
    // Connect Google only for someone signed in to the portal, never as a sign-in.
    const me = auth.currentAdmin(req);
    if (!me) return res.redirect(302, config.crm.loginPath);
    if (!vault.hasKey()) { google.setSetupError(me.userId, NO_KEY); return googleResult(res, 'no-key'); }
    const { state, nonce, verifier } = auth.startOAuth(req, res);
    res.redirect(302, google.authUrl({ state, nonce, loginHint, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }));
  });

  app.get('/auth/google/callback', authLimit, async (req, res) => {
    const me = auth.currentAdmin(req);
    if (!me) return res.redirect(302, config.crm.loginPath);
    const pending = auth.finishOAuth(req, res, String(req.query.state || ''));
    if (!pending) return googleResult(res, 'expired');
    if (req.query.error) return googleResult(res, req.query.error === 'access_denied' ? 'denied' : 'failed');
    let body, claims;
    try {
      body = await google.exchangeCode({ code: String(req.query.code || ''), verifier: pending.verifier });
      claims = await google.verifyIdToken(body.id_token, { nonce: pending.nonce });
    } catch (e) {
      console.error('[google] Connect Google failed:', e.message);
      google.setSetupError(me.userId, `Google did not connect: ${e.message}`);
      return googleResult(res, 'failed');
    }

    const email = String(claims.email || '').toLowerCase();
    const granted = String(body.scope || '').split(' ');
    const full = Boolean(body.refresh_token) && google.SCOPES.every(s => granted.includes(s));
    const verified = Boolean(email) && (claims.email_verified === true || claims.email_verified === 'true');
    // The dashboard that runs on this Google account, if any. Its grant is never handed back: revoking
    // it can end the whole grant, and with it the token that dashboard runs on (invariant 11).
    const connectedTo = google.userOfAccount(email);
    const handBack = () => (connectedTo == null ? revokeQuietly(body.refresh_token || body.access_token) : null);
    // This Google account's dashboard: the one made with it, else the one connected to it.
    const own = () => dbm.userByEmail(db, email)?.id ?? connectedTo;

    let userId = me.userId, welcome = null;
    if (!verified || !full) {
      await handBack();
      google.setSetupError(userId, !verified
        ? 'Google has not verified the email address of that account. Connect a different Google account.'
        : 'Google did not give every permission. Click Continue with Google again and tick all the boxes: calendar events, free and busy times, and sending email.');
      return googleResult(res, verified ? 'partial' : 'unverified');
    }
    if (!vault.hasKey()) { google.setSetupError(userId, NO_KEY); return googleResult(res, 'no-key'); }

    if (userId == null) {
      // A portal user's first Connect Google: this Google account's dashboard, made now if it has none.
      // This portal user works on it from here on.
      userId = own();
      welcome = userId == null ? 'new' : 'back';
      if (userId == null) userId = dbm.createUser(db, { email, hostName: claims.name }).id;
      crm.link(me.crmUserId, userId);
      // Its own dashboard already runs on another Google account that works: keep that one.
      const account = google.status(userId).account;
      if (welcome === 'back' && !google.required(userId) && email !== account) {
        await handBack();
        return toPanel(res, '?welcome=back');
      }
    }
    if (connectedTo != null && connectedTo !== userId) {
      // Change account to a Google account another dashboard runs on.
      google.setSetupError(userId, 'That Google account is connected to another dashboard here. Choose a different Google account.');
      return toPanel(res, `?google=taken${welcome ? `&welcome=${welcome}` : ''}`);
    }

    // A different account before this one: its token is revoked, this dashboard no longer uses it.
    await revokeQuietly(google.saveConnection(userId, { email, sub: claims.sub, name: claims.name, refreshToken: body.refresh_token }));
    const result = (await google.checkConnection(userId)).ok ? 'connected' : 'check-failed';
    toPanel(res, `?google=${result}${welcome ? `&welcome=${welcome}` : ''}`);
  });
  app.get('/terms', page('terms.html', 200, 'client'));
  app.get('/privacy', page('privacy.html', 200, 'client'));
  app.get('/:key', (req, res, next) => (links.linkKeyOf(req.params.key) ? bookPage(req, res) : next()));
  app.use(notFoundPage);

  app.use((err, req, res, next) => {
    if (err instanceof BookingError) return res.status(err.status).json({ error: err.message, code: err.code, fields: err.fields });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request body is not valid JSON.' });
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server. Try again.' });
  });
  return app;
}

if (require.main === module) {
  const db = dbm.open(config.dbPath);
  google.useDb(db); // before the mail worker's first pass, so it sees a connection saved in Settings
  mailer.startWorker(db);
  createApp(db).listen(config.port, config.listenHost, () => {
    console.log(`Meet scheduler running at http://localhost:${config.port}`);
    console.log(`  Admin panel: ${config.publicBaseUrl}/admin, inside 4XBO Portal at ${config.crm.returnPath}; sign-in checked with ${config.crm.apiUrl}`);
    console.log(`  Client links: ${links.clientBase()}/<link ending>-<key>${links.separate() ? ' (a host of their own; the panel is not reachable there)' : ' (set CLIENT_BASE_URL to give clients an address without the portal\'s)'}`);
    console.log(`  Listening on ${config.listenHost}${config.listenHost === '127.0.0.1' ? ' (this computer only; set LISTEN_HOST to open it to the network)' : ''}`);
    const users = db.prepare('SELECT id FROM users').all();
    const live = users.filter(u => google.connected(u.id)).length;
    console.log(`  Dashboards: ${users.length}`);
    console.log(`  Google: ${!google.hasClient() ? 'NOT set up, simulation mode (no real Meet links, emails are logged only)'
      : `${live} of ${users.length} dashboards connected (real Meet links and Gmail). A portal user's first Connect Google opens that account's dashboard.`}`);
    if (!google.hasClient()) console.warn('  Connect Google is off: set MEET_GOOGLE_CLIENT_ID and MEET_GOOGLE_CLIENT_SECRET in the portal\'s backend/.env (docs/GOOGLE-SETUP.md). The panel runs in simulation mode with a dashboard for each portal user.');
    if (!vault.hasKey()) console.warn('  TOKEN_KEY is not set (MEET_TOKEN_KEY in the portal\'s backend/.env): a Google account cannot be connected.');
  });
}

module.exports = { createApp };
