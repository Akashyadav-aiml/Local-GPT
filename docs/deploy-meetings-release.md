# Production deploy: Meetings, client booking links, notification fixes

Follow these steps on the production server, in order. Every step says what you should see. If a result differs, stop at that step and use **Troubleshooting** at the end. Do not improvise around a failed step.

| | |
|---|---|
| Repository | `github.com/techakashyadavv-stack/4xbo-chat` (private) |
| Branch to deploy | `feat/main` (GitHub's default branch), at `198fa45` (PR #4) or later. It contains the server's own work (up to `16b13c7`) plus this release (`bf3c520`, PR #3), so on the server it is a fast-forward |
| Portal | `https://chat.4xbo.com` (nginx → frontend `:3000` → backend `:4000`) |
| New client address | `https://meetings.4xbo.com` (nginx → Meet Scheduler `:3100`) |
| Server IP | `151.243.101.134` (the same as `chat.4xbo.com`). DNS for 4xbo.com is at GoDaddy |

## What this release contains

- **Meetings.** A Google Meet scheduler (`Meet Scheduler/`) runs as a third process on `127.0.0.1:3100`. PM2 runs it as `meet-scheduler`.
  - Staff open it from **Meetings** at the bottom of the portal sidebar (`/meetings`). The frontend proxies `/meet/*` to it.
  - The portal sign-in is the only sign-in. Each staff member connects their own Google account to create Calendar events with Meet links and send Gmail confirmations and reminders.
- **Client booking links on their own address.** Links sent to clients look like `https://meetings.4xbo.com/<random key>`. They never show `chat.4xbo.com`. That address serves only the client booking and cancel pages.
- **Notification fixes.** No action is needed for these beyond the restart:
  - Quiet hours are now checked in each user's own time zone. The backend adds the column `notification_settings.time_zone` by itself when it starts.
  - Mute and quiet-hours changes reach every open device.
  - The top-bar on/off switch now shows the real state.
- **Android download fix (APK v1.0.1).** This is native code, so it needs a new APK build. That is not part of this server deploy.

## Rules while deploying

- Run every command **as the user that owns the PM2 processes**, from the **project folder**. Step 0 shows how to find both.
- **Never start a second copy of the backend.** Two backends on the same WhatsApp login can get the number logged out. That's why step 5 starts only `meet-scheduler` and restarts the existing processes by name.
- Do not copy `backend/.env` from a development PC. Only **add** the lines in step 3.
- Never commit or share `backend/.env` or anything in `Meet Scheduler/data/`. The data folder holds bookings and Google connections.
- Port `3100` must stay private. The scheduler listens on `127.0.0.1` only. Do not set `MEET_LISTEN_HOST`.

---

## 0. Find the project folder and the PM2 names

```bash
pm2 list
pm2 describe whatsapp-backend | grep -i "exec cwd"
```

- `pm2 list` shows the running processes. Normally they are `whatsapp-backend` and `portal-frontend`. **Write down the exact names it shows**, because step 5 uses them.
- `exec cwd` is `<project folder>/backend`. The project folder is the folder above it. `cd` into it for all the following steps.

Write down the current commit too, so you can roll back:

```bash
git rev-parse --short HEAD
```

**Optional but recommended:** back up first. Copy `backend/.env` (`cp backend/.env backend/.env.bak-$(date +%F)`) and run your usual database backup (`scripts/backup.sh` if you use it).

## 1. Node.js 22.13 or newer

The scheduler uses `node:sqlite`. It works without an extra flag only from **Node 22.13**. On 22.5–22.12 it needs a flag that nothing here passes, so the app would not start.

```bash
node -v
```

- **v22.13 or newer (any v23 or v24 also works):** go to step 2.
- **Older (for example v20):** upgrade, reinstall the existing apps' dependencies (native modules must match the new Node), and restart PM2's daemon on the new Node:

  ```bash
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt install -y nodejs
  node -v                                   # expect v22.13 or newer
  npm --prefix backend ci
  npm --prefix frontend ci
  pm2 update
  ```

## 2. Get the code

```bash
git status --short               # expect only the known untracked files (backend/.env.bak-*, auth-backup-*.tar.gz); no "M" lines
git fetch origin
git log --oneline origin/feat/main..HEAD   # must print NOTHING. If it lists commits, the server has unpushed work: push it first and stop
git checkout feat/main 2>/dev/null || git checkout -b feat/main origin/feat/main
git merge --ff-only origin/feat/main
git log -1 --format='%h %s'      # expect: 198fa45 Merge pull request #4 ... (or a later commit)
npm --prefix "Meet Scheduler" ci
```

Never use `git clean`, `git reset --hard` or `git checkout .` here: `backend/auth`, `backend/media`, `backend/uploads` and `backend/dlq` live inside the project folder on this server and are not in git.

`Meet Scheduler` has a space in its name, so keep the quotes.

## 3. Add the Meetings settings to `backend/.env`

The backend ignores these lines. Only the scheduler reads the `MEET_` keys. Append this block to the **server's** `backend/.env`:

```
# ---- Meetings (Meet Scheduler) ----
MEET_PORT=3100
MEET_PUBLIC_BASE_URL=https://chat.4xbo.com/meet
MEET_CLIENT_BASE_URL=https://meetings.4xbo.com
MEET_CRM_API_URL=http://127.0.0.1:4000
MEET_SESSION_SECRET=<generate: see below>
MEET_TOKEN_KEY=<generate: see below>
MEET_COMPANY_NAME=4XBO
MEET_HOST_NAME=4XBO
MEET_GOOGLE_CLIENT_ID=15708754292-k8r3ob629fsig21bs7ctn2jb9qps0g04.apps.googleusercontent.com
MEET_GOOGLE_CLIENT_SECRET=<ask the owner: see below>
MEET_GOOGLE_CALENDAR_ID=primary
MEET_GOOGLE_SEND_INVITES=true
MEET_DB_PATH=./data/scheduler.db
```

Fill in the three placeholders:

- **`MEET_SESSION_SECRET` and `MEET_TOKEN_KEY`:** two different new values. Run this twice:

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  ```

  Never change `MEET_TOKEN_KEY` later. If it changes, every user has to connect Google again.
- **`MEET_GOOGLE_CLIENT_SECRET`:** the secret of the OAuth client in the line above. The owner has it in `backend/.env` on their PC, and it is also in Google Cloud Console → APIs & Services → Credentials → that client.
- **`MEET_CRM_API_URL`:** the backend's local address. If `backend/.env` sets a `PORT` other than 4000, use that port here.
- **Login cookie name:** if `backend/.env` sets `AUTH_COOKIE_NAME`, also add `MEET_CRM_SESSION_COOKIE=<that same name>`. Without it, Meetings cannot see who is signed in. If `AUTH_COOKIE_NAME` is not set, add nothing.

Also check `frontend/.env` (or `frontend/.env.production`), if it exists. If it has a `MEET_URL` line, the value must be `http://127.0.0.1:3100`; empty turns Meetings off. If there is no `MEET_URL` line, nothing is needed.

## 4. Build the frontend

The `/meet` proxy is fixed at build time, so this build is required:

```bash
NODE_ENV=production npm --prefix frontend run build
```

It should end without errors (a list of routes, including `/meetings`). The running site may hiccup during the build; step 5 restarts it.

## 5. Start the scheduler and restart the portal

Replace the two names below with the ones you wrote down in step 0, if they differ:

```bash
pm2 start ecosystem.config.cjs --only meet-scheduler
pm2 restart whatsapp-backend portal-frontend
pm2 save
pm2 list                        # all three should be "online"
```

Do **not** run `pm2 start ecosystem.config.cjs` or `pm2 reload ecosystem.config.cjs` without `--only`. If your process names differ from the file, either command starts a second backend.

Check the logs:

```bash
pm2 logs meet-scheduler --lines 20 --nostream
```

You should see:

- `[config] settings from …/backend/.env (MEET_ keys)`
- `Meet scheduler running at http://localhost:3100`
- `Client links: https://meetings.4xbo.com/<link key> (a host of their own; the panel is not reachable there)`
- `Google: 0 of 0 dashboards connected …` (correct: nobody has connected yet)

```bash
curl -s http://127.0.0.1:4000/readyz       # {"ready":true,...}
```

The WhatsApp session reconnects by itself after the backend restart.

## 6. DNS and nginx for `meetings.4xbo.com`

This can be done before or after the steps above.

1. **GoDaddy** → My Products → DNS for `4xbo.com` → **Add record**: type `A`, name `meetings`, value `151.243.101.134`, default TTL. Check that it resolves (it can take a few minutes):

   ```bash
   dig +short meetings.4xbo.com      # 151.243.101.134
   ```

2. **nginx.** Create `/etc/nginx/sites-available/meetings.4xbo.com`:

   ```nginx
   server {
       listen 80;
       server_name meetings.4xbo.com;

       location / {
           proxy_pass http://127.0.0.1:3100;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-Host $host;
           proxy_set_header X-Forwarded-Proto $scheme;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       }
   }
   ```

   `Host $host` is required: it is how the scheduler tells client requests from portal requests. `X-Forwarded-For` keeps rate limits per client.

3. Enable the site and add HTTPS:

   ```bash
   sudo ln -s /etc/nginx/sites-available/meetings.4xbo.com /etc/nginx/sites-enabled/
   sudo nginx -t && sudo systemctl reload nginx
   sudo certbot --nginx -d meetings.4xbo.com
   ```

   certbot adds the HTTPS block and the http → https redirect. If certbot is not installed: `sudo apt install -y certbot python3-certbot-nginx`.

Do not change the `chat.4xbo.com` site. `/meet` reaches the scheduler through the frontend, not through nginx.

## 7. Verify

```bash
curl -s https://chat.4xbo.com/meet/api/public/config                              # {"companyName":"4XBO","googleConnected":false}
curl -s -o /dev/null -w "%{http_code}\n" https://chat.4xbo.com/meet/js/admin.js   # 200
curl -s https://meetings.4xbo.com/api/public/config                                # same JSON as above
curl -s -o /dev/null -w "%{http_code}\n" https://meetings.4xbo.com/admin           # 404 (correct: the panel is not on the client address)
curl -s -o /dev/null -w "%{http_code}\n" https://meetings.4xbo.com/                # 404 (correct)
```

Then in a **desktop or phone browser** (not the Android app, because Google blocks its sign-in inside apps):

1. Sign in to `https://chat.4xbo.com`. **Meetings** is at the bottom of the left sidebar. Open it.
2. Click **Google**, choose your Google account and **allow every permission**. You return to Meetings, and the header shows your Google email with a green dot.
3. Under **Booking links**, the link reads `https://meetings.4xbo.com/<12 characters>`.
4. Open that link in a private window. It shows the booking page on `meetings.4xbo.com` with no `chat.4xbo.com` anywhere.
5. Optional live test: book a time with your own email. A Google Calendar event with a Meet link and a confirmation email arrive. Then cancel it with the link in the email.

Each staff member connects their own Google account once (step 2). Production starts with no Meetings data.

## 8. Google Cloud: one check

Google Cloud Console → APIs & Services → **OAuth consent screen**:

- If the publishing status is **Testing**, Google ends every Calendar and Gmail connection after **7 days**. Set the user type to **Internal** (if everyone uses `@4xbo.com` Google accounts), or publish the app.
- Credentials → the OAuth client → **Authorized redirect URIs** must include `https://chat.4xbo.com/meet/auth/google/callback`. It is already there.

## 9. Backups

Add `"<project folder>/Meet Scheduler/data/"` to the server's backups. It holds all bookings and the encrypted Google connections. They only work together with `MEET_TOKEN_KEY`, which lives in `backend/.env`.

---

## Rollback

```bash
pm2 delete meet-scheduler
git checkout <commit you wrote down in step 0>
NODE_ENV=production npm --prefix frontend run build
pm2 restart whatsapp-backend portal-frontend
pm2 save
```

- The `MEET_` lines in `backend/.env` and the new `time_zone` column are harmless to the old code, so leave them.
- To go forward again: `git checkout feat/main && git pull origin feat/main`, then steps 4 and 5.

## Troubleshooting

| What you see | Cause and fix |
|---|---|
| `meet-scheduler` keeps restarting; its log shows `ERR_UNKNOWN_BUILTIN_MODULE` or `No such built-in module: node:sqlite` | Node is older than 22.13. Do step 1, then `pm2 update` and `pm2 restart meet-scheduler`. |
| `https://chat.4xbo.com/meet/...` returns the portal's 404 page | The frontend was not rebuilt after the pull, or `MEET_URL` is empty in the frontend env. Fix `MEET_URL`, then redo step 4 and restart `portal-frontend`. |
| The Meetings page says the scheduler is not running | `meet-scheduler` is down. Run `pm2 logs meet-scheduler --lines 50 --nostream`. Usually a missing or misspelled `MEET_` value, or a wrong Node version. |
| Booking links still show `chat.4xbo.com/meet/...` | `MEET_CLIENT_BASE_URL` is missing or misspelled. Fix it in `backend/.env`, then `pm2 restart meet-scheduler`. |
| `meetings.4xbo.com` shows the nginx welcome page, 502, or a certificate error | DNS not resolving yet, the nginx site not enabled, the scheduler not running, or certbot not run. Redo step 6. |
| Google shows `redirect_uri_mismatch` | Add `https://chat.4xbo.com/meet/auth/google/callback` to the OAuth client (step 8). |
| Google connections stop working after about 7 days | The OAuth consent screen is in Testing (step 8). |
| WhatsApp logged out, or `EADDRINUSE` on port 4000 or 3000 after the deploy | Two backends or frontends are running. `pm2 list`, delete the duplicates (keep the original names), `pm2 save`. If WhatsApp was logged out, scan the QR on `/admin/whatsapp-status`, then Sync & Recovery → Recover. |
| Meetings shows "Could not reach 4XBO Portal to check your sign-in" | `MEET_CRM_API_URL` does not reach the backend (wrong port, or the backend is down). Check the backend port in `backend/.env` and `pm2 list`, then `pm2 restart meet-scheduler`. |
| Meetings shows "Sign in to 4XBO Portal" although you are signed in | The portal's login cookie has another name (`AUTH_COOKIE_NAME` in `backend/.env`). Add `MEET_CRM_SESSION_COOKIE=<that name>` (step 3), then `pm2 restart meet-scheduler`. |

Further reading: `docs/deploy.md` (full server runbook, §6a covers `meetings.4xbo.com`), `Meet Scheduler/docs/GOOGLE-SETUP.md`, and the root `CLAUDE.md` (Meetings section).
