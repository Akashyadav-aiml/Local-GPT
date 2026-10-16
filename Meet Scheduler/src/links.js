'use strict';
// Addresses clients get. The panel lives inside 4XBO Portal (PUBLIC_BASE_URL, e.g. chat.4xbo.com/meet),
// but what is sent to clients (booking links, cancel links, the links in their emails) uses
// CLIENT_BASE_URL, an address of its own (https://meetings.4xbo.com in production), so a client never sees the
// portal's address. A booking link is the type's slug there, the ending the team chose and then the
// type's private key: <CLIENT_BASE_URL>/<ending>-<link_key> (meetings.4xbo.com/akash-a6a7f34f15ba).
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

// The last part of a booking link: the ending and the key ("akash-a6a7f34f15ba"), or the key on its own
// (links sent before the ending was shown). Only the key finds the meeting type, so a link keeps
// working after its ending is changed, and the ending alone (guessable) finds nothing.
const LINK_RE = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?([0-9a-f]{12})$/i;
const linkKeyOf = s => LINK_RE.exec(String(s ?? ''))?.[1].toLowerCase() || null;
const bookingUrl = t => `${clientBase()}/${t.slug}`;
// Cancel and reschedule share the booking's cancel_token (192 random bits, never the booking id). Both
// stop working once the meeting has started.
const cancelUrl = token => `${clientBase()}/cancel/${token}`;
const rescheduleUrl = token => `${clientBase()}/reschedule/${token}`;

module.exports = { clientBase, clientBasePath, separate, isClientRequest, bookingUrl, cancelUrl, rescheduleUrl, linkKeyOf };
