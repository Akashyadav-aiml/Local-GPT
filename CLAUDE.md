# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Start here

4XBO Portal is an internal ops portal built around a **shared company WhatsApp inbox** (Baileys). Around the inbox it adds a support-CRM layer (claim/status/tags), RBAC, realtime presence, Web Push + native Android (FCM), HR/employee management, an Issues board, a Forex-news broadcaster, AI "Improve" writing help, an encrypted Credentials vault (authenticator sign-in) and a Meetings page (the separate `Meet Scheduler/` app, framed). Capacitor-Android and Tauri-desktop apps are thin shells around the live prod site. Backend: Node 20 / Express 4 / Socket.IO / Baileys 7 + PostgreSQL. Frontend: Next.js 14 (App Router) / React 18 / Tailwind.

- **First: check which host you're on** (see *Host context*). On the live VPS the dev instructions are wrong.
- **Run it (dev box only):** `npm run install:all`, then `npm run dev` (backend :4000, frontend :3000, Meet Scheduler :3100). Not `start.bat`/PM2: with PM2 installed they launch the prod profile (see Gotchas).
  - **:3000 is often taken by the sibling Camp portal's `next dev`.** Don't kill it; from `frontend/` run `node node_modules/next/dist/bin/next dev -p 3001` (the dev `FRONTEND_ORIGIN` allows :3001). Start it with node directly: killing an `npx`/`cmd` wrapper on Windows can leave the real `next dev` alive, and a second dev server sharing `frontend/.next` corrupts it (`ENOENT … .next/static/chunks/app/…`, exit 1). Recover by killing every `next dev` for this folder and deleting `frontend/.next` (no prod build there unless `.next/BUILD_ID` exists). Always use cwd `frontend/`: the `tailwind.config.js` content globs are cwd-relative, so `next dev frontend` from the root serves unstyled pages and caches that CSS.
  - **Don't run `stop.bat` while Camp is up:** it force-kills every listener on :3000/:4000.
  - `frontend/.env.local` must set `BACKEND_URL=http://localhost:4000` (template `frontend/.env.example`), or every `/api` call goes to Next and 404s.
- **Verify a change** (and always drive the actual flow too):
  - Frontend: `npm --prefix frontend exec -- tsc -p frontend --noEmit`. Not `next lint`: no ESLint config, it prompts or hangs.
  - Backend: `node --check backend/path/to/file.js` (no backend lint). `npm --prefix backend test` runs the `node:test` suites in `backend/test/` (Credentials, Employees, Ticketing, notification sound, idle presence) with `--env-file-if-exists=.env`, i.e. the real `backend/.env`. The DB suites create and drop a throwaway `*_test_*` database on the server named by `TEST_DATABASE_URL`, else `DATABASE_URL` (user needs `CREATEDB`; on the VPS that is the prod Postgres server). One test, from `backend/`: `node --env-file-if-exists=.env --test --test-name-pattern="<name>" test/credentials-api.test.js`; tests in an API file share state in order, so a filtered run can fail where the full file passes.
  - Meet Scheduler: `npm --prefix "Meet Scheduler" test`; one test, from `Meet Scheduler/`: `node --disable-warning=ExperimentalWarning --test --test-name-pattern="<name>" test/booking.test.js`.
- **Schema:** no migration tool. Tables auto-create on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema`.
- **Go deeper:**
  - `ARCHITECTURE.md`: the full system; its section numbers (§N) are cited below.
  - `project.md` (product), `docs/PROJECT_OVERVIEW.md`, `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`, `desktop/README.md`, `docs/{deploy,deploy-meetings-release,deploy-meetings-final-checks,backup-restore,runbook,notification-testing}.md`. `docs/runbook.md` §10 is the live-VPS detail. `docs/PROJECT_AND_RATE_LIMITING.md` lists every limiter. `SECURITY_AUDIT.md` is the Phase 0 audit.
  - `docs/ai-improve-text.md`: design behind AI "Improve" (§12.9); its §8 deploy / §9 rollback are the runbook.
  - **Ticketing** (`backend/src/ticketing/`, §14.1, design `docs/ticketing-plan.md`): admin Group tags (one tag per client, one tag per group) and tickets that an engine opens when an employee replies "checking" **from the portal** to a client message in a tagged group and closes on "done" (ask phrases / "?" never count; phrase lists in Ticketing → Settings), or that an employee opens by hand (chat ⌄ menu **Open ticket**, or New ticket). Only the opener or an admin closes/reopens (403 `not_your_ticket`). Mounted only when `TICKETING_ENABLED=1`. Boundary: sends nothing, only reads chat tables, imports nothing from `sessionManager`/Baileys/`notifications/` (a test enforces it); one open ticket per client message (partial unique index); every ticket change writes one `ticket_events` row in the same transaction.
  - `Meet Scheduler/CLAUDE.md` covers the scheduler app.
  - `AGENTS.md` condenses this file; this file wins on conflict. Its commit rule applies here: AI commits end with `Co-Authored-By: Claude <model> <noreply@anthropic.com>` naming the model that made the commit.

## Host context — dev box vs LIVE PRODUCTION

The repo is checked out on two very different machines; most commands below assume the first. Tell them apart with `uname -s` + `pm2 list` before running anything.

| | Windows dev box | Linux VPS (`/root/4xbo-chat`, `srv*`) |
|---|---|---|
| What it is | scratch checkout (`Desktop\Whatapp CRM chat 4.5`). The sibling `Desktop\4xbo-chat 4.5 Camp` is a separate history with a campaigns module; don't port edits blindly. Local DB is `wa_portal`; `wa` on the same Postgres is Camp's (sharing it leaked Camp's `campaign:*` tags into this inbox) | **the live deployment serving `chat.4xbo.com`** |
| Runs via | `npm run dev` | PM2: `whatsapp-backend` (cwd `backend/`), `portal-frontend` (`next start`, cwd `frontend/`), `meet-scheduler` (Node ≥ 22.13) |
| Editing files | harmless | **edits the running product**; a restart drops every agent's socket + the WhatsApp connection |

**On the VPS, the working tree IS production state.** Details for everything below: `docs/runbook.md` §10.

- **`npm run dev` is not safe here:** :3000/:4000 are bound by PM2. To exercise a change, deploy it.
- **Never `git clean -fdx`, `git checkout .` over untracked dirs, or bulk-`rm` in `backend/`.** The persistent dirs are **repo-relative on this host** (`backend/{auth,media,uploads,dlq}`, *not* the `/srv/4xbo` layout of `docs/deploy.md`): live customer media and the **only** copy of the Baileys creds (wiping `backend/auth/` forces a QR re-scan of the company phone). They're gitignored, so nothing warns you.
- **Deploy = `scripts/deploy.sh`** (`--dry-run` first; `--since <rev>` if already pulled by hand). It refuses over local edits, pulls `--ff-only`, `npm ci`s changed packages, builds the frontend beside the live one and swaps it, restarts only what changed, and resumes from `.deploy-pending` after a failure. Then `pm2 logs whatsapp-backend --lines 100` (`boot_*` phases, then `wa_connected`). **Confirm before deploying unless asked.** `ecosystem.config.cjs` changes need `pm2 startOrReload ecosystem.config.cjs` by hand.
- **Nobody is signed out by a deploy, and it must stay that way:** sessions are DB rows (`auth_sessions`, `credential_vault_sessions`, the scheduler's SQLite) and `AuthGate` treats only a 401 from `/api/auth/me` as signed out (5xx or a dropped connection shows "Reconnecting…" and retries). **Never build the frontend in place** while `portal-frontend` runs: it rewrites `.next` under the live server.
- **The running backend is `production`** even though `backend/.env` says `development` (PM2 injects `NODE_ENV`; dotenv never overrides). The prod boot gates are active. Prod `.env` also overrides defaults (`LOG_LEVEL=debug`, `WA_WATCHDOG_STALE_MS=1800000`); check the file before reasoning about timings.
- **`4x-backoffice`** (third PM2 app, `/root/4XBO-WEBSITE`) is unrelated; don't touch it.
- **Backups never alert on failure:** check `/var/log/4xbo-backup.log` before assuming you have a restore point. `4xbo-…-preprune-keep.tar.gz` is pinned on purpose.
- **`backend/.env.bak-*` / `backend/auth-backup-*.tar.gz`** are deliberate rollback points (the tarball is a spare copy of the Baileys creds). Leave them.
- **Media cleanup** uses the orphan diff in `docs/backup-restore.md`, never an age-based `find -delete` (it deletes referenced files whose WhatsApp CDN copy is gone).
- The CRLF / PowerShell notes below are dev-box-only; on the VPS the shell is bash.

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
npm run dev              # concurrently: backend :4000, frontend :3000 (next dev), Meet Scheduler :3100
npm start                # same concurrently runner as dev (NOT a prod start)
npm run dev:backend | dev:frontend | dev:meet   # one process only
start.bat                # Windows launcher (prod profile with PM2; see Gotchas). Subcommands: restart | logs [be|fe] | status
stop.bat                 # stops PM2 whatsapp-backend + portal-frontend (not meet-scheduler), taskkill /F on :3000/:4000, stops Docker `wa-postgres`; --keep-db | --nuke
pm2 start ecosystem.config.cjs   # prod: whatsapp-backend, portal-frontend (needs a prior build), meet-scheduler; fork, instances 1
npm --prefix frontend run build | start | dev
npm --prefix backend run dev     # node --watch-path=server.js/db.js/src (a bare --watch rebooted on every inbound media write). backend/.env is NOT watched: restart after editing it
npm --prefix frontend run cap:sync | cap:open | cap:icons | android:apk:debug | android:apk:release   # Capacitor; ANDROID_CAPACITOR.md
npm --prefix desktop run dev | build | icon   # Tauri (own package.json; npm install inside desktop/ first). Build-host notes: ARCHITECTURE.md §13.3
node --env-file=.env scripts/media-sweep.js [--dry]   # from backend/: the weekend large-media sweep, by hand
scripts/backup.sh        # DB + AUTH_DIR + DLQ_DIR + git bundle (+ MEDIA_DIR unless BACKUP_INCLUDE_MEDIA=0). ENV_FILE defaults to backend/.env. Exit codes and fallbacks: docs/runbook.md §10
psql -U postgres -c "CREATE DATABASE wa_portal WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"   # dev DB (UTF8 required)
```

- **`wa_portal`, not `wa`:** README/runbook/ARCHITECTURE and `start.bat`'s Docker container still say `wa`, which is Camp's DB.
- **`npm exec` keeps the cwd at the repo root**, where there is no `tsconfig.json`; `-p frontend` is required.
- **`scripts/fix-postgres.ps1` is not a UTF8 setup** (it resets a hard-coded postgres password and creates `whatsapp_demo` with the default encoding). Use the psql line.
- **`npm run media:cleanup` is effectively a no-op** (nothing writes the dirs it sweeps); `media-sweep.js` is the real media retention tool.
- **Windows shell:** `VAR=value cmd` is POSIX. In PowerShell use `$env:VAR='value'; cmd`. `npm run media:cleanup:dry` embeds `DRY_RUN=1 …`, which cmd.exe can't parse.
- **CRLF:** `LF will be replaced by CRLF` warnings come from `core.autocrlf` and are harmless; don't "fix" the diff.

## Architecture (brief; details in ARCHITECTURE.md)

- **Processes** (§3, §18): backend `backend/server.js` (:4000: Express, Socket.IO, Baileys, background jobs); Next.js frontend (:3000) proxies `/api`, `/media`, `/socket.io` to `BACKEND_URL` so cookies stay first-party (no proxy when `BACKEND_URL` is unset) and `/meet` to `MEET_URL`; Meet Scheduler (:3100, Node ≥ 22.13, own SQLite). Everything is PM2 fork, instances 1. **Never cluster mode:** Baileys holds one socket per session.
- **Persistent dirs** (§5): server.js validates `AUTH_DIR` (Baileys creds; losing it forces a QR re-scan), `MEDIA_DIR` and `UPLOAD_DIR` as writable before listen. `DLQ_DIR` (`inbound[.dead].jsonl`, `outbox[.dead].jsonl`) is created lazily and **not** boot-validated. Employee avatars go to `HR_AVATAR_DIR` (default `backend/uploads/avatars`). Set all five explicitly on a server.
- **Boot** (§5): Phase 1 auth+HR → Phase 2 schemas (order is load-bearing) → Phase 3 listen on `HOST=::` → Phase 4 auto-resume paired sessions + background jobs (DLQ, outbox, media sweep, presence/activity prune, lock sweep, SLA, name repair, group LID backfill, unsupported-message purge, news scrape + broadcast tick). The dir check, Phases 1–2 and a Phase 3 bind failure are fatal; Phase 4 errors are logged. Without Phase 4 the phone shows "linked" but inbound is silently dropped.
- **Persistence** (§6.3): all inbound goes through `_persistIncomingMessage` (`sessionManager.js`). `insertMessage` (`backend/db.js`) keys on the PK `(session_id, chat_id, id)` with `ON CONFLICT … DO UPDATE … WHERE text IS DISTINCT`: an exact duplicate is a no-op, but a same-id row with different text is applied as an **edit** (`__edit` stamp, `message-update`, no notification), so a pending/echo text mismatch shows as a false "edited". Comments (and two ARCHITECTURE.md passages) saying `ON CONFLICT DO NOTHING` predate this; trust the SQL. The post-insert `_persistInBackground` (`setImmediate`) does eager media download and the notification emit. Postgres is the truth; the socket is a nudge, and the frontend rehydrates from REST on mount, reconnect and `visibilitychange`.
- **DLQ / outbox** (§6.7, §6.10): inbound persistence failures go to `$DLQ_DIR/inbound.jsonl`, replayed every 5 min. Outbound sends that can't reach the socket go to `outbox.jsonl` and replay with the **same message id**. They never share state.
- **Notifications** (§11): `maybeEmitNotification` is the only thing that fires `new_notification`, once per newly inserted row; `shouldNotify` limits it to live, notify, !fromMe. The socket emit always fires; Web Push and FCM add OS-push gates in `service.js`. A preview holding `@<digits>` is first rewritten to `@Name` (`withMentionNames`); a failed lookup still alerts, with the digits (`wa_mentions_resolve_failed`).
- **Rooms** (§9): `wa:<sessionId>` (all inbox/collab events incl. `new_notification` and `ticketing:changed`); `user:<id>` (mention alerts, delete-for-me, `notification_settings` after every settings save); `role:admin` (QR, `wa_alert`, `activity:update`); `presence:update` goes to every socket.
- **Auth** (§10): bcryptjs (`bcrypt` is in package.json but unused) + `AUTH_PEPPER`, httpOnly `portal_session` cookie, CSRF double-submit. Sessions effectively never expire on idle (TTL ~10 years, cookie 400 days).
- **Frontend** (§12): `frontend/app` App Router pages, `components/` (ChatPanel is the big one), `lib/` with `RealtimeProvider` / `CompanySessionProvider` / `NotificationProvider` / `ThemeProvider` and `hooks/`. Sidebar layout §12.7, chat-UI behaviours §12.8.
- **Feature modules:** WhatsApp routers §7, AI "Improve" §12.9, native shells §13, Issues §14, Ticketing §14.1, Forex News §15, Meetings §16, Credentials §22, log keys §17, env vars §18.6.

## Meetings (Meet Scheduler)

Portal hosting: ARCHITECTURE.md §16. Scheduler internals: `Meet Scheduler/CLAUDE.md`.

- **Separate app, tracked here since `268eab5`:** Node ≥ 22.13 (`node:sqlite` without a flag; PM2 can't pass `--experimental-sqlite`), Express 5, SQLite `data/scheduler.db`, not an npm workspace. Its `.gitignore` keeps out `node_modules/`, `.env`, `data/*.db*` (live bookings and sealed Google tokens).
- **Wiring:** `next.config.js` rewrites `/meet(/:path*)` to `MEET_URL` (default `http://127.0.0.1:3100`; empty disables), resolved at `next build`, so changing it in prod needs a rebuild; `/meet/:path*` gets `X-Frame-Options: SAMEORIGIN` (global is `DENY`). `frontend/app/meetings/page.tsx` health-checks `/meet/api/public/config`, frames `/meet/admin`, and drives it only by setting the frame's hash (`#instant` / `#schedule` / `#settings`). The CRM backend has no Meetings code.
- **Sign-in is the portal's:** `Meet Scheduler/src/crm.js` binds the scheduler session to the forwarded `portal_session` cookie and re-checks `/api/auth/me` when it changes. A revocation that leaves the cookie unchanged does **not** end the 30-day scheduler session. No scheduler passwords; each portal user connects their own Google account.
- **Config lives in `backend/.env` as `MEET_*` keys** (the backend ignores them; `Meet Scheduler/src/config.js` reads only those, prefix dropped; an unprefixed real env var wins). There is no `Meet Scheduler/.env` here. `MEET_PUBLIC_BASE_URL` = portal origin + `/meet`; the OAuth client must list `<that>/auth/google/callback`. Never change `MEET_TOKEN_KEY` (everyone reconnects Google).
- **Client links use their own host:** production `MEET_CLIENT_BASE_URL=https://meetings.4xbo.com` (nginx → :3100 keeping `Host`; `docs/deploy.md` §6a). There only client pages and `/api/public/*` answer.
- **Testing gotcha:** with an OAuth client configured, `/meet/api/admin/*` (except `/overview`, `/google/*`) returns 409 `google_required` until that user connects Google. Connect Google navigates the whole window (Google refuses framing) and is blocked inside the Capacitor WebView.

## Conventions (load-bearing)

- **Multi-tenancy:** every chat/message/media/lock/note row scopes by `session_id`; never write a query without it. Exception: `chat_list_members` (custom chat lists, `chat-list-routes.js`) has no `session_id`, so every query on it goes through the owning `chat_lists` row (session + user).
- **Deleted logins:** `auth_users.deleted_at` marks a permanently deleted employee. `deleteTerminatedEmployee` (`hr/employees.service.js`, `DELETE /api/employees/:id`, admin + CSRF) only accepts terminated employees (409 `not_terminated`), renames the login to `<username>~deleted-<id>`, disables it and revokes its sessions; no row is removed. New `auth_users` list queries must filter `deleted_at IS NULL`.
- **Employee roles are labels, not RBAC:** `hr_roles` + `hr_employees.role_id` (Manage roles on the Employees page) grant nothing; access is still `auth_users.role` (admin|operator|viewer). The API returns both: `role` = portal role, `role_id/role_name/role_color` = custom role. Role routes live only at `/api/employees/roles` (mounted inside the employees router, before `/:id`); keep roles out of other pages. Deleting a role unassigns its employees in one transaction. Colours are the 8-name tag palette, mapped to classes in `components/employees/RolePill.tsx`.
  - People are put in a role with `PUT /api/employees/roles/:id/members` (or `employee_ids` on create); terminated employees are never touched. The form selects create departments/roles inline (`SelectWithCreate`). ARCHITECTURE.md §8.
- **Admin edit can reset a password:** `PATCH /api/employees/:id` takes an optional `password` (blank = unchanged), checked by `validatePasswordPolicy`, hashed by `hashPassword`, then `revokeAllForUser` + socket disconnect; audited as `user.password_reset` without the value. `employee.updated` audits only the fields that actually changed. The client copy of the policy is `passwordPolicyError` in `lib/employees.ts`; change both together.
- **Tailwind scans only `app/` and `components/`:** class strings written under `lib/` are never generated. Put class maps in a component file.
- **Single persistence pipeline:** new ingest paths MUST funnel through `_persistIncomingMessage`. It stays a method on `WhatsAppSession` (needs `sock`, `room`, `syncState`, `_normalize`, the contact map).
- **DLQ on persistence failure:** any insert in the pipeline that can throw is wrapped to call `writeToDlq`; never swallow it. `writeToDlq` never throws.
- **Single media pipeline:** all downloads go through `downloadAndPersistMedia` (`media.js`): the eager hook, the company REST route, the legacy server.js route. Don't inline download logic in routes.
- **Outbox semantics:** for text the PENDING row exists when the send is queued; media writes no row until the WA echo (or a failed placeholder at dead-letter); vCard/location/forward are not queueable and return 503 when offline.
- **Design tokens:** `frontend/app/globals.css` + `tailwind.config.js` (source `design-system/whatsapp-operations-portal/MASTER.md`). **No hex in components**; use `text-text-*` / `bg-bg-*` (chat surfaces use the `wa-*` tokens).
- **`safeText`** (`backend/db.js`): strips only NUL bytes and lone UTF-16 surrogates, which Postgres UTF8 rejects. The DB must be UTF8; WIN1252 is unsupported.
- **Media safety:** `assertUnderMediaDir` (`media.js`) blocks `..` escapes; `safeContentDispositionFilename` (`company-routes.js`, duplicated in server.js) emits RFC 5987 `filename*`; files are `<yyyy-MM>/<sessionId>-<msgId>.<ext>`; `/media/*` requires auth and has its own traversal guard.
- **Rate limits** (inventory: `docs/PROJECT_AND_RATE_LIMITING.md`): one `rateLimit` middleware, so the 429 body and `Retry-After` match everywhere; buckets are **per user** (`u:<id>`). `send` (20 burst + 5/s per agent) is shared by every outbound action (text, media, voice, contact, location, retry, react, edit, forward) on both send surfaces. `wa-maint` is 1 token per `WA_MAINT_COOLDOWN_S` (900 s), one bucket (`maintLimiter`) shared by `/api/whatsapp/{resync,recover}` and `POST /api/wa/company/{sync,recover-missing}`, all admin-only + CSRF; it runs before CSRF, so a CSRF failure still spends the token. The server.js `/api/whatsapp` mount comment calling them "auth-only" is stale. `send` and `news-refresh` are env-tunable; check `.env` before quoting numbers.
- **Inbox JID filter:** only `@s.whatsapp.net` and `@g.us` become chats. `@lid` chat ids are **remapped** to the PN JID (key alt fields, `senderPn`/`participantPn`, `lidToPn` cache) and dropped only when unresolvable. `@bot` and status/broadcast are dropped. LID→name mappings stay in contacts.
- **Locks are advisory:** never block a send on another user's lock. TTL 90 s; acquired via REST on chat open and refreshed in practice only by `agent:typing{isTyping:true}` (the `agent:lock op=refresh` and REST refresh paths exist but no client calls them; comments claiming a heartbeat are stale). **No `lock_override_send` row is written today**, despite comments and the UI renderer.
- **Claim ≠ lock:** a claim is persistent ownership (`chats.claimed_by_user_id`); a lock is a transient typing lock, in another table.
- **Notifications gate:**
  - The trigger rule (live, notify, !fromMe) lives once in `shouldNotify`. OS-push mute, quiet hours and per-chat mute live once in `evaluatePushPolicy`, shared by Web Push and FCM. Quiet hours are read in the zone saved with them (`notification_settings.time_zone`), never the server's zone.
  - Active-chat suppression and the manual Online/Offline gate (`canReceiveNotifications`) apply only to the two OS-push channels; `NotificationProvider` mirrors them (plus mute, quiet hours, reading-this-chat) for in-app sound and popups.
  - **Never gate the socket `new_notification` emit server-side**, and don't duplicate gates into `push.js` / `fcm.js`.
  - **Custom chime:** each user can upload their own in-app sound (`/api/notification-settings/sound`, ≤ 1 MB, audio checked by its bytes, stored in `notification_sounds`); settings expose only `customSound: { name, updatedAt }`. OS push keeps the device's sound. §11.
- **Presence bridge:** never import `../../server.js` from a service module (circular ESM import). Read presence through `src/realtime/presence-bridge.js`; it does not export `io` (routes use `req.app.get("io")`, `sessionManager` gets it via `setIO`).
- **Shown presence ≠ toggle:** `user_presence.status` (what coworkers see) is driven by `src/presence/idle.js`: toggle OFF → offline even after reconnects/input; toggle ON → online while there's input, `away` (source `idle`, shown as **Inactive**) after `PRESENCE_IDLE_MS` (default 30 min) without input, online again on the next input; last tab closed → offline. Input comes from `frontend/lib/user-activity.ts` (`presence:activity` + `auth.idleMs` in the socket handshake). Only `manual` log rows reach the notification gate, so never put `manual` in another presence source. An idle user isn't "actively viewing" any chat (bridge), so they get its push. §11.
- **Tag colors are app-validated:** `TAG_COLORS` in `support-routes.js` (`gray|red|orange|yellow|green|blue|purple|pink`), 400 otherwise, no DB CHECK. Extending it means updating the frontend palette too.
- **Event names are frozen:** the code emits `message` (plus a duplicate `new_message` in the same frame; listeners dedupe by id), `message-update` (edits, reactions, status, revokes, delete-for-me), `chats`, `chat:update`. Older docs' `message:new` / `chatlist:bump` are wrong. Don't rename.
- **Two send surfaces:** legacy `server.js` routes (`/api/wa/sessions/:sessionId/…`, `requireSessionOwner`) still exist next to `company-routes.js` and share the `send` bucket; changing send limits or media rules means touching both.
- **`DLQ_DIR` is also the outbox root.** Unwritable, it silently breaks inbound DLQ writes (`dlq_write_failed_critical`) and outbound queuing.
- **Log keys are a contract** (§17). Don't rename them without updating `scripts/verify-24x7.ps1` (its step 5 needs `-BackendLog <path>`, and its `wa_message_persisted` count needs `LOG_LEVEL=debug`).
- **Chat UI** (§12.8): keep the render order mention/team-name split → `formatWhatsAppText` → `linkify` on the leaves. Message actions reuse the existing `onReact` / `onReply` / `onEdit` / `onForward` / `onOpenTicket` / `onInfo` / `onDelete`. `postFormWithProgress` stays XHR with a `handle()`-compatible error shape. The pairing splash shows only when `!paired || (!connected && hasQR)` (`WhatsAppWidget.tsx`); the inbox's `ready` is keyed on `paired`.
- **Re-confirm anything that signs someone out or cuts a connection** with `useConfirm()` from `frontend/components/ConfirmDialog.tsx` (render `{confirmDialog}` once; it portals to `<body>`). Pattern and current users: ARCHITECTURE.md §12.2.
- **Outbound edits:** only the portal user who sent a message may edit it; admins are not exempt (403). Mentions are re-derived backend-side and attached as Baileys `mentions`, never a top-level `contextInfo`. Optimistic mention bubbles store the **wire** text (`@<digits>`) so the echo dedups.
- **Message info (Read by / Delivered to)** reads `message_receipts` (written by `receipts.js` for existing `from_me` rows, earliest time wins), not `messages.status`. The tick still comes from `messages.status`, which goes blue on a group's first reader.
- **Profile photos:** user pictures go through `queryUserPictureUrl` (`avatars.js`), not `sock.profilePictureUrl` (Baileys rc13 misplaces the privacy token, so every photo timed out). Remove the workaround on Baileys rc14+. Changes arrive as `contacts.update` with `imgUrl: "changed" | "removed"`, fetched with `force`. §6.5.
- **Group members' phone numbers** come from Baileys 7's `participant.phoneNumber` (`normalizeGroupMeta` in `src/whatsapp/db.js`); there is no `participant.jid`. Raw metadata is `{ id, phoneNumber }`, stored rows `{ jid, pn }`; `_indexGroupMetaParticipants` takes both.
- **News module never imports Baileys or server.js.** Its only outbound path is `sessionManager.sendText`; all routes are admin-only.
- **AI is suggestion-only and never sends** (`backend/src/ai/`, §12.9). It imports nothing from WhatsApp/notifications/presence, never logs the draft or result, and is off while `ANTHROPIC_API_KEY` is empty. Links and `@Name` mentions are masked as `[[n]]`; a changed placeholder or number gets one retry, then 422 `ai_output_rejected` (also on `stop_reason: max_tokens`). Keep those guards. `max_tokens` is fixed at 4096 because adaptive thinking counts toward it; don't shrink it.
- **Credentials** (`backend/src/credentials/`, full detail ARCHITECTURE.md §22):
  - Values decrypt in exactly three places in `credentials/db.js`: `getCredential()`, `getCredentialVersion()` and `loadCredentialsForExport()`, each writing its audit row first and failing closed (plus `vault.js` for the TOTP secret). Keep new queries off `value_encrypted`/`iv`/`auth_tag`; list endpoints return summaries and counts only. Never log a request body or put a value in an error or audit `detail`.
  - `CREDENTIALS_ENC_KEY` must never change once values exist (no rotation). Unset → 503 `credentials_not_configured`.
  - Every data route sits behind `requireVault()` (authenticator-only sign-in; the portal login is the other factor). Keep new data routes after the `router.use(requireVault())` line, and route new client calls through `guarded()` in `lib/credentials.ts`. In-vault admin rights follow the login's Credentials role (`requireVaultAdmin()`), not the portal role. Every admin/operator has a vault login automatically (`provisionVaultAccounts()`); there is no create/remove endpoint.
  - Deletes are soft. A deleted project hides its credentials everywhere: new credential queries must join `credential_projects` with `deleted_at IS NULL`.
  - Secret-name pattern and length limits are duplicated in `validate.js` and `frontend/lib/credentials.ts`; change both. Separate from planner.4xbo.com; nothing syncs.
- **Chat look follows WhatsApp Web** (§12.8): the vendored `"WA Emoji"` font (`app/emoji-font.css`) must stay **last** in every font stack, or digits render as emoji keycaps; bubble time/ticks go through `BubbleMeta`; colours stay tokens (CSS vars `--wa-composer`, `--wa-bubble-shadow`, `--wa-attach-*`; Tailwind `wa-*` colours such as `bg-wa-in`, `border-wa-wallpaper`).
- **Native shells load the live site:** a VPS deploy updates the APK and desktop app; only native changes need a rebuild. On native Android, Enter inserts a newline (`isNativeApp()` branch); don't unify it with web. The WebView ignores `<a download>`: `MainActivity.java` hands http(s) downloads to `DownloadManager` with the cookie; `blob:`/`data:` downloads (CSV export, Credentials PDF) only show a "save from a browser" toast.

## Gotchas

- **`backend/server.js` and `backend/db.js` defeat grep.** server.js has a literal NUL in `safeContentDispositionFilename`'s regex; db.js has a NUL plus invalid Latin-1 bytes in `NON_LATIN1_RE` / `safeText`. grep tools **silently return nothing** for both and `git diff` treats them as binary. Use `read` with line ranges (`:raw` for db.js), or `grep -a` in a shell.
- **`start.bat` (with PM2) and PM2 run the PROD profile.** `ecosystem.config.cjs` hard-codes `NODE_ENV=production` (no `env_development`), so the backend exits with `push_vapid_missing` unless `VAPID_*` are set, cookies are `SameSite=None; Secure` unless `.env` overrides them, and `next start` needs a prior build. Without PM2, `start.bat` opens `npm run dev` windows (no Meet Scheduler).
  - `start.bat` seeds a missing `backend/.env` from `backend/.env.example`, a **VPS template** (`NODE_ENV=production`, `/srv/4xbo/*` dirs, 25 MiB uploads). Edit it after seeding.
  - `start.bat` creates Docker `wa-postgres` with a hard-coded password and DB name `wa` (Camp's). `stop.bat` stops it unless `--keep-db`, and never stops `meet-scheduler`.
- **Cookie redirect loop:** prod cookies are `SameSite=None; Secure` (`src/auth/config.js`), which plain HTTP drops, giving an infinite `/login?next=` loop. Fix: `NODE_ENV=development` in `backend/.env` under `npm run dev`, or `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false` (this dev box's `.env` has both). Cookie name: `AUTH_COOKIE_NAME`.
- **`AUTH_PEPPER` (≥ 32 chars) is required in every environment**, dev included. Prod also needs `DATABASE_URL` + `FRONTEND_ORIGIN`, rejects `SKIP_DB=1`, and length-checks `AUTH_RECOVERY_SECRET` (≥ 32) / `BOOTSTRAP_ADMIN_PASSWORD` (12–24) when set. Without `DATABASE_URL` boot exits in Phase 1 (`boot_auth_hr_failed`); the in-memory store in db.js is unreachable. Missing VAPID keys are fatal in prod; missing Firebase creds only make FCM a no-op.
- **Repo-relative fallbacks still exist.** `health-detector.js` falls back to `process.cwd()/auth`, `sessionManager.js` to `backend/auth`; with `AUTH_DIR` unset and cwd ≠ `backend/`, the detector reports `credsless_connected` and `/api/whatsapp/repair` would **wipe** the session. `dlq.js`/`outbox.js`/`media.js` fall back to `backend/{dlq,media}`. `company-routes.js` hard-codes its multer temp dir to `backend/uploads`; HR photo uploads use `os.tmpdir()/hr-uploads`. Set the dirs explicitly.
- **`/api/whatsapp/repair` is destructive** (admin + CSRF): for `credsless_connected` / `logged_out_pending_repair` it wipes creds, chats, messages and contacts and forces a fresh QR.
- **The auto-backfill fires 12 s after *every* successful connect** (reconnects and boot resume too): `runManualSync` (7-day cutoff, 200-message pages, ≤ 10 pages per chat) over all anchored chats.
- **`logs/edit-debug.jsonl` is opt-in** (`WA_EDIT_DEBUG=1`): a synchronous Baileys event firehose on the hot path. Enable only while diagnosing edits.
- **`releases/` holds tracked binaries** (APK 1.0.2, desktop 1.0.0 installer). Version bumps, signing, the desktop 1.0.1 lag, dev-box APK/desktop build workarounds and `/apps` publishing: ARCHITECTURE.md §13.3.
- **`/media/*` requires auth.** `<img src="/media/…">` works only through the cookie-forwarding rewrite.
- **Uploads are buffered whole in RAM per send** (`UPLOAD_MAX_BYTES`: code default 200 MiB, `.env.example` 25 MiB). The company send route has no file-type allow-list (non-media goes as a document); the legacy `/send/media` route still returns 415 for non-allow-listed docs.
- **`voice_transcode_failed` does not abort the send:** raw WebM goes out labelled Ogg, risking WhatsApp's corrupt-audio error.
- **Albums group consecutive captionless media by `fromMe` + day + a gap under 60 s, not by sender** (`ChatPanel.tsx` comments are wrong); in groups, different participants' images can merge.
- **`markOnlineOnConnect: true`** is required for contact typing (`wa:typing`) and shows the number online. Agent typing (`agent:typing` → `AGENT_TYPING`) reaches other agents only; nothing sends `composing` to WhatsApp.
- **Demo bypass:** backend `DISABLE_AUTH=1` refuses to engage in production. Frontend `NEXT_PUBLIC_DISABLE_AUTH=1` is not NODE_ENV-gated but only skips client redirects.
- **Never let a group speak as one of its own members** (fixed 2026-09-18). History rows can carry `sender = <the group's own @g.us jid>`. Four places must agree: `sessionManager.js` `senderIsChatItself` (groups only; in a DM `sender === chatId` is normal), `useMessages.ts` `mergeBatch` (`keepLocalAttribution` only for `fromMe` / `local-*`), and in `ChatPanel.tsx` the render (`senderIsGroupItself`) and the quoted-name harvest (must not learn from `@g.us` senders).
- **Older messages page from Postgres first** (`pageOlderFromDb` → `useMessages.loadOlder`). Only when the DB is exhausted may it call `POST /history`, which goes over WhatsApp and is anti-ban-sensitive.
- **Capacitor:** `frontend/android/local.properties` `sdk.dir` MUST use forward slashes. `google-services.json` (`frontend/android/app/`) is gitignored and applied only when present; adding it needs `cap:sync` + an APK rebuild.
- **Missing files:** `.specify/`, `render.yaml`, `DEPLOY.md`, `.vercelignore`, `specs/005-shared-company-inbox/` were never in any commit; re-supply if needed. `sw.js` references a non-existent `/icons/badge.png`. `AUDIT_RETENTION_DAYS` in `.env.example` is read by nothing. Root `*.log` and `logs/` are gitignored scratch.
- **`graphify-out/`** is a gitignored, locally generated code graph (2026-10-19). It goes stale with every change: orient with it, confirm against source.

## Key paths

**Backend core and engine**
- `backend/server.js`: boot phases, Socket.IO handlers, `/media`, `/healthz`, `/readyz`, router mounts, shutdown. `backend/src/index.js`: Phase 1 mount (auth, users, system, HR, presence).
- `backend/db.js`: `initSchema` (chats, messages, contacts, Phase 2A/2B/2C tables) and helpers (`getAllChats`, `getMessages`, `getMessageRaw`, `applyReaction`, `applyMessageEdit`, `purgeUnsupportedMessages`).
- `backend/src/whatsapp/sessionManager.js`: Baileys lifecycle, watchdog, `_persistIncomingMessage` / `_persistInBackground`, sends, outbox hooks, `editMessage`.
- `backend/src/whatsapp/{media,avatars,dlq,outbox,voice,media-sweeper,receipts}.js`: the §6 pipelines and `message_receipts`. `whatsapp/db.js`: `whatsapp_sessions`, `group_metadata`, `wa_sync_logs`, contact helpers. `{health-detector,events,name-repair,group-lid-backfill,agent-sla}.js`: drift detector, connection events, repair jobs, SLA.

**Backend routers**
- `backend/src/whatsapp/company-routes.js` (primary inbox REST) plus `{collab,support,canned,profile,export,maintenance,chat-list}-routes.js` and legacy `routes.js` (§7; `requireSessionOwner` lives there). `collab.js` owns locks, agent activity, internal notes, chat prefs, chat lists and the outgoing-attribution map.
- `backend/src/routes/{auth,users,system,agent-performance}.js`, `backend/src/hr/*` (routers in `hr/routes/`), `backend/src/presence/*`, `backend/src/issues/*`, `backend/src/ticketing/*`, `backend/src/news/*`, `backend/src/ai/{improve,routes}.js`, `backend/src/credentials/*` (+ `down.sql`; `vault.js` holds `requireVault` / `requireVaultAdmin` / `requireAccessAdmin`).
- `backend/src/notifications/{service,push,push-routes,fcm,db,routes}.js` (`fanOutWebPush` / `fanOutFcm` are private to `service.js`). `backend/src/auth/*` (`config.js`: env validation + cookie defaults), `backend/src/middleware/*`, `backend/src/util/{logger,httpError,clientIp}.js`, `backend/src/realtime/presence-bridge.js`.

**Scripts and tests**
- `backend/scripts/{media-cleanup.js,media-sweep.js,reset-admin-password.mjs}`; `scripts/{deploy.sh,backup.sh,publish-app-file.sh,verify-24x7.ps1,verify-push.ps1,verify-production.sh,dlq-recovery-test.mjs,purge-stale-push.sql,fix-postgres.ps1}`. `backup.sh` parses `.env` line by line and never `source`s it (a Neon URL's `&` would break the shell).
- `backend/test/*.test.js`: Credentials (api, crypto, export-pdf, totp, validate), `employees-api`, `ticketing-api`, `ticketing-tickets`, `notification-sound` (each makes its own DB), `presence-idle` and `ticketing-rules` (pure, no DB).

**Frontend**
- `frontend/app/*`: pages (§12.1), incl. `meetings/page.tsx` and `credentials/{page,layout}.tsx` + `projects/`, `[projectId]/`, `access/`, `activity/`.
- `frontend/components/`: `ChatPanel.tsx`, `ChatList.tsx`, `WhatsAppWidget.tsx`, `MessageInfoDialog.tsx`, `ContactInfoPanel.tsx`, `MediaViewer.tsx`, `MessageSearchPanel.tsx`, `ConfirmDialog.tsx`, `NotificationSettings.tsx`, `PresenceCard.tsx` / `PresenceIndicator.tsx`, `AuthGate.tsx`, `QRLogin.tsx`, `mentions/*`, `inbox/*`, `shell/{AppShell,Sidebar,Topbar}.tsx`, `news/*`, `issues/*`, `credentials/*`, `ui/*`.
- `frontend/lib/`: `api.ts`, `socket.ts`, `realtime.tsx`, `company-session.tsx`, `notification-*.ts(x)`, `push.ts`, `linkify.tsx`, `presence.ts`, `mentions.ts`, `ai.ts`, `credentials.ts`, `news.ts`, `issues.ts`, `hooks/*`, `native/*`, and more.
- `frontend/next.config.js`: rewrites (`/api`, `/media`, `/socket.io` only when `BACKEND_URL` is set; `/meet` unless `MEET_URL` is empty) and security headers. Keep `microphone=(self)` (voice notes), `skipTrailingSlashRedirect: true` and both `/socket.io/` rewrites (else the polling handshake 404s and the UI sticks on "Reconnecting…").
- `frontend/capacitor.config.ts` + `frontend/android/`; `desktop/src-tauri/`.

**Ops and docs**
- `ecosystem.config.cjs`, `start.bat`, `stop.bat`, `releases/`, `docs/` (see *Go deeper*), `Meet Scheduler/` (own `CLAUDE.md`).
- `IMPLEMENTATION_PLAN.md` (24×7 persistence north star), `News Bot Md Files/` (`00`–`03`: news spec), `specs/` (001/003 contracts, 004 full).
