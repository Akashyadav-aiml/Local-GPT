'use strict';
// The booking page's address picker API (/api/public/places, src/geocode.js) against a stand-in for
// Nominatim: only for a link where the client gives the address, answers mapped and cut to fit the
// address field, the service's one-request-a-second limit kept across clients, repeats cached, the app
// named in the User-Agent, and an outage a 503 the page can show.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { start } = require('./helpers');
const config = require('../src/config');

// A stand-in geocoder: records each request (path, query, headers, time) and answers from `reply`.
function fakeGeocoder() {
  const hits = [];
  let reply = (path, q) => (path === '/search'
    ? [{ display_name: `${q.get('q')}, Bandra West, Mumbai, Maharashtra, 400050, India`, lat: '19.0596', lon: '72.8295' }, { display_name: 'no point', lat: 'x', lon: '1' }]
    : { display_name: `Point ${q.get('lat')},${q.get('lon')}, Mumbai` });
  let status = 200;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    hits.push({ path: u.pathname, q: u.searchParams, headers: req.headers, at: Date.now() });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(status === 200 ? JSON.stringify(reply(u.pathname, u.searchParams)) : '{}');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({
    hits, url: `http://127.0.0.1:${server.address().port}`,
    set: (s, fn) => { status = s; if (fn) reply = fn; },
    close: () => new Promise(c => server.close(c)),
  })));
}

test('the address picker searches and names the pin, only for a link where the client gives the address', async () => {
  const s = await start();
  const geo = await fakeGeocoder();
  const off = config.map.geocoderUrl;
  config.map.geocoderUrl = geo.url;
  try {
    const office = (await s.call('POST', '/api/admin/types', { title: 'Office visit', durationMin: 30, bufferMin: 0, format: 'in_person', address: '12 Marine Drive' })).body;
    const meet = (await s.call('POST', '/api/admin/types', { title: 'Call', durationMin: 30, bufferMin: 0, format: 'meet' })).body;
    for (const type of [office.slug, meet.slug, 'nope-000000000000', ''])
      assert.equal((await s.call('GET', `/api/public/places?type=${type}&q=Pali+Hill`)).status, 404, type);
    assert.equal((await s.call('GET', `/api/public/places?type=${s.slug}&q=ab`)).status, 400, 'too short to search');
    for (const p of ['lat=91&lng=0', 'lat=&lng=1', 'lat=a&lng=1', 'lng=1'])
      assert.equal((await s.call('GET', `/api/public/places/reverse?type=${s.slug}&${p}`)).status, 400, p);
    assert.equal(geo.hits.length, 0, 'refused requests never reach the geocoder');

    const found = await s.call('GET', `/api/public/places?type=${s.slug}&q=Pali%20Hill`, null, { 'Accept-Language': 'hi-IN,en;q=0.8' });
    assert.equal(found.status, 200, found.text);
    assert.deepEqual(found.body.places, [{ label: 'Pali Hill, Bandra West, Mumbai, Maharashtra, 400050, India', lat: 19.0596, lng: 72.8295 }], 'a place without a point is dropped');
    const [first] = geo.hits;
    assert.deepEqual([first.path, first.q.get('q'), first.q.get('format'), first.headers['accept-language']], ['/search', 'Pali Hill', 'jsonv2', 'hi-IN']);
    assert.match(first.headers['user-agent'], /^4XBO-Meetings\/\d+\.\d+\.\d+ \(\+http:\/\/test\.local\)$/, 'the app names itself');
    await s.call('GET', `/api/public/places?type=${s.slug}&q=pali%20hill`, null, { 'Accept-Language': 'hi-IN' });
    assert.equal(geo.hits.length, 1, 'a repeated search is answered from the cache');

    // Two pins at once: the geocoder sees them one after the other, at least a second apart.
    const [a, b] = await Promise.all([
      s.call('GET', `/api/public/places/reverse?type=${s.slug}&lat=19.06&lng=72.82`),
      s.call('GET', `/api/public/places/reverse?type=${s.slug}&lat=19.07&lng=72.83`),
    ]);
    assert.deepEqual([a.body.label, b.body.label], ['Point 19.06000,72.82000, Mumbai', 'Point 19.07000,72.83000, Mumbai']);
    const [r1, r2] = geo.hits.slice(-2);
    assert.ok(r2.at - r1.at >= 1000, `requests ${r2.at - r1.at} ms apart`);
    // A long name is cut at a comma to fit the address field.
    geo.set(200, () => ({ display_name: Array.from({ length: 40 }, (_, i) => `Part number ${i}`).join(', ') }));
    const long = (await s.call('GET', `/api/public/places/reverse?type=${s.slug}&lat=1&lng=1`)).body.label;
    assert.ok(long.length <= 300 && /^Part number 0, .*, Part number \d+$/.test(long), long);

    // The geocoder failing, or turned off: a 503 the page shows; typing the address still works.
    geo.set(500);
    const down = await s.call('GET', `/api/public/places?type=${s.slug}&q=Carter%20Road`);
    assert.deepEqual([down.status, down.body.code], [503, 'geocoder_unavailable']);
    config.map.geocoderUrl = '';
    assert.equal((await s.call('GET', `/api/public/places?type=${s.slug}&q=Linking%20Road`)).status, 503);
    assert.equal((await s.call('GET', `/api/public/types/${s.slug}`)).body.map.search, false, 'the page hides search');
  } finally { config.map.geocoderUrl = off; await geo.close(); await s.close(); }
});

test('the booking pages allow the map tiles as images, and only them', async () => {
  const s = await start();
  try {
    const r = await s.call('GET', `/api/public/types/${s.slug}`);
    assert.match(r.r.headers.get('content-security-policy'), /img-src 'self' data: https:\/\/tile\.openstreetmap\.org;/);
    assert.match(r.r.headers.get('content-security-policy'), /connect-src 'self';/, 'the browser still talks only to this app');
    assert.deepEqual([r.body.clientAddress, r.body.map.tiles], [true, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png']);
  } finally { await s.close(); }
});
