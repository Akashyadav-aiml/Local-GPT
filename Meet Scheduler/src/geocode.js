'use strict';
// Addresses for the booking page's in-person address picker (public/js/place-picker.js): text to places
// (search) and a map point to an address (reverse), through a Nominatim-compatible service
// (config.map.geocoderUrl; OpenStreetMap's public Nominatim by default). Its usage policy
// (https://operations.osmfoundation.org/policies/nominatim/) allows at most one request a second, from
// an app that names itself, and no search-as-you-type. So the page asks only on Search or when the pin
// stops, every request leaves this process one at a time at least GAP_MS apart, answers are cached, and
// the User-Agent names the app and the address clients use. Failures are a 503 the page shows inline;
// typing the address always works without this.
const config = require('./config');
const { version } = require('../package.json');
const { BookingError } = require('./bookings');

const GAP_MS = 1100;
const TIMEOUT_MS = 8000;
const MAX_WAITING = 20;
const CACHE_MAX = 500;
const CACHE_MS = 24 * 3600 * 1000;
const MAX_LABEL = 300; // bookings.MAX_ADDRESS: a picked address must fit the field

const unavailable = () => new BookingError(503, 'geocoder_unavailable', 'Address search is not available right now. Type the address instead.');

const cache = new Map();
function cached(key) {
  const hit = cache.get(key);
  if (!hit) return undefined;
  cache.delete(key);
  if (hit.until < Date.now()) return undefined;
  cache.set(key, hit); // most recently used last
  return hit.value;
}
function remember(key, value) {
  cache.set(key, { value, until: Date.now() + CACHE_MS });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

// One request at a time, GAP_MS apart, for every client of this (single) process.
let chain = Promise.resolve();
let nextAt = 0;
let waiting = 0;
function throttled(fn) {
  if (waiting >= MAX_WAITING) return Promise.reject(unavailable());
  waiting++;
  const run = chain.then(async () => {
    const wait = nextAt - Date.now();
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    nextAt = Date.now() + GAP_MS;
    return fn();
  });
  chain = run.catch(() => {});
  return run.finally(() => { waiting--; });
}

const userAgent = () => `${config.companyName.replace(/[^\w.-]+/g, '')}-Meetings/${version} (+${config.clientBaseUrl || config.publicBaseUrl})`;

async function get(path, params, lang) {
  if (!config.map.geocoderUrl) throw unavailable();
  let res;
  try {
    res = await fetch(`${config.map.geocoderUrl}${path}?${new URLSearchParams({ format: 'jsonv2', ...params })}`, {
      headers: { 'User-Agent': userAgent(), 'Accept-Language': lang, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    console.error('[geocode] request failed', e.message);
    throw unavailable();
  }
  if (!res.ok) { console.error('[geocode] answered', res.status); throw unavailable(); }
  return res.json();
}

// A long place name cut at a comma so it fits the address field.
function fit(label) {
  const s = String(label || '').trim();
  if (s.length <= MAX_LABEL) return s;
  let out = '';
  for (const part of s.split(', ')) {
    const next = out ? `${out}, ${part}` : part;
    if (next.length > MAX_LABEL) break;
    out = next;
  }
  return out || s.slice(0, MAX_LABEL);
}

// The language to name places in: the first of the browser's Accept-Language, if it looks like one.
function language(header) {
  const first = String(header || '').split(',')[0].split(';')[0].trim();
  return /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$/.test(first) ? first : 'en';
}

/** Places matching q: [{ label, lat, lng }], at most 5. */
async function search(q, lang = 'en') {
  const key = `s|${lang}|${q.toLowerCase()}`;
  const hit = cached(key);
  if (hit) return hit;
  const rows = await throttled(() => get('/search', { q, limit: '5', addressdetails: '0' }, lang));
  const places = (Array.isArray(rows) ? rows : [])
    .map(r => ({ label: fit(r.display_name), lat: Number(r.lat), lng: Number(r.lon) }))
    .filter(p => p.label && Number.isFinite(p.lat) && Number.isFinite(p.lng));
  remember(key, places);
  return places;
}

/** The address at a point, '' when there is none (the sea, a place without data). */
async function reverse(lat, lng, lang = 'en') {
  const la = lat.toFixed(5), ln = lng.toFixed(5); // about a metre: pins that close share an answer
  const key = `r|${lang}|${la},${ln}`;
  const hit = cached(key);
  if (hit !== undefined) return hit;
  const r = await throttled(() => get('/reverse', { lat: la, lon: ln, zoom: '18' }, lang));
  const label = r && !r.error ? fit(r.display_name) : '';
  remember(key, label);
  return label;
}

module.exports = { search, reverse, language };
