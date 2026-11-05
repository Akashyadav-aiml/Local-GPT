# PRD: Meet Scheduler

Status: v0.1 built and tested in simulation mode. Not yet run against a live Google account.
Owner: 4XBO (Akash). Last updated: 2026-09-23.

## 1. Problem

The founder books Google Meet calls with clients by hand: messages back and forth to find a time, a Meet link pasted into an email, and nobody reminding the client on the day. The same slot can be offered to two different clients.

## 2. Goal

One admin panel where the founder sets when he is free, schedules meetings directly, and sends links so clients can book themselves. Every booking gets a real Google Meet link, lands in the company calendar, and is followed by emails from the company Gmail account. No two meetings can overlap.

## 3. Users

| User | Needs |
|---|---|
| Client (external) | Open a link, see open times in their own time zone, book in under a minute, get the Meet link and reminders by email, cancel if needed. |
| Founder and team (4XBO Portal users, one dashboard each) | Set availability, create and share booking links, book a client directly, see and cancel meetings, know when someone books. |

Assumption: one host calendar (the company Google account). Every meeting blocks that one calendar. Multiple hosts with round-robin are out of scope for v1.

## 4. Requirements

Each requirement maps to your original request. Status reflects what was verified, see `TESTING.md`.

### Client side
| ID | Requirement | Status |
|---|---|---|
| C1 | A booking link shows only the dates and times that are open. Availability is visible only through a link: each link shows the Link ending the team chose (`meetings.4xbo.com/akash-…`) followed by a private random key, so it cannot be guessed. | Done, tested |
| C2 | Times are shown in the visitor's time zone, which they can change. | Done, tested |
| C3 | Booking asks for name, email (Gmail or any address) and the reason for the meeting (required); errors are shown on the field. | Done, tested |
| C4 | After booking, the client sees the time, the Meet link (or, for an in-person meeting, the address with directions) and where the confirmation went. | Done, tested |
| C7 | A booking link is Client chooses (the default: the client picks Google Meet or In person before booking), Google Meet or In person; the address is optional. Without one, an in-person meeting is at the client's: the booking form requires their address, typed or found on a map (search, tap or drag the pin, or their device's location), and the pin's exact spot goes to the Calendar event and every email. | Done, tested |
| C5 | The client can cancel from a link in the email until the meeting starts. | Done, tested |
| C6 | An inactive or wrong link shows a clear message, not a broken page. | Done, tested |

### Admin side
| ID | Requirement | Status |
|---|---|---|
| A1 | Sign in through 4XBO Portal (the only sign-in; the panel sits in the portal's Meetings page), then connect a Google account; the panel stays locked until it is connected (when Google is set up). | Done, tested with the portal and Google stubbed; not yet tried against a real Google account |
| A1b | Multiple users, one dashboard each. Each portal user's first Connect Google opens that Google account's dashboard (links, hours, settings, bookings, activity, email log, calendar and Gmail), made then if new, and the top bar shows their Google email. Nobody sees another user's dashboard. There are no passwords in this app; signing out happens in the portal. | Done, tested with the portal and Google stubbed; not yet tried against a real Google account |
| A11 | The connected Google account holds the meetings (its calendar, Meet links) and sends every email (its Gmail). Change account and Disconnect in Settings. No refresh token in `.env`, no `npm run google:auth`. | Done, tested with Google stubbed (2026-10-08) |
| A2 | Weekly hours per weekday, several ranges per day (for breaks). | Done, tested |
| A2b | Meetings per day for each weekday (blank = no limit): a day that holds that many confirmed bookings offers clients no more times. | Done, tested |
| A3 | Specific dates: open a normally closed day with its own hours, or block a date. | Done, tested |
| A4 | Meeting types with their own length, buffer, description and link. Turn on and off. | Done, tested |
| A5 | Copy a booking link, or email it to a client from the panel. | Done, tested (simulated email) |
| A6 | Schedule a meeting for a client directly; it may sit outside published hours but never on top of another meeting. It can be Google Meet or In person (at the link's address or one typed for that meeting). Co-hosts can be added by email; Google invites them to the event (the host makes them Meet co-hosts in the call). | Done, tested |
| A7 | List upcoming, past, cancelled and all meetings with who booked, the meeting date and time, the reason, when it was booked and when it was cancelled; search; download as CSV; cancel with confirmation. | Done, tested |
| A10 | Activity feed: every booking, cancellation and emailed link, newest first, with who, when, which meeting and the reason. | Done, tested |
| A8 | Settings: time zone, reminder times, minimum notice, booking window, slot spacing, alert email. | Done, tested |
| A9 | Email activity log with status, retries and errors. | Done, tested |

### Rules the system enforces
| ID | Requirement | Status |
|---|---|---|
| R1 | No overlapping meetings across all meeting types, including buffers. | Done, tested |
| R2 | Two people booking the same slot at the same moment: exactly one succeeds. | Done, tested (8 parallel requests) |
| R3 | Meetings already in the Google Calendar block those times. | Built, not tested against live Google |
| R4 | Minimum notice and booking window limit what clients can pick. | Done, tested |

### Notifications (from the company Gmail)
| ID | Requirement | Status |
|---|---|---|
| N1 | Client gets a confirmation with the Meet link on booking. | Done, tested (simulated send) |
| N2 | The admin gets an alert when someone books through a link. | Done, tested (simulated send) |
| N3 | On the meeting day the client gets a reminder before the meeting (default 1 hour) and at the start time. Configurable, up to 5. | Done, tested (simulated clock) |
| N4 | Cancelling stops pending reminders and emails both sides. | Done, tested |
| N5 | Failed sends retry with backoff, up to 5 attempts. Reminders survive a server restart. | Done, tested at unit level |
| N6 | Google Calendar can also send its own invite so the event appears in the client's calendar (`GOOGLE_SEND_INVITES`). | Built, not tested against live Google |

### Public website
| ID | Requirement | Status |
|---|---|---|
| W1 | No public home page: `/` redirects to the admin panel at `/admin` (signed out of the portal it points to the portal sign-in). Clients reach availability only through a booking link, and client pages do not link to `/`. | Done, tested (2026-10-01, at the founder's request) |
| W2 | Page listing the emails a client will receive. Built from real settings. | Removed 2026-10-01 at the founder's request |
| W3 | Terms of Service and Privacy Policy based on real data handling, marked as drafts. | Done, needs business review |
| W4 | Works at phone widths; keyboard and screen reader basics; reduced motion respected. | Done, tested at 390 px and 1280 px |

## 5. Out of scope for v1

- Rescheduling in one step (client cancels and books again today).
- Several hosts, round-robin, or per-host calendars.
- Payments, intake questionnaires, SMS or WhatsApp reminders.
- Deleting old personal data automatically (retention period not decided yet).
- Audit log of admin actions. Admin accounts are the portal's.

## 6. Success measures

- No double bookings reported.
- A client can go from opening the link to a confirmed booking in under 60 seconds.
- Every confirmed booking has a Meet link and a sent confirmation in Email activity.
- Share of meetings where the client joins on time (tracked manually at first).

## 7. Open questions for 4XBO

1. Which Google account should hold the meetings (each portal user connects their own), and is the Cloud project in the 4xbo.com organization (consent screen Internal) or not (External, set to In production)? See `GOOGLE-SETUP.md`.
2. Public address the clients will use (`PUBLIC_BASE_URL`, the portal's address followed by `/meet`).
3. Settled 2026-10-16: Terms and Privacy name only 4XBO, with no address or legal-entity details.
4. Should the founder also get a reminder, or is Google Calendar's own notification enough?
5. Named logins: settled; each 4XBO Portal user signs in with the portal and has one dashboard after Connect Google.

## 8. Risks

| Risk | Mitigation |
|---|---|
| Google refresh token stops working (for example a "Testing" OAuth app expires tokens after 7 days). | Use an Internal app on Workspace, or publish the app. Failed sends show in Email activity, the top bar says "Google needs reconnecting", and Settings has **Reconnect**. See `GOOGLE-SETUP.md`. |
| Server is off at reminder time. | Reminders are stored and sent when the server comes back if the meeting has not started more than 15 minutes ago. Run it as a service. |
| Gmail sending limits. | Normal meeting volume is far below Gmail's daily limits; failures retry and are logged. |
| Spam bookings. | Rate limit per IP on booking and cancelling; admin can cancel. |
