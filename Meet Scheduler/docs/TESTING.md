# Testing

The app now runs only inside 4XBO Portal, with the portal's sign-in. Google is never called by the tests; everything Google-side is stubbed or runs in simulation mode.

## Automated backend tests: `npm test`

53 `node:test` tests, all passing.

`test/helpers.js` sets the environment before requiring `src`: `SKIP_DOTENV`, a blank Google client (simulation mode unless a test stubs Google), fixed `SESSION_SECRET` and `TOKEN_KEY`, `PUBLIC_BASE_URL=http://test.local` and a short `REMINDER_POLL_MS`. It runs one in-process fake portal whose `/api/auth/me` maps `portal_session=<id>` to `{ user: { id, username } }` and answers 401 otherwise (`portal.down` simulates an outage, `portal.calls` counts the calls), and points `config.crm.apiUrl` at it.

`start()` returns `{ db, base, call, slug, userId, signIn(crmUserId), close }`. The owner dashboard is `owner@test.local`, linked to portal user `u-owner`. `call(method, url, body, headers)` is a cookie-keeping client signed in as `u-owner` and returns `{ status, body, text, r }`; `call.get(url)` gives the raw Response without following redirects, `call.jar` its cookies and `call.as(id)` the same client as another portal user. `signIn(id)` gives another client (`null`: signed out).

| File | Proves |
|---|---|
| `activity.test.js` | Activity, bookings and CSV need a session; the feed lists bookings, cancellations and emailed links, newest first; "all" view and search; the CSV neutralises spreadsheet formulas |
| `booking.test.js` | Weekly hours, booked slots and buffers, no overlap across types, 8 parallel requests for one slot (exactly 1 succeeds), emails queued and cancelled, reminder rendering, specific dates, validation; the removed sign-in routes answer 404 |
| `client-links.test.js` | Booking links are `<CLIENT_BASE_URL>/<ending>-<key>` (the key, with or without an ending, finds the type; the ending with a wrong key does not); with a separate clients' host only client pages and `/api/public/*` answer there (`/`, `/admin`, `/auth/google`, the admin API are 404), client pages at the portal's address redirect there, and every client email and cancel link uses it while the host's email opens the portal's Meetings page |
| `google-connect.test.js` | Portal users and Connect Google: the redirect (client, redirect URI, offline access, PKCE, all scopes), ID token checks, unverified email and missing scopes, a Google account taken by another dashboard, Change account, keeping a working account, Disconnect and revoking, a changed `TOKEN_KEY` or client, the hop to `PUBLIC_BASE_URL`, the account hint, signed out going to the portal sign-in |
| `hardening.test.js` | Two cancels racing (one email), a cancel during create (event deleted), admin booking without type (404), malformed session cookie (401), tampered fingerprint (401), cross-site POST (403), send-link during a worker pass, spring-forward gap, plain-text email |
| `portal.test.js` | Signed-out `/admin` page, session cookie flags and hash, the overview, one dashboard per portal user, switching portal user, portal sign-out ending the session, a copied cookie, mixed cookies, portal outage (503), 30-day renewal and replacement after expiry, loopback host redirect, a first Connect Google whose callback arrives without the portal cookie |
| `meeting-format.test.js` | Booking link formats (Client chooses by default, Google Meet, In person with or without an address), the one-time switch of an existing database's Google Meet links (and one set back staying), clients booking each (the link's own format and address, a pick on Client chooses, no pick meaning Google Meet, a bad one refused; on a link without an address the client's own address required, a malformed pin refused, the pin optional, stored, in the Calendar event and the CSV), the panel choosing either format at a typed address or none, the Calendar event without Meet at the address, in-person bookings never chased for a Meet link, and the in-person emails (Where with a map link, Get directions, the place unchanged on a move, the emailed link's wording; with a pin: every map link opens it; with no address from the panel: "will be emailed", "send it to the client", no map) |
| `places.test.js` | The address picker API against a stand-in geocoder: only links where the client gives the address, bad queries and points refused before the geocoder, places mapped and long names cut at a comma, the browser's language and the app's User-Agent passed on, repeats cached, two requests at once sent at least a second apart, an outage or a blank `GEOCODER_URL` a 503; the CSP allowing the tile host as images only |
| `private-links.test.js` | Links carry a private key (kept on edit, added to an old database); `/` redirects to `/admin` and client pages do not link to it; a link booking needs a reason; deleting a link keeps its bookings, the starter link cannot be deleted |
| `reschedule.test.js` | Moving a booking earlier or later (reminders and client email follow), outside published hours, never onto another meeting or into the past, a Google failure keeping the old time, the Google event moved |
| `time.test.js` | Host wall-clock to UTC for Asia/Kolkata and America/New_York in summer and winter; date and HH:MM validation |
| `users.test.js` | Per-dashboard isolation with two portal users (every cross-dashboard call is a 404, emails from each dashboard's own Gmail, two dashboards may book the same time); the migration dropping the old sign-in tables, old sessions and queued code emails |

There are no browser scripts any more.

## Earlier checks still true

- 2026-10-01: sans-serif fonts everywhere; every element's computed font ends in `sans-serif`.
- 2026-10-01 and 2026-10-09: contrast scripts over `tokens.css`. Black and gold palette: every text pair at 4.5:1 or more (lowest 5.3:1 light, 5.4:1 dark), every border at 3:1 or more (lowest 3.6:1), email colors (dark gold link 5.9:1 on white, gold on black button 10.3:1).
- 2026-10-09: rescheduling outside published hours. On a day with hours the dialog lists your open times, with the other free times behind Show other free times; on a day without hours it lists the other free times at once; the move succeeds and the dialog fits at 390 px.
- Keyboard: Enter on a calendar day then Tab lands on the first time button, with a visible focus ring.
- Gmail message format parses as multipart text and HTML with a UTF-8 subject (rupee sign and em dash round-trip).
- 2026-09-29: contrast computed for every text and border token pair in the Google Meet style redesign.

On 2026-09-29 a screenshot run by accident used a server that loaded the live Google credentials. Two link bookings got real Meet links and real Calendar events, and Gmail accepted their confirmations (to `example.com` addresses). Cancelling both from the admin API returned no Google error, and their reminders were skipped. The deletion was not checked in Google Calendar by eye. Tests start with `SKIP_DOTENV` for this reason.

## Not tested

- **Anything against a real Google account** on purpose: Meet link creation, Calendar event deletion, freeBusy blocking, Gmail delivery, Google's own invitations (apart from the accidental run above). Follow the check list in GOOGLE-SETUP step 7 on first connection.
- The panel inside the real portal frame, end to end, with a real portal user. On 2026-10-13 it was checked in Chromium by screenshots of the portal layout (`in-portal`) at 1160, 860 and 390 px against a simulation-mode copy: tabs instead of the card menu, booking links with the New meeting type tile, the day grid starting on the first open day, one-row weekly hours, Specific dates and Settings side by side, no focus frame; and a booking link opened in a browser signed in to the portal showed no signed-in line and made no `/api/admin` call.
- Reminders firing on the real clock over hours. The queue logic was tested with a simulated clock.
- Safari and Firefox. Only Chromium was used.
- Screen reader walkthrough. Labels, roles and live regions are in place but were not tested with NVDA or VoiceOver.
- Load beyond a single company's traffic.
