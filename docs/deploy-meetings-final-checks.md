# Final checks after the production deploy

Run these after following `docs/deploy-meetings-release.md` on the server. Tick each box. Every check says what you should see. If you see something else, the fix is in the runbook's **Troubleshooting** table, which also has the rollback steps.

You need:
- SSH access to the server (part A);
- a desktop browser;
- the phone app, or a second browser, signed in as the same user (part F);
- a second email address of your own to play the client (part E);
- someone who can send a WhatsApp message to the company number (part F).

## A. Server (about 5 minutes, in the project folder)

- [ ] `node -v` shows **v22.13 or newer**.
- [ ] `pm2 list` shows `whatsapp-backend`, `portal-frontend` and `meet-scheduler`, all **online**. Run it again a minute later: the restart count (↺) has not gone up.
- [ ] `pm2 logs meet-scheduler --lines 20 --nostream` shows `Client links: https://meetings.4xbo.com/<link key> (a host of their own; …)` and no errors.
- [ ] `curl -s http://127.0.0.1:4000/readyz` shows `{"ready":true,…}`.
- [ ] `grep -c '^MEET_' backend/.env` shows **13**, or 14 if you added `MEET_CRM_SESSION_COOKIE`.
- [ ] Only **one** backend and **one** frontend process exist in `pm2 list`. No duplicates under other names.

## B. Addresses (about 2 minutes, from any computer)

- [ ] `https://chat.4xbo.com/meet/api/public/config` shows JSON with `"companyName":"4XBO"`.
- [ ] `https://meetings.4xbo.com/api/public/config` shows the same JSON, with a valid padlock (HTTPS).
- [ ] `http://meetings.4xbo.com/api/public/config` redirects to `https://`.
- [ ] `https://meetings.4xbo.com/admin` shows **Page not found**. That is correct: the panel is not on the client address.
- [ ] `https://meetings.4xbo.com/` shows **Page not found**. That is correct too.

## C. Portal and WhatsApp

- [ ] Sign in at `https://chat.4xbo.com`. Every sidebar item opens without an error page: 4XBO Chat, Employees, Notifications, System Health, Agent Performance, Issues, Sync & Recovery, Forex News, Download Apps, and **Meetings** (at the bottom).
- [ ] 4XBO Chat shows the chats, and the header does **not** say "Disconnected". Send a WhatsApp message to the company number: it appears in the inbox within seconds.
- [ ] If WhatsApp is disconnected: open `/admin/whatsapp-status`, scan the QR (phone → WhatsApp → Linked devices → Link a device), then run Sync & Recovery → **Recover**.

## D. Meetings, staff side

- [ ] **Meetings** opens and shows the Meetings header.
- [ ] Click **Google**, choose your Google account and allow **every** permission. You return to Meetings, and the header shows your Google email with a **green** dot.
- [ ] Dashboard → **Booking links**: the link reads `https://meetings.4xbo.com/` followed by 12 characters (digits and the letters a–f).
- [ ] **Copy** works. **Email this link** to your second email address: the email arrives from your Gmail, and its link is the `meetings.4xbo.com` one.
- [ ] The **Schedule meeting** button in the header opens the schedule form, and the settings icon opens Settings.
- [ ] Every staff member who will send links connects their own Google account once, from a **browser**. Google blocks its sign-in inside the phone app.

## E. Client side (use your second email address)

- [ ] Open the booking link in a **private window**. The booking page is on `meetings.4xbo.com`; `chat.4xbo.com`, "Signed in" and "Dashboard" appear nowhere.
- [ ] Book a time. The page says **You are booked**, the staff Google Calendar has the event with a Meet link, and the second address gets a confirmation email with the Meet link.
- [ ] In that email, the **Cancel this booking** link points to `https://meetings.4xbo.com/cancel/…`.
- [ ] Cancel through it. The page says **This meeting is cancelled**, a cancellation email arrives, and the Calendar event is gone.
- [ ] **Book a new time** on the cancelled page goes back to the same `meetings.4xbo.com` link.
- [ ] Meetings → **Bookings** → Cancelled (or All) lists that booking.
- [ ] An old-style link `https://chat.4xbo.com/meet/<the 12 characters>` ends on `https://meetings.4xbo.com/<the 12 characters>`.

## F. Notifications (the fixes in this release)

Sign in as the same user on two devices: **A** (desktop browser) and **B** (phone app or a second browser). On both, open **Notifications** in the sidebar.

- [ ] The top-bar switch is **ON** for a user who has never touched it. If it shows **OFF**, someone turned that user's notifications off on purpose, and the user gets nothing until it is switched ON.
- [ ] **Mute for… → 30 minutes** on A. **Without reloading**, B shows "Muted until …".
- [ ] Click **Unmute** on B. Without reloading, A shows **Mute for…** again.
- [ ] Quiet hours on A: set **From** = the current hour, **To** = the next hour. Without reloading, B shows the same hours. Have someone send a WhatsApp message: there is no sound, no popup and **no phone push**, but the unread badge still goes up.
- [ ] Set both quiet-hours boxes to **Off** on B. The next message chimes and pushes on both devices.
- [ ] **Time-zone check** (the main fix). Set quiet hours to the hour it is now **in UTC**, which is India time minus 5½ hours. For example, at 3:00 PM IST set **9 AM → 10 AM**. Have someone send a message: the phone push **must still arrive**, because 3 PM is outside 9–10 AM for you. Before this release, a server on UTC blocked it. Set quiet hours back to **Off** afterwards.

## G. Phone app

- [ ] **Meetings** opens inside the app. The app shows a note that connecting Google has to be done in a browser; that is expected.
- [ ] New WhatsApp messages push to the phone while the app is closed.
- [ ] After building and installing **APK 1.0.1**: downloading a file from a chat saves it to Downloads. The old APK can't do this.

## H. Google Cloud and backups

- [ ] Google Cloud Console → **OAuth consent screen**: the status is **not** "Testing". Use Internal, or publish it. In Testing, every Google connection stops after 7 days.
- [ ] Credentials → the OAuth client lists `https://chat.4xbo.com/meet/auth/google/callback` as a redirect URI.
- [ ] The server backups include `Meet Scheduler/data/`, which holds the bookings and the Google connections.
- [ ] Optional: rotate the Google client secret (it was shared in a chat). Then update `MEET_GOOGLE_CLIENT_SECRET` in the server's `backend/.env` and run `pm2 restart meet-scheduler`.

## Where things stand (checked 13 Oct 2026 on the development PC)

- **Code:** on GitHub, `feat/main` at `198fa45` (PR #4: the server's own work plus this release). The deploy runbook, this checklist and the dev-PC fixes made after that merge are not on GitHub until they are committed and pushed.
- **Verified today:**
  - Meet Scheduler tests 55/55, frontend type check clean, backend syntax OK.
  - Backend, frontend and scheduler all healthy.
  - Every sidebar page loads without errors, and the Meetings panel loads.
  - The Mute and Quiet hours controls are present.
  - The client booking page renders on the client address with no portal address, and `/admin` there returns 404.
- **Still open:**
  - Production is not deployed yet.
  - `meeting.4xbo.com` has no DNS record yet.
  - WhatsApp on the development PC is not paired (a QR is waiting). Production has its own WhatsApp login and is not affected.
