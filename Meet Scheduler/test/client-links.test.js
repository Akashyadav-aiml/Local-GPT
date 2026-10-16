'use strict';
// What clients get (src/links.js): a booking link is <CLIENT_BASE_URL>/<ending>-<link_key>, and with
// CLIENT_BASE_URL on a host of its own nothing a client sees or receives carries the portal's address.
// On that host only the client pages, their files and the public API answer; a client page opened at
// the portal's address moves there. The clients' host is told apart by the X-Forwarded-Host a loopback
// proxy sets (nginx for the clients' host; the portal's Next.js proxy sets the portal's own host).
const test = require('node:test');
const assert = require('node:assert');
const { start, today, plusDays } = require('./helpers');
const config = require('../src/config');
const mailer = require('../src/mailer');
const dbm = require('../src/db');

const CLIENT = 'https://book.test';
const asClient = { 'x-forwarded-host': 'book.test', 'x-forwarded-proto': 'https' };
const key = s => s.db.prepare('SELECT link_key FROM meeting_types WHERE user_id = ? ORDER BY id LIMIT 1').get(s.userId).link_key;

async function withClientHost(fn) {
  config.clientBaseUrl = CLIENT;
  try { return await fn(); } finally { config.clientBaseUrl = ''; }
}

// The first open start for the starter link in the next two weeks, asked on the clients' host.
async function firstStart(s, slug) {
  const from = today(), to = plusDays(from, 13);
  const r = await fetch(`${s.base}/api/public/availability?type=${slug}&from=${from}&to=${to}&tz=UTC`, { headers: asClient });
  const days = (await r.json()).days;
  return Object.values(days).flat()[0];
}

test('without CLIENT_BASE_URL a booking link is the ending and the private key on PUBLIC_BASE_URL', async () => {
  const s = await start();
  try {
    const k = key(s);
    const types = (await s.call('GET', '/api/admin/types')).body;
    assert.equal(types[0].url, `http://test.local/intro-call-${k}`, 'the ending the team chose, then the private key');
    assert.doesNotMatch(types[0].url, /book\//);
    const page = await fetch(`${s.base}/intro-call-${k}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /\/js\/booker\.js/);
    assert.equal((await fetch(`${s.base}/${k}`)).status, 200, 'a link sent with the key alone still opens');
    for (const link of [`intro-call-${k}`, k, `Intro-Call-${k.toUpperCase()}`]) {
      const t = await (await fetch(`${s.base}/api/public/types/${link}`)).json();
      assert.equal(t.slug, s.slug, `${link} finds the link's meeting type`);
    }
    assert.equal((await fetch(`${s.base}/0123456789ab`)).status, 200, 'an unknown key still gets the page, which says the link is not active');
    assert.equal((await fetch(`${s.base}/api/public/types/0123456789ab`)).status, 404);
    assert.equal((await fetch(`${s.base}/api/public/types/intro-call-0123456789ab`)).status, 404, 'the right ending with a wrong key finds nothing');
  } finally { await s.close(); }
});

test('with CLIENT_BASE_URL every client link is on the clients\' host, and the panel is not there', async () => {
  const s = await start();
  try {
    await withClientHost(async () => {
      const k = key(s);
      assert.equal((await s.call('GET', '/api/admin/types')).body[0].url, `${CLIENT}/${s.slug}`);
      assert.equal((await s.call('GET', '/api/admin/overview')).body.clientBaseUrl, CLIENT);

      // On the clients' host: the booking page at the root, with its files at the root too.
      const page = await fetch(`${s.base}/${s.slug}`, { headers: asClient });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /data-base=""/);
      assert.match(html, /href="\/css\/site\.css"/);
      assert.equal((await fetch(`${s.base}/css/site.css`, { headers: asClient })).status, 200);
      assert.equal((await fetch(`${s.base}/terms`, { headers: asClient })).status, 200);
      // Nothing of the panel there.
      for (const path of ['/admin', '/', '/auth/google']) assert.equal((await fetch(`${s.base}${path}`, { headers: asClient, redirect: 'manual' })).status, 404, path);
      const api = await fetch(`${s.base}/api/admin/overview`, { headers: { ...asClient, cookie: 'portal_session=u-owner' } });
      assert.equal(api.status, 404);

      // A client page at the portal's address (no X-Forwarded-Host of the clients) moves there.
      const moved = await fetch(`${s.base}/${s.slug}`, { redirect: 'manual' });
      assert.equal(moved.status, 302);
      assert.equal(moved.headers.get('location'), `${CLIENT}/${s.slug}`);
      assert.equal((await fetch(`${s.base}/${k}`, { redirect: 'manual' })).headers.get('location'), `${CLIENT}/${k}`, 'the key alone too');
      assert.equal((await fetch(`${s.base}/book/${s.slug}`, { redirect: 'manual' })).headers.get('location'), `${CLIENT}/book/${s.slug}`);
      // The panel stays at the portal's address.
      assert.equal((await s.call('GET', '/admin')).status, 200);

      // A booking made on the clients' host: its cancel link and every client email point there only.
      const startIso = await firstStart(s, s.slug);
      assert.ok(startIso, 'an open time in the next two weeks');
      const made = await fetch(`${s.base}/api/public/bookings`, { method: 'POST', headers: { ...asClient, 'content-type': 'application/json' },
        body: JSON.stringify({ type: s.slug, start: startIso, name: 'Asha Client', email: 'asha@example.com', notes: 'A question', timezone: 'UTC' }) });
      assert.equal(made.status, 201);
      const b = await made.json();
      assert.match(b.cancelUrl, new RegExp(`^${CLIENT}/cancel/[\\w-]+$`));
      assert.match(b.rescheduleUrl, new RegExp(`^${CLIENT}/reschedule/[\\w-]+$`));
      assert.equal(b.bookUrl, `${CLIENT}/${s.slug}`);
      // The reschedule page and its times answer on the clients' host.
      const token = b.cancelUrl.split('/').pop();
      const moveDay = startIso.slice(0, 10);
      assert.equal((await fetch(`${s.base}/reschedule/${token}`, { headers: asClient })).status, 200);
      assert.equal((await fetch(`${s.base}/api/public/bookings/${token}/availability?from=${moveDay}&to=${moveDay}&tz=UTC`, { headers: asClient })).status, 200);
      assert.equal(b.slug, undefined, 'the booking answer carries the link, not the slug field');

      const row = mailer.loadBooking(s.db, s.db.prepare('SELECT id FROM bookings ORDER BY id DESC LIMIT 1').get().id);
      const settings = dbm.getSettings(s.db, s.userId);
      const forClient = JSON.stringify([mailer.render('client_confirmation', row, settings), mailer.render('client_reminder', row, settings),
        mailer.render('client_cancelled', { ...row, cancelled_by: 'admin' }, settings)]);
      assert.match(forClient, /https:\/\/book\.test\/cancel\//);
      assert.match(forClient, /https:\/\/book\.test\/reschedule\//);
      assert.match(forClient, /https:\/\/book\.test\/img\/logo\.png/, 'the logo is on the clients\' host too');
      assert.match(forClient, new RegExp(`${CLIENT}/${s.slug}`));
      // The portal's address (http://test.local); the host's own email owner@test.local is fine.
      assert.doesNotMatch(forClient, /https?:\/\/test\.local/, 'no client email shows the portal\'s address');
      assert.match(JSON.stringify(mailer.render('host_new_booking', row, settings)), /http:\/\/test\.local\/meetings/, 'the host\'s email opens the portal page');
    });
  } finally { await s.close(); }
});
