# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Start here

4XBO Portal — an internal ops portal whose core is a **shared company WhatsApp inbox** (Baileys), wrapped in a support-CRM layer (claim/status/tags), RBAC, realtime presence, Web Push + native Android (FCM), a Forex-news broadcaster, and thin Capacitor-Android + Tauri-desktop shells around the live prod site. Backend = Node 20 / Express 4 / Socket.IO / Baileys 7 + PostgreSQL; frontend = Next.js 14 (App Router) / React 18 / Tailwind.

- **First: check which host you're on** (see *Host context* below). The dev-box instructions here are wrong on the live VPS.
- **Run it (dev box only):** `npm run install:all`, then `npm run dev` (backend :4000, frontend :3000). Prefer `npm run dev` over `start.bat`/PM2 locally — those launch the prod profile and hit the cookie redirect-loop gotcha (see Gotchas).
- **Verify a change:** frontend → `npm --prefix frontend exec -- tsc -p frontend --noEmit`; backend → `node --check backend/path/to/file.js` (syntax only — no test framework, no backend lint). Confirm behavior by driving the actual flow.
- **Schema:** no migration tool — every table auto-creates on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema`.
- **Go deeper:** `ARCHITECTURE.md` (deepest system writeup, companion to this file), `project.md` (product), plus `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`, `docs/deploy.md`, `docs/backup-restore.md`, `docs/runbook.md`.
- **`AGENTS.md`** is the thin entry point for other coding agents — it delegates here for anything load-bearing. Keep it in sync when the conventions/gotchas below change; don't let it grow into a second architecture doc.

## Host context — dev box vs LIVE PRODUCTION

This repo is checked out on **two very different kinds of machine**, and most of the commands below assume the first. Tell them apart with `uname -s` + `pm2 list` before running anything:

| | Windows dev box | Linux VPS (`/root/4xbo-chat`, `srv*`) |
|---|---|---|
| What it is | scratch checkout | **the live deployment serving `chat.4xbo.com`** |
| Runs via | `npm run dev` | PM2 — `whatsapp-backend` (cwd `backend/`) + `portal-frontend` (`next start`, cwd `frontend/`) |
| Editing files | harmless | **edits the running product**; a restart drops every agent's socket + the WhatsApp connection |

**On the VPS, the working tree IS production state** — treat it as such:

- **`npm run dev` is not safe here.** :3000/:4000 are already bound by PM2; it will either fail or fight the live processes. To exercise a change, restart the real app (below).
- **Never `git clean -fdx`, `git checkout .` over untracked dirs, or bulk-`rm` in `backend/`.** The persistent volumes are **repo-relative on this host** (`backend/.env` points `AUTH_DIR`/`MEDIA_DIR`/`UPLOAD_DIR`/`DLQ_DIR` at `/root/4xbo-chat/backend/{auth,media,uploads,dlq}`, *not* the `/srv/4xbo` layout `docs/deploy.md` describes). That's ~6 GB of live customer media and the **only** copy of the Baileys creds — wiping `backend/auth/` forces a fresh QR scan of the company phone. They're gitignored, so nothing warns you.
- **Deploying a change** = rebuild if the frontend changed, then restart the one app you touched:
  ```bash
  npm --prefix frontend run build && pm2 restart portal-frontend   # frontend (next start serves .next — no build, no change)
  pm2 restart whatsapp-backend                                     # backend (drops + auto-resumes the WA session)
  pm2 logs whatsapp-backend --lines 100                            # verify boot_* phases, then wa_connected
  ```
  Restarting is user-visible. Confirm before doing it unless you were asked to deploy.
- **`backend/.env` says `NODE_ENV=development`, but the running backend is `production`.** PM2's `ecosystem.config.cjs` injects `NODE_ENV=production` into the process env, and `import "dotenv/config"` (first line of `server.js`) never overrides a variable that is already set — so the `.env` line is dead, and every boot logs `boot_start {"env":"production"}`. Consequence: the prod gates (`validateBootEnv`, `validatePushBootEnv`, the `SKIP_DB` refusal, the demo-auth bypass guard) **are active on the live host**. Cookies are `SameSite=None; Secure` via the explicit `COOKIE_SAMESITE=None` + `COOKIE_SECURE=true` (the site is HTTPS). Running `node server.js` by hand from `backend/` *without* PM2 would pick up `development` from `.env` — check `boot_start` rather than assuming.
- **A third PM2 app, `4x-backoffice`, shares this host** but lives in `/root/4XBO-WEBSITE` — unrelated project, don't touch it.
- **Logs are rotated now** — `pm2-logrotate` is installed (`max_size 50M`, `retain 10`, `compress true`, daily). Before that, `logs/whatsapp-backend.out-0.log` had reached ~430 MB and `backend/logs/edit-debug.jsonl` ~46 MB; the latter is now opt-in and empty (see Gotchas). Still check `df -h /` before anything disk-heavy.
- **Prod `.env` overrides that contradict the defaults documented below** — check the file, not this doc, before reasoning about timings: `LOG_LEVEL=debug` (so the log is a `wa_watchdog_tick` + news-tick firehose), `WA_WATCHDOG_STALE_MS=1800000` (30min, not the 10min default), `WA_RECONNECT_THROTTLED_MS=300000`, `PORT=4000`, and the `NODE_ENV`/cookie combination above.
- **Backups**: nightly full snapshot at 02:00 UTC via `/etc/cron.d/4xbo-backup` → `/var/backups/4xbo`, log at `/var/log/4xbo-backup.log` **and** `/var/backups/4xbo/backup.log`. Nothing alerts when a run fails — check the log tail before assuming you have a restore point (2026-08-25: it had been failing silently for a day; see `docs/backup-restore.md` → *Incident*). `4xbo-…-preprune-keep.tar.gz` is pinned out of the retention sweep on purpose — it holds the only copy of the media purged on 2026-08-25.
- **`backend/.env.bak-*` / `backend/auth-backup-*.tar.gz` are deliberate, hand-made rollback points** from the Neon/local-Postgres migrations — untracked, unswept, and (for the auth tarball) a spare copy of the Baileys creds. They look like junk in `git status`. Leave them alone.
- **`backend/media/` holds only what the live DB references** (~100 MB / 176 files after the 2026-08-25 orphan purge). If it balloons again, the cause is usually large document attachments (`.zip`/`.apk`), and the safe cleanup is the **orphan diff** in `docs/backup-restore.md`, never a plain `find -mtime +N -delete` — an age cutoff deletes referenced files whose media is past WhatsApp's ~14d CDN TTL and therefore gone for good.
- The **CRLF / PowerShell notes** further down are Windows-dev-box-only; on this host git prints no line-ending warnings and the shell is bash.

## Engineering Contract

**Core rules:** debug before coding, prove root cause with evidence, smallest safe fix wins, preserve working systems, reuse existing helpers/pipelines, minimize blast radius, challenge assumptions (don't agree automatically). For any non-trivial change, lead with PLAN / ROOT CAUSE / RISKS / EDGE CASES / ROLLBACK before implementing. Realtime work: watch for duplicate events, ordering, reconnect, stale state, memory leaks. DB work: watch query perf, existing indexes, transactions, lock risk, duplicate prevention.

**Surgical mode — do not touch unless the issue explicitly requires it:** authentication, RBAC, the message-persistence pipeline (`_persistIncomingMessage`), the notification gate (`service.js` → `shouldNotify` / `maybeEmitNotification`), Socket.IO event names + rooms, WhatsApp session handling, DB schema, existing public APIs, historical repair jobs, chat/contact/delivery logic.

## Project

4XBO Portal — internal operations portal with a **shared company WhatsApp inbox** (Baileys), employee directory, RBAC, audit log, real-time presence, admin activity tracking, and multi-agent collaboration (chat locks + internal notes). Quick-start in `README.md`; detailed product doc in `project.md`. Full system architecture (backend boot, WhatsApp engine, persistence pipeline, data schema, realtime, frontend, deployment) in `ARCHITECTURE.md`. Design north star is `IMPLEMENTATION_PLAN.md` (persistent 24×7 sync).

> **Git history starts at `Initial commit`.** This is a git repo with remote `origin`; current work branch is `feat/notifications-hardening` (off `main`). The branch has grown past the original two commits (the squashed `653422c Initial commit` + the `d09ca56` notifications/hardening commit) with subsequent feat/fix/docs work, but there is **no pre-history before `Initial commit`**. So any instruction below to `git show <prev-sha>:…` or "fetch from git history" still cannot recover files that were never committed here (`.specify/` tree, constitution, `render.yaml`, `DEPLOY.md`, `specs/005-shared-company-inbox/`, etc.) — they are gone unless re-supplied. The original lineage was branch `002-whatsapp-portal-v2`; treat references to it as historical context only.

Frontend client libs already in `frontend/package.json` — prefer these before adding new ones: `sonner` (toasts), `lucide-react` (icons), `framer-motion` (animations), `recharts` (charts), `clsx` (class merge), `emoji-mart` + `@emoji-mart/data` + `@emoji-mart/react` (composer emoji picker).

## Commands

Run from repo root unless noted. **On the live VPS the `dev` commands are off-limits** — see *Host context* above.

```bash
npm run install:all      # root + backend + frontend
npm run dev              # concurrently: backend (node --watch) + frontend (next dev) — DEV BOX ONLY
npm start                # alias of `npm run dev` (same concurrently runner — not a prod start)
npm run dev:backend      # backend only — http://localhost:4000
npm run dev:frontend     # frontend only — http://localhost:3000
start.bat                # Windows launcher: seeds .env, Docker Postgres, PM2 (or fallback cmd windows), opens browser; subcommands: restart | logs [be|fe] | status
stop.bat                 # Windows teardown: stops PM2 apps, kills orphan PIDs on :3000/:4000, stops Postgres container; flags: --keep-db | --nuke (pm2 delete)
pm2 start ecosystem.config.cjs   # prod: single-instance fork, autorestart, graceful SIGTERM
```

Per-package:

```bash
npm --prefix frontend run dev     # next dev -p 3000
npm --prefix frontend run build   # next build
npm --prefix frontend run lint    # next lint (prompts/hangs — prefer the tsc line below)
npm --prefix frontend exec -- tsc -p frontend --noEmit   # typecheck frontend from repo root (use this instead of lint)
npm --prefix frontend run start   # next start -p 3000
npm --prefix backend  run dev     # node --watch-path=server.js --watch-path=db.js --watch-path=src server.js — watch is SCOPED to source only; a bare --watch also watched AUTH_DIR/MEDIA_DIR runtime writes (every inbound WhatsApp media file bounced the server for a ~60s Neon reboot)
npm --prefix backend  run start   # node server.js (no watch; what PM2 runs)
```

Android (Capacitor) — see `ANDROID_CAPACITOR.md` for the full build/sign/release runbook:

```bash
npm --prefix frontend run cap:sync    # cap sync android — copy web assets + native plugins into android/
npm --prefix frontend run cap:open    # open the android/ project in Android Studio
npm --prefix frontend run cap:icons   # regenerate launcher icons from the brand asset
npm --prefix frontend run android:apk:debug     # cd android && gradlew.bat assembleDebug
npm --prefix frontend run android:apk:release   # cd android && gradlew.bat assembleRelease
```

Uploads sweep (cron-friendly, no Baileys/Express):

```bash
npm run media:cleanup            # deletes UPLOAD_DIR/{images,videos,audio,documents}/* older than UPLOADS_TTL_DAYS
npm run media:cleanup:dry        # same, but DRY_RUN=1 — log only, no fs/db writes
```

Weekend large-media sweep, run by hand (the scheduled tick lives in Phase 4 — see Weekend large-media sweep):

```bash
node --env-file=.env scripts/media-sweep.js --dry    # from backend/ — log only
node --env-file=.env scripts/media-sweep.js          # actually unlink
```

Full backup snapshot (DB + AUTH_DIR + MEDIA_DIR + DLQ_DIR → tar.gz, retention via env):

```bash
ENV_FILE=/srv/4xbo/backend/.env scripts/backup.sh   # see docs/backup-restore.md, docs/deploy.md
```

> **Shell note (Windows dev host):** the `VAR=value cmd` env-prefix forms above are bash/Git Bash syntax. The `media:cleanup*` npm scripts already wire `--env-file=backend/.env` + `DRY_RUN`, so prefer `npm run …`. To set an env var ad-hoc in PowerShell use `$env:VAR='value'; cmd` (the inline `VAR=value cmd` prefix is a parser error there).

> **CRLF note (Windows dev host only — not the VPS):** that checkout stores files with LF, so nearly every `git` operation prints `warning: … LF will be replaced by CRLF the next time Git touches it`. These are benign (`core.autocrlf` line-ending normalization), not errors — don't treat them as a problem or try to "fix" the diff.

No test framework. No backend lint. The frontend has a `next lint` script, but in practice it prompts/hangs (ESLint config setup) — to typecheck the frontend, run `npm --prefix frontend exec -- tsc -p frontend --noEmit` instead (the `-p frontend` is load-bearing — `npm exec` keeps the cwd at repo root, where there's no `tsconfig.json`, so a bare `tsc --noEmit` just prints help). No migration tool — every schema auto-creates on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS`.

Dev DB bootstrap (UTF8 mandatory — see `safeText` note below):

```bash
psql -U postgres -c "CREATE DATABASE wa WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"
# or: scripts/fix-postgres.ps1 (admin shell — resets pw via pg_hba trust flip)
```

## Architecture

### Persistent directories (load-bearing on prod VPS)

`backend/server.js` resolves three persistent volume roots at boot, **validated writable before binding the port** (`boot_dir_ready` / `boot_dir_unwritable` fatal):

| Env var | Default (dev) | What lives here |
|---|---|---|
| `AUTH_DIR` | `backend/auth/` | Baileys multi-file creds per session — losing this forces a fresh QR scan |
| `MEDIA_DIR` | `backend/media/` | Cached inbound media + avatars; served by auth-gated `/media/*` static |
| `UPLOAD_DIR` | `backend/uploads/` | Multer temp + employee avatar uploads |
| `DLQ_DIR` | `backend/dlq/` | Append-only `inbound.jsonl` for failed-persistence WAMessages |

On VPS deploy, mount persistent volumes and point these envs at them. Code never assumes the repo-relative fallback.

### Boot order (`backend/server.js`)

Single-shot, phase-gated. Each phase must succeed or `process.exit(1)`:

1. **Phase 1 — auth + HR** (`mountAuthAndHr(app)` in `backend/src/index.js`): `validateBootEnv` → `initAuthSchema` → `initHrSchema` → `initActivitySchema` → `initPresenceSchema` → `ensureAvatarDir` → `bootstrapAdmin` → mount `/api/auth`, `/api/users`, `/api/system`, `/api/employees`, `/api/departments`, `/api/presence`.
2. **Phase 2 — WhatsApp + collab + events + notifications + push schemas, in order**: `initWhatsAppSessionSchema` → `initSchema` (chats/messages FK whatsapp_sessions; chats picks up `claimed_by_user_id`, `claimed_at`, `status`, `resolved_at`, `resolved_by_user_id` for the support-CRM surface — per-chat mute is **not** a chats column; it's a per-user `chat_user_prefs.muted_until` row created by `initCollabSchema`) → `initCollabSchema` (locks/notes/activity FK whatsapp_sessions; adds `replied_by_user_id` to messages) → `initWaEventsSchema` (`wa_connection_events` audit) → `initNotificationSchema` (`notification_settings` per-user prefs) → `initIssuesSchema` (`issues` + `issue_comments` for the internal Issues board, `boot_issues_schema_ready`) → `initNewsSchema` (the four `news_*` tables, `boot_news_schema_ready`) + `checkNewsTimezone` (scheduler-clock self-check) → `initPushSchema` (`push_subscriptions` per-endpoint web-push rows) → `initFcmSchema` (`device_push_tokens` per-install Android FCM rows, `boot_fcm_schema_ready`) → `initFcm()` (actually boots the Firebase Admin app when creds are present). Phase 2A/2B/2C also create `chat_tags` + `tags`, `canned_replies`, `customer_profiles`, and `agent_sla_daily` — all `CREATE TABLE IF NOT EXISTS` inside their respective router modules at first import. Order is load-bearing. `validatePushBootEnv()` runs alongside Phase 2 and exits 1 in prod if `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT` are missing. `validateFcmBootEnv()` runs too but is **non-fatal** — missing Firebase creds just leaves FCM a no-op (logs `fcm_not_configured`), exactly like the web-push gate.
3. **Phase 3 — bind port**: `app.use(jsonErrorFallback)` registered last before `httpServer.listen(PORT, HOST)`. Default `HOST=::` (dual-stack v6+v4) — on Windows, `localhost` resolves to `::1` first, so a v4-only `0.0.0.0` listener eats ~200ms TCP-fallback per request. Don't change to `0.0.0.0` without a reason.
4. **Phase 4 — auto-resume paired WA sessions** (NOT optional): for each row in `whatsapp_sessions`, if `$AUTH_DIR/<id>/creds.json` exists → `sessionManager.start(s.id)` so Baileys reconnects on boot independently of any frontend. If creds missing but `status=connected`, reset row to `pending`. Plus background intervals:
   - `purgeUnsupportedMessages` (one-shot per session)
   - DLQ drain (one-shot 15s post-Phase-4, then every `DLQ_REPLAY_INTERVAL_MS` default 5min)
   - outbox drain (one-shot 20s post-boot, then every `OUTBOX_DRAIN_INTERVAL_MS` default 30s — replays outbound sends queued during a reconnect; see Outbound send queue)
   - presence-log prune (hourly, 90-day retention)
   - `sweepExpiredLocks` (30s — emits `LOCK_RELEASED` for crashed agents)
   - `collabPruneActivity` (6h, 30-day retention)
   - `mediaSweepTick(MEDIA_DIR)` (every `MEDIA_SWEEP_TICK_MS`, default 15min — the tick itself decides whether the moment is inside the weekend window and whether today's run already happened; see Weekend large-media sweep)
   - `computeAgentSlaDaily` (one-shot 60s post-boot to cover yesterday, then ticks every 5min and fires once at server-local 02:00 — idempotent upsert into `agent_sla_daily`; recompute on demand via `POST /api/admin/agent-performance/recompute`)

Without Phase 4 the phone shows the device linked but the backend silently drops inbound. Boot validation in `backend/src/auth/config.js` refuses to start in prod (`NODE_ENV=production`) when `AUTH_PEPPER`, `DATABASE_URL`, or `FRONTEND_ORIGIN` are missing, or when `SKIP_DB=1`.

### Graceful shutdown

`SIGTERM` / `SIGINT` → `gracefulShutdown`: `httpServer.close()` → `io.disconnectSockets(true)` → `io.close()` → `sessionManager.shutdown()` → `pool.end()`. 25s hard-kill timer. PM2's `kill_timeout: 30_000` (`ecosystem.config.cjs`) wraps this.

### 24×7 persistence model (`IMPLEMENTATION_PLAN.md`)

Backend WhatsApp service is decoupled from frontend lifecycle. Baileys listeners attach at Phase 4 boot and stay attached even with zero connected browsers. All inbound flows through one pipeline: **`_persistIncomingMessage` in `backend/src/whatsapp/sessionManager.js`** — called by both `messages.upsert` and `messaging-history.set` handlers. Idempotent via `messages` PK `(session_id, chat_id, id)` + `ON CONFLICT DO NOTHING`. PostgreSQL is source of truth; Socket.IO is realtime nudge only.

**Eager media download.** Inside `_persistInBackground` (the post-insert path that `_persistIncomingMessage` schedules via `setImmediate`), for inbound messages with `type ∈ {image, video, audio, sticker, document}`, `!fromMe`, and not already downloaded (`EAGER_MEDIA_TYPES` set), `downloadAndPersistMedia` (`backend/src/whatsapp/media.js`) is kicked off fire-and-forget — a bare `.then().catch()`, never awaited (not `queueMicrotask`). Closes Baileys' ~14-day media-URL TTL: an employee can be offline for weeks and still view media from that gap because the file is already on disk. **Live rows only** — `source === "history"` is excluded (2026-08-17 incident): history-sourced rows come from a manual resync/recover or post-pair backfill, their media URLs are almost always past the ~14-day TTL so the fetch is doomed, and a resync replays thousands of rows at once. One resync fired 285 doomed requests at `mmg.whatsapp.net` in ~2min and WhatsApp answered with handshake rejections (`wa_connection_close code:405`) for the next 71 minutes. History media is still fetched lazily, on demand, by the REST media routes. Bounded by per-session concurrency (3) and de-duped by in-flight Map. The same helper backs the lazy REST media routes (`/api/wa/company/media/...`, legacy `/api/wa/sessions/.../media/...`) so all three call sites share one implementation.

**Media on disk.** New writes partition by year-month: `$MEDIA_DIR/<yyyy-MM>/<sessionId>-<msgId>.<ext>`. Legacy flat-layout files (`$MEDIA_DIR/<sessionId>-<msgId>.<ext>`) still resolve via fallback probe in `findExistingMediaFile`. Stored `messages.media_url` records the relative URL of whichever layout was used. The `/media/*` HTTP surface is auth-gated (`requireAuth()` + path-traversal guard + 30d immutable cache).

**Avatars.** `backend/src/whatsapp/avatars.js` schedules `sock.profilePictureUrl(jid, "image")` on `chats.upsert` / `contacts.upsert` / `groups.upsert` / live inbound. 24h refresh window (`AVATAR_REFRESH_MS`; failures/no-pic stamp **`avatar_checked_at`** — `avatar_updated_at` advances only when the bytes actually change, and the staleness gate reads `checkedAt ?? updatedAt` — so privacy-restricted profiles aren't reprobed), per-session 3-parallel gate, in-flight dedup Map. Files land under `$MEDIA_DIR/avatars/{groups,users}/<safeJid>.jpg` (the non-group subdir is `users`, not `contacts`); relative URL persists to `chats.avatar_url` / `contacts.avatar_url`. Bulk re-fetch via `backfillSessionAvatars` is wired into the maintenance routes. A successful refresh emits `avatar:updated` (+ legacy duplicate `contact_avatar_updated`, same payload) to `wa:<sessionId>`.

**Frontend always rehydrates from REST**, never trusts websocket history. `useChats` / `useMessages` refetch on mount, socket reconnect (`useOnReconnect`), and `visibilitychange`. Live socket events append (`mergeIncoming` / `applyDelta`); they never trigger a re-fetch.

### Dead-letter queue (`backend/src/whatsapp/dlq.js`)

Single-writer JSONL at `$DLQ_DIR/inbound.jsonl`. `_persistIncomingMessage` catches any persistence error (DB down, pool exhaustion) → `writeToDlq({sessionId, rawMessage, error})`. `writeToDlq` never throws back — a DLQ-write failure logs `dlq_write_failed_critical` but the Baileys event handler must not crash. `replayDlq(sessionManager)` runs once 15s post-Phase-4 and every `DLQ_REPLAY_INTERVAL_MS` (default 5min) — covers DB-recovers-after-boot. Replay is **not** unbounded: after `DLQ_MAX_ATTEMPTS` (50) replays or `DLQ_MAX_AGE_MS` (30 days) in queue, an entry is archived to `inbound.dead.jsonl` with `archivedReason: max_age|max_attempts` — the inbound mirror of the outbox's dead-letter. `scripts/dlq-recovery-test.mjs` exercises the path.

### Outbound send queue (`backend/src/whatsapp/outbox.js`)

The **outbound** counterpart to the DLQ — they never share state (DLQ = inbound-persistence failures; outbox = outbound sends that couldn't reach the Baileys socket). When `sessionManager.sendText` / `sendMedia` can't deliver now (session mid-reconnect, no live socket, or `sock.sendMessage` threw transiently), it calls `enqueueOutbox` **instead of throwing**: the PENDING `messages` row is already in PostgreSQL, and the outbox entry carries everything to re-issue the send with the **same message id** so the eventual WA echo dedups via the `(session_id, chat_id, id)` PK.

- **Storage:** append-only JSONL at `$DLQ_DIR/outbox.jsonl` (dead-lettered to `outbox.dead.jsonl`); queued media buffers copied durably to `$UPLOAD_DIR/outbox/` so a media send survives a restart after the multer temp file is gone. Same atomic tmp-rename, single-writer discipline as `dlq.js`.
- **Drain:** `drainOutbox(sessionManager)` → `manager._drainOutbox()` → per-entry `manager._executeQueuedSend` / `_failQueuedSend` (in `sessionManager.js`). A `connection:open` triggers a drain for that session; `server.js` runs `drainOutboxTick` as a backstop (one-shot 20s post-boot, then every `OUTBOX_DRAIN_INTERVAL_MS`, default 30s). Entries for a **disconnected** session are skipped without burning an attempt — a multi-hour outage must not exhaust the retry budget before a single real send was tried.
- **Backoff + death:** connected-but-failed retries use exponential backoff with ±20% jitter (`OUTBOX_BASE_BACKOFF_MS` 2s → `OUTBOX_MAX_BACKOFF_MS` 60s, mirroring reconnect backoff). After `OUTBOX_MAX_ATTEMPTS` (8) connected failures or `OUTBOX_MAX_AGE_MS` (24h) in queue, the entry is archived and the row stamped `send_failed_at` so the UI shows a failed bubble with a retry affordance.

### Weekend large-media sweep (`backend/src/whatsapp/media-sweeper.js`)

The **disk-pressure** counterpart to `scripts/media-cleanup.js` — and deliberately a different axis: `media-cleanup.js` sweeps `UPLOAD_DIR` by **age**, this one sweeps `MEDIA_DIR` by **size**. Wired into Phase 4 as a plain `setInterval` (`MEDIA_SWEEP_TICK_MS`, default 15min) calling `mediaSweepTick(MEDIA_DIR)` — the same wall-clock-tick idiom as the news scheduler and the SLA aggregator, no cron/Redis. `server.js` owns the resolved `MEDIA_DIR` and passes it in; the sweeper never guesses the path.

- **Off-hours only, by design.** `inSweepWindow()` gates on `MEDIA_SWEEP_DAYS` (default `0,6` = Sun/Sat, `Date#getDay`) **and** `MEDIA_SWEEP_HOUR` (default 18, server-local). A day's run is claimed once, so the 15min tick can't re-sweep.
- **Never blocks the event loop, never throws.** Files are unlinked one at a time with a `MEDIA_SWEEP_PACING_MS` (25ms) pause between them, so Baileys / Socket.IO / inbound persistence keep their timeslice. Every failure (locked file, EACCES, DB reset) is logged and skipped — the interval must survive it.
- **What happens to the message row: it is NOT deleted.** `media_url` is nulled and `media_downloaded` reset to false — byte-identical to the state of a never-fetched message, so the bubble renders the normal "tap to load" tile and re-downloads on demand. **Caveat that sets the floor:** that re-download only works inside WhatsApp's ~14-day media-URL TTL, which is exactly why the sweeper refuses anything newer than `MEDIA_SWEEP_MIN_AGE_DAYS` (14).
- **Allow-list, not block-list.** Only `MEDIA_SWEEP_EXTS` (archives + video: `.zip,.rar,.7z,.tar,.gz,.apk,.exe,.iso,.mp4,.mov,.mkv,.webm,.avi`) over `MEDIA_SWEEP_MIN_BYTES` (20 MiB) are candidates; an unrecognised extension is left alone rather than guessed at. Cheap documents (pdf/docx/txt) are intentionally absent. The `avatars/` tree is excluded **structurally** (not by size) — re-fetching avatars costs a round trip per contact.
- **Path safety:** the root is `realpath`'d once at start and every candidate compared against it (`media_sweep_skip_outside_root`), same discipline as `assertUnderMediaDir`.
- **Manual runner:** `backend/scripts/media-sweep.js` (`--dry` / `MEDIA_SWEEP_DRY_RUN=1`) — for dry-running before trusting the schedule, and for reclaiming disk mid-incident without waiting for the weekend. Safe to run alongside the live backend.

### Voice notes / PTT (`backend/src/whatsapp/voice.js`)

True WhatsApp push-to-talk requires **Opus-in-Ogg** (`audio/ogg; codecs=opus`); browsers (Chrome MediaRecorder) only produce **Opus-in-WebM**. Sending WebM bytes with an Ogg label is what triggers WhatsApp's "something is wrong with the audio file". `transcodeToWhatsAppVoice` (called from the company voice-send route in `company-routes.js`) remuxes WebM/Opus → Ogg/Opus (mono, ~24kbps, voip profile) via the bundled **`ffmpeg-static`** binary (no system install; ships a Linux binary for the VPS), and derives `seconds` + a 64-byte `waveform` so the bubble renders as a native voice note. Waveform/duration are best-effort — failure logs `voice_waveform_failed` / `voice_duration_failed` and WhatsApp draws generic bars. Scoped to the voice path only; touches no text/media/queue/session logic.

### Watchdog

In `sessionManager.js`. Checks every `WA_WATCHDOG_INTERVAL_MS` (default 30s). If no Baileys event in `WA_WATCHDOG_STALE_MS` (default 10min; **the live host sets 30min**) while still believing `status=connected`, forces `sock.end("watchdog_stale")` to trigger reconnect. Catches half-open sockets where TCP stays alive but no traffic flows.

### Reconnect backoff — and the 405/403 throttle path

`_scheduleReconnect(code)` normally backs off 2s → 60s with jitter. **Close codes 405 / 403 are different**: WhatsApp is *refusing the handshake* (the close carries `durationMs: null` — the socket never opened), i.e. the account/IP is being rate-limited, not a network drop. Retrying every 60s is itself the abusive pattern that sustains the block (2026-08-17: 24 rejected attempts across 71 straight minutes), so from attempt 2 the delay floors at `WA_RECONNECT_THROTTLED_MS` (default 5min). `wa_reconnect_scheduled` logs `code` + `throttled` so the two paths are distinguishable in the logs. Frontend counterpart: `QRLogin.tsx` reads `status` from `GET /api/wa/company` and renders a **"Connecting to WhatsApp…"** pane for `resuming` / `connecting` instead of "scan this QR" — a session that still holds creds will never emit a QR, and the old pane invited an admin to hit Disconnect/Repair (destructive) during a transient throttle.

### WhatsApp surface — routers, one engine

- `/api/wa/company` (`src/whatsapp/company-routes.js`) — **primary surface**. Single global pairing; everyone reads, admin pairs/disconnects, admin+operator send. UI uses this exclusively.
- `/api/wa/company/collab` (`src/whatsapp/collab-routes.js`) — multi-agent locks, internal notes, agent activity. Lock is **advisory** (sends still go through unlocked; audit records the override). TTL 90s (`LOCK_TTL_MS`), heartbeat 30s (`LOCK_HEARTBEAT_MS`) via socket `agent:typing` / `agent:viewing`. Also owns the **teammate @mention alert path** — a second, deliberate notification channel outside the `service.js` gate: note mentions (inside `POST /notes/:chatId`) and `POST /mention-notify` emit `note:mention` / `chat:mention` directly to `user:<id>` rooms (plus `NOTE_ADDED` / `NOTE_DELETED`), with `GET /chat-members/:chatId` scoping the mention picker to agents who worked the chat (`getActiveChatAgents`). The frontend `NotificationProvider` gives each its own DND-gated chime/popup and a per-chat `mentionUnreadByChat` pill. `collab.js` also hosts the pending-attribution registry (`registerPendingAttribution` / `consumePendingAttribution`) that race-proofs `replied_by_user_id` stamping on outbound sends.
- `/api/wa/company/support` (`src/whatsapp/support-routes.js`, Phase 2A) — support-CRM surface. **Claim** (persistent ownership, distinct from the transient typing-lock) / unclaim / **assign** (admin-only reassign of the claim, records `chat_assigned`) / **status** (`open|in_progress|resolved|closed`, CHECK-constrained, re-opening allowed) / **tags** (CRUD on `tags`, apply/remove via `chat_tags` m2m, 8-color palette) / **bulk** (multi-row `claim|release|status|tag|untag` in one transaction — **no mute op**). Per-chat **mute is not on this router**: it's `PUT /api/wa/company/chats/:chatId/prefs` in `company-routes.js` (plain auth, no role gate), writing the per-user `chat_user_prefs` row — which also carries `last_read_ts` (per-user unread marker, fallback `notification_settings.unread_baseline_ts`) and pin/archive flags, bulk-read via `GET /chats/prefs/all`. Every mutation emits `chat:update` to `wa:<sessionId>` and records an `agent_activity` row.
- `/api/wa/company/canned` (`src/whatsapp/canned-routes.js`, Phase 2B) — canned replies. `user_id IS NULL` = org-shared (admin-curated); `user_id = self` = private. PATCH/DELETE allowed for owner OR admin; `POST /:id/use` bumps a usage counter. Composer matches on `/shortcut` prefix.
- `/api/wa/company/profiles` (`src/whatsapp/profile-routes.js`, Phase 2B) — per-`(session,jid)` `customer_profiles` row that survives WhatsApp's address-book resets. PUT upsert (admin+operator), DELETE (admin only).
- `/api/wa/company/export` (`src/whatsapp/export-routes.js`, Phase 3H) — `POST /chat/:chatId` streams CSV transcript in 1k-row pages (no async job, no on-disk staging). CSRF-protected because the download is an audit-worthy side effect.
- `/api/admin/agent-performance` (`src/routes/agent-performance.js` → `src/whatsapp/agent-sla.js`, Phase 2C) — admin SLA dashboard. `GET ?from=&to=` (max 365d window) reads pre-aggregated `agent_sla_daily`; `POST /recompute?date=ms` re-runs the aggregator for a specific day.
- `/api/wa/sessions` (`src/whatsapp/routes.js`) — legacy per-user sessions. Kept for back-compat; shared-inbox UI doesn't hit it.
- `/api/wa/company/connection-events` (in `company-routes.js`) — admin-only read of the `wa_connection_events` audit trail powering `/admin/whatsapp-status`.
- `/api/wa/company/health` / `/api/system/wa-health` (via `src/whatsapp/health-detector.js`) — pure-read drift detector returning `ok | credsless_connected | logged_out_pending_repair | stale_event_loop`. Surfaces three misalignments faster than the watchdog would (creds gone but DB says connected, account unlinked during outage, half-open socket about to fire). Never mutates state — safe to poll.
- `/api/whatsapp/{resync,recover}` (`src/whatsapp/maintenance-routes.js`) — **admin-only + CSRF since 2026-08-17** (was any-authed-user self-service; the blast radius is account-wide, so it isn't a self-service action). Per-user rate-limited to 1 token / `WA_MAINT_COOLDOWN_S` (**default 900s = 15min**, raised from 120s): one click fans `fetchMessageHistory` across every chat *and* re-probes every avatar — that is the press that triggered the 2026-08-17 ban (see *Eager media download*). This is an **anti-ban control, not spam protection**. Emits `history_updated` to `wa:<sessionId>` on success so connected clients refetch. The same router also carries `POST /api/whatsapp/repair` — **admin-only + CSRF, and destructive**: driven by `detectSessionHealth`, for `credsless_connected` / `logged_out_pending_repair` it calls `sessionManager.destroy()` (wipes Baileys creds + chats + messages + contacts and resets the row to `pending` for a fresh QR pair); for `stale_event_loop` it only forces `sock.end()` to trigger reconnect. Emits `wa_alert` (`manual_repair_kickoff`) to `role:admin` and records a `manual_repair` connection event.

All WA routers share one `sessionManager` (`src/whatsapp/sessionManager.js`). Multi-tenant by `session_id`; every chat/message/media path scopes by it. Baileys hardening: `makeCacheableSignalKeyStore`, group metadata `NodeCache` (5min TTL), `getMessage` callback backed by `getMessageRaw`, exponential reconnect backoff with jitter (2s→60s), identity-change `purgeSessionData` on phone swap, `markOnlineOnConnect: false`, `sock.rejectCall` on every offer, only `@s.whatsapp.net` + `@g.us` persisted (LID/bot dropped at ingest), `baileysLogger` no-op (its real logger leaks message bodies).

### Web Push (PWA mobile notifications)

`/api/push` (`src/notifications/push-routes.js` + `src/notifications/push.js`) — pairs with the in-app socket `new_notification` so the same trigger (`maybeEmitNotification` in `service.js`) fans out chime + lock-screen push. Gate logic (mute / quiet hours / `!fromMe` / live-only) lives once in `shouldNotify` — web and mobile can never drift.

- `GET /public-key` — VAPID public key (no auth gate; safe to expose).
- `POST /subscribe` (auth+csrf) — upserts a `push_subscriptions` row keyed by endpoint. `user_agent` captured for the settings UI ("Chrome on Pixel 7").
- `DELETE /subscribe` (auth+csrf) — revoke a single device. Also: `GET /subscriptions` (list own devices), `POST /test` (self-test push), `POST /test/:userId` (**admin** — test push to any user's devices).
- Fan-out: `sendPushToUser(userId, payload)` reads `push_subscriptions WHERE user_id = $1`, calls `webpush.sendNotification` **once** per row (no per-send retry; all rows fan out in parallel via `Promise.all`), **purges rows on 404/410** (expired endpoint), and on any other (transient) error increments that row's `fail_count` — purging it once `fail_count` reaches 5. Skipped entirely when `webPushEnabled()` is false so dev without VAPID keys keeps running. Both OS-push channels also throttle per `(userId, chatId)` — max 1 push / 15s (`shouldThrottle`, mirrored in `push.js` + `fcm.js`, logs `push_throttled` / `fcm_throttled`) — and web pushes go out with TTL 24h / urgency high.
- Active-chat suppression: `presence-bridge.isUserActivelyViewing(userId, chatId)` — if the user has a tab with that chat open via `socket.data.activeChatId`, the push is skipped (socket emit still fires the in-app sound + popup; lock-screen ping would be redundant).
- Boot gate: `validatePushBootEnv()` exits 1 in prod when any of `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT` are missing.
- Frontend: `frontend/lib/push.ts` (registers `/sw.js`, subscribes after user gesture, detects iOS standalone-PWA requirement) + `frontend/public/sw.js` (service worker — handles `push` event → `showNotification`, focuses or opens the chat on click) + `frontend/public/manifest.webmanifest` + `frontend/public/icons/*`. Permission prompt is **only** fired from the Mobile Push settings panel — never automatically.
- Verification: `pwsh scripts\verify-push.ps1` walks the subscribe → send → receive path locally.
- Stale-subscription cleanup: `scripts/purge-stale-push.sql` removes web-push rows orphaned by the domain migration (`*.nip.io` → `chat.4xbo.com`). The origin is never stored (only the push-service `endpoint`), so the discriminator is **time** — `created_at < cutover`. DELETE-only, touches **only** `push_subscriptions` (never `device_push_tokens`), idempotent, dry-run by default (deletes require `-v confirm=yes`). Mode A = before-cutover, Mode B = all (force re-register). Run against prod with `psql "$DATABASE_URL" -f`.

### Chat rendering + composer (`ChatPanel.tsx`)

`ChatPanel.tsx` is the inbox's centre of gravity. Four shipped behaviours have invariants worth knowing before you touch it:

- **Text pipeline order is load-bearing**: split on mentions/team-name highlights **first**, then `formatWhatsAppText` (WhatsApp inline markdown — `*bold*`, `_italic_`, `~strike~`, ` ```mono``` `, recursive so nesting composes), then `linkify` (`frontend/lib/linkify.tsx`) on the leaf text runs. Reorder it and one of them clobbers another. `linkify` is XSS-safe by construction: the regex matches only `http(s)://` / bare `www.`, and `safeHref` re-parses with `URL` and rejects anything not http/https. Native Android routes taps to the device browser via Capacitor `onCreateWindow`, so the WebView never navigates away — no plugin, no APK rebuild.
- **Message action menu**: one `⌄` trigger per bubble (hover on desktop, bubble-tap on touch via `matchMedia("(hover: none)")`) opening React / Reply / Forward / Delete. **It changed only the access pattern** — it reuses the existing `onReply` / `onReact` / `onForward` / `onDelete` handlers verbatim, adding no action logic, permissions, APIs, or state beyond the open/close flags. Don't reintroduce inline action handlers on the bubble.
- **Paste-to-attach**: a paste stages **every** supported file (`pastedAttachments` is a list) into a gallery preview; send routes each through the existing `/send/media` flow via `uploadOneFile`, composer text becoming the caption on the first file only. `/send/media` is token-bucket capped (20 burst + 5/s), so `uploadOneFile` honours `Retry-After` on a 429 and retries the same file (`MAX_RATE_RETRIES` 8) — that pacing is what lets a big batch land instead of erroring. **The accepted-type allow-list lives in two places that must stay in sync**: client `isAllowedFile` + `ACCEPT_FILES` here, and server `ALLOWED_DOC_MIMES` in `company-routes.js`. `.xml`/`.apk`/`.exe` additionally need the **extension fallback** on both sides (`ALLOWED_DOC_EXTS` / the mirrored check) because browsers report them as `application/octet-stream` or an empty type. Every preview object URL is revoked on remove/send/chat-switch/unmount.
- **Album grid**: consecutive same-sender image/video messages (same day, gap < `ALBUM_GAP_MS` 60s) collapse into one grid bubble via `getAlbumRun` — pure rendering over the N rows Baileys already delivers, no backend change. `isAlbumMedia` deliberately **excludes** rows the grid can't render faithfully: caption, quoted reply, reactions, forwarded label, failed send (needs the retry affordance), delete tombstone, or still-optimistic `local-*`. Tile `onError` degrades TTL-expired media to a placeholder instead of a broken image.

### Message search, jump-to-message, upload progress (`ChatPanel.tsx` + friends)

Four surfaces that landed together (`ea8e328` + `fbca29a`); all are UI/route additions — none touches the persistence pipeline.

- **Two different search engines, deliberately.** `GET /api/wa/company/search` (global) is **word-level tsvector** over the `messages.search_tsv` GIN index with `ts_headline` snippets. `GET /api/wa/company/chats/:chatId/messages/search` (in-chat, `components/MessageSearchPanel.tsx`) is a case- and accent-insensitive **substring** match accelerated by `pg_trgm`, because the panel searches as-you-type and `"hell"` must find `"Hello"` — a tsquery can't do that. `unaccent` is probed once lazily and skipped when the extension isn't installed (degrades to accent-sensitive, never fails). Keyset-paginated (`"<ts>_<id>"` cursor), newest first, with optional `senderId` / `before` filters; an unparseable `before` is **ignored, not rejected**, so a half-typed date can't break the panel. **Highlight offsets are computed server-side** and re-based onto the truncated `snippet` (`buildMatch`), so the client never reasons about the truncation offset — keep that split. `chatId` is never trusted alone: every query is scoped by the server-resolved `req.companySession.id`.
- **`MessageSearchPanel` owns its own state** and talks to the thread through exactly two callbacks (`onJump`, `onClose`). It never reads or mutates thread message state, so opening search can't disturb scroll position or live socket updates.
- **Jump-to-message** — tapping a quoted reply or a search hit scrolls to the original and plays the `wa-jump-flash` keyframe (`globals.css`). The target carries a **nonce** so the animation replays when the same message is jumped to twice; React bails on identical state, so without it the second tap looks dead.
- **Real upload progress** — `postFormWithProgress` in `frontend/lib/api.ts` uses `XMLHttpRequest` purely for `upload.onprogress` (`fetch` can't report request-body progress). Its thrown-error shape is kept byte-compatible with `handle()` (`{status, body}`), so the existing 429 / `Retry-After` pacing in `ChatPanel` works unchanged — don't "modernize" it back to `fetch`. 100% means *the backend has the bytes*, not delivered; the bubble's tick still owns delivery state. Cancel aborts the XHR and drops the bubble; a genuine failure keeps the bubble with Retry and holds the `File` so the retry can re-send it.
- **Contact typing indicator** — `useWaTyping` (`frontend/lib/hooks/useWaTyping.ts`) subscribes **once, chat-list-wide** (the sidebar must show "X is typing…" for chats that aren't open) to the `wa:typing` socket event, and sweeps on a 1s tick against each entry's `until` so a lost "paused" packet, a closed socket, or a backend restart clears the bubble on its own. Purely ephemeral — nothing persisted. Sibling of `useTypingIndicator` (teammates, `AGENT_TYPING`); don't merge them.
- **Paging older messages reads Postgres first, WhatsApp last.** `useMessages.loadOlder(limit)` keyset-pages straight out of the DB (`GET /messages/:chatId?before=<oldestTs>&limit=`) and returns the count of **new** rows, so the caller can tell "got a page" from "the DB is exhausted". `ChatPanel`'s `pageOlderFromDb` wraps it for WhatsApp-style upward infinite scroll: it anchors the viewport **before** the prepend (otherwise the rows being read jump down by the new page's height), latches `dbExhaustedRef` per chat so a fully-loaded thread stops re-querying every scroll frame, and guards with `autoFillingRef` so a handler firing per frame issues one request, not dozens. Only once the DB genuinely has nothing older does it spend a `POST /history` call — **that one re-delivers messages over the wire and is anti-ban-sensitive** (the 2026-08-17 incident), so it must never be used to fetch rows already on disk. Keep that ordering.
- **The pairing splash is keyed on `paired`, not `connected`.** Reads are DB-backed (`/chats` and `/messages` carry no `requireCompanyConnected`), so a two-second socket drop must leave the inbox up — keying it on `connected` blanked the whole inbox and falsely told the user an admin had to re-scan a QR. `ConnectionBanner` covers the gap.

### Native Android push (FCM)

`src/notifications/fcm.js` + the FCM routes in `push-routes.js` — the **third** fan-out channel, a sibling of Web Push for the Capacitor Android app (the Android WebView can't run the Web Push API). Documented in full in `FCM_PUSH.md`. The single integration seam is `fanOutFcm(session, payload)` in `service.js`, called once right after `fanOutWebPush` inside `maybeEmitNotification`. It **reuses the exact same gate helpers** (`getAudienceUserIds`, `isUserActivelyViewing`, `getOrCreateSettings`, `evaluatePushPolicy`) so mute / quiet-hours / per-chat-mute / active-chat suppression are decided once and apply identically across socket, web push, and FCM — the same "gate lives once" rule, extended. The web-push path is byte-for-byte unchanged.

- Storage: `device_push_tokens` (one row per app install, `token` UNIQUE; `fail_count` drives dead-token purge after ≥5 failures or an FCM `unregistered` response). **New table only — no existing schema altered.**
- Routes (additive, under `/api/push`): `GET /fcm/status`, `POST /fcm/register` (auth+csrf, upsert token), `DELETE /fcm/register` (auth+csrf), `GET /fcm/devices`, `POST /fcm/test` (auth+csrf).
- Gate: **no-op until a Firebase service account is configured** (`FIREBASE_SERVICE_ACCOUNT_JSON` inline / `FIREBASE_SERVICE_ACCOUNT` file path / `GOOGLE_APPLICATION_CREDENTIALS`). Missing → `fcm_not_configured`, push still works for web/socket. `firebase-admin` is the sender SDK. Treat the service-account key as `AUTH_PEPPER`-level.
- Frontend: `frontend/lib/native/push-native.ts` (FCM lifecycle, all gated on `isNativeApp()`); `AuthGate` binds listeners + `registerNativePushQuietly()` on native login (re-registers if already granted — **never prompts**) and listens for the `4xbo:open-chat` window event for tap deep-linking to `/whatsapp?chat=<chatId>`. Permission is requested once, only from the Settings "Enable notifications" gesture. Notification channel id `4xbo_messages_v2`, importance HIGH (bumped from `4xbo_messages` to force a sound-enabled channel — Android channels are immutable after creation). The `fcm.js` payload `channelId` must match this constant.
- Log keys: `fcm_configured` / `fcm_not_configured`, `boot_fcm_schema_ready`, `fcm_token_registered`, `[FCM_SENT]`, `[FCM_SEND_FAILED]`, `[FCM_TOKEN_PURGED]`, `fcm_throttled`.

### Native Android app (Capacitor)

`frontend/capacitor.config.ts` + `frontend/android/` — an installable Android APK that is a **thin native shell** around the live production portal. Capacitor's `server.url` points the WebView at the prod HTTPS host, so auth, Socket.IO, media, routing, and notifications all run against prod exactly as the browser does — **a new VPS deploy updates the app with no APK rebuild**. The only bundled web asset is `frontend/capacitor-fallback/index.html` (a tiny offline page shown on load failure). There is no second frontend, embedded DB, or offline clone. `appId` `com.fourxbo.portal`, `appName` `4XBO Support`. Full build/sign/release runbook: `ANDROID_CAPACITOR.md`.

- Native-only client glue lives in `frontend/lib/native/`: `capacitor.ts` (`isNativeApp()` guard), `back-button.tsx` (hardware-back interceptor registry — chat view is React state not a route, so a plain `history.back()` isn't enough: Chat → Inbox → Exit), `push-native.ts` (FCM, above). Everything is `isNativeApp()`-gated so the same bundle runs unchanged in a plain browser.
- The APK loads code from `server.url`, so client changes (e.g. the back-button hook) reach the app only **after** the frontend is deployed to the VPS. A native-config change (e.g. adding `google-services.json`) is the only thing that needs an APK rebuild + `cap:sync`.
- **Composer Enter divergence:** in `ChatPanel`'s textarea `onKeyDown`, an `isNativeApp()` gate makes Enter insert a newline (send is Send-button-only) on native Android, while web/PWA keeps Enter-to-send / Shift+Enter-for-newline. Same single bundle, branched on the platform guard — don't unify them.

### App download page (`/apps`) — served by nginx, not Next

`frontend/app/apps/page.tsx` lists the installers for the two native shells (Windows MSI/EXE, Android APK). **The files are deliberately not part of the Next build and not in git** — nginx serves `/var/www/4xbo-downloads/` at `/app-files/` (block in `/etc/nginx/sites-available/4xbo-portal`), gated by `auth_request` → `/api/auth/me` so only signed-in portal users can fetch them, with a `Content-Disposition` map that force-downloads the installers while leaving `manifest.json` inline. The page just fetches `/app-files/manifest.json` (`credentials: "include"`, `no-store`) and renders whatever it describes.

- **Publishing a new build is a copy + a manifest edit — no rebuild, no restart, no deploy:** `scripts/publish-app-file.sh <windows|android> <file> [version]`. It validates the extension, refuses anything under 100 KB (a truncated "installer"), copies to `.incoming-*` and renames so a half-copied file is never downloadable, then updates `manifest.json`.
- **The binaries must be built elsewhere** — the Tauri installer needs a Windows host (MSVC + WebView2), the APK needs the Android SDK **and the original signing keystore**. An APK signed with a different key installs as a *separate* app and cannot upgrade what users already have.
- Sidebar entry is **deliberately not `adminOnly`** (every employee needs the installers).
- **Native downloads need a native hook**: on `targetSdk 35` the Android WebView can't write to the public Downloads dir, so `MainActivity.java` registers a `DownloadListener` that hands the URL to `DownloadManager`, forwarding the `portal_session` cookie via `CookieManager` (without it the portal 401s). `blob:` / `data:` URLs — e.g. the CSV transcript export, built with `URL.createObjectURL` — can't go through `DownloadManager`, so it shows a Toast instead of failing silently, and never lets a download throw into the shell. Changing it is a native change → `cap:sync` + APK rebuild.

### Native Windows desktop app (Tauri)

`desktop/` (**not** part of the npm workspace — its own `package.json`, run from inside `desktop/`) — a **Tauri v2** thin-shell Windows client, the desktop sibling of the Capacitor Android app. The WebView2 window simply loads the live prod site (`DEFAULT_URL = "https://chat.4xbo.com"` in `src-tauri/src/lib.rs`, override at runtime via `FOURXBO_URL`), so auth, Socket.IO, media, RBAC, routes, and notifications all run against prod unchanged — **a new VPS deploy updates the desktop app with no rebuild**. It bundles **no** backend, DB, Express, API, or Baileys; the only bundled asset is `desktop/src/index.html` (the offline fallback, reused from the Android offline page). `productName` `4XBO Support`, `identifier` `com.fourxbo.support.desktop`. Full runbook in `desktop/README.md`.

- **Commands (run from `desktop/`):** `npm install` (installs `@tauri-apps/cli`) → `npm run dev` (window on the live site) / `npm run build` (compiles + emits `msi` + `nsis` installers under `src-tauri/target/release/bundle/`) / `npm run icon` (regenerate `src-tauri/icons/*` from `icons/app-icon.png`). Build host needs Rust stable + MSVC C++ Build Tools + WebView2 (preinstalled on Win 10/11).
- **Native glue in `src-tauri/src/lib.rs`:** single-instance focus, system tray (Open · Reload · Start-with-Windows · Quit), minimize-to-tray on window close (quit only from tray), launch-on-startup (`tauri-plugin-autostart`), and a **non-destructive** notification bridge that forwards the web app's existing `new Notification(...)` calls to native OS toasts (no website code changed; silently no-ops if unavailable). `capabilities/remote.json` grants the live site **notification access only**.
- **Native OS toasts only fire for an *installed* build** (MSI/NSIS) — in `npm run dev` they show under the "PowerShell" name. The in-window sound/popup the site already renders work as-is regardless.
- Auto-updater is **not** enabled (needs signing keys + a release endpoint); `desktop/README.md` documents the opt-in steps.

### Realtime presence bridge

`src/realtime/presence-bridge.js` is the agreed seam between `server.js` (owns `io` + `userSockets` Map) and background services that need read-only presence. `bindRealtime({io, userSockets})` is called once after socket setup; consumers use `getOnlineUserIds()`, `isUserOnline(userId)`, `getActiveChatsForUser(userId)`, `isUserActivelyViewing(userId, chatId)`. Active-chat is set by the client via the `presence:active_chat` socket event and stored on `socket.data.activeChatId`. **Never import `server.js` from a service module** — use the bridge to avoid the circular dependency.

### Notification preferences

`/api/notification-settings` (`src/notifications/routes.js`) — per-user prefs (sound on/off, desktop on/off, volume, mute-until, quiet hours start/end) persisted in `notification_settings`. Backend trigger is `maybeEmitNotification` (`src/notifications/service.js`): `shouldNotify` passes only for `source=live, type=notify, !fromMe`, and it's called from `_persistInBackground` (NOT `_persistIncomingMessage`) gated on the row being newly `inserted`, so the chime fires exactly once per genuinely-new message — history sync / reconnect replay / DLQ replay never alert. The **frontend** `NotificationProvider` (`frontend/lib/notification-context.tsx` + `notification-sound.ts`) consults user prefs to decide whether to play the sound / show the desktop popup. AuthGate wraps the tree with `NotificationProvider` after login.

**Manual Online/Offline gate (commit `feeca1e`).** The employee's manual Online/Offline toggle is the single source of truth for OS-push delivery. Inside `service.js`, both `fanOutWebPush` and `fanOutFcm` call `presence/db.js → canReceiveNotifications(userId)` per recipient and **skip** that user when it returns false. `canReceiveNotifications` reads `getManualStatus` — the latest `user_presence_log` row with `source LIKE '%manual%'` — and blocks **only** on an explicit `offline` toggle; never-toggled (`null`) and `online`/`away` stay eligible (no regression for teams that never touch the button). It is deliberately independent of socket connect/disconnect, app open/close, and idle churn — a reconnect cannot re-enable a user who manually went offline. The socket `new_notification` emit itself is **unchanged** (still always fires); the frontend `NotificationProvider` seeds its in-app sound/popup gate from `getMyPresence().manual_status` and reacts only to `presence:update` events tagged `source:'manual'`. Debug log lines: `[Notifications] Blocked because user offline` / `[Notifications] Allowed for user` (with `channel`).

### System health surface

`/api/system/*` (`src/routes/system.js`, admin-only, read-only — safe to poll aggressively):

- `GET /api/system/health` — flat status object (db, sessions, pending media, per-session `sessionHealth` drift) plus two blocks added once prod left Neon for the local cluster, since nothing else watches capacity now: `postgres` (`sizeBytes`, `connections` vs `maxConnections`, `uptimeSeconds`, `version` — one catalog round trip) and `disk` (`statfs` on **`MEDIA_DIR`**, the biggest consumer and the volume durable state is mounted on). Both are **best-effort and nullable** — a failure logs `system_pg_stats_failed` / `system_disk_stats_failed` at DEBUG and returns `null` rather than failing the endpoint, so the dashboard's 5s poll can't be taken down by a catalog hiccup. Watch `connections/maxConnections`: the pool is sized by `PG_POOL_MAX`, and exhausting `max_connections` locks the portal out. Disk exhaustion is the quiet one — it kills the DLQ/outbox appends (the only durability story for a down-window) before anything visibly breaks.
- `GET /api/system/realtime` — Socket.IO snapshot (room counts, connected clients).
- `GET /api/system/stats` — extended counters + per-session breakdown.

Feeds `/admin/system-health` and external uptime probes. `wa_alert` socket emit fires to `role:admin` when the watchdog flags a long disconnect (banner/toast on `/admin/whatsapp-status`).

### Issues board

`/api/issues` (`src/issues/routes.js` + `src/issues/db.js`) — a **self-contained** internal issue tracker for the support team, fully decoupled from the WhatsApp engine. The router owns only its two tables (`issues` + `issue_comments`) and never imports WhatsApp / notification / presence code; its schema inits in Phase 2 (`initIssuesSchema`, `boot_issues_schema_ready`). `GET /` (any authed user, `?status=` filter) / `POST /` (any authed user, create) / `GET /:id` (detail + comment thread) / `POST /:id/comments` (any authed user) / `PATCH /:id` (**admin only** — status change: Mark Solved / Reopen / In Progress). All mutations are CSRF-protected. **There is intentionally no delete endpoint** — issues are permanent by spec. Frontend at `/issues` + `/issues/[id]`. (The older standalone Support Center module and its `/api/support` routes/tables were removed in 3d92d8b — not to be confused with the WhatsApp support-CRM at `/api/wa/company/support`, which is untouched.)

### Forex News module

`/api/news` (`src/news/{db,routes,service}.js`) — a **self-contained, additive** module that scrapes a forex economic calendar into PostgreSQL and broadcasts curated events to WhatsApp groups, both **manually** (operator picks events/groups, clicks Send) and on a **daily auto-schedule** (Phase 2, now shipped — see Daily scheduler below). Spec lives in `News Bot Md Files/` — the four UPPERCASE files (`00-ARCHITECTURE`, `01-BACKEND-SPEC`, `02-FRONTEND-SPEC`, `03-BUILD-CHECKLIST`) are the authoritative set. (The folder once also carried an unrelated lowercase spec set for a trading/backtest system that was never implemented in this repo — those files have been deleted; if a stray copy resurfaces, ignore it.)

- **Owns only its four tables** (`news_sources`, `news_events`, `news_groups`, `news_deliveries`); schema inits in Phase 2 (`initNewsSchema`, `boot_news_schema_ready`). Auto-seeds one `news_sources` row (Forex Factory weekly JSON feed `ff_calendar_thisweek.json`).
- **The hard constraint (C1–C6 in the spec): it never touches Baileys or the inbound pipeline.** It is a *caller* of the engine, never a modifier. The **only** outbound path is `sessionManager.sendText` — which is what inherits the anti-ban rate cap, the durable outbox, and `(session_id, chat_id, id)` dedup. There is **no direct `@whiskeysockets/baileys` import** anywhere under `src/news/`, and no `require("server")` (would be a circular import). Every row scopes by `session_id` (resolved via `getCompanySession()`).
- **Scraper** = one low-frequency `setInterval` registered in **Phase 4** (default `NEWS_SCRAPE_INTERVAL_MS` 30min, one warm fetch ~20s post-boot), same wall-clock idiom as `computeAgentSlaDaily` — **no cron/Redis/BullMQ**. `runNewsScrape` **never throws** (a down feed logs `news_fetch_failed` and the interval keeps running). **Outbound throttle state lives on the `news_sources` ROW, not in a module variable** (`last_fetch_at`, `cooldown_until`, `fail_streak`, added by `initNewsSchema`) — the thing that actually hammered Forex Factory into 429s was *process restarts*: every boot fires a warm scrape, so `node --watch` / a crash loop / a deploy issues one request per restart and an in-memory cooldown resets with it. The attempt is stamped **before** the request, so a crash mid-fetch still consumes the budget. `fetchJson` **never retries a 429/503 inline** (the old 1.5s retry doubled the request count against a server that had just asked us to slow down) — it breaks out, honours `Retry-After` when present, and otherwise backs off exponentially (`NEWS_FETCH_BACKOFF_MS` 60s → `NEWS_FETCH_MAX_BACKOFF_MS` 30min). `getEnabledSources` **must keep selecting the three throttle columns** — an absent column reads as `undefined` and silently disables both gates. Idempotent upsert: `news_events` UNIQUE `(source_id, session_id, dedup_key)` where `dedup_key = external_id || sha1(eventTime|currency|title)`, `ON CONFLICT DO UPDATE` refreshes only the volatile released values (`actual/forecast/previous/fetched_at`).
- **Daily scheduler** (`runSessionBroadcasts` in `service.js`) = the Phase-2 auto-broadcast, a second wall-clock tick (~30s, `NEWS_SESSION_TICK_MS`) also registered in Phase 4. **The shipped product is now a SINGLE daily all-currency broadcast, not two market sessions.** The schema still carries both `london_*` and `us_*` schedule columns and `service.js` still defines the `us` session object + `assignSession` + `NEWS_SESSION_HEADING`, but the scheduler loop iterates **only `["london"]`** and the frontend renders only one panel — so the **`us` session is dormant** (its columns, `/session/us` routes, `NEWS_LONDON_CURRENCIES`/`NEWS_US_CURRENCIES` lists, and the 🇬🇧/🇺🇸 headings are dead code kept for rollback, not a live second send). The live `london` slot is **repurposed as the all-currency daily**: `NEWS_SESSIONS.london.currencies = [...NEWS_CURRENCIES]` (the full allow-list, default USD/EUR/GBP/CAD — **not** European-only). Default send-time is **11:00 UAE** (`london_send_time` default `'11:00'`, with an every-boot migration moving rows still on the old `'09:30'` default → `'11:00'` — an operator therefore can't pin a group to exactly 09:30); the header's `*Time*` line shows **each group's configured trigger time** (the group's `london_send_time` rendered 12-hour via `hhmmTo12h`; `sendNewsToGroups` passes `groupJid` to `formatFn` so per-group headers work), with `NEWS_DISPLAY_TIME` (default `"11:00 AM"`) only as the fallback when no schedule time resolves. The tick coalesces one pre-send scrape, then for the single enabled slot inside its **bounded catch-up window** (`NEWS_SEND_WINDOW_MIN`, default **90min** after send-time, max 360 — wide enough that a PM2 restart / deploy / DB blip straddling the exact send-minute no longer drops the day's broadcast; the atomic claim still makes it send-once) that hasn't sent today, dispatches via the **same** `sendNewsToGroups` pipeline, attributed to a synthetic **"News Bot"** profile. Send-once is guaranteed by an atomic per-day claim (`claimSessionSend`); a failed tick releases the claim so a later tick in the window retries. All times resolve in **UAE (`Asia/Dubai`)** via `NEWS_TIMEZONE`; the wall-clock gate (`uaeHhmm`) is **ICU-validated at boot** (`checkNewsTimezone` → `news_timezone_ok`, or a loud `news_timezone_unresolved`) and **falls back to a fixed-offset clock** (`NEWS_UTC_OFFSET_MIN`, 240 = UTC+4, no DST) when Intl/ICU can't resolve the zone — so a degraded VPS Node can't silently shift the send off its UAE send-time (the exact failure mode where auto-send goes dark while the manual button still works, since manual has no time gate). **Impact set is now `high` / `medium` / `holiday`** — the session queries `listTodayByCurrency` / `listUpcomingTodayByCurrency` filter `impact IN ('high','medium','holiday')`: **🟡 low/normal is excluded and 🎌 market holidays are now sent** (rendered as a holiday block, sorted first) — with one escape hatch: titles matching `NEWS_TITLE_OVERRIDES` (comma-separated case-insensitive substrings, default `FOMC,Crude Oil Inventories,Natural Gas Storage`) pass the gate regardless of impact, so feed-tagged-low Fed-speaker items ("FOMC Member Bowman Speaks") and the weekly USD energy prints still broadcast. The daily send path (`buildSessionTodayList` → `dedupeNewsEvents`) is **uncapped** — it sends ALL qualifying events in the **current "news day"**: a 24h window anchored at `NEWS_DAY_START` (default `11:00` UAE, i.e. 11:00 → 11:00 next day, matching the send time) rather than the UAE calendar date — so tomorrow's pre-11:00 morning events go out in today's 11:00 broadcast instead of never sending (with a midnight boundary they'd only ever appear after they'd already passed), deduped, by UAE time; `NEWS_SESSION_MAX` (and the priority `selectNewsMessageEvents` selector) only still governs the now-dormant `buildSessionSelection` and the **legacy `POST /send` event-picker** (which caps at `NEWS_MESSAGE_MAX` and still excludes holiday). A day with no qualifying event sends nothing (empty panel, manual send returns `no_eligible_news`). Message body (`formatSessionMessage` now **ignores the key** and always emits the generic `formatMessage`): a `📊 *Forex News Today*` header + `*Date*` + `*Time*: <group's configured send time, fallback NEWS_DISPLAY_TIME> UAE TIME` lines, then one block per event (🔴/🟠 by impact or 🎌 holiday, bold currency+title, UAE 12-hour 2-digit 🕒 time, `*Forecast …*` | `*Previous …*` — **both bold**, **never Actual**), `Best regards,` + `*4XBO Team*` sign-off, WhatsApp single-asterisk bold. `dedupeNewsEvents` collapses near-duplicate feed rows (same identity, drifted time → keep earliest) before any render/send.
- **Routes — the whole module is admin-only:** every route stacks `requireAuth → requireRole("admin")` (mutations also `requireCsrf`); a non-admin gets **403** (`role_denied`). `GET /released-today` (today + released + impact-filtered, default high-only per D8, pre-formatted `pasteLine` + `asOf`), `GET /groups` (picker), `GET /groups/available` + `POST /groups` + `DELETE /groups/:id` + `PATCH /groups/:id/schedule` (curate the picker + each group's per-session `london`/`us` enable + send-time schedule from the live `chats` group list — read-only against `chats`), `GET /session/:key` (read-only — today's eligible events for the slot + a preformatted `message` + `status`/`asOf`; the live UI only calls `london`, though `us` is still routable), `POST /session/:key/send` (manual "Send" of today's news to the groups opted into that slot), `POST /refresh` (fires the **same** overlap-guarded `runNewsScrape` the scheduler uses — read-from-source + idempotent upsert, sends nothing; rate-limited 3 burst / 1-per-min on top of admin+CSRF, because admin+CSRF stops strangers, not an admin holding the button down), `POST /send` (the manual event→group send). The send paths dedup per `(event_id, group_jid)` so the same event can't go to the same group twice, and **space sends** (`NEWS_SEND_SPACING_MS`) so a multi-group burst never starves live agent replies on the shared send budget.
- **Frontend:** `/news-bot` route (label "Forex News") → `components/news/ForexNewsConsole.tsx` + `lib/news.ts`. **Admin-only surface** — the sidebar item carries `adminOnly: true` (hidden for non-admins by the `MENU.filter((it) => !it.adminOnly || isAdmin)` in `Sidebar.tsx`, same as System Health / Agent Performance), and `ForexNewsConsole` renders an inline `useAuth` "Admin only." guard (mirroring `/admin/users`) so a direct visit to `/news-bot` by a non-admin is blocked, not the console. **A single daily panel** (one `SessionPanel`, still keyed `london` under the hood but titled "📊 Forex News Today" / "Daily") — released-news table, per-group enable toggles (persisting `london_enabled` via `PATCH /groups/:id/schedule`), a Refresh, and a manual **Send** of today's news. The US panel was removed (the backend `us` slot is dormant, above). The Manage-groups modal curates membership **and** edits each group's send-time + scrape-before-min schedule (`GroupScheduleEditor`, UAE times). No socket subscription (non-goal); polls + refetches on focus like the Issues board.
- **Log keys:** `boot_news_schema_ready`, `news_timezone_ok` / `news_timezone_unresolved` (boot scheduler-clock self-check — `unresolved` = ICU can't resolve `NEWS_TIMEZONE`, switched to the fixed-offset fallback), `news_fetch_start/ok/failed`, `news_fetch_skip_overlap` / `news_fetch_skip_no_session` / `news_fetch_skip_no_source` (scrape no-ops), `news_fetch_throttled` (WARN — outbound gate held the request back; `reason=cooldown|min_interval` + `waitMs`), `news_event_upsert_failed` (one row failed mid-scrape, loop continues), `news_scrape_done`, `news_dedupe` (near-duplicate feed rows collapsed), `news_send_attempt/ok/skip_dup/failed`, `news_session_assignment` (per-session event counts), `news_session_scrape` / `news_session_sent` (now carries `uaeNow` + `lateMin`) / `news_session_skip_empty` / `news_session_failed` (scheduler tick), `news_session_window_open` (INFO — first in-window tick of the day per `(group, session)`; the **clock heartbeat** — its absence at ~11:00/~17:00 UAE is the smoking gun), `news_session_skip_claimed` (DEBUG — already sent today), `news_session_tick` (DEBUG — per-tick dump of `uaeNow` + every candidate's window status; flip `LOG_LEVEL=debug` to see exactly why nothing fired).
- **Env knobs:** `NEWS_TIMEZONE` (`Asia/Dubai`), `NEWS_UTC_OFFSET_MIN` (240 = UTC+4 — ICU-free fallback clock for the send-time gate), `NEWS_CURRENCIES` (`USD,EUR,GBP,CAD` — the daily broadcast's whole allow-list), `NEWS_TITLE_OVERRIDES` (`FOMC,Crude Oil Inventories,Natural Gas Storage` — titles matching any of these substrings bypass the high/medium/holiday impact gate; empty string disables), `NEWS_DAY_START` (`11:00` — UAE boundary of the 24h "news day" window the daily list/send covers), `NEWS_DISPLAY_TIME` (`11:00 AM` — **fallback** for the header's `*Time*` line, which normally renders the group's configured send time; the fallback shows only when no schedule time resolves, e.g. the legacy `POST /send` picker), `NEWS_LONDON_CURRENCIES` (`EUR,GBP,CHF`) / `NEWS_US_CURRENCIES` (`USD,CAD`) — **dormant** (only feed the unused `us` slot), `NEWS_SESSION_MAX` (5) / `NEWS_MESSAGE_MAX` (20 — these now only cap the legacy `POST /send` event-picker; the daily auto/manual send is uncapped), `NEWS_SESSION_TICK_MS` (30_000), `NEWS_SEND_WINDOW_MIN` (90, max 360 — catch-up horizon), `NEWS_SEND_SPACING_MS` (600), `NEWS_SCRAPE_INTERVAL_MS` (30min), `NEWS_FETCH_TIMEOUT_MS` (12s), plus the outbound-throttle set: `NEWS_MIN_FETCH_INTERVAL_MS` (5min — persisted floor between any two feed fetches, boot + manual included), `NEWS_FETCH_BACKOFF_MS` (60s) / `NEWS_FETCH_MAX_BACKOFF_MS` (30min), `NEWS_REFRESH_RATE_CAPACITY` (3) / `NEWS_REFRESH_RATE_REFILL_PER_SEC` (1/60).
- **Rollback is clean** (additive): `news_sources.enabled=false` stops scraping; `DROP TABLE news_*` + revert the four append-only wiring edits removes it with zero effect on chat/Baileys.

### Reactions, edits, mention resolution (all in `sessionManager.js` + `db.js`)

- **Reactions** (`applyReaction` in `db.js`): one row per `(message, sender)` — re-reacting overwrites, an empty emoji retracts. Two LID/PN gotchas baked in: (1) the stored `chat_id` form may differ from the route param, so there's a chat-id-agnostic fallback SELECT that returns the real chat id via a non-enumerable `_chatId` tag so the caller emits `message-update` to the right `wa:<sessionId>` room; (2) the emoji deliberately bypasses `safeText` — a legacy guard from when `safeText` collapsed > U+00FF to `""` (read as a retract); harmless today, but keep the bypass so a re-wired Latin-1 strip can't silently turn reactions into retracts. Self-react echoes resolve sender to `sock.user.id` (Baileys leaves `key.participant` empty for `fromMe`) so local-apply + WA-echo dedup to one row.
- **Edits** (`extractProtocolEdit` + `applyMessageEdit`): edit envelopes are unwrapped through `MESSAGE_WRAPPERS` (deviceSent / ephemeral / viewOnce / secretEncrypted) before probing `protocolMessage`; ordering uses `protocolMessage.timestampMs`. `applyMessageEdit` is idempotent via a WHERE-clause guard and returns `{applied, stale, missing, text, preview, chat_id}` so the caller can tell "applied" from "older edit ignored" from "target not found". Unrecognized wrap shapes are captured to an edit-debug JSONL for diagnosis.
- **Outbound edit ownership + mentions** (`sessionManager.editMessage` + `/messages/:chatId/:msgId/edit` in `company-routes.js`): the edit is a Baileys `edit` send within WhatsApp's ~15-min window. **Only the portal user who sent the message may edit it** — `editMessage` compares `messages.replied_by_user_id` to the acting `req.user.id` and throws **403** on mismatch (admins are NOT exempt; the shared inbox shows every agent the same outbound row). The frontend `EditModal` gate mirrors it (`m.senderId === user.id`, `senderId` comes from `replied_by_user_id`) so the affordance only appears on your own rows. Mentions survive the edit: the box shows `@Name` (resolved from the stored `@<digits>` wire form via `m.mentions`) and on save the frontend reconstructs the wire text. `editMessage` then re-derives `mentionedJid` **backend-side by re-resolving the edited wire text through `resolveMentionsForText`** (the same resolver the send/socket path uses — **frontend-independent**, so it re-tags even when a stale client sends no `mentions`; any caller-passed jids whose `@<digits>` token survives are merged in too). **Must be attached as Baileys' `mentions` shorthand, NOT a top-level `contextInfo`:** in `generateWAMessageContent`, `mentions` is applied to the inner text message BEFORE the `edit` wrap (so mentionedJid lands in `editedMessage.extendedTextMessage.contextInfo` where WhatsApp reads it), whereas a top-level `contextInfo` is merged AFTER the wrap onto `protocolMessage` and ignored → recipient sees a bare `@<number>`.
- **Group mention names**: `getMessages` / `getAllChats` / `getChatById` (read path) and `resolveMentionsForText` (live socket-emit path) chain three lookups — `contacts@lid` → `group_metadata.participants` PN → `contacts@s.whatsapp.net`, then fall back to participant `name`/`verifiedName`/`notify`. Keep the read-path and emit-path chains identical or an optimistic bubble will paint a different name than the REST refetch.
- **Never let a group speak as one of its own members** (the group-as-author bug, fixed 2026-09-18 — 4,104 rows cleaned). Group rows ingested through the **history** path can carry `sender = <the group's own @g.us jid>` and `sender_name = <the group's subject>`, because the real participant was never in the payload. The REST read path has always sanitized this: every `contacts` lookup in `getMessages` / `getAllChats` is guarded `jid <> chat_id`, so REST returns `NULL` for that shape. The **live emit path had no such guard** and both emitted *and persisted* the group's name as the author. The invariant now lives in **four** places that must stay in agreement:
  1. `sessionManager.js` — `senderIsChatItself = chatId.endsWith("@g.us") && sender === chatId` → `senderName = null` and `senderIsSaved = false`. **Scoped to groups deliberately**: in a DM there's no participant field, so `sender === chatId` is legitimate for every inbound message, and an unscoped check would blank the sender on all DMs. No information is lost — a real `pushName` still lands in its own `push_name` column.
  2. `useMessages.ts` → `mergeBatch` — the `senderName: s.senderName ?? local.senderName` fallback exists only so an **outbound** optimistic bubble keeps its attribution while the backend finishes stamping `replied_by_user_id`. For **inbound** rows the server is canonical, so it's gated on `keepLocalAttribution = local.fromMe || id.startsWith("local-")`. With a blanket `??`, REST's deliberate `null` read as "no answer", the socket's group name won, and the group stayed the author forever.
  3. `ChatPanel.tsx` render — `senderIsGroupItself = m.sender?.endsWith("@g.us")` blanks the name, and `senderDisplayLabel`'s internal-namespace branch then hides the header entirely rather than printing a meaningless 18-digit `+id`.
  4. `ChatPanel.tsx` quoted-name harvest — the thread-wide `jid → name` map **must not learn from these rows**, or the bug re-enters through the quote path. It also builds a `messageId → author name` pass, the client-side twin of the backend's `qm.push_name` join and the only bridge from a participant's LID alias (how quotes identify people) to the PN jid the original row was stored under.
- **Optimistic mention dedup** (`sendText` in `ChatPanel.tsx` ↔ `mergeIncoming` in `useMessages.ts`): a freshly-sent mention's optimistic `local-*` bubble stores the WhatsApp-**wire** text (`@<digits>`) — NOT the display `@Name` — plus a resolved `mentions` array. `mergeIncoming` collapses the WhatsApp echo onto the pending bubble by **exact text**, and the echo carries the wire form; storing `@Name` there flashed a duplicate "ghost bubble" for 1-2s until reconcile/refetch cleared it. The bubble still renders `@Name` (MessageBodyText resolves the `@<digits>` token via `mentions`). Keep the optimistic and echo text in the SAME (wire) form or the ghost returns.

### Realtime

Socket.IO with `connectionStateRecovery` (2min). Auth from session cookie via io middleware in `server.js`. Rooms:

| Room | Joined by | Receives |
|---|---|---|
| `user:<userId>` | every connected client | personal events (presence echoes), `new_notification`, `note:mention` / `chat:mention` (teammate @mention alerts from collab-routes) |
| `role:admin` | admin role | QR codes, admin broadcasts, `activity:update`, `wa_alert` |
| `wa:<sessionId>` | every authed client (auto-joined to **company** session) | `status`, `ready`, `qr`, `reset`, `chats`, `chat:update`, `message`, `new_message`, `message-update`, `sync:start`, `sync:progress`, `sync:complete`, `group_updated`, `group_members_updated`, `history_updated`, `avatar:updated` (+ legacy `contact_avatar_updated`), `repair:progress` / `repair:complete` (name-repair job), `AGENT_ACTIVE`, `AGENT_TYPING`, `LOCK_ACQUIRED`, `LOCK_RELEASED`, `NOTE_ADDED` / `NOTE_DELETED`, `wa:typing` (the **contact** typing/recording, from Baileys `presence.update` via `sessionManager._onPresenceUpdate` — distinct from the teammate-side `AGENT_TYPING`). Support-CRM mutations re-use `chat:update` with the freshly-joined row (claim / status / tag / mute all surface as in-place patches via `applyDelta` — no separate `chat:claimed` event). |

Client → server inbound events: `presence:active_chat` (sets `socket.data.activeChatId` for push suppression), `agent:typing` (refreshes the collab lock TTL each keystroke + emits `AGENT_TYPING`), `agent:viewing` (refreshes lock TTL + emits `AGENT_ACTIVE`).

Client never picks session id for shared inbox — server derives `wa:<id>` from the company session row. Frontend `RealtimeProvider` + `CompanySessionProvider` own the socket lifecycle; consumers use `useConnectionState`, `useCompanySession`, `useChats`, `useMessages`, `useSyncState`.

Note on event-name mapping vs `IMPLEMENTATION_PLAN.md`: the spec uses `message:new` / `chatlist:bump`; the code emits `message` / `chats` / `chat:update`. Same semantics, different names — kept current names to avoid a frontend rewrite. Don't rename.

### Auth model

bcrypt (`bcryptjs`, cost `BCRYPT_COST` default 12) + server-side pepper, httpOnly session cookie (`portal_session`), CSRF double-submit. Every mutating route stacks:

```js
requireAuth(), requireSessionOwner()?, requireCsrf(), requireRole('admin'|'operator')?
```

Middleware in `src/middleware/`. Login lockout in `src/auth/lockout.js`. Audit log in `src/auth/audit.js`. Activity events get `recordActivity()` + a `role:admin` socket emit. Optional admin self-recovery via `AUTH_RECOVERY_SECRET` (≥32 chars) — unset disables `/forgot-password`.

**Sessions don't auto-expire on inactivity** (`src/auth/sessions.js`): default idle/absolute TTLs are ~10 years and cookie `Max-Age` defaults to 400 days (Chrome's hard cap). Once signed in, the only ways out are explicit logout, admin revoke, or password change. Tighten with `SESSION_IDLE_MS` / `SESSION_ABS_MS` / `SESSION_COOKIE_MAX_AGE_SECONDS`.

### Frontend layout

Standard Next App Router tree (`frontend/app/`, `components/`, `lib/`) — browse it rather than reading a list here. What isn't obvious:

- **The sidebar is deliberately stripped** to a WhatsApp-first menu (Employees, Notifications, System Health, Agent Performance, Issues, Forex News + a hardcoded `/whatsapp` link). Every other page — `/admin/{activity,departments,presence,settings,tags,users,whatsapp-status}`, `/settings/canned-replies` — is reachable **by URL only**, on purpose — except `/sync` ("Sync & Recovery") and `/apps` ("Download Apps"), both deliberately non-`adminOnly`. `adminOnly: true` items are filtered out client-side for non-admins, and admin pages carry their own inline guard too.
- **Routing quirk**: `AppShell` one-shot redirects `/` → `/whatsapp`, but `AuthGate`'s post-login redirect lands on `/employees` — so "inbox first" applies only to a bare `/` visit. Per-route `loading.tsx` files delegate to `RouteLoader` (anti-flicker delay).
- **The inbox is one inline two-pane page**, not a widget: `WhatsAppWidget` (list + chat). The old floating `WhatsAppFab.tsx` / `WhatsAppWindow.tsx` were deleted — don't reintroduce them. Module label is "4XBO Chat" (UI text only).
- **Provider nesting is load-bearing**: `ThemeProvider` (outermost, with the pre-paint `themeInitScript` anti-flash) wraps `AuthGate`, which wraps `NotificationProvider` + service-worker registration, inside `RealtimeProvider` + `CompanySessionProvider`. Consumers use the `use*` hooks, never the socket directly.
- **`next.config.js` proxies `/api/*`, `/media/*`, `/socket.io/*`** to `BACKEND_URL` so cookies stay first-party. Two `/socket.io/` rewrites are needed (Next 14 collapses the trailing slash on `:path*` matching empty, breaking the polling handshake), and `skipTrailingSlashRedirect: true` is load-bearing.

## Conventions (load-bearing)

- **Multi-tenancy:** every chat/message/media/lock/note row scopes by `session_id`. Never write a query without it.
- **Single persistence pipeline:** new ingest paths (additional Baileys events) MUST funnel through `_persistIncomingMessage`. Don't extract into `backend/src/services/` — keeping it as a method on `WhatsAppSession` lets it touch `sock`, `room`, `syncState`, `_normalize`, and the contact map without parameter-passing churn.
- **DLQ on persistence failure:** any insert path inside `_persistIncomingMessage` that can throw is wrapped to call `writeToDlq` instead of letting the Baileys handler crash. Don't add a code path that swallows the error silently — the DLQ is the only durability story for the down-window.
- **Single media pipeline:** all download work goes through `downloadAndPersistMedia` (`backend/src/whatsapp/media.js`). Three call sites use it: the eager hook in `_persistIncomingMessage`, the primary REST route in `company-routes.js`, and the legacy REST route in `server.js`. Don't reintroduce inline download logic in routes.
- **Design tokens:** `frontend/app/globals.css` + `frontend/tailwind.config.js`. **No hex in components** — use `text-text-*` / `bg-bg-*` classes. Source-of-truth `design-system/whatsapp-operations-portal/MASTER.md`.
- **`safeText`** (`backend/db.js`): now strips **only** what a UTF8 Postgres rejects — NUL bytes and unpaired UTF-16 surrogates. Prod DB is confirmed UTF8 (`pg_encoding_to_char` = `UTF8`), so emoji/CJK/Hindi are preserved. The old Latin-1 guard (`NON_LATIN1_RE`, strip everything > U+00FF for WIN1252 Windows dev DBs) is still defined but unused — don't re-wire it; a non-UTF8 dev DB should be rebuilt from `template0` instead (see Dev DB bootstrap).
- **Media safety:** `assertUnderMediaDir` (in `media.js`) guards against `..` escapes; `safeContentDispositionFilename` ASCII-encodes filenames with RFC 5987 `filename*` fallback. New media filenames namespaced `<sessionId>-<msgId>.<ext>` under `<yyyy-MM>/`. The `/media/*` static handler additionally requires auth + runs its own `..` traversal guard.
- **Send rate cap:** `rateLimit({ capacity: SEND_RATE_CAPACITY, refillPerSec: SEND_RATE_REFILL_PER_SEC, scope: "send" })` protects the paired number from auto-ban. Maintenance routes (`/api/whatsapp/{resync,recover}`) have a stricter per-user cap (1 burst, 1 token / `WA_MAINT_COOLDOWN_S`, default 900s) for the same reason. `company-routes.js` adds three more per-user limiters: name-repair (1 token / 120s), global search (6 burst, 1/s, scope `wa-search`) and in-chat search (20 burst, 4/s, scope `wa-chat-search` — it fires per keystroke). `news/routes.js` adds `news-refresh` (3 burst, 1/min). Every limiter shares one middleware so the 429 body + `Retry-After` header are identical everywhere — the full inventory is `docs/PROJECT_AND_RATE_LIMITING.md`.
- **Inbox filter:** drop `@lid` and `@bot` JIDs at every ingest point (`chats.upsert`, `messaging-history.set`, `_normalize`, `_applySavedContacts`). LID → name mappings still land in `contacts` for in-group display.
- **Locks are advisory:** never block a send because the lock is held by another user. Record the override in `agent_activity` and proceed.
- **Notifications:** backend always emits `new_notification` (the in-app socket alert) regardless of prefs; the frontend `NotificationProvider` consults user prefs for the in-app sound/popup. Don't add server-side gating to the **socket emit** — it breaks the "all my devices chime consistently" UX. The **OS-push channels are different**: `fanOutWebPush` / `fanOutFcm` gate on the manual Online/Offline toggle via `canReceiveNotifications` (see Notification preferences). That gate is intentional and lives in `service.js` only — don't duplicate it into `push.js` / `fcm.js`, and don't extend it to the socket path.
- **Web Push gate lives once:** mute / quiet-hours / `!fromMe` are enforced upstream in `shouldNotify` — don't re-implement them in `push.js`. Push diverges from the socket alert in exactly two intentional places, both in `service.js`'s fan-out: **active-chat suppression** (`presence-bridge.isUserActivelyViewing`) and the **manual Online/Offline gate** (`canReceiveNotifications`). Both apply identically to Web Push and FCM; neither applies to the socket emit.
- **Claim vs lock:** the support-CRM `claim` is persistent ownership; the collab `lock` is transient (90s TTL, refreshed by typing/viewing). They live in different tables and serve different purposes — don't conflate. A user can hold a claim on a chat another agent is currently typing in.
- **Presence-bridge for service modules:** background modules that need `io` / `userSockets` import from `src/realtime/presence-bridge.js`, not `server.js`. Adding a `require("../../server")` from a service creates a circular import that crashes boot.
- **Tag colors are CHECK-constrained:** the set is `gray|red|orange|yellow|green|blue|purple|pink` (in `support-routes.js`). Extending it means updating the constant **and** the DB CHECK constraint, or the bulk-tag insert will throw.

## Observability log keys

Structured pino keys (via `this.log` in `WhatsAppSession`, or the top-level `logger`). These are the ops/verification contract — **don't rename without updating `scripts/verify-24x7.ps1`**. Everything else is greppable in source.

| Key | Level | Fires when | Fields |
|---|---|---|---|
| `boot_start` / `boot_listening` | INFO | first line of the boot IIFE / Phase 3 bind | `env` / `port`, `host` |
| `boot_dir_ready` / `boot_dir_unwritable` | INFO/FATAL | AUTH/UPLOAD/MEDIA dir mkdir + W_OK probe | `dir`, `path` |
| `boot_*_schema_ready` | INFO | each Phase 2 schema init succeeded | — |
| `boot_resume_scheduled` | INFO | Phase 4 restarted a session from on-disk creds — **its absence means inbound is silently dead** | `sessionId` |
| `wa_qr_emitted` / `wa_connected` | INFO | Baileys yields a QR / `connection === "open"` | `sessionId` / `phoneNumber`, `attempt`, `durationMs` |
| `wa_connection_close` | INFO | `connection === "close"`. `code` 405/403 + `durationMs: null` = handshake refused (rate-limited), not a network drop | `code`, `loggedOut`, `durationMs` |
| `wa_reconnect_scheduled` / `_firing` / `_failed` | INFO/ERROR | backoff timer lifecycle; `throttled: true` = the 5-min 405/403 floor | `attempt`, `delayMs`, `code`, `throttled` |
| `wa_watchdog_stale_forcing_reconnect` | WARN | no Baileys event for `WA_WATCHDOG_STALE_MS` while `connected` → forces `sock.end()` | `idleMs` |
| `LONG_DISCONNECT` | WARN | **idle**, not down: no event for `WA_LONG_DISCONNECT_MS` (15min). Fires the `wa_alert` admin banner even when `connected: true`, so a quiet inbox raises it routinely — check the `connected` field before treating one as an outage | `idleMs`, `connected` |
| `wa_messages_upsert` / `wa_history_set` | INFO | live batch / history chunk handled | `count`, `type`, `touchedChats` / `count`, `inserted`, `isLatest` |
| `media_download_failed` | WARN/ERROR | download failed — `expired: true` is the 410 past the ~14d TTL, i.e. unrecoverable | `err`, `msgId`, `expired` |
| `eager_media_failed` | ERROR | the eager hook rejected | `err`, `msgId`, `chatId` |
| `dlq_write_failed_critical` / `outbox_write_failed_critical` | ERROR | the queue's own append failed (disk full / EACCES) — **the durability story is gone at this point** | `err`, `sessionId` |
| `dlq_drain_cycle` / `outbox_drain_cycle` | INFO | scheduled replay ticks | `pending`, `replayed` / `sent`, `retried`, `dead`, `remaining` |
| `outbox_enqueued` / `outbox_send_retry` | INFO/WARN | a send was queued instead of delivered / a connected retry failed and re-queued | `sessionId`, `chatId`, `id`, `kind` / `id`, `attempt` |
| `media_sweep_window_open` / `media_sweep_done` | INFO | weekend sweep entered its window / finished a pass | `trigger`, `scanned`, `deleted`, `bytesFreed`, `failed` |
| `media_sweep_skip_*` / `media_sweep_unlink_failed` / `media_sweep_failed` | WARN/ERROR | one candidate skipped (no dir / unreadable / outside root), or the whole pass aborted — never rethrown | `trigger`, `relUrl` |
| `voice_transcode_failed` | ERROR | PTT remux threw, send aborted (`voice_duration_failed` / `voice_waveform_failed` are WARN and non-fatal) | `err` |

DEBUG-only (need `LOG_LEVEL=debug`; **the prod host currently runs debug**, which is why the log is a `wa_watchdog_tick` + news-tick firehose): `wa_watchdog_tick`, `wa_message_persisted`, `wa_message_skipped`, `wa_message_duplicate`, `wa_reaction_{outbound,inbound}_emitted`, `media_downloaded`, `socket_emit_success`. Plus `wa_reaction_target_not_found` (WARN) when a reaction arrives for an unknown message id.

News-module keys are listed in the *Forex News module* section above; `news_session_window_open` is the one to remember — it's the scheduler's clock heartbeat. `media_sweep_would_delete` is INFO and dry-run-only.

## Verification harness

`scripts/verify-24x7.ps1` automates the acceptance test for 24×7 persistence:

```powershell
pwsh scripts\verify-24x7.ps1                                     # auto-detect first session
pwsh scripts\verify-24x7.ps1 -SessionId company-mpd1v79k
pwsh scripts\verify-24x7.ps1 -SessionId <id> -BackendLog backend.log
```

Walks: snapshot DB → prompt to close browser → prompt to send N msgs from another phone → re-snapshot → assert delta > 0, ts advanced, zero duplicates, optional log correlation. Read-only against the running DB. Safe to repeat.

`scripts/dlq-recovery-test.mjs` exercises the DB-down → DLQ → recover → replay path. `scripts/verify-production.sh` is the staging/prod smoke harness. `scripts/verify-push.ps1` walks the VAPID-key → subscribe → fan-out → receive path for the Web Push surface.

### Notification verification

`docs/notification-testing.md` is the **manual** two-device acceptance pass for the shared-inbox notification system (sound + desktop popup + unread badge + tab title). Run it before merging notification changes. It covers:

- shared notifications (every logged-in role alerts)
- active-reader suppression (no sound/popup on the chat you're reading + visible)
- flood protection (burst collapses to one `Name (N new messages)` card, one debounced ding)
- browser-minimized behaviour (popup still fires)
- WhatsApp reconnect (history replay is `source:"history"` → **no** `[NOTIFICATION_SENT]`, so no storm)
- mute + quiet hours (no alert, badge still increments)

Each step is tied to an observable log signal so a pass is objective, not eyeballed: backend `[NOTIFICATION_SENT]` and frontend-console `[POPUP_SHOWN]` / `[SOUND_PLAYED]` / `[NOTIFICATION_SKIPPED]{reason}`. The persistence/reconnect mechanics behind those tests are also exercised automatically by `scripts/verify-24x7.ps1`.

## Demo bypass (dev only)

```ini
# backend/.env
DISABLE_AUTH=1
# frontend/.env.local
NEXT_PUBLIC_DISABLE_AUTH=1
```

Both gated on `NODE_ENV !== "production"`. Refuses to engage in production.

## Missing / unrecoverable files

Several docs are referenced across the repo but are **absent and not in git history** (it starts at a squashed `Initial commit`, so `git show <sha>:…` cannot recover them): the whole `.specify/` tree incl. `memory/constitution.md` v1.1.0 (its auth/RBAC/audit/secrets/design-token rules still apply in spirit), `specs/005-shared-company-inbox/DESIGN.md`, `render.yaml`, `DEPLOY.md`, `.vercelignore`, `baileys Readme doc.md`. They can only be re-supplied, never fetched. Present specs are `001-portal-auth-rbac` + `003-employee-mgmt` (OpenAPI contracts only) and `004-multi-session-portal` (the predecessor to today's shared-inbox surface). Current deploy notes live in `docs/deploy.md` + `docs/backup-restore.md`.

## Manual history sync

Two paths, same engine:

- `POST /api/wa/company/sync` (admin/operator) — legacy admin-gated. Walks top N chats by recency and calls `sock.fetchMessageHistory(perChat, oldest.key, oldest.ts)` for each. Results land via `messaging-history.set` → `_persistIncomingMessage`; duplicates dropped by `(session_id, chat_id, id)` PK. Idempotent against concurrent runs (409). Auto-fires once 12s after pair completes. Every run recorded in `wa_sync_logs` (`trigger`, `started_at`, `chats_added`, `messages_added`, `contacts_added`, `status`).
- `POST /api/whatsapp/{resync,recover}` (**admin-only**) — the UI toolbar surface; same engine, 15-min per-user cooldown. `recover` is a wider sweep (~7 days back, more chats) and is therefore strictly the more expensive of the two. Emits `history_updated` on success. Treat both as account-risk operations, not routine refreshes — see the maintenance-router bullet above.

UI: refresh icon in WhatsApp panel header.

## Env vars worth knowing

Beyond the obvious (`DATABASE_URL`, `AUTH_PEPPER`, `FRONTEND_ORIGIN`, `BOOTSTRAP_ADMIN_*`):

- `AUTH_DIR`, `MEDIA_DIR`, `UPLOAD_DIR`, `DLQ_DIR` — persistent volume mounts; all validated writable at boot.
- `HOST` (`::`) — listener bind address. Keep dual-stack on Windows.
- `WA_WATCHDOG_INTERVAL_MS` (30_000), `WA_WATCHDOG_STALE_MS` (600_000) — half-open socket detection.
- `WA_RECONNECT_THROTTLED_MS` (300_000) — reconnect floor after a 405/403 handshake refusal (set explicitly in prod `backend/.env`). `WA_MAINT_COOLDOWN_S` (900) — per-user cooldown on `/api/whatsapp/{resync,recover}`. `WA_EDIT_DEBUG` (unset) — `1` re-enables the `edit-debug.jsonl` firehose. All three are anti-ban / hot-path controls; don't loosen them casually.
- `DLQ_REPLAY_INTERVAL_MS` (300_000) — background DLQ drain cadence; `DLQ_MAX_ATTEMPTS` (50) + `DLQ_MAX_AGE_MS` (30d) — replay budget before an entry archives to `inbound.dead.jsonl`.
- `OUTBOX_DRAIN_INTERVAL_MS` (30_000), `OUTBOX_MAX_ATTEMPTS` (8), `OUTBOX_MAX_AGE_MS` (86_400_000), `OUTBOX_BASE_BACKOFF_MS` (2_000), `OUTBOX_MAX_BACKOFF_MS` (60_000) — outbound send-queue drain + retry budget.
- `SEND_RATE_CAPACITY` (20), `SEND_RATE_REFILL_PER_SEC` (5) — anti-ban send cap.
- `JSON_BODY_LIMIT` (1mb), `UPLOAD_MAX_BYTES` (25 MiB), `TRUST_PROXY` (1).
- `BCRYPT_COST` (12), `AUDIT_RETENTION_DAYS` (180), `AUTH_RECOVERY_SECRET` (optional).
- `COOKIE_SAMESITE` (prod `None`, else `Strict`), `COOKIE_SECURE` (tracks prod) — session-cookie overrides; set `Lax`/`false` for plain-HTTP same-origin prod (see Gotchas).
- `LOG_LEVEL` (info in prod, debug elsewhere — pino, PII paths redacted regardless).
- `PG_POOL_MAX`, `PG_STATEMENT_TIMEOUT_MS`, `PG_IDLE_TX_TIMEOUT_MS`, `SESSION_CACHE_*`, `SYNC_IDLE_MS` — perf knobs.
- `UPLOADS_TTL_DAYS` (30) — age threshold for `npm run media:cleanup`. `DRY_RUN=1` flips the script to log-only. The script now honours `UPLOAD_DIR` (it hardcoded `<repo>/uploads`, so on every host that sets `UPLOAD_DIR` it swept an empty path and *created* a stray tree as a side effect).
- `SOCKET_CORS_ORIGIN` — overrides `FRONTEND_ORIGIN` for socket.io CORS; comma-separated list allowed.
- `BACKUP_DIR`, `BACKUP_RETENTION_DAYS` (14 — no-media bundles), `BACKUP_INCLUDE_MEDIA` (1), `BACKUP_MEDIA_RETENTION_DAYS` (90) + `BACKUP_MEDIA_KEEP_MIN` (2 full bundles kept regardless of age) — `scripts/backup.sh`. It free-space-checks `BACKUP_DIR` and aborts *before* writing gigabytes it can't finish (the 2026-08-25 silent-failure fix).
- `SKIP_DB=1` — in-memory chat-only dev mode; auth still needs Postgres; prod boot refuses.
- `VAPID_PUBLIC`, `VAPID_PRIVATE`, `VAPID_SUBJECT` — Web Push keys. Generate once with `npx web-push generate-vapid-keys`. **Long-lived** — rotating invalidates every existing browser subscription (each agent re-enables push). Treat as `AUTH_PEPPER`-level secret. Prod boot refuses without all three; dev runs with push as a no-op.
- `FIREBASE_SERVICE_ACCOUNT_JSON` (inline JSON) / `FIREBASE_SERVICE_ACCOUNT` (file path) / `GOOGLE_APPLICATION_CREDENTIALS` — pick ONE; the FCM sender credential. Treat as `AUTH_PEPPER`-level. Missing/blank → FCM is a clean no-op (boot does NOT refuse, unlike VAPID). See `FCM_PUSH.md`.
- `MEDIA_SWEEP_TICK_MS` (900_000), `MEDIA_SWEEP_DAYS` (`0,6`), `MEDIA_SWEEP_HOUR` (18), `MEDIA_SWEEP_MIN_BYTES` (20 MiB), `MEDIA_SWEEP_MIN_AGE_DAYS` (14 — do NOT lower below WhatsApp's ~14d media TTL or swept files become unrecoverable), `MEDIA_SWEEP_EXTS`, `MEDIA_SWEEP_PACING_MS` (25), `MEDIA_SWEEP_DRY_RUN` — weekend large-media sweep.
- `WA_LONG_DISCONNECT_MS` (900_000) — **idle** threshold the admin banner / `wa_alert` fires at. It measures time since the last Baileys event, not downtime, so a genuinely quiet inbox trips it while `connected: true`.

## Gotchas

- **`securityHeaders` IS mounted — and its CSP governs the API responses, not the Next pages.** `server.js:145` runs `app.use(securityHeaders())` (there's no `helmet`); verified live, `curl -I http://127.0.0.1:4000/api/system/health` returns CSP + HSTS + `X-Frame-Options: DENY` + `nosniff` + `Permissions-Policy` + `Cross-Origin-Resource-Policy: same-site`. Two consequences before you touch it: the CSP ships `script-src 'self' 'unsafe-inline'` (tightening it to a nonce means threading one through the Next build), and because the frontend is served by `next start` behind nginx — **not** through Express — these headers apply to `/api/*` + `/media/*` only. Don't infer the browser's policy on a portal page from this middleware; check the nginx `server` block (`/etc/nginx/sites-available/4xbo-portal`).
- **Scratch artifacts at repo root are noise, not signal.** Loose dev logs (`backend-dev.log`, `backend-mentions-dev.log`, `dev-run.log`, `dev-server.log`, `devstack.log`, `frontend-dev.log`, `run.log`, `frontend-run.log`, plus the whole `logs/` tree) are **gitignored** (`*.log` / `logs/` in `.gitignore`), so they no longer surface in `git status` — but they're stale debugging output, not architecture. Don't treat any of them as authoritative or wire them into anything. (The old `New folder/` stray dir and the tracked scratch note `whatsapp-edited-message-fix.md` have been deleted.)
- **`backend/server.js` (1) and `backend/db.js` (2) contain literal NUL bytes** inside regex literals (e.g. `server.js`'s `/[\x00-\x1f\x7f]/g`, and `safeText`'s NUL strip + the dead `NON_LATIN1_RE` range in `db.js` — written as raw NULs by a prior PowerShell write). Valid JavaScript — runs fine — but `grep`/`rg` / `git diff` treat both files as binary (a plain `grep safeText backend/db.js` returns nothing). Use the `Read`/`Edit` tools (they decode UTF-8 correctly); use `grep -a` if you really need shell grep. Worth fixing in a follow-up by rewriting the file as clean UTF-8 with explicit escapes.
- **`logs/edit-debug.jsonl` is an opt-in Baileys event firehose (was always-on).** `sessionManager.js` appends a `BAILEYS_EVENT` line for every non-suppressed Baileys event (plus a `boot-v2` line at module load) to `<cwd>/logs/edit-debug.jsonl` — but only when `WA_EDIT_DEBUG=1`. It shipped as always-on "temporary" scaffolding and ran in prod for months: unbounded growth plus a **synchronous `appendFileSync` on the hot event path**, blocking the event loop on every message. Enable it only while diagnosing edits, and turn it back off.
- **`start.bat`/`stop.bat` launch the PROD profile, not dev.** The launcher pair now targets the correct PM2 names (`whatsapp-backend` / `portal-frontend`; teardown moved from the old `start.bat stop` subcommand to `stop.bat`), but the cold-start path still runs `pm2 start ecosystem.config.cjs --env development` — which selects nothing (no `env_development` block exists; both apps hard-code `NODE_ENV=production`) — so a PM2 launch always yields prod cookies (the redirect-loop gotcha below) and runs the frontend as `next start`, which needs a prior `next build`. Also note `stop.bat` force-kills (`taskkill /F`) whatever is listening on :3000/:4000 as its orphan-cleanup fallback. Prefer `npm run dev` for local work.
- **Cookie security is decoupled from `NODE_ENV`.** `src/auth/config.js` reads `COOKIE_SAMESITE` (default `None` in prod, `Strict` elsewhere) and `COOKIE_SECURE` (default tracks prod) as explicit overrides. By default, prod cookies become `SameSite=None; Secure` and require HTTPS — so on plain-HTTP localhost, browsers silently drop them, producing an infinite `/login?next=...` redirect loop. **Two fixes:** (a) for local dev, run `npm run dev` — `NODE_ENV` is left unset, so cookies default to `SameSite=Strict` / non-`Secure` and work over plain-HTTP localhost. (Note: `ecosystem.config.cjs` hard-codes `NODE_ENV=production` for both apps and has **no** `env_development` block, so launching it via PM2 always yields prod cookies — don't rely on a `--env development` flag; it has nothing to select.) (b) for a plain-HTTP same-origin prod host, set `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false` in `backend/.env` while keeping `NODE_ENV=production`. Reserve the all-defaults config for prod hosts behind TLS.
- **Prod `DATABASE_URL` is now local Postgres (`127.0.0.1:5432/4xbo_portal`, since 2026-09-18); Neon is kept only as a rollback target. If you ever point back at Neon, it must be the UNPOOLED endpoint** (host *without* `-pooler`). `db.js` always appends the libpq `options=-c statement_timeout=… -c idle_in_transaction_session_timeout=…` param to the DSN, and Neon's PgBouncer rejects it (`unsupported startup parameter in options`) — the backend then crash-loops at `boot_auth_hr_failed` before ever binding the port. Setting `PG_STATEMENT_TIMEOUT_MS=0` does **not** disable it: `db.js:76-77` use `Number(env) || <default>`, and `0` is falsy, so a literal `0` yields the 15000/30000 default and the param is still sent. Verified the hard way on 2026-08-17. Use the pooled host only for tools that don't go through `db.js`, or first change `db.js` to stop emitting `options=`.
- **No migration tool.** All schema changes go through `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema` function. Don't introduce a runtime migration without re-architecting boot.
- **`/media/*` requires auth.** It is NOT a public static mount — frontend `<img src="/media/...">` works only because `next.config.js` forwards cookies on the `/media/:path*` rewrite. Hot-linking from outside the portal will 401.
- **Constitution + render.yaml + DEPLOY.md + .vercelignore + `baileys Readme doc.md`** are absent from this repo and not in the single-commit git history — they cannot be fetched, only re-supplied. Current deploy notes live in `docs/deploy.md` + `docs/backup-restore.md`.
- **Capacitor `android/local.properties` MUST use forward slashes** for `sdk.dir`. The Java `.properties` parser treats `\` as an escape char, so a Windows path with single backslashes mangles to a nonexistent dir and Gradle fails (`IOException: The filename, directory name, or volume label syntax is incorrect`) during `compileDebugJavaWithJavac`. The file is git-ignored and regenerated per machine — fix it the same way on any new build host. See `ANDROID_CAPACITOR.md`.
- **`google-services.json` is git-ignored and per-Firebase-project.** It lives at `frontend/android/app/google-services.json`; `android/app/build.gradle` conditionally applies the google-services plugin only when the file is present, so the APK builds without it. Adding it is a native-config change → needs `cap:sync` + an APK rebuild (the one rebuild FCM activation requires).

## Key paths

Only the files whose name doesn't tell you what they do. The rest of the layout is discoverable (`ls backend/src/whatsapp`), and the per-router surface is in *WhatsApp surface* above.

- `backend/server.js` — HTTP + Socket.IO + auth-gated `/media` static + the four boot phases + graceful shutdown + the DLQ/outbox/SLA/prune intervals
- `backend/src/whatsapp/sessionManager.js` — the engine: Baileys lifecycle, watchdog, reconnect backoff, `_persistIncomingMessage` (normalize + DLQ) and `_persistInBackground` (eager media + the dedup-gated `maybeEmitNotification` call). ~5k lines; most WhatsApp work lands here
- `backend/src/notifications/service.js` — `shouldNotify` + `buildNotificationPayload` + `maybeEmitNotification`: **the only thing that fires `new_notification`**, and the one place the push gates live
- `backend/src/realtime/presence-bridge.js` — the seam between `server.js` (owns `io` + `userSockets`) and every background service. Import this, never `server.js`
- `backend/db.js` — `chats` + `messages` + the read helpers (`getAllChats`, `getMessages`, `getMessageRaw`, `purgeUnsupportedMessages`) and `safeText`
- `backend/src/whatsapp/db.js` — a *different* db module: `whatsapp_sessions`, `wa_sync_logs`, `contacts`, `applyReaction`
- `backend/src/whatsapp/media.js` / `avatars.js` — the single download pipeline (`downloadAndPersistMedia`, year-month layout, traversal guards) / profile-pic cache + 24h refresh + backfill
- `backend/src/whatsapp/dlq.js` / `outbox.js` — the two JSONL queues: inbound-persistence failures vs outbound sends that couldn't reach the socket. They never share state
- `backend/src/whatsapp/health-detector.js` — pure-read drift detector (`detectSessionHealth`); never mutates, safe to poll
- `backend/src/whatsapp/name-repair.js` / `group-lid-backfill.js` — historical repair jobs (sender-name backfill from `push_name`; group `sender` LID→PN flip via `group_metadata.participants`). Idempotent, re-entry-guarded, `app_migrations`-marked. Surgical mode: don't touch casually
- `backend/src/whatsapp/agent-sla.js` — the nightly aggregator behind `agent_sla_daily` (`computeAgentSlaDaily`)
- `backend/src/auth/config.js` — env validation, cookie name/flags, the prod gates (active on the live host via PM2's `NODE_ENV` — see *Host context*)
- `backend/scripts/media-cleanup.js` — uploads sweep; realpath-gates writes under `UPLOAD_DIR`, allow-lists extensions, nulls the matching `messages.media_url`. Safe to cron next to the live backend
- `backend/scripts/reset-admin-password.mjs` — pepper-rotation recovery; refuses to run under `NODE_ENV=production`
- `frontend/components/ChatPanel.tsx` — the inbox's centre of gravity: bubbles, albums, composer, paste staging, mention/format/linkify pipeline, action menu
- `frontend/lib/{realtime,company-session,notification-context}.tsx` — the three providers everything else consumes
- `frontend/lib/native/{capacitor,back-button,push-native}.ts(x)` — Capacitor-only glue, all `isNativeApp()`-gated so the same bundle runs in a browser
- `frontend/next.config.js` — the `/api` `/media` `/socket.io` rewrites that keep cookies first-party (two socket.io rules; `skipTrailingSlashRedirect` load-bearing)
- `backend/src/whatsapp/media-sweeper.js` + `backend/scripts/media-sweep.js` — weekend size-based `MEDIA_DIR` sweep (`sweepLargeMedia` / `mediaSweepTick` / `inSweepWindow`) + its `--dry`-capable manual runner. Nulls `media_url` rather than deleting rows, so a swept bubble reverts to "tap to load"
- `frontend/lib/api.ts` — REST client; `postFormWithProgress` is the XHR-backed upload path (real progress + cancel), error-shape-compatible with `handle()`
- `frontend/lib/hooks/useWaTyping.ts` — contact-side `wa:typing` decay hook, subscribed once chat-list-wide so the sidebar can show "X is typing…" for closed chats
- `frontend/app/sync/page.tsx` — `/sync`, the permanent home for the `/api/whatsapp/{resync,recover}` actions
- `frontend/app/apps/page.tsx` + `scripts/publish-app-file.sh` — the `/apps` installer page and its publisher. Reads `/app-files/manifest.json`, which nginx serves from `/var/www/4xbo-downloads/` — outside the Next build and outside git
- `scripts/backup.sh` — full snapshot. Parses `backend/.env` **literally**, never `source` (a Neon DSN's `&`/`?` would blank the var and silently skip the dump). Also writes `repo.bundle` (`git bundle --all`) + `repo-head.txt`/`repo-dirty.txt`, because the VPS working tree is production and can hold commits that were never pushed

Docs map: `ARCHITECTURE.md` (deepest system writeup) · `SECURITY_AUDIT.md` (2026-08-23 backend audit — findings only, no code was changed by it) · `project.md` + `docs/PROJECT_OVERVIEW.md` (product) · `docs/{deploy,backup-restore,runbook,notification-testing}.md` · `FCM_PUSH.md` · `ANDROID_CAPACITOR.md` · `desktop/README.md` · `News Bot Md Files/` · `IMPLEMENTATION_PLAN.md` (24×7 north star).
