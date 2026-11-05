# Architecture

## Shape

One Node.js process serves the pages, the JSON API and the email worker. Data lives in one SQLite file. It runs inside 4XBO Portal: the portal proxies it at `/meet` and its `/meetings` page frames `/meet/admin`. Signing in to the portal is the only sign-in; each portal user then connects one Google account, and every meeting and email of their dashboard runs with that account's refresh token. Google is reached over plain HTTPS.

```
 Client browser ──> /book/:slug  /cancel/:token ─────┐
 Admin browser  ──> /meet/admin  /meet/auth/google ─┤
                                                     ▼
                                      Express (src/server.js)
                        ┌────────────────┬───────────┴──────────┬────────────────┐
                        ▼                ▼                      ▼                ▼
                  slots.js         bookings.js             mailer.js          auth.js
               (availability)  (create / cancel,        (templates +       (sessions,
                                 transaction)            queue worker)    crm.js: portal sign-in)
                        │                │                      │
                        └──────┬─────────┘                      │
                               ▼                                ▼
                         db.js  SQLite  <────── notifications table
                               │
                               ▼
                         google.js ──> Google OAuth (code exchange, ID token check)
                                   ──> Calendar API (event + Meet link, freeBusy)
                                   ──> Gmail API (send)
                         vault.js: refresh tokens sealed with TOKEN_KEY
```

## Why these choices

| Choice | Reason |
|---|---|
| Node 22 built-in `node:sqlite` | No native module to compile on Windows. One file to back up. Enough for a single company's bookings. |
| Express 5, no other runtime dependency | Async errors are handled for us. Small surface to maintain. |
| Vanilla HTML, CSS and JS, no build step | The UI is a few screens. Nothing to compile, nothing to break on upgrade. |
| Google APIs over `fetch` instead of the SDK | Five endpoints are used. Avoids a large dependency. |
| Calendar API creates the Meet link | A Meet link attached to a calendar event is the supported way to create one programmatically. |
| Gmail API instead of SMTP | Reuses the same Google sign-in; no SMTP credentials to manage. |
| Portal sign-in, then Connect Google | The panel lives in 4XBO Portal, so it trusts the portal's sign-in instead of keeping its own; each portal user connects the Google account their meetings run on, and the panel is locked until then. No token in `.env`, no terminal step. |
| One dashboard per user, one Google account per dashboard | A dashboard is one person with one calendar: each of their bookings blocks all their others, and other users' bookings never do. Everything a dashboard owns carries its `user_id`. Change account replaces a dashboard's Google account; meetings already booked stay where they are. |
| Email queue in the database | Reminders survive restarts; failures retry; the panel can show history. |

## Double-booking protection

1. `slots.computeSlots` only offers times inside the user's availability that do not touch a confirmed booking of that user (any of their meeting types) or a busy block on their Google calendar, with the larger of the two buffers applied.
2. `bookings.createBooking` re-checks the exact start time inside `BEGIN IMMEDIATE` and inserts in the same transaction. SQLite allows one writer at a time and the check and insert are synchronous, so two requests cannot both pass.
3. A partial unique index `uq_bookings_user_start ON bookings(user_id, start_utc) WHERE status = 'confirmed'` is the last guard.
4. The Google event is created after the slot is held. If Google fails, the row is deleted and the client is told nothing was booked. Every Google call times out after 15 s. Once the event exists, a failure while waiting for its Meet link keeps the booking (link pending, see Email lifecycle).
5. The event is attached with `UPDATE ... WHERE status = 'confirmed'`. If the held row was cancelled from the panel meanwhile, the new event is deleted and no confirmation is sent. Cancelling is also conditional on `status = 'confirmed'`, so two simultaneous cancels send one cancellation email.

Admin-scheduled meetings skip the "inside published hours" rule but keep steps 2 to 5.

## Time zones

- Availability is stored as minutes after midnight in the host time zone (`settings.timezone`, default `Asia/Kolkata`).
- Bookings store UTC milliseconds plus the client's time zone.
- Conversion uses `Intl.DateTimeFormat` only (`src/time.js`, mirrored in `public/js/common.js`).
- Daylight-saving changes: wall-clock times skipped by a spring-forward change are never offered (`time.existsInTz`), a slot must end inside its window in real time. The repeated hour of a fall-back change is offered once, at its first occurrence. None of this affects the default `Asia/Kolkata`, which has no DST.
- The availability endpoint takes the viewer's zone and groups slots by the viewer's date.

## Email lifecycle

On booking, `enqueueForNewBooking` inserts rows into `notifications`:

| kind | to | send_at |
|---|---|---|
| `client_confirmation` | client | now |
| `host_new_booking` | `settings.notify_email` (if set) | now |
| `client_reminder` | client | start minus each offset in `settings.reminder_offsets`, skipped if already in the past |

The worker (`mailer.startWorker`) polls every `REMINDER_POLL_MS` (30 s). Passes never overlap: a call that arrives during a pass waits for it and then runs its own, so an email queued just before the call (for example "Send link") is always attempted. Each pass first re-fetches Meet links that Google was still creating at booking time; if the booking has no pending reminder left to carry the link, the confirmation is queued again. Each email is rendered at send time from the current booking, so the Meet link is always current. Reminders for cancelled bookings, or more than 15 minutes after the start, are marked `skipped`. Failures retry at 2, 4, 8 and 16 minutes, then become `failed`.

Changing reminder settings applies to new bookings only.

## Data model

See `src/db.js` for the exact schema.

- `user_settings(user_id, key, value JSON)`
- `meeting_types(id, user_id, slug, title, description, duration_min, buffer_min, active)`
- `weekly_hours(user_id, weekday, start_min, end_min)`
- `date_overrides(user_id, date, blocked, start_min, end_min)`: any row for a user's date replaces their weekly hours for that date
- `bookings(..., user_id, start_utc, end_utc, buffer_min, client_*, status, source, meet_link, calendar_event_id, cancel_token)`
- `notifications(user_id, booking_id, kind, to_email, send_at, status, attempts, last_error, subject, simulated, payload)`: sent from the Gmail of `user_id`
- `google_connections(user_id, email, google_sub, name, token_enc, token_client_id, connected_at)`: each dashboard's connected Google account (`email` unique). `token_enc` is its refresh token sealed by `vault.js` (AES-256-GCM, key `TOKEN_KEY`, the email as associated data), `NULL` after Disconnect; `token_client_id` records which client it was issued to, because it works with no other
- `users(id, email)`: one row per dashboard. `meeting_types`, `weekly_hours`, `date_overrides`, `bookings` and `notifications` carry `user_id`; `user_settings(user_id, key, value)` holds each dashboard's settings and `google_connections(user_id, email, token_enc, ...)` its Google account (one dashboard per Google account). The overlap index is `uq_bookings_user_start(user_id, start_utc)`: one dashboard never double-books, two dashboards may meet at the same time.
- `crm_users`: each portal user's dashboard (`user_id`), set by their first Connect Google (`crm.link`). In simulation mode a portal user gets a placeholder dashboard `portal-user-<id>@portal.local` at once.
- `sessions(id_hash, email, user_id, fingerprint, created_at, expires_at, crm_user_id, crm_bind)`: admin sessions, keyed by the SHA-256 of the cookie value; `crm_bind` is an HMAC binding the session to the portal cookie it was made from

## Security

- Admin sign-in: only 4XBO Portal's. `crm.bridge` runs before `/admin`, `/api/admin` and `/auth/google`: it reads the `portal_session` cookie, keeps the session bound to it with the `crm_bind` HMAC, and asks the portal's `/api/auth/me` who it is when the cookie changes. Portal sign-out, or another portal user, ends the session; a portal outage answers 503. There are no passwords in this app. Every admin route filters by the session's dashboard; other users' rows answer 404.
- Connect Google: the authorization code flow with PKCE, a random `state` and `nonce` bound to the browser by a signed 10-minute cookie (single use), the session required to start (the callback is let through without a portal cookie), and an ID token checked on the server: RS256 signature against Google's published keys, issuer, audience and `azp`, expiry and nonce; the account must have `email_verified` and grant every scope. A Google account another dashboard runs on is refused. While the client is set and the dashboard has no working account (or the portal user has no dashboard yet), the admin API answers 409 `google_required` (except the overview and the Google routes).
- Sessions are server-side rows; the HttpOnly, SameSite=Lax cookie (Secure when `PUBLIC_BASE_URL` is https) holds 256 random bits and the database only their SHA-256. A session lasts 30 days and is renewed (at most once a day, in the row and the cookie) by `auth.currentAdmin(req, res)` while it is used; an expired session with the portal still signed in is just replaced. On a loopback `PUBLIC_BASE_URL`, page requests to another loopback name of the same port are redirected there, because the cookie belongs to one host name. Each session carries a fingerprint tied to `SESSION_SECRET`; a tampered one is a 401. Signed out of the portal, `/admin` serves `portal.html` ("Sign in to 4XBO Portal") with `Cache-Control: no-store`.
- Clients cancel with a 192-bit random token; no client accounts.
- Content-Security-Policy allows only same-origin scripts and styles. No inline styles or scripts are used. Images may also come from the map tiles' host (`MAP_TILES_URL`, OpenStreetMap by default) for the booking form's address map; the browser still connects only to this app (`connect-src 'self'`), which looks addresses up itself (`src/geocode.js`, one request a second, cached, only for links where the client gives the address). Leaflet 1.9.4 (BSD-2) is vendored in `public/js/vendor` and `public/css/vendor` and loads only when the map opens.
- All user text is escaped in pages and emails. JSON body limit 32 kB. Rate limits on booking and cancel.
- Secrets live in the portal's `../backend/.env` as `MEET_` keys (client secret, `SESSION_SECRET`, `TOKEN_KEY`) and, encrypted, in the `google_connections` table of `data/scheduler.db`; both are git-ignored. A copy of the database alone does not give access to the Google account; the settings and the database together do. The client secret and refresh token are never sent to the browser.
- Connecting the same account again replaces its token without revoking the old one: revoking a Google token can end the app's whole grant for that account, the new token included. Changing to a different account revokes the old account's token.

## Simulation mode

`google.connected(userId)` decides this per dashboard at every call, so connecting, changing the account or disconnecting takes effect without a restart. `credentials(userId)` in `google.js` takes the client from the settings and that dashboard's refresh token from `google_connections` (only when it was issued to that client and opens with `TOKEN_KEY`). Without a client ID, secret and token, `google.js` creates no events and sends no email. Bookings still work and are checked for overlaps; emails are recorded as `Simulated` in Email activity and printed to the console. The panel says so; the public pages show no banner, only the booking confirmation notes that no Meet link was created. No fake Meet links are ever produced.

## Deployment notes

- Needs Node 22.13 or newer (`node:sqlite` without a flag). Ships with the portal: its PM2 file (`../ecosystem.config.cjs`, app `meet-scheduler`) runs it next to the portal, which serves it over HTTPS at `/meet`. Set `MEET_PUBLIC_BASE_URL` to the portal's public address followed by `/meet`, and `NODE_ENV=production` (caches pages). The app listens on `127.0.0.1` unless `LISTEN_HOST` says otherwise.
- Keep the process running so reminders go out on time.
- Back up `data/scheduler.db` (and its `-wal` file) regularly.
- Single process only: the in-memory rate limiter and the transaction design assume one instance.
