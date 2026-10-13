'use strict';
// Addresses clients get. The panel lives inside 4XBO Portal (PUBLIC_BASE_URL, e.g. chat.4xbo.com/meet),
// but what is sent to clients (booking links, cancel links, the links in their emails) uses
// CLIENT_BASE_URL, an address of its own (https://meeting.4xbo.com in production), so a client never sees the
// portal's address. A booking link is just the type's private key there: <CLIENT_BASE_URL>/<link_key>.
// Without CLIENT_BASE_URL everything stays on PUBLIC_BASE_URL, as before.
const config = require('./config');

const trimmed = u => String(u || '').replace(/\/+$/, '');
const clientBase = () => trimmed(config.clientBaseUrl || config.publicBaseUrl);
const clientUrl = () => new URL(clientBase());
// The path client pages are served under on their own host ('' at the root of a host of their own).
const clientBasePath = () => clientUrl().pathname.replace(/\/+$/, '');
// True when clients have a host of their own, apart from the portal.
const separate = () => clientUrl().host !== new URL(config.publicBaseUrl).host;
// True when this request came in on the clients' host. req.host is the Host header, or the
// X-Forwarded-Host a trusted (loopback) proxy sets: the portal's Next.js proxy always sets it to the
// portal's own host, so a request through the portal never counts as the clients' host.
const isClientRequest = req => separate() && req.host === clientUrl().host;

const KEY_RE = /^[0-9a-f]{12}$/;
const bookingUrl = t => `${clientBase()}/${t.link_key}`;
const cancelUrl = token => `${clientBase()}/cancel/${token}`;

module.exports = { clientBase, clientBasePath, separate, isClientRequest, bookingUrl, cancelUrl, KEY_RE };
