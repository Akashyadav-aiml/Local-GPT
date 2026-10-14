# HTTP API

All endpoints take and return JSON. Errors look like `{ "error": "message", "code"?: "...", "fields"?: { "name": "message" } }`.

## Public

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/public/config` | Company name, `hostName` (who clients meet, shown as "Meeting with ..." on the booking page: `HOST_NAME`, else `COMPANY_NAME`), host time zone, reminder offsets, `googleConnected`. Lists no meeting types: availability is reachable only through a booking link. |
| GET | `/api/public/types/:slug` | One active meeting type, by its private key alone (`3f9a1c7b2e04`, the booking link) or its full slug with the key (`intro-call-3f9a1c7b2e04`, older links); the readable part alone is a 404, as is a type that is off. `url` is the booking link, `<CLIENT_BASE_URL>/<link_key>`. |
| GET | `/api/public/availability?type=&from=&to=&tz=` | Open start times grouped by date in `tz`. `from`/`to` are `YYYY-MM-DD`, at most 42 days apart. 429 after 120 requests in 10 minutes from one client. |
| POST | `/api/public/bookings` | Body `{ type, start, name, email, notes, timezone }`. `notes` is the reason for the meeting and is required (422 `fields.notes` when empty). 201 with booking; 409 slot taken; 422 invalid; 502 Google failed (nothing booked); 503 calendar unreachable. |
| GET | `/api/public/bookings/:token` | Booking for the cancel page. `cancelUrl` and `bookUrl` (for Book a new time) are full addresses on `CLIENT_BASE_URL`. |
| POST | `/api/public/bookings/:token/cancel` | Cancel before start. 409 if already cancelled or started. |

Availability response:

```json
{ "timezone": "Europe/London", "hostTimezone": "Asia/Kolkata", "lastBookableDate": "2026-10-23",
  "days": { "2026-09-24": ["2026-09-24T04:30:00.000Z", "2026-09-24T05:00:00.000Z"] } }
```

## Admin (portal session required, otherwise 401)

Every admin route works on the signed-in portal user's own dashboard (`req.admin.userId`); another dashboard's bookings and meeting types answer 404. The only sign-in is 4XBO Portal's. On `/admin`, `/api/admin/*` and `/auth/google` the server reads the portal's `portal_session` cookie (`CRM_SESSION_COOKIE`) and makes its own session from it, asking the portal's `GET <CRM_API_URL>/api/auth/me` who it is whenever that cookie changes. A different portal cookie, or none, ends the session (signing out happens only in the portal). 503 when the portal cannot be reached to check a new cookie. `/auth/google/callback` is let through without a portal cookie, so a first Connect Google can finish. The session cookie (`ms_admin`, HttpOnly, SameSite=Lax, Secure when `PUBLIC_BASE_URL` is https, 30 days, renewed at most once a day while the session is used) holds a random value; the server keeps only its SHA-256 in the `sessions` table and checks it on every request. An expired session while the portal is still signed in is simply replaced. A portal user's dashboard is the one their first Connect Google opened; until then `userId` is null and `google.required` is true (without a Google client they get a placeholder dashboard at once). Every path here is reachable under the portal's `/meet` prefix (`PUBLIC_BASE_URL` = portal origin + `/meet`).

When `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set and the dashboard has no Google account connected yet, or the portal user has no dashboard (`google.required`), every admin route except `GET /api/admin/overview` and `/api/admin/google/*` answers 409 with `code: 'google_required'`; the panel shows the Connect Google step (see **Connect Google** below).

There are no passwords: `POST /api/admin/login`, `/api/admin/logout`, `/api/admin/password/forgot`, `/api/admin/password/reset` and `PUT /api/admin/account/password` answer 404.

POST, PUT and DELETE under `/api/admin` return 403 when the browser marks the request as coming from another site: `Sec-Fetch-Site` other than `same-origin`, or, without that header, an `Origin` that is neither `PUBLIC_BASE_URL` nor the request's own host. Rate limits count an IPv6 /64 as one client.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/admin/overview` | `{ companyName, me: { email, userId, crmUserId }, googleConnected, google, sendInvites, publicBaseUrl, settings }`. `userId` and `email` are null before the portal user's first Connect Google. Open while `google.required`, so the panel can draw the Connect Google step. |
| PUT | `/api/admin/settings` | Any of `timezone`, `reminder_offsets` (minutes, max 5), `min_notice_min`, `window_days`, `slot_interval_min`, `notify_email`. |
| GET / PUT | `/api/admin/weekly-hours` | `{ hours: [{ weekday: 0-6, start: "HH:MM", end: "HH:MM" }] }`. PUT replaces all. |
| GET | `/api/admin/overrides` | Upcoming specific dates. |
| PUT | `/api/admin/overrides/:date` | `{ blocked: true }` or `{ ranges: [{ start, end }] }`. |
| DELETE | `/api/admin/overrides/:date` | Back to weekly hours. |
| GET / POST | `/api/admin/types` | List or create `{ title, slug?, durationMin, bufferMin, description, active }`. `slug` is only the readable part; the server appends the type's private key (kept on update, new for each type). Responses include `slug` (full) and `linkName` (readable part); the list also has `deletable` (false only for the starter link, the first type ever created) and leaves out deleted types. |
| PUT | `/api/admin/types/:id` | Update, including `active`. 404 for a deleted type. |
| DELETE | `/api/admin/types/:id` | Delete a booking link: it is turned off and hidden for good (`deleted_at`), its link stops working, and bookings made through it stay booked with their title. 409 for the starter link. |
| POST | `/api/admin/types/:id/send-link` | `{ email, name?, message? }` emails the booking link. |
| GET | `/api/admin/availability?typeId=&from=&to=&tz=` | Like the public one but ignores minimum notice. |
| GET | `/api/admin/bookings?view=upcoming\|past\|cancelled\|all&q=` | Up to 500 rows. `q` searches client name, email and reason (case-insensitive, wildcards literal). Each row includes `createdAt` and `cancelledAt`. |
| GET | `/api/admin/bookings.csv?view=&q=` | Same filters (default `all`), every row, as a UTF-8 CSV for Excel: meeting date, start, end, type, client name, email, time zone, reason, status, booked via, booked at, cancelled by, cancelled at, Meet link. Times in the host zone. Cells starting with `= + - @` are prefixed with `'`. |
| GET | `/api/admin/activity` | Latest 300 events, newest first: `booked` (by `link` or `admin`), `cancelled` (by `client` or `admin`), `link_sent`. Each has `at`, `name`, `email`, `title`, meeting `start`/`end` and `reason` where they apply. |
| POST | `/api/admin/bookings` | `{ typeId, start, name, email, notes?, timezone }`. `notes` optional here. Outside hours allowed, overlaps are not. |
| GET | `/api/admin/bookings/:id/availability` | `from`, `to`, `tz` as for the admin availability: open start times for moving this confirmed booking (its own length and gap; its own time, in the app and in Google, does not block it), plus `outside`: `{ [date]: [isoStart, ...] }`, the other free starts of each day outside published hours, every half hour from midnight (the move itself never required published hours). |
| POST | `/api/admin/bookings/:id/reschedule` | `{ start }`: move a confirmed, not yet ended booking earlier or later. Same overlap rules as `POST /api/admin/bookings`; moves the Google event (same Meet link), skips the old reminders, queues `client_rescheduled` and new reminders. 409 `slot_taken`, 422 `in_past` or `same_time`, 409 `not_confirmed`, 502 `calendar_failed` (the booking keeps its old time). |
| POST | `/api/admin/bookings/:id/cancel` | Cancel and email the client. |
| POST | `/api/admin/instant-meeting` | No body. Creates a Google Calendar event on the signed-in user's calendar that starts now and lasts 60 minutes, with a Meet link and no attendees, and returns 201 `{ meetLink, start, end, durationMin }`. It is not a booking: no row in `bookings`, no emails; its busy time keeps that user's booking links off the hour. 409 `simulation` without a connected Google account (no link is ever invented), 502 `calendar_failed`, or 502 `meet_pending` when Google gave no Meet link (the event is deleted). |
| GET | `/api/admin/emails` | Latest 150 notifications, pending first. |
| POST | `/api/admin/google/check` | Reads one hour of free/busy time: `{ ok, message, google }`. A failure is kept as `google.setupError`. |
| POST | `/api/admin/google/disconnect` | Removes the connected account's refresh token and revokes it at Google. The account stays recorded; the dashboard is in simulation mode and the panel asks to connect again. Returns the `google` status. |

`google` status: `{ connected, required, hasClient, clientId, tokenKey, account, tokenFrom: 'google' | 'env' | null, problem, connectedAt, redirectUri, authError, setupError }`. It never contains the client secret or a token. `account` is the connected Google account. `required` is true while the client is set but no account is connected through it (the panel is locked). `tokenFrom` is `'google'` when a connected account's token is in use, else null. `problem` says why the connected account cannot be used: `no-token` (disconnected), `other-client` (`GOOGLE_CLIENT_ID` changed since it connected) or `unreadable` (`TOKEN_KEY` changed). `tokenKey` is false when `TOKEN_KEY` is missing. `authError` is set when Google refuses the saved sign-in during normal use and cleared by the next working call; `setupError` explains the last Connect Google or check that did not work.

## Connect Google

| Path | Purpose |
|---|---|
| `GET /auth/google` | Starts the round trip; needs the session (signed out of the portal: 302 to `CRM_LOGIN_PATH`). Sets a signed 10-minute cookie (`ms_oauth`, path `/auth/google`) with a random `state`, `nonce` and PKCE verifier, then redirects to Google asking for `openid email profile`, `calendar.events`, `calendar.freebusy` and `gmail.send` with `access_type=offline` and `prompt=select_account consent`. `?hint=<email>` becomes `login_hint` (Reconnect). Opened at another host than `PUBLIC_BASE_URL`, it first redirects there once (`r=1`). Every result goes to `CRM_RETURN_PATH?google=<result>` (default `/meetings`), which hands it to the panel. Without a client: `?google=no-client`; without `TOKEN_KEY`: `?google=no-key`. Rate limited to 30 per 10 minutes per client. |
| `GET /auth/google/callback` | Google returns here (`redirectUri`, which must be listed on the OAuth client). Checks the `state` against the cookie (single use) and the admin session, exchanges the code with the verifier, verifies the ID token (RS256 signature against Google's keys, issuer, audience and `azp`, expiry, nonce), and requires `email_verified` and every scope. Then it saves the account with its refresh token sealed by `TOKEN_KEY`, replacing the account before (whose token is revoked when it was a different account), runs the calendar check and redirects to `CRM_RETURN_PATH?google=connected` or `check-failed`. Otherwise `?google=` `expired`, `denied`, `failed`, `unverified` or `partial`; a refused grant is revoked unless it is the account already connected. After the checks the portal user is linked to that Google account's dashboard, made then if new (`welcome=new`) or an existing one (`welcome=back`); if that dashboard already runs on another working Google account it keeps it and the new grant is handed back. |

## Pages

| Path | Purpose |
|---|---|
| `GET /admin` | The admin panel with a session (it shows the Connect Google step while `google.required`); without one, a page saying "Sign in to 4XBO Portal" with a link to `CRM_LOGIN_PATH` (`Cache-Control: no-store`). |
| `GET /<link_key>` | A booking link: the booking page for that key (12 hex characters). `GET /book/<slug>` is the same page for older links. |
| `GET /cancel/<token>` | The client's cancel page. |
| `GET /terms`, `GET /privacy` | Legal pages. |

### The clients' address (`CLIENT_BASE_URL`)

Every link a client gets (booking links, cancel links, the links in client emails) is on `CLIENT_BASE_URL`, blank meaning `PUBLIC_BASE_URL`. Set to a host of its own (`https://meeting.4xbo.com` in production), it keeps the portal's address out of everything a client sees (`src/links.js`):

- On that host only the client pages above, `/css`, `/js`, `/img` and `/api/public/*` answer. `/`, `/admin`, `/api/admin/*`, `/auth/google` and anything else are 404.
- A client page opened at the portal's address (a link sent before the setting) answers 302 to the same path on `CLIENT_BASE_URL`.
- The request's host is `req.host`: `X-Forwarded-Host` from a loopback proxy (`trust proxy` is `loopback`), else `Host`. The portal's Next.js proxy always sends the portal's own host, so the panel is never taken for the clients' host. nginx in front of the clients' host must pass `Host $host` (and `X-Forwarded-Host $host`).
