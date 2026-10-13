# Connect Google (Calendar, Meet, Gmail)

A portal user signs in to 4XBO Portal and opens **Meetings**. The panel there asks them to **connect their Google account**, and that account gets its own dashboard:

- Every booking goes on that account's Google Calendar with a Google Meet link.
- Every confirmation, alert and reminder email is sent from that account's Gmail.
- Until an account is connected, the panel shows only the Connect Google step; scheduling, booking links and settings open once it is done.
- The dashboard is that account's, made the first time; a Google account that already has a dashboard opens it. A Google account serves one dashboard at most, and each portal user has one dashboard.

Without a Google client in the settings there is no Connect Google step and the app runs in simulation mode: every portal user gets a placeholder dashboard and everything works except that no Meet links are created and no emails are sent.

You need about 15 minutes and access to Google Cloud. Google renames console menus from time to time. If a label below does not match exactly, look for the closest equivalent; the steps stay the same.

## 1. The Google Cloud project

Go to https://console.cloud.google.com/ and open the project that holds your existing OAuth client, or create one (for example "4XBO Meet Scheduler").

## 2. Turn on the two APIs

In **APIs & Services > Library**, enable:
- **Google Calendar API**
- **Gmail API**

## 3. The consent screen

Open **Google Auth Platform** (older name: **OAuth consent screen**).

- **Audience:**
  - **Internal** if the project belongs to your Google Workspace organization (4xbo.com) and the account you will connect is a 4xbo.com account. Simplest: no verification, and the connection does not expire after a week.
  - **External** otherwise, for example when the account you connect is a Gmail address or the project was made with one. Then set the publishing status to **In production**. Google shows an "unverified app" warning when you connect, which is fine for your own tool: choose Advanced, then continue. Left in **Testing**, the connection expires after 7 days and emails stop until you reconnect.
- **Branding:** an app name (for example "4XBO Meetings") and a support email. With External, add the portal's domain under **Authorized domains** when it is served from it.
- **Data access** (scopes): add these six.

| Scope | Why the app needs it |
|---|---|
| `openid` | Identify the Google account being connected |
| `.../auth/userinfo.email` | Its email address, shown in Settings |
| `.../auth/userinfo.profile` | Its name |
| `https://www.googleapis.com/auth/calendar.events` | Create and delete the meeting event with its Meet link |
| `https://www.googleapis.com/auth/calendar.freebusy` | Read busy times so clients cannot book over other meetings |
| `https://www.googleapis.com/auth/gmail.send` | Send confirmations, alerts and reminders. Send only, it cannot read mail |

## 4. The OAuth client

**Clients** (or **Credentials**): open your existing client, or **Create client** with application type **Web application**.

Under **Authorized redirect URIs**, add exactly:

- `http://localhost:3000/meet/auth/google/callback` for the portal on this computer
- `https://<portal host>/meet/auth/google/callback` (for example `https://chat.4xbo.com/meet/auth/google/callback`) for the portal on the server

The address is `<PUBLIC_BASE_URL>/auth/google/callback`, where `PUBLIC_BASE_URL` is the portal's address followed by `/meet`; Settings > Google account shows it with a Copy button. It must match exactly: `http` or `https`, `localhost` or the domain, the port, and no slash at the end. Google can take a few minutes to apply a change here. **Authorized JavaScript origins** are not needed.

Keep the **Client ID** and **Client secret** for the next step.

## 5. Fill in the settings and restart

The app reads `MEET_`-prefixed keys from the portal's `../backend/.env`:

```
MEET_PUBLIC_BASE_URL=http://localhost:3000/meet    # https://<portal host>/meet on the server
MEET_GOOGLE_CLIENT_ID=....apps.googleusercontent.com
MEET_GOOGLE_CLIENT_SECRET=GOCSPX-...
MEET_TOKEN_KEY=...                                 # 64 hex characters
```

`TOKEN_KEY` encrypts the Google connection the app keeps in its database. Make one with:

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

If it is ever changed or lost, connect Google again.

Restart the portal (`npm run dev` at the portal root, or restart its PM2 apps on the server).

## 6. Sign in and connect

Who can make a dashboard: any portal user whose Google account Google lets through your OAuth client. An **Internal** consent screen limits that to your Workspace domain; an **External** one in Testing limits it to the test users you list.

1. Sign in to 4XBO Portal (`http://localhost:3000`) and open **Meetings**.
2. The panel shows **Connect Google**. Click **Google**. It opens Google at the top level of the window, not inside the frame.
3. Choose the Google account for the meetings. Google lists the permissions: **tick every box** (calendar events, free and busy times, sending email) and continue.
4. You are back on `/meetings`, on your Dashboard, and the top bar shows that Google account. **Settings > Google account** says "Meetings go on the calendar of *that account* and emails are sent from its Gmail."

The refresh token is stored encrypted in the app's database (`data/scheduler.db`) and never shown in the browser.

**Change account** in Settings goes through Google again; the account you choose there replaces the old one, and the app stops using the old one. Meetings booked before the change stay in the old account's calendar. **Disconnect** removes the connection; the panel then asks to connect a Google account again.

**Android app.** Google does not allow its sign-in inside an Android WebView. Connect Google once from a browser (signed in to the portal); the app then shows the connected dashboard.

### If something goes wrong

| What you see | Fix |
|---|---|
| Google says `redirect_uri_mismatch` | The redirect URI is not on the client. Add it exactly (step 4), wait a few minutes, then try again. Open the portal at the address in `PUBLIC_BASE_URL` (`localhost`, not `127.0.0.1`). |
| Google says "Access blocked: ... admin" or `admin_policy_enforced` | Your Workspace blocks apps it has not approved. A Workspace admin trusts the client: Admin console > Security > Access and data control > API controls > Manage Third-Party App Access > Configure new app, search the Client ID, set it to **Trusted**. |
| Google says `access_denied` or "app is being tested" | The consent screen is External and in Testing. Set it to In production (step 3), or add the account under Test users. |
| The panel says "Google did not give every permission" | A box was left unticked. Click Continue with Google again and tick all of them. |
| The panel says "TOKEN_KEY is missing" | Add `MEET_TOKEN_KEY` with 64 hex characters to `../backend/.env` (step 5). Restart the portal and connect again. |
| The calendar check fails with "Google Calendar API has not been used in project..." | Enable the Google Calendar API (step 2), wait a minute, then click **Check connection** in Settings. |

## 7. Check it

Book a meeting on your own booking link with a personal email address.
- The booking screen shows a `meet.google.com/...` link.
- The event appears in the connected account's Google Calendar.
- Your inbox gets the confirmation from the connected account's Gmail (and a Google Calendar invitation if `GOOGLE_SEND_INVITES=true`).
- Admin panel > Email activity (`/admin#emails`) shows the email as **Sent**, not Simulated. A send that fails because the Gmail API is off says so there; enable it (step 2).

Cancel it from the link in the email and check that the calendar event disappears.

## 8. Keep it working

- **The server address.** On the server, set `MEET_PUBLIC_BASE_URL` to the portal's https address followed by `/meet`. The app listens on that machine only and the portal proxies it. The session cookie is then sent over HTTPS only.
- If the top bar says "Google needs reconnecting", open Settings and click **Reconnect**. This happens when the Google account's sign-in is reset, the app's access is removed in Google Account > Security, or (External, Testing) after 7 days.
- Changing `GOOGLE_CLIENT_ID` or `TOKEN_KEY` means connecting Google again; the panel asks for it again.
- `GOOGLE_CALENDAR_ID` defaults to `primary`, the connected account's own calendar. To use a shared calendar, put its ID (Calendar settings > Integrate calendar) and make sure the connected account can edit it.
- `GOOGLE_SEND_INVITES=true` lets Google also email the calendar invitation so the meeting lands in the client's calendar. Set `false` if you only want the app's own emails.
