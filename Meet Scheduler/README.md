# Meet Scheduler

Booking links for Google Meet calls with 4XBO. It runs inside 4XBO Portal (the repo one folder up): the portal's **Meetings** page frames this app's admin panel, and signing in to the portal is the only sign-in. Each portal user gets their own dashboard the first time they connect their Google account. In their dashboard they set their available hours, schedule meetings directly, and send booking links so clients can pick a time inside those hours themselves. Every booking gets a Google Meet link, goes on the connected Google account's calendar, and triggers emails from its Gmail: a confirmation, an alert to the admin, and reminders on the meeting day. Meetings can never overlap.

## Run it

Install Node.js 22.13 or newer (check with `node -v`), then:

- At the portal root: `npm run dev` starts the portal and this app together, or `npm run dev:meet` starts this app alone.
- Here: `npm install`, then `npm start` (`npm run dev` restarts on file changes). `npm test` runs the backend tests.

The app listens on `http://localhost:3100`; the portal proxies it at `<portal>/meet`. Open **http://localhost:3000/meetings**, sign in to the portal, and the panel appears in the page. Signed out of the portal, `/meet/admin` only shows "Sign in to 4XBO Portal" with a link to the portal sign-in. Signing out happens in the portal.

With `MEET_GOOGLE_CLIENT_ID` and `MEET_GOOGLE_CLIENT_SECRET` set, the panel asks each portal user to **connect a Google account** and opens only once it is connected: meetings go on that account's calendar and emails are sent from its Gmail (**Change account** in Settings switches it). Set up the OAuth client in Google Cloud first, step by step in [docs/GOOGLE-SETUP.md](docs/GOOGLE-SETUP.md). Without a client the app runs in **simulation mode**: each portal user gets a placeholder dashboard at once; bookings, availability and overlap checks all work, but no Meet links are created and emails are only logged (visible under Email activity).

## First things to do in the admin panel

The menu shows two sections and Settings. **Dashboard** is one page with everything day to day: the next meeting, booking links to copy or email to clients, a form to schedule a meeting yourself, and your weekly hours and specific dates. **Bookings** lists every meeting with search and CSV export. **Settings** is at the bottom of the menu. Activity and Email activity are left off the menu to keep it simple; open them by address: `/meet/admin#activity`, `#emails`.

1. **Settings** (`#settings`): check the time zone (default Asia/Kolkata), set where new-booking alerts go, and the reminder times (default 1 hour before and at the start time). **Google account** shows which account holds the meetings, with Change account, Check connection and Disconnect.
2. **Availability:** set weekly hours (default Monday to Friday, 10:00 to 18:00). Add specific dates for holidays or extra days.
3. **Meeting links:** edit the starter "Introductory call" or create your own types. Copy a link or email it to a client. Clients can only see your open times through these links: each one ends in a private code, and there is no public home page.

## Settings

Settings come from `MEET_`-prefixed keys in the portal's `../backend/.env` (the prefix is dropped, so `MEET_PORT` sets `PORT`), then from an optional `.env` in this folder. `SKIP_DOTENV=1` skips both.

| Key (without `MEET_`) | Required | Default | Purpose |
|---|---|---|---|
| `PORT` | No | `3100` | Port to listen on |
| `LISTEN_HOST` | No | `127.0.0.1` | Address to listen on. The default accepts this computer only (the portal proxies it) |
| `PUBLIC_BASE_URL` | Yes for real use | `http://localhost:PORT` | Address used in email links and the Google redirect URI: the portal's address followed by `/meet`, for example `http://localhost:3000/meet` |
| `CRM_API_URL` | No | `http://127.0.0.1:4000` | The portal backend, asked who is signed in (`/api/auth/me`) |
| `CRM_SESSION_COOKIE` | No | `portal_session` | The portal's session cookie |
| `CRM_RETURN_PATH` | No | `/meetings` | Portal page holding the panel; Connect Google comes back here |
| `CRM_LOGIN_PATH` | No | `/login?next=%2Fmeetings` | Portal sign-in page |
| `SESSION_SECRET` | Yes for real use | random per start | Signs admin sessions and the Google round trip |
| `TOKEN_KEY` | Yes for real use | none | 64 hex characters. Encrypts the Google connection kept in the database. Changing it means connecting Google again |
| `COMPANY_NAME` / `HOST_NAME` | No | `4XBO` / `COMPANY_NAME` | Company name, and who clients meet (for example the founder's name) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Yes for real use | none | The OAuth client (Web application) users connect a Google account with. Blank: simulation mode. See GOOGLE-SETUP |
| `GOOGLE_CALENDAR_ID` | No | `primary` | Calendar that holds the meetings (`primary`: the connected account's own) |
| `GOOGLE_SEND_INVITES` | No | `true` | Also send Google's own calendar invitation |
| `DB_PATH` | No | `./data/scheduler.db` | SQLite file |
| `REMINDER_POLL_MS` | No | `30000` | How often the email worker checks the queue |

## Project layout

```
src/            server.js (routes), crm.js (portal sign-in), bookings.js, slots.js, time.js, mailer.js, google.js, auth.js, vault.js, db.js, config.js
public/         HTML pages, css/tokens.css (brand), css/site.css, css/admin.css, js/
test/           node:test backend tests
docs/           PRD, ARCHITECTURE, API, GOOGLE-SETUP, DESIGN, TESTING
```

## Documents

- [docs/PRD.md](docs/PRD.md): requirements, status, open questions
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it works and why
- [docs/API.md](docs/API.md): HTTP endpoints
- [docs/GOOGLE-SETUP.md](docs/GOOGLE-SETUP.md): connect Calendar, Meet and Gmail
- [docs/DESIGN.md](docs/DESIGN.md): visual system
- [docs/TESTING.md](docs/TESTING.md): what was tested and what was not
- [CHANGELOG.md](CHANGELOG.md)
