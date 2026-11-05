'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseEnv } = require('node:util');

const root = path.resolve(__dirname, '..');
const envFile = path.join(root, '.env');
// The settings live in 4XBO Portal's one env file, the backend's .env (or PORTAL_ENV_FILE), as
// MEET_<NAME> (MEET_PUBLIC_BASE_URL, MEET_GOOGLE_CLIENT_ID, ...): the prefix keeps them apart from the
// portal's own PORT, NODE_ENV and the rest. Only MEET_ keys are read from it.
// Precedence: the real environment, then those MEET_ keys, then this folder's own .env (optional).
const portalEnvFile = path.resolve(root, process.env.PORTAL_ENV_FILE || '../backend/.env');
const loaded = [];
if (!process.env.SKIP_DOTENV) {
  if (fs.existsSync(portalEnvFile)) {
    let n = 0;
    for (const [k, v] of Object.entries(parseEnv(fs.readFileSync(portalEnvFile, 'utf8')))) {
      if (k.startsWith('MEET_') && k.length > 5 && process.env[k.slice(5)] === undefined) { process.env[k.slice(5)] = v; n++; }
    }
    if (n) loaded.push(`${portalEnvFile} (MEET_ keys)`);
  }
  if (fs.existsSync(envFile)) { process.loadEnvFile(envFile); loaded.push(envFile); }
}

const env = process.env;
if (loaded.length) console.log(`[config] settings from ${loaded.join(' and ')}`);
let sessionSecret = env.SESSION_SECRET;
if (!sessionSecret) {
  sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[config] SESSION_SECRET is not set. Using a random one; admins will be logged out on every restart.');
}
const publicBaseUrl = (env.PUBLIC_BASE_URL || `http://localhost:${env.PORT || 3100}`).replace(/\/+$/, '');
// The path this app is served under: '' on its own host, '/meet' when 4XBO Portal proxies it at
// <portal>/meet (PUBLIC_BASE_URL=https://chat.4xbo.com/meet). Every link and redirect the app writes
// starts with it; its routes stay at '/' because the proxy strips the prefix.
const basePath = (() => { try { return new URL(publicBaseUrl).pathname.replace(/\/+$/, ''); } catch { return ''; } })();

module.exports = {
  root,
  port: Number(env.PORT || 3100),
  // Only this computer by default; a reverse proxy or tunnel on the same machine is the way in.
  // Set LISTEN_HOST=0.0.0.0 to accept connections from the network directly (plain HTTP).
  listenHost: env.LISTEN_HOST || '127.0.0.1',
  publicBaseUrl,
  basePath,
  // The address clients get links on (src/links.js), https://meetings.4xbo.com in production: a host of
  // its own, so booking and cancel links never show the portal's address. Blank: PUBLIC_BASE_URL.
  clientBaseUrl: (env.CLIENT_BASE_URL || '').trim().replace(/\/+$/, ''),
  sessionSecret,
  // 64 hex characters. Encrypts the Google refresh tokens kept in the database (src/vault.js).
  tokenKey: (env.TOKEN_KEY || '').trim(),
  companyName: env.COMPANY_NAME || '4XBO',
  hostName: env.HOST_NAME || env.COMPANY_NAME || '4XBO',
  // Email footer: the company name, plus a support line only when SUPPORT_EMAIL is set.
  supportEmail: (env.SUPPORT_EMAIL || '').trim(),
  // The logo at the top of every email. Blank: <CLIENT_BASE_URL>/img/logo.png (src/mailer.js).
  emailLogoUrl: (env.EMAIL_LOGO_URL || '').trim(),
  dbPath: path.resolve(root, env.DB_PATH || './data/scheduler.db'),
  // The OAuth client the admin connects a Google account with. Whether Google is connected is decided
  // at each call by google.connected(), not here.
  google: {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    calendarId: env.GOOGLE_CALENDAR_ID || 'primary',
    sendInvites: (env.GOOGLE_SEND_INVITES || 'true').toLowerCase() === 'true',
  },
  // The map on the booking page where a client gives the address of an in-person meeting
  // (public/js/place-picker.js). MAP_TILES_URL: an https tile template with {z}, {x} and {y} (no {s});
  // its origin is added to the pages' img-src. MAP_ATTRIBUTION: the credit shown on the map, plain text.
  // GEOCODER_URL: a Nominatim-compatible service for the address search and "address from the pin"
  // (src/geocode.js); set it blank to turn both off (the map and typing the address still work).
  map: {
    tilesUrl: (env.MAP_TILES_URL || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png').trim(),
    attribution: (env.MAP_ATTRIBUTION || '© OpenStreetMap contributors').trim(),
    geocoderUrl: (env.GEOCODER_URL ?? 'https://nominatim.openstreetmap.org').trim().replace(/\/+$/, ''),
  },
  reminderPollMs: Number(env.REMINDER_POLL_MS || 30000),
  // The 4XBO Portal sign-in is the only sign-in. Each request is tied to the portal session cookie and
  // checked against the portal's /api/auth/me (src/crm.js); there are no passwords here and no Sign in
  // with Google.
  crm: {
    apiUrl: (env.CRM_API_URL || 'http://127.0.0.1:4000').trim().replace(/\/+$/, ''),
    sessionCookie: (env.CRM_SESSION_COOKIE || 'portal_session').trim(),
    // Portal pages, on the portal's own origin: where Connect Google comes back to, and its sign-in.
    returnPath: env.CRM_RETURN_PATH || '/meetings',
    loginPath: env.CRM_LOGIN_PATH || '/login?next=%2Fmeetings',
  },
};
