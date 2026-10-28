# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Start here

4XBO Portal is an internal ops portal built around a **shared company WhatsApp inbox** (Baileys). Around the inbox it adds a support-CRM layer (claim/status/tags), RBAC, realtime presence, Web Push + native Android (FCM), HR/employee management, an Issues board, a Forex-news broadcaster, AI "Improve" writing help, an encrypted Credentials vault (authenticator sign-in) and a Meetings page (the separate `Meet Scheduler/` app, framed). Capacitor-Android and Tauri-desktop apps are thin shells around the live prod site. Backend: Node 20 / Express 4 / Socket.IO / Baileys 7 + PostgreSQL. Frontend: Next.js 14 (App Router) / React 18 / Tailwind.

- **First: check which host you're on** (see *Host context*). On the live VPS the dev instructions are wrong.
- **Run it (dev box only):** `npm run install:all`, then `npm run dev`, which starts three processes: backend :4000, frontend :3000 and Meet Scheduler :3100. Use `npm run dev` locally rather than `start.bat`/PM2. With PM2 installed they launch the prod profile (see Gotchas); start.bat's no-PM2 fallback runs dev but skips Meet Scheduler.
  - **:3000 is often taken by the sibling Camp portal's `next dev`.** Don't kill it; run this frontend on :3001 instead (`node node_modules/next/dist/bin/next dev -p 3001` from `frontend/`; the dev `FRONTEND_ORIGIN` already allows :3001). Start it with node directly: killing an `npx`/`cmd` wrapper on Windows can leave the real `next dev` alive, and a second dev server then shares `frontend/.next`, corrupting it (`ENOENT … .next/static/chunks/app/…` then exit 1). Recover by killing every `next dev` for this folder and deleting `frontend/.next` (it holds no prod build unless `.next/BUILD_ID` exists). Always use cwd `frontend/`: `tailwind.config.js` content globs are cwd-relative, so `npm exec -- next dev frontend` from the root serves unstyled pages and caches that CSS in `.next/cache/webpack/*-development`.
  - **Don't run `stop.bat` while Camp is up:** it force-kills every listener on :3000/:4000, Camp's included.
  - `frontend/.env.local` must set `BACKEND_URL=http://localhost:4000` (template: `frontend/.env.example`). Without it `next.config.js` proxies only `/meet`, and `lib/api.ts` (empty `NEXT_PUBLIC_API`) sends every `/api` call to Next, where it 404s.
- **Verify a change:**
  - Frontend: `npm --prefix frontend exec -- tsc -p frontend --noEmit`. Not `next lint`: there is no ESLint config, so it prompts or hangs.
  - Backend: `node --check backend/path/to/file.js` (syntax only; no backend lint). `npm --prefix backend test` runs the `node:test` suites in `backend/test/` (Credentials only so far) with `--env-file-if-exists=.env`, so it loads the real `backend/.env`. The API suite creates and drops a throwaway `cred_test_*` database on the server named by `TEST_DATABASE_URL`, else `DATABASE_URL` (it connects via that server's `postgres` DB); that user needs `CREATEDB`, and with neither set the suite throws. On the VPS that is the prod Postgres server. One file or test, from inside `backend/`: `node --env-file-if-exists=.env --test --test-name-pattern="<name>" test/credentials-api.test.js`. Tests in that file share state in order (project/credential ids and authenticator enrollments from earlier tests), so a filtered run can fail where the full file passes.
  - Meet Scheduler: `npm --prefix "Meet Scheduler" test`. One file or test, from inside `Meet Scheduler/`: `node --disable-warning=ExperimentalWarning --test --test-name-pattern="<name>" test/booking.test.js`.
  - In every case, also drive the actual flow to confirm behaviour.
- **Schema:** there is no migration tool. Every table auto-creates on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema`.
- **Go deeper:**
  - `ARCHITECTURE.md` is the full system writeup. Its section numbers (§N) are cited below.
  - Product and runbook docs: `project.md` (product), `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`, `desktop/README.md`, `docs/{deploy,deploy-meetings-release,deploy-meetings-final-checks,backup-restore,runbook,notification-testing}.md`, `docs/PROJECT_OVERVIEW.md` (implementation writeup); `docs/ai-improve-text.md` and `docs/ticketing-plan.md` are below.
  - `docs/PROJECT_AND_RATE_LIMITING.md` lists every limiter in one table. `SECURITY_AUDIT.md` is the Phase 0 audit.
  - `docs/ai-improve-text.md` is the design/rollout plan behind the AI "Improve" button (§12.9); its §8 deploy and §9 rollback steps are the runbook.
  - `docs/ticketing-plan.md` is a **proposal only** (2026-10-27; no `backend/src/ticketing/` exists yet). If you build it, its §1 hard boundary applies: Ticketing sends nothing (no WhatsApp, push, FCM or e-mail), only reads chat tables, and imports nothing from `sessionManager`/Baileys/`notifications/`.
  - `Meet Scheduler/CLAUDE.md` covers the scheduler app.
  - `AGENTS.md` is a condensed summary of this file; this file wins on conflict. Its commit-attribution rule applies here too: AI commits end with a `Co-Authored-By: Claude <model> <noreply@anthropic.com>` trailer naming the model that made the commit.

## Host context — dev box vs LIVE PRODUCTION

This repo is checked out on **two very different kinds of machine**, and most of the commands below assume the first. Tell them apart with `uname -s` + `pm2 list` before running anything:

| | Windows dev box | Linux VPS (`/root/4xbo-chat`, `srv*`) |
|---|---|---|
| What it is | scratch checkout (`Desktop\Whatapp CRM chat 4.5`; the sibling `Desktop\4xbo-chat 4.5 Camp` is a separate history with a campaigns module, so don't port edits between them blindly). Local DB is `wa_portal`; `wa` on the same Postgres belongs to Camp, and sharing it leaked Camp's `campaign:*` tags into this inbox | **the live deployment serving `chat.4xbo.com`** |
| Runs via | `npm run dev` | PM2 — `whatsapp-backend` (cwd `backend/`) + `portal-frontend` (`next start`, cwd `frontend/`); `ecosystem.config.cjs` also defines `meet-scheduler` (needs Node ≥ 22.13) |
| Editing files | harmless | **edits the running product**; a restart drops every agent's socket + the WhatsApp connection |

**On the VPS, the working tree IS production state** — treat it as such:

- **`npm run dev` is not safe here** (it would also try to start Meet Scheduler on :3100). :3000/:4000 are already bound by PM2; it will either fail or fight the live processes. To exercise a change, restart the real app (below).
- **Never `git clean -fdx`, `git checkout .` over untracked dirs, or bulk-`rm` in `backend/`.** The persistent volumes are **repo-relative on this host** (`backend/.env` points `AUTH_DIR`/`MEDIA_DIR`/`UPLOAD_DIR`/`DLQ_DIR` at `/root/4xbo-chat/backend/{auth,media,uploads,dlq}`, *not* the `/srv/4xbo` layout `docs/deploy.md` describes). That's ~6 GB of live customer media and the **only** copy of the Baileys creds — wiping `backend/auth/` forces a fresh QR scan of the company phone. They're gitignored, so nothing warns you.
- **Deploying a change** = `scripts/deploy.sh` (`--dry-run` first to see what it would do; `--since <rev>` if the tree was already pulled by hand). It refuses to run over local edits to tracked files, does `git pull --ff-only`, runs `npm ci` for any package whose `package.json`/lockfile changed, builds the frontend into `frontend/.next-build` (`NEXT_DIST_DIR`) while `next start` keeps serving `.next`, restarts `whatsapp-backend` if `backend/` changed, then stops `portal-frontend`, swaps the builds (old one kept as `.next-prev`; its `/_next/static` files younger than 7 days are copied over for open tabs) and starts it again; `meet-scheduler` restarts only if `Meet Scheduler/` changed. If a step fails after the pull, the starting commit stays in `.deploy-pending` (gitignored) and the next plain `scripts/deploy.sh` resumes from it. Then check:
  ```bash
  pm2 logs whatsapp-backend --lines 100   # verify boot_* phases, then wa_connected
  ```
  **Nobody is signed out by a deploy, and it must stay that way.** Portal sessions are rows in `auth_sessions` (400-day cookie), vault sessions rows in `credential_vault_sessions`, Meet Scheduler's in its SQLite; nothing revokes them on boot. `AuthGate` treats only a 401 from `/api/auth/me` as signed out: a 5xx/non-JSON answer or a dropped connection (backend restarting) shows "Reconnecting to the server…" and retries with backoff (1 s doubling to 10 s), and Socket.IO reconnects on its own. Never build the frontend in place (`npm --prefix frontend run build` while `portal-frontend` runs): it rewrites `.next` under the live server. Users still notice the restart itself: the WhatsApp connection drops while the backend boots, and pages wait a few seconds. Confirm before deploying unless you were asked to. `ecosystem.config.cjs` changes need `pm2 startOrReload ecosystem.config.cjs` by hand.
- **`backend/.env` says `NODE_ENV=development`, but the running backend is `production`.** PM2's `ecosystem.config.cjs` injects `NODE_ENV=production` into the process env, and `import "dotenv/config"` (first line of `server.js`) never overrides a variable that is already set — so the `.env` line is dead, and every boot logs `boot_start {"env":"production"}`. Consequence: the prod gates (`validateBootEnv`, `validatePushBootEnv`, the `SKIP_DB` refusal, the demo-auth bypass guard) **are active on the live host**. Cookies are `SameSite=None; Secure` via the explicit `COOKIE_SAMESITE=None` + `COOKIE_SECURE=true` (the site is HTTPS). Running `node server.js` by hand from `backend/` *without* PM2 would pick up `development` from `.env` — check `boot_start` rather than assuming.
- **A third PM2 app, `4x-backoffice`, shares this host** but lives in `/root/4XBO-WEBSITE` — unrelated project, don't touch it.
- **Logs are rotated now** — `pm2-logrotate` is installed (`max_size 50M`, `retain 10`, `compress true`, daily). Before that, `logs/whatsapp-backend.out-0.log` had reached ~430 MB and `backend/logs/edit-debug.jsonl` ~46 MB; the latter is now opt-in and empty (see Gotchas). Still check `df -h /` before anything disk-heavy.
- **Prod `.env` overrides that contradict the defaults documented below** — check the file, not this doc, before reasoning about timings: `LOG_LEVEL=debug` (so the log is a `wa_watchdog_tick` + news-tick firehose), `WA_WATCHDOG_STALE_MS=1800000` (30min, not the 10min default), `PORT=4000`, and the `NODE_ENV`/cookie combination above. `WA_RECONNECT_THROTTLED_MS=300000` is also set but only pins the 5-min default.
- **Backups**: per the `scripts/backup.sh` header, cron runs a nightly no-media snapshot (`BACKUP_INCLUDE_MEDIA=0`, DB + auth + DLQ + git bundle) at 02:00 and a full snapshot with media at 03:00 on the 1st of each month (host cron time; bundle names and log timestamps are UTC), via `/etc/cron.d/4xbo-backup` → `/var/backups/4xbo`. Retention: 14 days no-media (newest 3 always kept, hard-coded) / 90 days full (newest `BACKUP_MEDIA_KEEP_MIN`, default 2, always kept). Log at `/var/log/4xbo-backup.log` **and** `/var/backups/4xbo/backup.log`. Nothing alerts when a run fails — check the log tail before assuming you have a restore point (2026-08-25: it had been failing silently for a day; see `docs/backup-restore.md` → *Incident*). `4xbo-…-preprune-keep.tar.gz` is pinned out of the retention sweep on purpose — it holds the only copy of the media purged on 2026-08-25.
- **`backend/.env.bak-*` / `backend/auth-backup-*.tar.gz` are deliberate, hand-made rollback points** from the Neon/local-Postgres migrations — untracked, unswept, and (for the auth tarball) a spare copy of the Baileys creds. They look like junk in `git status`. Leave them alone.
- **`backend/media/` holds only what the live DB references** (~100 MB / 176 files after the 2026-08-25 orphan purge). If it balloons again, the cause is usually large document attachments (`.zip`/`.apk`), and the safe cleanup is the **orphan diff** in `docs/backup-restore.md`, never a plain `find -mtime +N -delete` — an age cutoff deletes referenced files whose media is past WhatsApp's ~14d CDN TTL and therefore gone for good.
- The **CRLF / PowerShell notes** further down are Windows-dev-box-only; on this host git prints no line-ending warnings and the shell is bash.

## Engineering Contract

**Core rules:**
- Debug before coding, and prove the root cause with evidence.
- The smallest safe fix wins. Preserve working systems, reuse existing helpers and pipelines, and minimize blast radius.
- Challenge assumptions; don't agree automatically.
- For any non-trivial change, lead with PLAN / ROOT CAUSE / RISKS / EDGE CASES / ROLLBACK before implementing.
- Realtime work: watch for duplicate events, ordering, reconnects, stale state and memory leaks.
- DB work: watch query performance, existing indexes, transactions, lock risk and duplicate prevention.

**Surgical mode.** Do not touch the following unless the issue explicitly requires it:
- authentication and RBAC;
- the message-persistence pipeline (`_persistIncomingMessage`);
- the notification gate (`service.js` → `shouldNotify` / `evaluatePushPolicy` / `maybeEmitNotification`);
- Socket.IO event names and rooms;
- WhatsApp session handling;
- the DB schema and existing public APIs;
- historical repair jobs;
- chat/contact/delivery logic.

## Commands

Run from the repo root unless noted.

```bash
npm run install:all      # root + backend + frontend + "Meet Scheduler"
npm run dev              # concurrently (backend,frontend,meet): backend :4000 (node --watch-path=…, see below), frontend :3000 (next dev), Meet Scheduler :3100
npm start                # same concurrently runner as dev (NOT a prod start)
npm run dev:backend | dev:frontend | dev:meet   # one process only
start.bat                # Windows launcher: seeds backend/.env + frontend/.env.local, creates/starts Docker Postgres `wa-postgres`, `pm2 start ecosystem.config.cjs` (all 3 apps on cold start; restart/logs/status/readiness wait handle only whatsapp-backend + portal-frontend), or without PM2 opens `npm run dev` windows for backend + frontend only; opens browser; subcommands restart | logs [be|fe] | status
stop.bat                 # stops PM2 whatsapp-backend + portal-frontend only (meet-scheduler and :3100 keep running: `pm2 stop meet-scheduler`), taskkill /F on :3000/:4000, stops `wa-postgres`; flags --keep-db | --nuke (pm2 delete)
pm2 start ecosystem.config.cjs   # prod: apps whatsapp-backend, portal-frontend (next start, needs a prior build), meet-scheduler; fork, instances 1
npm --prefix frontend run build | start | dev   # next build / next start -p 3000 / next dev -p 3000
npm --prefix backend run dev     # node --watch-path=server.js --watch-path=db.js --watch-path=src (a bare --watch also reacted to AUTH_DIR/MEDIA_DIR writes and rebooted on every inbound media file). backend/.env is NOT watched: restart after editing it
npm --prefix frontend run cap:sync | cap:open | cap:icons | android:apk:debug | android:apk:release   # Capacitor Android; see ANDROID_CAPACITOR.md
npm --prefix desktop run dev | build | icon   # Tauri desktop (own package.json; npm install inside desktop/ first)
npm run media:cleanup            # sweeps $UPLOAD_DIR (fallback <repo-root>/uploads)/{images,videos,audio,documents} by age (UPLOADS_TTL_DAYS), then NULLs messages.media_url = '/uploads/<rel>' for each deleted file. Effectively a no-op today: nothing writes those subdirs and stored media URLs are '/media/…', so its only effect is creating the empty subdirs. Not the media retention tool (that is media-sweep.js)
node --env-file=.env scripts/media-sweep.js [--dry]   # from backend/: manual run of the weekend large-media sweep
scripts/backup.sh        # DB + AUTH_DIR + DLQ_DIR + git bundle, + MEDIA_DIR unless BACKUP_INCLUDE_MEDIA=0. ENV_FILE defaults to <repo>/backend/.env (right for /root/4xbo-chat); set ENV_FILE only for a /srv/4xbo layout. Dirs not set in ENV_FILE fall back to /srv/4xbo/*, NOT backend/*, and a missing AUTH_DIR/MEDIA_DIR is only a WARN (exit 0, that dir is just absent from the snapshot). Exit 2 = the auth or media tar failed (partial snapshot; a DLQ tar or git-bundle failure only warns); exit 1 = pg_dump, bundling or the disk preflight failed. NOT `Meet Scheduler/data/` (back it up separately; useless without MEET_TOKEN_KEY)
psql -U postgres -c "CREATE DATABASE wa_portal WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"   # dev DB (UTF8 required). `wa_portal`, not `wa`: `wa` on the same Postgres is Camp's (README/runbook/ARCHITECTURE and start.bat's `PG_DB=wa` Docker container still say `wa`)
```

- **`npm exec` keeps the cwd at the repo root.** There is no `tsconfig.json` there, so a bare `tsc --noEmit` only prints help. `-p frontend` is required.
- **`scripts/fix-postgres.ps1` is not a UTF8 setup.** It resets a hard-coded postgres password via a pg_hba trust flip and creates `whatsapp_demo` with the default encoding. Use the psql line above.
- **Windows shell:** the `VAR=value cmd` prefix is POSIX syntax. In PowerShell use `$env:VAR='value'; cmd`. `npm run media:cleanup:dry` embeds `DRY_RUN=1 …`, which cmd.exe (npm's default Windows shell) can't parse. Use `$env:DRY_RUN='1'; npm run media:cleanup` or Git Bash instead.
- **CRLF:** git prints `LF will be replaced by CRLF` warnings on almost every operation. They come from `core.autocrlf` and are harmless; don't "fix" the diff.

## Architecture (brief; details in ARCHITECTURE.md)

- **Processes** (§3, §18):
  - Backend `backend/server.js` (:4000) holds Express, Socket.IO, Baileys and the background jobs.
  - Frontend Next.js (:3000) proxies `/api`, `/media` and `/socket.io` to `BACKEND_URL` so cookies stay first-party (no proxy at all when `BACKEND_URL` is unset). It also proxies `/meet` and `/meet/*` to `MEET_URL`.
  - Meet Scheduler (:3100) is a separate Node ≥ 22.13 app with its own SQLite DB.
  - Everything runs as PM2 fork, instances 1. Never use cluster mode: Baileys holds one socket per session.
- **Persistent dirs** (§5):
  - server.js validates `AUTH_DIR` (Baileys creds; losing it forces a QR re-scan), `MEDIA_DIR` (media + avatars) and `UPLOAD_DIR` (multer temp + `outbox/` media buffers) as writable before listen.
  - `DLQ_DIR` (`inbound.jsonl`, `inbound.dead.jsonl`, `outbox.jsonl`, `outbox.dead.jsonl`) is created lazily and **not** boot-validated.
  - Employee avatars go to `HR_AVATAR_DIR` (default `backend/uploads/avatars`).
  - Set all five explicitly on the VPS.
- **Boot** (§5): Phase 1 auth+HR → Phase 2 schemas (order is load-bearing) → Phase 3 listen on `HOST=::` → Phase 4 auto-resume paired sessions plus background jobs.
  - Phase 4 jobs: DLQ, outbox, media sweep, presence/activity prune, lock sweep, SLA, name repair, group LID backfill, per-session unsupported-message purge, news scrape and the news session-broadcast tick.
  - The pre-boot dir check, Phases 1–2 and a Phase 3 bind failure (`EADDRINUSE` → `uncaughtException` → exit) are fatal. Phase 4 errors are logged and boot continues.
  - Without Phase 4 the phone shows "linked" but inbound is silently dropped.
- **Persistence** (§6.3):
  - All inbound goes through `_persistIncomingMessage` (`sessionManager.js`). `insertMessage` (`backend/db.js`) keys on the `messages` PK `(session_id, chat_id, id)` with `ON CONFLICT … DO UPDATE … WHERE text IS DISTINCT`: an exact duplicate is a no-op, but a same-id text row with different text is applied in place as an **edit** (`__edit` stamp, `message-update`, no notification). A pending/echo text mismatch therefore shows as a false "edited".
  - The post-insert `_persistInBackground` (scheduled via `setImmediate`) does eager media download and the notification emit.
  - Postgres is the truth; the socket is only a nudge. The frontend rehydrates from REST on mount, reconnect and `visibilitychange`.
  - Code comments in `sessionManager.js`, `collab.js`, `company-routes.js` (and two passages in ARCHITECTURE.md) that call `insertMessage` `ON CONFLICT DO NOTHING` predate the edit upsert; trust the SQL in `db.js`.
- **DLQ / outbox** (§6.7, §6.10):
  - Inbound persistence failures go to the `$DLQ_DIR/inbound.jsonl` DLQ, which replays every 5 min.
  - Outbound sends that can't reach the socket go to `outbox.jsonl` and replay with the **same message id**. They never share state.
- **Notifications** (§11): `maybeEmitNotification` is the only thing that fires `new_notification`. It is called once per newly inserted row; `shouldNotify` limits it to live, notify, !fromMe. The socket emit always fires. Web Push and FCM add OS-push gates in `service.js`. A preview holding `@<digits>` is first rewritten to `@Name` (`withMentionNames` → `resolveMentionsForText`), so that alert's emit + fan-out run after one async contacts lookup; a failed lookup still alerts, with the digits (`wa_mentions_resolve_failed`).
- **Presence bridge** (§9): service modules read presence (online users, active chats, actively-viewing) via `src/realtime/presence-bridge.js`; it keeps `io` private (see Conventions).
- **Rooms** (§9):
  - `wa:<sessionId>`: all inbox/collab events, including `new_notification`.
  - `user:<id>`: mention alerts, delete-for-me, and `notification_settings` (sent after every settings save so each open tab/app applies a mute or quiet hours at once; the provider also re-fetches on reconnect).
  - `role:admin`: QR, `wa_alert`, `activity:update`.
  - `presence:update` goes to every socket.
- **Auth** (§10): bcryptjs (`bcrypt` is in package.json but unused) + `AUTH_PEPPER`, httpOnly `portal_session` cookie, CSRF double-submit. Sessions effectively never expire on idle: TTL ~10 years, cookie 400 days.
- **Frontend** (§12): `frontend/app` App Router pages, `components/` (ChatPanel is the big one), and `lib/` with providers `RealtimeProvider` / `CompanySessionProvider` / `NotificationProvider` / `ThemeProvider` plus `hooks/`. The chat-UI behaviours (linkify, formatting, action menu, paste/album, search/jump) are in §12.8.
- **Feature modules:** WhatsApp routers §7, AI "Improve" §12.9, native shells §13, Issues §14, Forex News §15, Meetings §16, Credentials §22, full log-key table §17, full env-var list §18.6.

## Meetings (Meet Scheduler)

Full details are in ARCHITECTURE.md §16. The scheduler's internals (sign-in bridge, env precedence, client links, booking rules, tests) are in `Meet Scheduler/CLAUDE.md`. This section covers only how the portal hosts it.

- **`Meet Scheduler/` is a separate app, tracked in this repo since `268eab5`.** Node ≥ 22.13 (`node:sqlite` without a flag), Express 5, SQLite at `data/scheduler.db`, not an npm workspace. Its own `.gitignore` keeps out `node_modules/`, `.env` and `data/*.db*` (the live DB holds bookings and sealed Google tokens). Process: `npm run dev:meet` (:3100), also started by `npm run dev`; PM2 app `meet-scheduler`.
- **Portal wiring.** The CRM backend is unchanged.
  - `next.config.js` rewrites `/meet(/:path*)` to `MEET_URL` (default `http://127.0.0.1:3100`; empty disables) and gives `/meet/:path*` `X-Frame-Options: SAMEORIGIN` (the global rule is `DENY`). The rewrite is resolved at `next build`, so changing `MEET_URL` in prod needs a frontend rebuild.
  - `frontend/app/meetings/page.tsx` health-checks `/meet/api/public/config`, then frames `/meet/admin`. Its header shows Google status from `/meet/api/admin/overview`. **Schedule meeting** and settings appear once Google is no longer required (connected, or simulation mode); **Instant meeting** only while Google is connected and needs no reconnect. The buttons only set the frame's hash (`#instant` / `#schedule` / `#settings`). The page forwards `?google=` / `?welcome=` into the frame once (ref-guarded) and syncs the theme (`ms-theme`); framed, the panel hides its own top bar (`in-portal`). The Topbar shows the default "4XBO Support" here, as on Forex News.
  - The sidebar link is in `BOTTOM_NAV` (Meetings, not admin-only).
- **Sign-in is the portal's.** `Meet Scheduler/src/crm.js` binds the scheduler session to the forwarded `portal_session` cookie and re-checks `GET /api/auth/me` on the backend (`CRM_API_URL`, default `http://127.0.0.1:4000`) whenever the cookie changes, so a portal sign-out (which clears the cookie) ends it. A server-side revocation that leaves the cookie unchanged (admin disable, password change elsewhere, recovery) does **not**: the scheduler session lasts 30 days with daily renewal (`Meet Scheduler/src/auth.js`). An unreachable portal gives 503, not a sign-out. There are no scheduler passwords. Each portal user connects their own Google account; with no OAuth client (simulation mode) each gets a placeholder dashboard.
- **Config lives in `backend/.env`** as `MEET_`-prefixed keys (template in `backend/.env.example`). The backend ignores them; `Meet Scheduler/src/config.js` reads only those keys from the file and drops the prefix. An unprefixed real env var (`PORT`, `SESSION_SECRET`) beats the file's `MEET_` key, but a `MEET_*` set in the real environment is ignored. There is no `Meet Scheduler/.env` in this setup. `MEET_PUBLIC_BASE_URL` = portal origin + `/meet`, and the Google OAuth client (type Web application) must list `<that>/auth/google/callback`. Changing `MEET_TOKEN_KEY` or the client means everyone reconnects Google.
- **Client links use their own host, never the portal's.** Production `MEET_CLIENT_BASE_URL` is `https://meetings.4xbo.com` (GoDaddy DNS `A` record, an nginx server block to `127.0.0.1:3100` keeping `Host $host`, certbot; steps in `docs/deploy.md` §6a). On that host only the client pages and `/api/public/*` answer; the panel stays at `/meet` behind the portal.
- **Gotchas:**
  - Connect Google navigates the whole window (Google refuses framing) and returns to `/meetings?google=…`. OAuth is blocked inside the Capacitor WebView.
  - With an OAuth client configured, every `/meet/api/admin/*` call except `/overview` and `/google/*` returns 409 `google_required` until that user connects Google. Expect it before any 404/422 when testing panel APIs.
  - The VPS needs Node ≥ 22.13, because PM2 doesn't pass `--experimental-sqlite`. Deploy runbook: `docs/deploy-meetings-release.md` (+ `docs/deploy-meetings-final-checks.md`).
  - Booking link cards (`linksView` in `Meet Scheduler/public/js/admin.js`): the click handler resolves `e.target.closest('[data-act]')` because buttons hold SVG icons; the on/off control is a `role="switch"` button. Look rules: `Meet Scheduler/docs/DESIGN.md`.

## Conventions (load-bearing)

- **Multi-tenancy:** every chat/message/media/lock/note row scopes by `session_id`. Never write a query without it. One exception: `chat_list_members` (custom chat lists, `chat-list-routes.js`) has no `session_id`, so every query on it goes through the owning `chat_lists` row, which carries the session and the user.
- **Deleted logins:** `auth_users.deleted_at` marks a permanently deleted employee. `deleteTerminatedEmployee` (`hr/employees.service.js`, `DELETE /api/employees/:id`, admin + CSRF) only accepts terminated employees (409 `not_terminated`), renames the login to `<username>~deleted-<id>` so the username and email can be reused, disables it and revokes its sessions. No row is removed, so chats, issues and audit rows keep their user id. New `auth_users` list queries must filter `deleted_at IS NULL`, as HR, presence, `routes/users.js` and vault provisioning do.
- **Single persistence pipeline:** new ingest paths MUST funnel through `_persistIncomingMessage`. It stays a method on `WhatsAppSession` (not in `src/services/`) because it needs `sock`, `room`, `syncState`, `_normalize` and the contact map.
- **DLQ on persistence failure:** any insert inside the pipeline that can throw is wrapped to call `writeToDlq`. Never swallow such an error silently. `writeToDlq` itself never throws.
- **Single media pipeline:** all downloads go through `downloadAndPersistMedia` (`media.js`). It has three call sites: the eager hook, the company REST route and the legacy server.js route. Don't inline download logic in routes.
- **Outbox semantics:**
  - For text, the PENDING row already exists when a send is queued.
  - Media writes no row until the WA echo, or a failed placeholder at dead-letter.
  - vCard/location/forward payloads are not queueable and still return 503 when offline.
- **Design tokens:** `frontend/app/globals.css` + `tailwind.config.js` (source: `design-system/whatsapp-operations-portal/MASTER.md`). **No hex in components**; use the `text-text-*` / `bg-bg-*` classes.
- **`safeText`** (`backend/db.js`, internal): strips only NUL bytes and lone UTF-16 surrogates, which Postgres UTF8 rejects. The old strip-above-U+00FF guard is retired because the prod DB is UTF8, so emoji, Hindi and Chinese persist. A WIN1252 DB is unsupported; create it UTF8 (see Commands).
- **Media safety:**
  - `assertUnderMediaDir` (`media.js`) blocks `..` escapes.
  - `safeContentDispositionFilename` (`company-routes.js`, duplicated in server.js) ASCII-encodes filenames with an RFC 5987 `filename*`.
  - Media files are named `<sessionId>-<msgId>.<ext>` under `<yyyy-MM>/`.
  - `/media/*` requires auth and has its own traversal guard.
- **Rate limits:**
  - All limiters share one `rateLimit` middleware, so the 429 body and `Retry-After` are the same everywhere. Buckets are **per user** (`u:<id>`; `ip:<ip>` if a limiter is ever mounted before auth).
  - `send`: 20 burst + 5/s per agent, not per number (N agents get N× that), shared by every outbound action: text, media, voice, contact, location, retry, react, edit, forward.
  - `wa-maint`: 1 token / `WA_MAINT_COOLDOWN_S` (default 900 s), one bucket (exported as `maintLimiter` from `maintenance-routes.js`) shared by `/api/whatsapp/{resync,recover}` and `POST /api/wa/company/{sync,recover-missing}` (same `runManualSync`, unused by the frontend). All four are admin-only + CSRF, and the limiter runs before CSRF, so a CSRF failure still spends the token.
  - `wa-name-repair`: 1 / 120 s. `wa-search`: 6, 1/s. `wa-chat-search`: 20, 4/s (in-chat search + jump-to-date).
  - `news-refresh`: 3, 1/min. `ai-improve`: 10, then 1 per 5 s (each call is a paid Claude API request).
  - Credentials: `cred-reveal` 30, then 1 per 2 s; `cred-audit` 60, 1/s; `cred-export` 5, then 1/min; `cred-project-delete` 5, then 1/min; `cred-vault-login` 10, then 1 per 10 s (`credentials/{routes,vault-routes}.js`).
  - `send` and `news-refresh` read `SEND_RATE_{CAPACITY,REFILL_PER_SEC}` / `NEWS_REFRESH_RATE_{CAPACITY,REFILL_PER_SEC}`; check the `.env` before quoting those numbers.
  - Inventory: `docs/PROJECT_AND_RATE_LIMITING.md`. Its `wa-maint` row still says 1/120 s and "no role gate"; the code is 900 s and admin-only. The same stale "auth-only" claim sits in the server.js `/api/whatsapp` mount comment. The Sync & Recovery menu item and page are admin-only (others see "Admins only").
- **Inbox JID filter:**
  - Only `@s.whatsapp.net` and `@g.us` become chats.
  - `@lid` chat ids are **remapped** to the PN JID (key alt fields, `senderPn` / `participantPn`, or the `lidToPn` cache) and dropped only when they can't be resolved.
  - `@bot` and status/broadcast are dropped.
  - LID→name mappings stay in contacts for in-group display.
- **Locks are advisory:**
  - Never block a send on another user's lock.
  - TTL 90 s. The lock is acquired once via REST on chat open; in practice the client refreshes it only through `agent:typing{isTyping:true}`. The server also accepts `agent:lock op=refresh` and `POST …/collab/locks/:chatId/refresh` (410 `lock_expired`), but no client calls either. There is no periodic heartbeat, and viewing doesn't refresh it (code comments in `collab.js` / `collab-routes.js` / `useChatLock.ts` that say otherwise are stale).
  - **No `lock_override_send` row is written today**, despite the code comments and the UI renderer.
- **Claim ≠ lock:** a claim is persistent ownership (`chats.claimed_by_user_id`); a lock is a transient typing lock. They live in different tables.
- **Notifications gate:**
  - The trigger rule (live, notify, !fromMe) lives once in `shouldNotify`.
  - OS-push mute, quiet hours and per-chat mute live once in `evaluatePushPolicy`, shared by Web Push and FCM. Quiet hours are read in the zone saved with them (`notification_settings.time_zone`, sent by the client with the hours), never the server's clock zone; rows without a zone fall back to the server's hour until `NotificationProvider` back-fills the device zone on load. The in-app sound/popup check (`inQuietHours`) uses the device clock.
  - Server-side, active-chat suppression and the manual Online/Offline gate (`canReceiveNotifications`) apply only to the two OS-push channels. `NotificationProvider` mirrors the manual-offline gate (plus mute, quiet hours and reading-this-chat) for in-app sound and popups.
  - **Never gate the socket `new_notification` emit server-side.** The frontend `NotificationProvider` applies prefs for in-app sound and popups.
  - Don't duplicate gates into `push.js` / `fcm.js`.
- **Presence bridge:** never import `../../server.js` from a service module (the backend is ESM); server.js already imports them, so it becomes a circular import. Read presence (online users, active chats, actively-viewing) through `src/realtime/presence-bridge.js`. It does not export `io`: routes use `req.app.get("io")`, and `sessionManager` gets its own via `setIO`.
- **Tag colors are app-validated:** `TAG_COLORS` in `support-routes.js` (`gray|red|orange|yellow|green|blue|purple|pink`) returns 400 on create/patch. There is no DB CHECK. Extending the palette means updating `TAG_COLORS` and the frontend palette.
- **Event names are frozen:** older docs used `message:new` / `chatlist:bump`, but the code emits `message` (plus a duplicate `new_message` in the same frame; listeners dedupe by id) / `message-update` (edits, reactions, status, revokes, delete-for-me) / `chats` / `chat:update`. Don't rename.
- **Two send surfaces:** legacy `server.js` routes (`/api/wa/sessions/:sessionId/{chats,messages,media,read,send/text,send/media,history}`, behind `requireSessionOwner`) still exist next to `company-routes.js`. Both define a `send` limiter scope, so they share one per-user bucket; changing send limits or media rules means touching both.
- **`DLQ_DIR` is also the outbox root** (`outbox.js`). It is not boot-validated, so an unwritable `DLQ_DIR` silently breaks inbound DLQ writes (`dlq_write_failed_critical`) and outbound queuing.
- **Log keys are a contract** (§17). Don't rename them without updating `scripts/verify-24x7.ps1`. Its step 5 runs only with `-BackendLog <path>` (silently skipped otherwise), and its count of `wa_message_persisted` needs `LOG_LEVEL=debug` (that key logs at DEBUG); otherwise the "matches DB delta" check reads 0 and fails.
- **Chat UI** (§12.8):
  - Keep the render order: mention/team-name split → `formatWhatsAppText` → `linkify` on the leaves.
  - Message actions reuse the existing `onReact` / `onReply` / `onEdit` / `onForward` / `onInfo` / `onDelete` handlers.
  - `postFormWithProgress` stays XHR, with error shape compatible with `handle()`.
  - The pairing splash shows when not `paired`, or when the socket is down **and** a QR is pending (`!paired || (!connected && hasQR)`, `WhatsAppWidget.tsx`); a plain disconnect never shows it. The inbox's `ready` is keyed on `paired`.
- **Re-confirm anything that signs someone out or cuts a connection** with the shared popup: `const [confirm, confirmDialog] = useConfirm()` from `frontend/components/ConfirmDialog.tsx`, `if (!(await confirm({ title, body, confirmLabel }))) return;`, and render `{confirmDialog}` once (it portals to `<body>`, because the Topbar's `backdrop-blur` would clip a fixed overlay). Current users: Sign out and Disconnect 4XBO (Topbar), going offline from the `/me` card (`PresenceCard`, `GO_OFFLINE_CONFIRM` from `lib/presence.ts`; turning back on doesn't ask — the Topbar switch `PresenceIndicator` currently toggles without asking, despite the `lib/presence.ts` comment), push unregister/disable (`NotificationSettings`), repair/force reconnect (`/admin/whatsapp-status`), and role change, disable and password reset (`/admin/users`, all revoke the user's sessions), plus employee archive on `/employees/[id]` (the `/employees` list's terminate / delete-permanently uses its own inline modal) and deleting a custom chat list (`WhatsAppWidget`). Credentials use it too: credential delete, the Access page (reset authenticator, disable a login, allow PDF export) and `CredentialFormModal`'s discard-changes prompt. Cancel has focus first; Escape and a scrim click cancel. Other plain deletes (tags, canned replies, departments) still use native `confirm()`.
- **Outbound edits:** only the portal user who sent a message may edit it. Admins are not exempt (403 on mismatch).
  - Mentions are re-derived backend-side and attached as Baileys `mentions`, never as a top-level `contextInfo`.
  - Optimistic mention bubbles store the **wire** text (`@<digits>`) so the echo dedups.
- **Message info (Read by / Delivered to)** reads `message_receipts`, not `messages.status`. `receipts.js` writes one row per recipient from `_onReceiptUpdate` (groups) and the `_onMessagesUpdate` status branch (1:1), only for existing `from_me` rows, earliest time wins; the row cascades with its message. The tick still comes from `messages.status`, which goes blue on a group's *first* reader. Details: ARCHITECTURE.md §12.8.
- **Profile photos:** user pictures go through `queryUserPictureUrl` (`avatars.js`), not `sock.profilePictureUrl`. Baileys rc13 misplaces the privacy token and WhatsApp never answers, so every contact photo silently timed out. Remove the workaround when Baileys is upgraded to rc14+. Picture changes arrive as `contacts.update` with `imgUrl: "changed" | "removed"` and are fetched with `force`; a 404 clears the photo. Details: ARCHITECTURE.md §6.5.
- **Group members' phone numbers** come from Baileys 7's `participant.phoneNumber` (`normalizeGroupMeta` in `src/whatsapp/db.js`). Baileys 7 has no `participant.jid`; reading it left every LID member nameless ("WhatsApp user ####"). Raw Baileys metadata is `{ id, phoneNumber }` and the stored rows are `{ jid, pn }`; `_indexGroupMetaParticipants` takes both.
- **News module never imports Baileys or server.js.** Its only outbound path is `sessionManager.sendText`, and all of its routes are admin-only.
- **AI is suggestion-only and never sends.** `/api/ai/improve` (`backend/src/ai/`) only returns rewritten text for the composer; the agent's Send is the only send path. It imports nothing from WhatsApp/notifications/presence, never logs the draft or result, and is off (button hidden) while `ANTHROPIC_API_KEY` is empty.
  - Routes: `GET /api/ai/config` (`{ improve, styles }`, auth only) and `POST /api/ai/improve` (`{ text, keep[], mode?: "fix"|"professional", style? }`; missing `mode` means `fix`; auth + CSRF + `ai-improve` limiter, any role). `fix` corrects English and keeps length; `professional` rewrites in one of `PRO_STYLES` (ids `concise|medium|detailed|formal|friendly|structured`; array order is the menu order, missing `style` means `formal`), picked from the list under **Professional** in the composer menu. Frontend client: `frontend/lib/ai.ts`.
  - Links and tracked `@Name` mentions are masked as `[[n]]`. A changed placeholder or number gets one retry, then the backend rejects the rewrite (422 `ai_output_rejected`; also on `stop_reason: max_tokens`). Keep those guards if you touch the prompt.
  - Defaults `claude-haiku-5-5`, effort `low`, 15 s timeout, 2000-char drafts; override with `AI_IMPROVE_{MODEL,EFFORT,TIMEOUT_MS,MAX_CHARS}`. `max_tokens` is fixed at 4096 because adaptive thinking counts toward it; don't shrink it.
- **Credentials values are decrypted in exactly three places** in `backend/src/credentials/db.js`: `getCredential()` (writes the `view` audit row before returning, fails closed), `getCredentialVersion()` (an earlier version, `GET /:id/versions/:versionId`, same `cred-reveal` limiter, writes `view_version` before returning, fails closed) and `loadCredentialsForExport()` (only behind `POST /export`, which checks the admin-granted `can_export`, a fresh authenticator code, and writes the `export` audit row first). `vault.js` separately calls `decryptValue` for the TOTP secret. `updateCredential()` snapshots the replaced summary + fields into `credential_versions` / `credential_version_fields` by copying the ciphertexts (AAD is the credential id, so nothing is decrypted), keeping the newest `MAX_VERSIONS` (20); `GET /:id/versions` lists them without values. List endpoints return summaries and counts only; keep any new query off the `value_encrypted`/`iv`/`auth_tag` columns. Never log a request body or put a value in an error message or audit `detail` on this router. The PDF is pdfkit (`export-pdf.js`), AES-256 encrypted with the user's chosen password.
  - `CREDENTIALS_ENC_KEY` (32 bytes, base64 or 64 hex chars) must never change once values exist; there is no rotation. Unset → 503 `credentials_not_configured`.
  - Portal admins + operators only (viewers 403, link hidden). **Every admin/operator has a vault login automatically**: nobody creates or removes one, and there is no POST/DELETE on `/vault/accounts`. `provisionVaultAccounts()` (`vault.js`) inserts missing rows from `auth_users` whenever one is needed (status/sign-in, the Access list, an admin PATCH), with portal admins as Credentials `admin` and operators as `user`. Disable is the only way to shut someone out. Inside, admin features (deleting and restoring projects, restoring credentials, both Recently deleted lists, Activity) follow the **Credentials role** of the person's vault login (`admin|user`, changed on Access, `requireVaultAdmin()`), not the portal role. Users create and edit projects, and create, edit and delete credentials. **Only a Credentials admin deletes a project, and only with a fresh authenticator code**: `DELETE /projects/:projectId` takes `{ code }`, checks the admin role, then `confirmFreshCode(…, "delete_code")` (same replay guard and lockout as sign-in; a wrong code is a `vault_failed` row with stage `delete_code`), behind the `cred-project-delete` limiter (5, then 1/min). The delete is soft (`softDeleteProject()`, `project_delete` audit row with name + credential count) and Restore brings it back. In the UI it's the Projects card ⋮ menu and the project page, both admin-only, through `DeleteProjectDialog` (warning + code). Managing logins (`/vault/accounts`, `requireAccessAdmin()`) is portal admins always, or Credentials admins with an unlocked vault. Credential deletes are soft (`deleted_at`), so an admin can undo any user's delete. A deleted project hides its credentials everywhere; any new credential query must join `credential_projects` with `deleted_at IS NULL`, as the existing ones in `credentials/db.js` do.
  - **Vault gate:** every data route sits behind `requireVault()`. Sign-in is authenticator-only (no vault email or password): on the first visit, and after an admin resets the authenticator, `POST /vault/enroll` returns a QR code and `POST /vault/verify` stores it with the first RFC 6238 code; after that `POST /vault/unlock` takes only the code. The portal login is the other factor, so whoever first opens Credentials with a person's portal session binds that person's authenticator (Access shows **Awaiting setup** until then; an authenticator reset undoes it, while disable blocks the login but keeps the authenticator). Five wrong codes lock the login for 15 min (Access → Unlock clears it). Sessions are bound to the portal session and expire after `CREDENTIALS_VAULT_TTL_MS` (1 h). Only `/vault/*` and, for portal admins, the Access page are outside it. Keep new data routes after the `router.use(requireVault())` line, and route new client calls through `guarded()` in `lib/credentials.ts`. Details: ARCHITECTURE.md §22.
  - Secret-name pattern and length limits live in both `validate.js` and `frontend/lib/credentials.ts`.
  - Separate from planner.4xbo.com (a Supabase app with plaintext credentials); nothing syncs.
- **Chat look follows WhatsApp Web** (ARCHITECTURE.md §12.8 *WhatsApp look*): emoji come from the vendored `"WA Emoji"` font (`app/emoji-font.css`), which must stay **last** in every font stack or digits render as emoji keycaps; bubble time/ticks go through `BubbleMeta` with its invisible trailing spacer; the composer is one pill on the wallpaper. Colours stay tokens (`--wa-composer`, `--wa-bubble-shadow`, `--wa-attach-*`).
- **Native shells load the live site.** A VPS deploy updates the APK and the desktop app. Only native-config or native-code changes need a rebuild. On native Android, Enter inserts a newline (an `isNativeApp()` branch); don't unify it with web.
  - The WebView ignores `<a download>`: `frontend/android/.../MainActivity.java` registers a `DownloadListener` that hands http(s) URLs to `DownloadManager` with the WebView cookie (so auth-gated `/media` works). `blob:`/`data:` downloads (the CSV export and the Credentials PDF download) only show a "save from a browser" toast.

## Gotchas

- **`backend/server.js` and `backend/db.js` defeat grep.**
  - server.js has a literal NUL in `safeContentDispositionFilename`'s regex.
  - db.js has a NUL plus invalid Latin-1 bytes in `NON_LATIN1_RE` / `safeText`, so `read` needs `:raw` for it.
  - grep tools **silently return nothing** for both files, and `git diff` treats them as binary. Use `read` with line ranges. `grep -a` works in a shell.
- **`start.bat` (with PM2 installed) and PM2 run the PROD profile.** Without PM2, `start.bat` falls back to `npm run dev` windows (dev profile, no Meet Scheduler).
  - `ecosystem.config.cjs` hard-codes `NODE_ENV=production` and has no `env_development` block, so `--env development` selects nothing. The backend then exits at boot with `push_vapid_missing` unless `VAPID_*` are set, and uses `SameSite=None; Secure` cookies unless `backend/.env` sets `COOKIE_SAMESITE`/`COOKIE_SECURE`. The frontend runs `next start`, which needs a prior `next build`.
  - `start.bat` seeds a missing `backend/.env` from `backend/.env.example`, which is a **VPS template**: `NODE_ENV=production`, `/srv/4xbo/*` dirs, `UPLOAD_MAX_BYTES` 25 MiB. On a dev box edit those after seeding.
  - `start.bat` creates the Docker `wa-postgres` container with its own hard-coded password and DB name `wa` (Camp's name; this portal uses `wa_portal`), so neither need match `DATABASE_URL` in an existing `.env`. `stop.bat` stops it unless `--keep-db` is passed, and force-kills whatever listens on :3000/:4000. It never stops `meet-scheduler`.
- **Cookie redirect loop:**
  - `src/auth/config.js`: `COOKIE_SAMESITE` defaults to `None` in prod (`Strict` otherwise), and `COOKIE_SECURE` tracks prod. Prod cookies are therefore `SameSite=None; Secure`, which plain-HTTP drops, giving an infinite `/login?next=` loop.
  - Local fix: `npm run dev` with `NODE_ENV=development` in `backend/.env` (dotenv supplies it when the process env has none), or set `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false`, which override the NODE_ENV defaults. This dev box's `.env` has both.
  - Plain-HTTP prod host fix: `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false`.
  - The cookie name can be overridden with `AUTH_COOKIE_NAME`.
- **`AUTH_PEPPER` is required in every environment.** Boot refuses without it (or if it is under 32 chars), dev included.
  - Prod additionally needs `DATABASE_URL` and `FRONTEND_ORIGIN` and rejects `SKIP_DB=1`. It also length-checks `AUTH_RECOVERY_SECRET` (≥32) and `BOOTSTRAP_ADMIN_PASSWORD` (12–24) when set.
  - Without `DATABASE_URL` (or with `SKIP_DB=1`) `backend/db.js` has no pool and boot exits in Phase 1 (`boot_auth_hr_failed`: "auth requires DATABASE_URL"). The in-memory store in db.js is unreachable through server.js.
  - Missing VAPID keys are fatal in prod. Missing Firebase creds only make FCM a no-op.
- **Repo-relative fallbacks still exist.**
  - `health-detector.js` falls back to `process.cwd()/auth`, while `sessionManager.js` falls back to `backend/auth` (`__dirname`). If `AUTH_DIR` is unset and cwd isn't `backend/`, the detector reports `credsless_connected`, and `/api/whatsapp/repair` would then **wipe** the session.
  - `dlq.js` / `outbox.js` fall back to `backend/dlq`, `media.js` to `backend/media`. Set `AUTH_DIR`/`MEDIA_DIR`/`UPLOAD_DIR`/`DLQ_DIR` explicitly.
  - Exception: `company-routes.js` hard-codes its multer temp dir to `backend/uploads` and ignores `UPLOAD_DIR` (server.js and `outbox.js` honour it). HR photo uploads (`hr/routes/employees.js`) also ignore it and use `os.tmpdir()/hr-uploads`.
- **`/api/whatsapp/repair` is destructive** (admin + CSRF). For `credsless_connected` / `logged_out_pending_repair` it calls `sessionManager.destroy()`, which wipes creds, chats, messages and contacts, and forces a fresh QR.
- **The auto-backfill fires 12 s after *every* successful connect**, including reconnects and boot resume: `runManualSync` (7-day cutoff, 200-message pages, up to 10 pages per chat) over all anchored chats.
- **`<cwd>/logs/edit-debug.jsonl` (`backend/logs/` under PM2 and `npm run dev`) is an opt-in Baileys event firehose** (`WA_EDIT_DEBUG=1`). It appends synchronously (`appendFileSync`) on the hot event path for every event except creds/connection/presence/blocklist updates, so enable it only while diagnosing edits, then turn it off.
- **`releases/` holds tracked binaries:** `4XBO-Support-1.0.2-release.apk` (versionCode 3; signed with the same `4xbo-release.keystore` certificate as 1.0.0/1.0.1, SHA-256 `a9269727…f9393`) and `4XBO-Support_1.0.0_x64-setup.exe`. Rebuild and replace after a native change; one file per platform, don't add more binaries casually. Bump `versionCode`/`versionName` in `frontend/android/app/build.gradle`, and the desktop version in all of `desktop/package.json`, `desktop/src-tauri/{Cargo.toml,tauri.conf.json}` (+ both lockfiles).
  - **Desktop version lag:** `desktop/package.json` / `Cargo.toml` / `tauri.conf.json` (and both lockfiles) already say `1.0.1`, but no 1.0.1 installer was ever built — `desktop/src-tauri/target/release/bundle/` still holds the 2026-09-19 `1.0.0` NSIS exe and MSI, `releases/` the `1.0.0` exe, and `desktop/src/` + `src-tauri/` sources are unchanged since. Either build and publish 1.0.1 or don't bump further on top of it.
  - APK build on this box: `JAVA_HOME` points to a JDK that is no longer installed, so pass the installed one for the command (`JAVA_HOME='C:\Program Files\Microsoft\jdk-21.0.12.8-hotspot' ./gradlew.bat assembleRelease --no-daemon` from `frontend/android/`, after `npm --prefix frontend run cap:sync`). `apksigner.bat` breaks on the space in the user folder; run `java -jar <build-tools>/lib/apksigner.jar verify --print-certs` instead and check the certificate matches before replacing the APK.
  - Desktop build on this box: Git's `C:\Program Files\Git\usr\bin\link.exe` comes first on `PATH` and shadows the MSVC linker, so `npm --prefix desktop run build` fails to link from a plain shell. Run it from a shell that first calls `"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"` (cmd.exe), then `npm run build` in `desktop/`. `desktop\_build_msvc.cmd` does exactly that (the vcvars path is this box's Build Tools install). Installers land in `desktop/src-tauri/target/release/bundle/{msi,nsis}/`.
- **`/media/*` requires auth.** `<img src="/media/…">` works only through the cookie-forwarding rewrite; hot-links get 401.
- **The upload cap is `UPLOAD_MAX_BYTES`, and the whole file is buffered in RAM per send.** The code default is 200 MiB, but `.env.example` pins 25 MiB (`26214400`), so a `.env` copied from it gets 25 MiB; check the real `.env`. The company send route has no file-type allow-list: anything sends, and non-media goes as a document. The legacy server.js `/send/media` route still returns 415 for non-image/non-allow-listed docs.
- **`voice_transcode_failed` does not abort the send.** The raw WebM bytes go out labelled Ogg, which risks WhatsApp's corrupt-audio error.
- **Albums group consecutive captionless media by `fromMe` + day + a gap under 60 s, not by sender** (the "same sender" comments in `ChatPanel.tsx` are wrong). In groups, images from different participants can merge.
- **`markOnlineOnConnect: true`.** It is required for contact typing presence (`wa:typing`), and it means the number shows as online to contacts. Typing only flows inward: an agent's typing (`agent:typing` → `AGENT_TYPING`) is shown to other agents only, and nothing sends `sendPresenceUpdate("composing")` to WhatsApp.
- **Demo bypass:** backend `DISABLE_AUTH=1` refuses to engage in production. The frontend `NEXT_PUBLIC_DISABLE_AUTH=1` is **not** NODE_ENV-gated; it only skips client redirects, and the backend still enforces auth.
- **Never let a group speak as one of its own members** (group-as-author bug, fixed 2026-09-18, 4,104 rows cleaned). History rows can carry `sender = <the group's own @g.us jid>`. Four places must agree: `sessionManager.js` `senderIsChatItself` (groups only — in a DM `sender === chatId` is normal), `useMessages.ts` `mergeBatch` (`keepLocalAttribution` only for `fromMe` / `local-*`), and in `ChatPanel.tsx` both the render (`senderIsGroupItself`) and the quoted-name harvest (must not learn from `@g.us` senders).
- **Older messages page from Postgres first** (`ChatPanel` `pageOlderFromDb` → `useMessages.loadOlder`). Only when the DB is exhausted may it call `POST /history`, which re-delivers over WhatsApp and is anti-ban-sensitive.
- **`/apps` installers are served by nginx, not Next and not git**: `/var/www/4xbo-downloads/` at `/app-files/`, `auth_request`-gated, described by `manifest.json`. Publish with `scripts/publish-app-file.sh <windows|android> <file> [version]` — no rebuild/restart. An APK must be signed with the original keystore or it installs as a separate app.
- **Capacitor:**
  - `frontend/android/local.properties` `sdk.dir` MUST use forward slashes, because Java `.properties` treats `\` as an escape. The file is gitignored and per-machine.
  - `google-services.json` (`frontend/android/app/`) is gitignored and applied only when present. Adding it requires `cap:sync` + an APK rebuild.
- **Missing files:**
  - Not in this repo: `.specify/` (constitution), `render.yaml`, `DEPLOY.md`, `.vercelignore`, `specs/005-shared-company-inbox/`. No commit on any branch ever touched these paths (`git log --all -- <path>` is empty), so git can't restore them. Re-supply them if needed.
  - `sw.js` references a non-existent `/icons/badge.png`; the OS default is used.
- **Stale or unused:** `AUDIT_RETENTION_DAYS` is in `.env.example` but no code reads it. Root `*.log` files and `logs/` are gitignored scratch.
- **`graphify-out/` is a gitignored, locally generated code graph** (`GRAPH_REPORT.md` lists the module clusters; built 2026-10-19). It goes stale with every change: use it only to orient and confirm against the source.

## Key paths

**Backend core and engine**
- `backend/server.js`: boot phases, Socket.IO handlers, `/media`, `/healthz`, `/readyz`, router mounts, shutdown.
- `backend/src/index.js`: the Phase 1 mount.
- `backend/db.js`: `initSchema` (chats, messages, contacts, Phase 2A/2B/2C tables) and helpers (`getAllChats`, `getMessages`, `getMessageRaw`, `applyReaction`, `applyMessageEdit`, `purgeUnsupportedMessages`).
- `backend/src/whatsapp/sessionManager.js`: Baileys lifecycle, watchdog, `_persistIncomingMessage` / `_persistInBackground`, sends, outbox hooks, `editMessage`.
- `backend/src/whatsapp/{media,avatars,dlq,outbox,voice,media-sweeper}.js`: the pipelines in §6.
- `backend/src/whatsapp/db.js`: `whatsapp_sessions`, `group_metadata`, `wa_sync_logs` (and contact helpers).
- `backend/src/whatsapp/{health-detector,events,name-repair,group-lid-backfill,agent-sla}.js`: drift detector, connection events, repair jobs, SLA.
- `backend/src/whatsapp/receipts.js`: `message_receipts` schema + `recordReceipt` / `listReceipts` (Message info).

**Backend routers**
- `company-routes.js` (primary inbox REST) plus `{collab,support,canned,profile,export,maintenance,chat-list}-routes.js` and `routes.js` (legacy) under `backend/src/whatsapp/`. See §7. `collab.js` owns `conversation_locks`, `agent_activity`, `internal_notes`, `chat_user_prefs`, `chat_lists` + `chat_list_members` and the outgoing-attribution map.
- `backend/src/routes/{system,agent-performance}.js`.
- `backend/src/issues/*`, `backend/src/news/*`, `backend/src/ai/{improve,routes}.js` (AI Improve), `backend/src/credentials/{crypto,validate,db,routes,vault,vault-routes,totp,export-pdf}.js` + `down.sql` (Credentials; `vault.js` holds `requireVault` / `requireVaultAdmin` / `requireAccessAdmin`).

**Backend notifications, auth, realtime**
- `backend/src/notifications/{service,push,push-routes,fcm,db,routes}.js`: `fanOutWebPush` / `fanOutFcm` are private to `service.js`, and `fcm.js` holds the FCM sender and schema.
- `backend/src/auth/*`: `config.js` (env validation and cookie defaults), sessions, `sessionCache.js`, CSRF, lockout, password, audit, bootstrap, `db.js` (the "auth requires DATABASE_URL" guard). `backend/src/middleware/*`: auth, CSRF, role, rateLimit, securityHeaders. `requireSessionOwner` lives in `whatsapp/routes.js`. `backend/src/util/{logger,httpError,clientIp}.js`.
- Phase 1 mount modules (`backend/src/index.js`): `backend/src/routes/{auth,users,system}.js`, `backend/src/hr/*` (employees, departments, activity, photos; routers in `hr/routes/`), `backend/src/presence/*`. `routes/agent-performance.js` is mounted by server.js.
- `backend/src/realtime/presence-bridge.js`.

**Backend scripts**
- `backend/scripts/{media-cleanup.js,media-sweep.js,reset-admin-password.mjs}`.
- `scripts/{deploy.sh,verify-24x7.ps1,verify-push.ps1,dlq-recovery-test.mjs,verify-production.sh,backup.sh,publish-app-file.sh,purge-stale-push.sql,fix-postgres.ps1}`.
- `backup.sh` reads `.env` line by line and never `source`s it, because a Neon URL's `&` would break the shell.
- `backend/test/*.test.js`: the Credentials suites (api, crypto, export-pdf, totp, validate).

**Frontend**
- `frontend/app/*`: pages (§12.1). `frontend/app/meetings/page.tsx`: Meetings. `frontend/app/credentials/{page,layout}.tsx` + `projects/`, `[projectId]/`, `access/`, `activity/`: Credentials.
- `frontend/components/ChatPanel.tsx`, `ChatList.tsx`, `MessageInfoDialog.tsx`, `ContactInfoPanel.tsx`, `MediaViewer.tsx`, `MessageSearchPanel.tsx`, `ConfirmDialog.tsx`, `NotificationSettings.tsx`, `PresenceCard.tsx` / `PresenceIndicator.tsx`, `AuthGate.tsx` (reads `NEXT_PUBLIC_DISABLE_AUTH`), `QRLogin.tsx`, `WhatsAppWidget.tsx`, `mentions/*`, `inbox/*`, `shell/{AppShell,Sidebar,Topbar}.tsx`, `news/ForexNewsConsole.tsx`, `issues/*`.
- `frontend/components/credentials/*` (VaultGate, VaultProvider, VaultLoginModal, ExportDialog, CredentialFormModal …), `components/ui/*`.
- `frontend/lib/{api.ts,socket.ts,realtime.tsx,company-session.tsx,notification-context.tsx,notification-desktop.ts,notification-sound.ts,notify.ts,push.ts,linkify.tsx,datetime.ts,theme.tsx,sender.ts,types.ts,auth.ts,presence.ts,activity.ts,mentions.ts,ai.ts,credentials.ts,news.ts,issues.ts}`, `lib/hooks/*`, `lib/native/*`.
- `frontend/next.config.js`: rewrites (`/api`, `/media`, `/socket.io` only when `BACKEND_URL` is set; `/meet` unless `MEET_URL` is set empty — unset defaults to `http://127.0.0.1:3100`) and security headers. Keep `microphone=(self)`, or voice notes break. Keep `skipTrailingSlashRedirect: true` and both `/socket.io/` rewrites, or the polling handshake 404s and the UI sticks on "Reconnecting…".
- `frontend/capacitor.config.ts` + `frontend/android/`; `desktop/src-tauri/`.

**Ops and docs**
- `ecosystem.config.cjs`, `start.bat`, `stop.bat`, `releases/`, `docs/` (see *Go deeper*).
- `Meet Scheduler/` (own `CLAUDE.md`).
- `IMPLEMENTATION_PLAN.md` (24×7 persistence north star), `News Bot Md Files/` (`00`–`03`: the news spec), `specs/` (001/003 contracts, 004 full).
