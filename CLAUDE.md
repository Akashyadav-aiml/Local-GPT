# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Start here

4XBO Portal — an internal ops portal whose core is a **shared company WhatsApp inbox** (Baileys), wrapped in a support-CRM layer (claim/status/tags), RBAC, realtime presence, Web Push + native Android (FCM), a Forex-news broadcaster, and thin Capacitor-Android + Tauri-desktop shells around the live prod site. Backend = Node 20 / Express 4 / Socket.IO / Baileys 7 + PostgreSQL; frontend = Next.js 14 (App Router) / React 18 / Tailwind.

- **Run it:** `npm run install:all`, then `npm run dev` (backend :4000, frontend :3000). Prefer `npm run dev` over `start.bat`/PM2 locally — those launch the prod profile and hit the cookie redirect-loop gotcha (see Gotchas).
- **Verify a change:** frontend → `npm --prefix frontend exec -- tsc -p frontend --noEmit`; backend → `node --check backend/path/to/file.js` (syntax only — no test framework, no backend lint). Confirm behavior by driving the actual flow.
- **Schema:** no migration tool — every table auto-creates on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema`.
- **Go deeper:** `ARCHITECTURE.md` (deepest system writeup, companion to this file), `project.md` (product), plus `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`, `docs/deploy.md`, `docs/backup-restore.md`, `docs/runbook.md`, `docs/PROJECT_AND_RATE_LIMITING.md` (every limiter in the app, in one table), `SECURITY_AUDIT.md` (Phase 0 audit). `AGENTS.md` is a short pointer sibling of this file, not a second source of truth — update it only when the summary it carries goes stale.

## Engineering Contract

**Core rules:** debug before coding, prove root cause with evidence, smallest safe fix wins, preserve working systems, reuse existing helpers/pipelines, minimize blast radius, challenge assumptions (don't agree automatically). For any non-trivial change, lead with PLAN / ROOT CAUSE / RISKS / EDGE CASES / ROLLBACK before implementing. Realtime work: watch for duplicate events, ordering, reconnect, stale state, memory leaks. DB work: watch query perf, existing indexes, transactions, lock risk, duplicate prevention.

**Surgical mode — do not touch unless the issue explicitly requires it:** authentication, RBAC, the message-persistence pipeline (`_persistIncomingMessage`), the notification gate (`service.js` → `shouldNotify` / `maybeEmitNotification`), Socket.IO event names + rooms, WhatsApp session handling, DB schema, existing public APIs, historical repair jobs, chat/contact/delivery logic.

## Project

4XBO Portal — internal operations portal with a **shared company WhatsApp inbox** (Baileys), employee directory, RBAC, audit log, real-time presence, admin activity tracking, and multi-agent collaboration (chat locks + internal notes). Quick-start in `README.md`; detailed product doc in `project.md`. Full system architecture (backend boot, WhatsApp engine, persistence pipeline, data schema, realtime, frontend, deployment) in `ARCHITECTURE.md`. Design north star is `IMPLEMENTATION_PLAN.md` (persistent 24×7 sync).

> **Git history starts at `Initial commit`.** This is a git repo with remote `origin`; current work branch is `feat/notifications-hardening` (off `main`). The branch has grown past the original two commits (the squashed `653422c Initial commit` + the `d09ca56` notifications/hardening commit) with subsequent feat/fix/docs work, but there is **no pre-history before `Initial commit`**. So any instruction below to `git show <prev-sha>:…` or "fetch from git history" still cannot recover files that were never committed here (`.specify/` tree, constitution, `render.yaml`, `DEPLOY.md`, `specs/005-shared-company-inbox/`, etc.) — they are gone unless re-supplied. The original lineage was branch `002-whatsapp-portal-v2`; treat references to it as historical context only.

Stack: Next.js 14 (App Router) + React 18 + TS + Tailwind on the frontend; Node 20 (engines `>=20 <25`) + Express 4 + Socket.IO + Baileys 7 (`@whiskeysockets/baileys@^7.0.0-rc13`) on the backend; PostgreSQL 14+.

Frontend client libs already in `frontend/package.json` — prefer these before adding new ones: `sonner` (toasts), `lucide-react` (icons), `framer-motion` (animations), `recharts` (charts), `clsx` (class merge), `emoji-mart` + `@emoji-mart/data` (emoji **data** only — the composer picker is our own `components/EmojiPicker.tsx`; `@emoji-mart/react`'s `<Picker>` is still a dependency but no longer rendered, because its layout engine couldn't be shaped into WhatsApp's fixed 8-column grid / sticky headers / pinned search).

## Commands

Run from repo root unless noted.

```bash
npm run install:all      # root + backend + frontend
npm run dev              # concurrently: backend (node --watch) + frontend (next dev)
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

> **CRLF note:** this Windows checkout stores files with LF, so nearly every `git` operation prints `warning: … LF will be replaced by CRLF the next time Git touches it`. These are benign (`core.autocrlf` line-ending normalization), not errors — don't treat them as a problem or try to "fix" the diff.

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

**Eager media download.** Inside `_persistInBackground` (the post-insert path that `_persistIncomingMessage` schedules via `setImmediate`), for inbound messages with `type ∈ {image, video, audio, sticker, document}`, `!fromMe`, and not already downloaded (`EAGER_MEDIA_TYPES` set), `downloadAndPersistMedia` (`backend/src/whatsapp/media.js`) is kicked off fire-and-forget — a bare `.then().catch()`, never awaited (not `queueMicrotask`). Closes Baileys' ~14-day media-URL TTL: an employee can be offline for weeks and still view media from that gap because the file is already on disk. Bounded by per-session concurrency (3) and de-duped by in-flight Map. The same helper backs the lazy REST media routes (`/api/wa/company/media/...`, legacy `/api/wa/sessions/.../media/...`) so all three call sites share one implementation.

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

In `sessionManager.js`. Checks every `WA_WATCHDOG_INTERVAL_MS` (default 30s). If no Baileys event in `WA_WATCHDOG_STALE_MS` (default 10min) while still believing `status=connected`, forces `sock.end("watchdog_stale")` to trigger reconnect. Catches half-open sockets where TCP stays alive but no traffic flows.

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
- `/api/whatsapp/{resync,recover}` (`src/whatsapp/maintenance-routes.js`) — **auth-only, no role gate** so any employee can repair their own view. Per-user rate-limited (1 token / 120s) to keep click-spam from fanning out `fetchMessageHistory` calls to WhatsApp. Emits `history_updated` to `wa:<sessionId>` on success so connected clients refetch. The same router also carries `POST /api/whatsapp/repair` — **admin-only + CSRF, and destructive**: driven by `detectSessionHealth`, for `credsless_connected` / `logged_out_pending_repair` it calls `sessionManager.destroy()` (wipes Baileys creds + chats + messages + contacts and resets the row to `pending` for a fresh QR pair); for `stale_event_loop` it only forces `sock.end()` to trigger reconnect. Emits `wa_alert` (`manual_repair_kickoff`) to `role:admin` and records a `manual_repair` connection event.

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

### Clickable URLs + WhatsApp text formatting in chat (`frontend/lib/linkify.tsx` + `ChatPanel.tsx`)

Turns URL substrings inside already-rendered plain message text into safe external links. Called from `ChatPanel`'s `MessageBodyText` on the **non-mention text segments only**, so mentions, alignment, reactions, replies, and edited-message rendering are untouched. Two security layers: (1) the regex matches `http(s)://` / bare `www.` only — every other scheme (`javascript:`, `data:`, …) is structurally unmatchable; (2) `safeHref` re-parses with the `URL` constructor and hard-fails anything not http/https. Web → `<a target="_blank" rel="noopener noreferrer">`. Native (Capacitor Android) → the tap is routed to the device browser via Capacitor's `onCreateWindow` (Android Intent), so the chat WebView never navigates away. No native plugin and **no APK rebuild** — the existing APK picks this up from `server.url`.

**WhatsApp inline markdown** (`formatWhatsAppText` in `ChatPanel.tsx`, commit `e3061e7`) renders `*bold*` → `<strong>`, `_italic_` → `<em>`, `~strikethrough~` → `line-through`, and ` ```monospace``` ` → `<code>`. It runs in the **same non-mention pipeline** as `linkify` (the plain segments between mentions/team-name highlights), recurses to support nesting, and delegates each leaf text run to `linkify` — so formatting, links, mentions, and team-name highlighting compose without any of them clobbering the others. Keep this ordering intact: mention/team-name split first, then `formatWhatsAppText`, then `linkify` on the leaves.

### Message action menu (`ChatPanel.tsx` + `wa-menu-in` keyframe)

WhatsApp-Web-style per-message actions (commit `007c75e`). A single `⌄` (`ChevronDown`) trigger pinned to each bubble's top-right corner replaces the old always-visible hover toolbar of reply/react/forward/delete icons. Hidden by default; revealed on **hover** (desktop, `group-hover/bubble:opacity-100`) or **bubble-tap** (touch). Touch is detected once via `window.matchMedia("(hover: none)")` (`isTouch`) — there's no hover on touch, so tapping a bubble toggles `touchActionsOpen` to expose the trigger. The trigger opens a compact dropdown (**React / Reply / Forward / Delete**); the React item swaps in a 6-emoji quick-picker (`👍 ❤️ 😂 😮 😢 🙏`). Entrance via the `wa-menu-in` keyframe (`globals.css`), applied with Tailwind's arbitrary-value utility `animate-[wa-menu-in_120ms_ease-out]`; each popover has a `fixed inset-0` overlay that dismisses it on outside click/tap. **Invariant: this only changed the *access pattern* — it reuses the existing `onReply` / `onReact` / `onForward` / `onDelete` handlers verbatim**, with no new action logic, permissions, APIs, or state beyond the open/close flags (`menuOpen`, `reactOpen`, `touchActionsOpen`). Don't reintroduce inline action handlers on the bubble.

### Composer paste-to-attach (`ChatPanel.tsx`)

Pasting from the clipboard (commits `5a00633` + `7b851ac`) stages **every** supported file the paste carries — a multi-image/-document paste stages them all (`onComposerPaste` loops all clipboard items; `pastedAttachments` is a list, not a single slot). While anything is staged the message list is hidden and a **WhatsApp-style gallery preview** takes its place: a large active preview + a horizontal thumbnail strip (click a thumb to promote it, per-thumb ×, and an "add more" **+** tile backed by a hidden `multiple` input that stages — not sends — more files), with a close **×** that clears the whole batch; the composer below stays the caption + send bar. Send routes each file through the **existing** media flow, one `/send/media` upload per file via the shared `uploadOneFile` core (composer text = caption on the **first** file only; optimistic `ts` staggered so bubbles keep paste order) — no new API. **Anti-ban pacing:** `/send/media` is token-bucket rate-capped (20 burst + 5/s per user); on a 429 `uploadOneFile` honours `Retry-After` and retries the same file (bounded, `MAX_RATE_RETRIES` 8) so a big batch paces itself and every image lands instead of erroring. The accepted-type allow-list lives in **two places that must stay in sync**: client `isAllowedFile` + `ACCEPT_FILES` in `ChatPanel.tsx` (paste handler + paperclip both validate via `isAllowedFile`; the paperclip stays single-file/immediate-send, paste is the multi-file staged path) and the server `ALLOWED_DOC_MIMES` in `company-routes.js` (`classifyMedia`). Current set: images, PDF, Office docs, txt, csv, json, **html, zip, xml, apk, exe**. Each side ALSO carries an **extension fallback** (`ALLOWED_DOC_EXTS` server-side, `.xml,.apk,.exe` in `ACCEPT_FILES` + the tail of `isAllowedFile`) because browsers report `.apk`/`.exe` (and sometimes `.xml`) as `application/octet-stream` or an empty type depending on the OS registry — MIME alone can't gate them. Extending types means updating both sides, and the ext fallback too when the MIME is unreliable. Every preview object URL is revoked on remove/send/chat-switch/unmount (array-aware + a `pastedUrlsRef` mirror for the unmount closure).

**Album grid (sent/received media, `AlbumBubble`/`AlbumTile` in `ChatPanel.tsx`).** Consecutive `image`/`video` messages from the same sender (same day, gap < `ALBUM_GAP_MS` 60s) that `isAlbumMedia` accepts collapse into ONE WhatsApp-style grid bubble via `getAlbumRun` inside the message `.map` — the run's lead renders `<AlbumBubble>`, later members `return null`. `AlbumBubble` lays out 2/3/4 `<AlbumTile>`s (`grid-cols-2`; the 3-up case gives the lead a wide `col-span-2`), overlays each tile with its time + `StatusTick`, and dims the 4th tile with a **+N** when the run exceeds 4; every tile opens the shared `MediaViewer`, and an `onError` on the tile `<img>` degrades TTL-expired / unfetchable media to a placeholder icon instead of a broken image. Pure rendering — it groups the N separate media rows Baileys already delivers for an album (the `[album × N]` parent stub stays filtered out) and the N rows our own multi-file paste sends, with no backend/schema change. `isAlbumMedia` deliberately keeps a media row OUT of an album (renders it as a full `Bubble`) when it carries a caption, a reply (`quoted`), reactions, an `isForwarded` label, a `failed` send (needs the retry affordance), a delete-for-everyone tombstone, or is still optimistic (`local-*`) — anything the grid can't faithfully show.

### Message search, jump-to-message, upload progress (`ChatPanel.tsx` + friends)

Four surfaces that landed together (`ea8e328` + `fbca29a`); all are UI/route additions — none touches the persistence pipeline.

- **Two different search engines, deliberately.** `GET /api/wa/company/search` (global) is **word-level tsvector** over the `messages.search_tsv` GIN index with `ts_headline` snippets. `GET /api/wa/company/chats/:chatId/messages/search` (in-chat, `components/MessageSearchPanel.tsx`) is a case- and accent-insensitive **substring** match accelerated by `pg_trgm`, because the panel searches as-you-type and `"hell"` must find `"Hello"` — a tsquery can't do that. `unaccent` is probed once lazily and skipped when the extension isn't installed (degrades to accent-sensitive, never fails). Keyset-paginated (`"<ts>_<id>"` cursor), newest first, with optional `senderId` / `before` filters; an unparseable `before` is **ignored, not rejected**, so a half-typed date can't break the panel. **Highlight offsets are computed server-side** and re-based onto the truncated `snippet` (`buildMatch`), so the client never reasons about the truncation offset — keep that split. `chatId` is never trusted alone: every query is scoped by the server-resolved `req.companySession.id`.
- **`MessageSearchPanel` owns its own state** and talks to the thread through exactly two callbacks (`onJump`, `onClose`). It never reads or mutates thread message state, so opening search can't disturb scroll position or live socket updates.
- **Jump-to-message** — tapping a quoted reply or a search hit scrolls to the original and plays the `wa-jump-flash` keyframe (`globals.css`). The target carries a **nonce** so the animation replays when the same message is jumped to twice; React bails on identical state, so without it the second tap looks dead.
- **Real upload progress** — `postFormWithProgress` in `frontend/lib/api.ts` uses `XMLHttpRequest` purely for `upload.onprogress` (`fetch` can't report request-body progress). Its thrown-error shape is kept byte-compatible with `handle()` (`{status, body}`), so the existing 429 / `Retry-After` pacing in `ChatPanel` works unchanged — don't "modernize" it back to `fetch`. 100% means *the backend has the bytes*, not delivered; the bubble's tick still owns delivery state. Cancel aborts the XHR and drops the bubble; a genuine failure keeps the bubble with Retry and holds the `File` so the retry can re-send it.
- **Contact typing indicator** — `useWaTyping` (`frontend/lib/hooks/useWaTyping.ts`) subscribes **once, chat-list-wide** (the sidebar must show "X is typing…" for chats that aren't open) to the `wa:typing` socket event, and sweeps on a 1s tick against each entry's `until` so a lost "paused" packet, a closed socket, or a backend restart clears the bubble on its own. Purely ephemeral — nothing persisted. Sibling of `useTypingIndicator` (teammates, `AGENT_TYPING`); don't merge them.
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

- `GET /api/system/health` — flat status object (db, sessions, pending media). 5s poll target.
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

All WA routers share one `sessionManager` (`src/whatsapp/sessionManager.js`). Multi-tenant by `session_id`; every chat/message/media path scopes by it. Baileys hardening: `makeCacheableSignalKeyStore`, group metadata `NodeCache` (5min TTL), `getMessage` callback backed by `getMessageRaw`, exponential reconnect backoff with jitter (2s→60s), identity-change `purgeSessionData` on phone swap, `markOnlineOnConnect: false`, `sock.rejectCall` on every offer, only `@s.whatsapp.net` + `@g.us` persisted (LID/bot dropped at ingest), `baileysLogger` no-op (its real logger leaks message bodies).

### Reactions, edits, mention resolution (all in `sessionManager.js` + `db.js`)

- **Reactions** (`applyReaction` in `db.js`): one row per `(message, sender)` — re-reacting overwrites, an empty emoji retracts. Two LID/PN gotchas baked in: (1) the stored `chat_id` form may differ from the route param, so there's a chat-id-agnostic fallback SELECT that returns the real chat id via a non-enumerable `_chatId` tag so the caller emits `message-update` to the right `wa:<sessionId>` room; (2) **never** run `safeText` on the emoji — reaction codepoints live above U+00FF and `safeText` would collapse them to `""`, which reads as a retract. Self-react echoes resolve sender to `sock.user.id` (Baileys leaves `key.participant` empty for `fromMe`) so local-apply + WA-echo dedup to one row.
- **Edits** (`extractProtocolEdit` + `applyMessageEdit`): edit envelopes are unwrapped through `MESSAGE_WRAPPERS` (deviceSent / ephemeral / viewOnce / secretEncrypted) before probing `protocolMessage`; ordering uses `protocolMessage.timestampMs`. `applyMessageEdit` is idempotent via a WHERE-clause guard and returns `{applied, stale, missing, text, preview, chat_id}` so the caller can tell "applied" from "older edit ignored" from "target not found". Unrecognized wrap shapes are captured to an edit-debug JSONL for diagnosis.
- **Outbound edit ownership + mentions** (`sessionManager.editMessage` + `/messages/:chatId/:msgId/edit` in `company-routes.js`): the edit is a Baileys `edit` send within WhatsApp's ~15-min window. **Only the portal user who sent the message may edit it** — `editMessage` compares `messages.replied_by_user_id` to the acting `req.user.id` and throws **403** on mismatch (admins are NOT exempt; the shared inbox shows every agent the same outbound row). The frontend `EditModal` gate mirrors it (`m.senderId === user.id`, `senderId` comes from `replied_by_user_id`) so the affordance only appears on your own rows. Mentions survive the edit: the box shows `@Name` (resolved from the stored `@<digits>` wire form via `m.mentions`) and on save the frontend reconstructs the wire text. `editMessage` then re-derives `mentionedJid` **backend-side by re-resolving the edited wire text through `resolveMentionsForText`** (the same resolver the send/socket path uses — **frontend-independent**, so it re-tags even when a stale client sends no `mentions`; any caller-passed jids whose `@<digits>` token survives are merged in too). **Must be attached as Baileys' `mentions` shorthand, NOT a top-level `contextInfo`:** in `generateWAMessageContent`, `mentions` is applied to the inner text message BEFORE the `edit` wrap (so mentionedJid lands in `editedMessage.extendedTextMessage.contextInfo` where WhatsApp reads it), whereas a top-level `contextInfo` is merged AFTER the wrap onto `protocolMessage` and ignored → recipient sees a bare `@<number>`.
- **Group mention names**: `getMessages` / `getAllChats` / `getChatById` (read path) and `resolveMentionsForText` (live socket-emit path) chain three lookups — `contacts@lid` → `group_metadata.participants` PN → `contacts@s.whatsapp.net`, then fall back to participant `name`/`verifiedName`/`notify`. Keep the read-path and emit-path chains identical or an optimistic bubble will paint a different name than the REST refetch.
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

- `frontend/app/` — App Router pages (`login`, `forgot-password`, `me`, `me/change-password`, `employees`, `employees/new`, `employees/[id]`, `whatsapp`, `issues`, `issues/[id]`, `news-bot`, `sync`, `admin/{activity,agent-performance,departments,presence,settings,tags,users,system-health,whatsapp-status}`, `settings/canned-replies`, `settings/notifications`, root `/`). The sidebar (`Sidebar.tsx`) is deliberately stripped to a WhatsApp-first menu (Employees, Notifications, System Health, Agent Performance, Issues, Sync & Recovery, Forex News + a hardcoded `/whatsapp` link; the in-code comment says Chat Tags / Canned Replies are intentionally unlisted) — every other page is reachable by URL only. `/news-bot` (sidebar label **"Forex News"**, `Newspaper` icon) is the Forex News console — see Forex News module below. `/admin/agent-performance` reads `/api/admin/agent-performance`; `/admin/tags` manages the org tag palette; `/settings/canned-replies` edits the per-user + shared canned templates. `/employees/[id]` is the read-only employee detail page (admin Edit/Archive preserved) that replaced the old side-drawer. `/issues` + `/issues/[id]` are the Issues board (see Issues board above). `/whatsapp` is the inbox — its module label/header is rebranded **"4XBO Chat"** (UI text only); on a bare `/` visit, `AppShell` one-shot redirects `/` → `/whatsapp` (see `frontend/components/shell/AppShell.tsx`) — but a fresh login lands on `/employees` (`AuthGate`'s post-login redirect), so inbox-first only applies to `/`. Branded route-loading is centralized in `RouteLoader` (anti-flicker delay) via per-route `loading.tsx` files.
- `frontend/components/` — `AuthGate` (also wires `NotificationProvider` + service-worker registration), `WhatsAppWidget` (inline full-page two-pane — list + chat; no floating window, no FAB — the old floating-widget files `WhatsAppFab.tsx` / `WhatsAppWindow.tsx` have been deleted; don't reintroduce them), `ChatList`, `ChatPanel`, `ChatHeaderMenu` (admin-only chat rename), `ContactInfoPanel`, `inbox/{FilterBar,BulkActionBar}` (status + tag + claim filters; bulk-action toolbar driven by the support-CRM endpoints), `QRLogin`, `Presence*`, `MessageSearchPanel` (in-chat search), `EmojiPicker` (custom, data from `@emoji-mart/data`), `shell/{AppShell,Sidebar,Topbar}`, `ui/{EmptyState,...}`.
- `frontend/lib/` — `api.ts`, `auth.ts`, `socket.ts`, `realtime.tsx`, `company-session.tsx`, `notification-context.tsx`, `notification-sound.ts`, `notification-desktop.ts` (the desktop-popup engine — permission, `show()`, tag/renotify — every popup goes through it), `theme.tsx` (`ThemeProvider` — the **outermost** provider in `layout.tsx`, wrapping `AuthGate`, with a pre-paint `themeInitScript` anti-flash; light + dark are both supported), `push.ts`, `hooks/{useChats,useMessages,useSyncState,useChatLock,useTypingIndicator,useWaTyping,useViewingByChat,useNotifications,useRepairState,useChatMembers,useMentionableUsers,useGroupParticipants}` (the last three power the composer @mention picker + group-participant surfaces).
- `frontend/public/` — `sw.js` (push service worker; handles `push` + notification-click), `manifest.webmanifest`, `icons/icon.jpg` (brand icon used by the manifest + PWA install; see `frontend/public/icons/README.md` for the still-recommended per-size PNG set). Note: `sw.js` references `/icons/badge.png`, which doesn't exist — the push badge silently falls back to the OS default.
- `frontend/next.config.js` — rewrites `/api/*`, `/media/*`, `/socket.io/*` to `BACKEND_URL` so cookies stay first-party. **Two** `/socket.io/` rewrites: a literal `/socket.io/` (Next 14 collapses the trailing slash on `:path*` matching empty, breaking the polling handshake) plus `/socket.io/:path+`. `skipTrailingSlashRedirect: true` is load-bearing — don't toggle.

## Conventions (load-bearing)

- **Multi-tenancy:** every chat/message/media/lock/note row scopes by `session_id`. Never write a query without it.
- **Single persistence pipeline:** new ingest paths (additional Baileys events) MUST funnel through `_persistIncomingMessage`. Don't extract into `backend/src/services/` — keeping it as a method on `WhatsAppSession` lets it touch `sock`, `room`, `syncState`, `_normalize`, and the contact map without parameter-passing churn.
- **DLQ on persistence failure:** any insert path inside `_persistIncomingMessage` that can throw is wrapped to call `writeToDlq` instead of letting the Baileys handler crash. Don't add a code path that swallows the error silently — the DLQ is the only durability story for the down-window.
- **Single media pipeline:** all download work goes through `downloadAndPersistMedia` (`backend/src/whatsapp/media.js`). Three call sites use it: the eager hook in `_persistIncomingMessage`, the primary REST route in `company-routes.js`, and the legacy REST route in `server.js`. Don't reintroduce inline download logic in routes.
- **Design tokens:** `frontend/app/globals.css` + `frontend/tailwind.config.js`. **No hex in components** — use `text-text-*` / `bg-bg-*` classes. Source-of-truth `design-system/whatsapp-operations-portal/MASTER.md`.
- **`safeText` workaround** (`backend/db.js`): strips codepoints > U+00FF before insert. Required because Postgres on Windows often defaults to WIN1252 and chokes on emoji/Hindi/Chinese. Rebuild DB as UTF8 (`template0`) and `safeText` becomes a no-op. Don't remove until prod DB confirmed UTF8 — check with `SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname='wa';` returning `UTF8`.
- **Media safety:** `assertUnderMediaDir` (in `media.js`) guards against `..` escapes; `safeContentDispositionFilename` ASCII-encodes filenames with RFC 5987 `filename*` fallback. New media filenames namespaced `<sessionId>-<msgId>.<ext>` under `<yyyy-MM>/`. The `/media/*` static handler additionally requires auth + runs its own `..` traversal guard.
- **Send rate cap:** `rateLimit({ capacity: SEND_RATE_CAPACITY, refillPerSec: SEND_RATE_REFILL_PER_SEC, scope: "send" })` protects the paired number from auto-ban. Maintenance routes have a stricter per-user cap (1 burst, 1 token / 120s) for the same reason. `company-routes.js` adds three more per-user limiters: name-repair (1 token / 120s), global search (6 burst, 1/s, scope `wa-search`) and in-chat search (20 burst, 4/s, scope `wa-chat-search` — it fires per keystroke). `news/routes.js` adds `news-refresh` (3 burst, 1/min). Every limiter shares one middleware so the 429 body + `Retry-After` header are identical everywhere — the full inventory is `docs/PROJECT_AND_RATE_LIMITING.md`.
- **Inbox filter:** drop `@lid` and `@bot` JIDs at every ingest point (`chats.upsert`, `messaging-history.set`, `_normalize`, `_applySavedContacts`). LID → name mappings still land in `contacts` for in-group display.
- **Locks are advisory:** never block a send because the lock is held by another user. Record the override in `agent_activity` and proceed.
- **Notifications:** backend always emits `new_notification` (the in-app socket alert) regardless of prefs; the frontend `NotificationProvider` consults user prefs for the in-app sound/popup. Don't add server-side gating to the **socket emit** — it breaks the "all my devices chime consistently" UX. The **OS-push channels are different**: `fanOutWebPush` / `fanOutFcm` gate on the manual Online/Offline toggle via `canReceiveNotifications` (see Notification preferences). That gate is intentional and lives in `service.js` only — don't duplicate it into `push.js` / `fcm.js`, and don't extend it to the socket path.
- **Web Push gate lives once:** mute / quiet-hours / `!fromMe` are enforced upstream in `shouldNotify` — don't re-implement them in `push.js`. Push diverges from the socket alert in exactly two intentional places, both in `service.js`'s fan-out: **active-chat suppression** (`presence-bridge.isUserActivelyViewing`) and the **manual Online/Offline gate** (`canReceiveNotifications`). Both apply identically to Web Push and FCM; neither applies to the socket emit.
- **Claim vs lock:** the support-CRM `claim` is persistent ownership; the collab `lock` is transient (90s TTL, refreshed by typing/viewing). They live in different tables and serve different purposes — don't conflate. A user can hold a claim on a chat another agent is currently typing in.
- **Presence-bridge for service modules:** background modules that need `io` / `userSockets` import from `src/realtime/presence-bridge.js`, not `server.js`. Adding a `require("../../server")` from a service creates a circular import that crashes boot.
- **Tag colors are CHECK-constrained:** the set is `gray|red|orange|yellow|green|blue|purple|pink` (in `support-routes.js`). Extending it means updating the constant **and** the DB CHECK constraint, or the bulk-tag insert will throw.

## Observability log keys

These structured log keys (pino, via `this.log` in `WhatsAppSession` or top-level `logger`) are the contract for verification + ops dashboards. Don't rename without updating `scripts/verify-24x7.ps1`.

| Key | Level | Fires when | Fields |
|---|---|---|---|
| `boot_start` | INFO | first line of the boot IIFE | `env` |
| `boot_dir_ready` / `boot_dir_unwritable` | INFO/FATAL | AUTH/UPLOAD/MEDIA dir mkdir + W_OK probe | `dir`, `path` |
| `boot_auth_hr_ready` / `boot_*_schema_ready` | INFO | each Phase 2 schema init success | — |
| `boot_listening` | INFO | server.js Phase 3 bind | `port`, `host` |
| `boot_resume_scheduled` | INFO | Phase 4 calls `sessionManager.start(id)` from on-disk creds | `sessionId` |
| `boot_purged_unsupported_messages` | INFO | Phase 4 one-shot cleanup found rows | `sessionId`, `messagesDeleted` |
| `wa_qr_emitted` | INFO | Baileys yields a new QR | `sessionId` |
| `wa_connected` | INFO | `connection === "open"` | `phoneNumber`, `attempt`, `durationMs` |
| `wa_connection_close` | INFO | `connection === "close"` | `code`, `loggedOut`, `durationMs` |
| `wa_reconnect_scheduled` / `_firing` / `_failed` | INFO/ERROR | backoff timer lifecycle | `attempt`, `delayMs`, `err` |
| `wa_watchdog_stale_forcing_reconnect` | WARN | no events for `WA_WATCHDOG_STALE_MS` while connected | `idleMs` |
| `wa_watchdog_tick` | DEBUG | every `WA_WATCHDOG_INTERVAL_MS` heartbeat | `idleMs`, `connected`, `staleThreshold` |
| `wa_messages_upsert` | INFO | Baileys `messages.upsert` batch handled | `count`, `type`, `touchedChats` |
| `wa_history_set` | INFO | Baileys `messaging-history.set` chunk handled | `count`, `inserted`, `isLatest`, `progressTotal` |
| `wa_message_persisted` | DEBUG | one row inserted via `_persistIncomingMessage` | `id`, `chatId`, `type`, `fromMe`, `source` |
| `wa_message_skipped` | DEBUG | `_normalize` returned null (lid/bot/protocol/broadcast) | `id`, `reason`, `source` |
| `wa_message_duplicate` | DEBUG | `insertMessage` hit `ON CONFLICT DO NOTHING` | `id`, `chatId`, `source` |
| `wa_reaction_outbound_emitted` / `wa_reaction_inbound_emitted` | DEBUG | `applyReaction` updated a row and emitted `message-update` (local-apply vs WA echo) | `chatId`, `msgId`, `emoji` |
| `wa_reaction_target_not_found` | WARN | reaction arrived for a message id not in `messages` (even after the chat-id-agnostic fallback SELECT) | `msgId` |
| `media_downloaded` | DEBUG | `downloadAndPersistMedia` wrote file | `sessionId`, `chatId`, `msgId`, `bytes`, `relUrl` |
| `media_download_failed` | WARN/ERROR | download failed (`expired:true` for 410 TTL) | `err`, `sessionId`, `chatId`, `msgId`, `expired` |
| `eager_media_failed` | ERROR | eager hook in `_persistIncomingMessage` rejected | `err`, `msgId`, `chatId` |
| `dlq_write_failed_critical` | ERROR | `writeToDlq` itself failed (disk full / EACCES) | `err`, `sessionId` |
| `dlq_drain_cycle` / `dlq_drain_failed` | INFO/ERROR | scheduled `replayDlq` tick | `pending`, `replayed`, `err` |
| `socket_emit_success` | DEBUG | live emit after persist completed | `source`, `emit_latency_ms` |
| `outbox_enqueued` | INFO | a send was queued (session mid-reconnect or inline send threw) | `sessionId`, `chatId`, `id`, `kind` |
| `outbox_drain_cycle` / `outbox_send_retry` | INFO/WARN | scheduled `drainOutbox` tick / a connected retry failed and re-queued | `sent`, `retried`, `dead`, `remaining` / `id`, `attempt` |
| `outbox_write_failed_critical` | ERROR | `enqueueOutbox` itself failed to append (disk full / EACCES) | `err`, `sessionId`, `id` |
| `voice_duration_failed` / `voice_waveform_failed` | WARN | PTT transcode produced bytes but duration/waveform derivation failed (non-fatal) | `err` |
| `voice_transcode_failed` | ERROR | company voice-send route transcode threw (send aborted) | `err` |
| `media_sweep_window_open` / `media_sweep_done` | INFO | weekend sweep entered its window / finished a pass | `trigger`, `scanned`, `deleted`, `bytesFreed`, `failed` |
| `media_sweep_would_delete` | INFO | dry-run candidate (nothing unlinked) | `relUrl`, `bytes` |
| `media_sweep_skip_no_dir` / `_skip_unreadable` / `_skip_outside_root` / `_unlink_failed` / `_db_reset_failed` / `media_sweep_failed` | WARN/ERROR | one candidate skipped, or the whole pass aborted (never rethrown) | `trigger`, `relUrl`, `err` |
| `LONG_DISCONNECT` | WARN | session down past `WA_LONG_DISCONNECT_MS` — fires the `wa_alert` admin banner | — |

Set `LOG_LEVEL=debug` in `backend/.env` to enable DEBUG rows. Default `info` keeps log volume bounded in prod.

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

## Governance

`.specify/memory/constitution.md` (v1.1.0) was the binding governance doc — **the entire `.specify/` tree is absent from this repo** and not recoverable from the single-commit history. Its rules (auth/RBAC/audit/secrets/design-token governance) still apply; re-supply the file if you need to amend them.

Feature specs present in `specs/`:
- `001-portal-auth-rbac` — auth + RBAC (OpenAPI contracts only)
- `003-employee-mgmt` — HR directory (OpenAPI contracts only)
- `004-multi-session-portal` — multi-session model (predecessor to current shared-inbox surface)

`005-shared-company-inbox/DESIGN.md` is referenced elsewhere but is **not present** in this repo and not in git history — re-supply it if needed.

## Manual history sync

Two paths, same engine:

- `POST /api/wa/company/sync` (admin/operator) — legacy admin-gated. Walks top N chats by recency and calls `sock.fetchMessageHistory(perChat, oldest.key, oldest.ts)` for each. Results land via `messaging-history.set` → `_persistIncomingMessage`; duplicates dropped by `(session_id, chat_id, id)` PK. Idempotent against concurrent runs (409). Auto-fires once 12s after pair completes. Every run recorded in `wa_sync_logs` (`trigger`, `started_at`, `chats_added`, `messages_added`, `contacts_added`, `status`).
- `POST /api/whatsapp/{resync,recover}` (any authed user) — the UI toolbar surface; same engine, stricter per-user rate cap. `recover` is a wider sweep (~7 days back, more chats). Emits `history_updated` on success.

UI: refresh icon in WhatsApp panel header.

## Env vars worth knowing

Beyond the obvious (`DATABASE_URL`, `AUTH_PEPPER`, `FRONTEND_ORIGIN`, `BOOTSTRAP_ADMIN_*`):

- `AUTH_DIR`, `MEDIA_DIR`, `UPLOAD_DIR`, `DLQ_DIR` — persistent volume mounts; all validated writable at boot.
- `HOST` (`::`) — listener bind address. Keep dual-stack on Windows.
- `WA_WATCHDOG_INTERVAL_MS` (30_000), `WA_WATCHDOG_STALE_MS` (600_000) — half-open socket detection.
- `DLQ_REPLAY_INTERVAL_MS` (300_000) — background DLQ drain cadence; `DLQ_MAX_ATTEMPTS` (50) + `DLQ_MAX_AGE_MS` (30d) — replay budget before an entry archives to `inbound.dead.jsonl`.
- `OUTBOX_DRAIN_INTERVAL_MS` (30_000), `OUTBOX_MAX_ATTEMPTS` (8), `OUTBOX_MAX_AGE_MS` (86_400_000), `OUTBOX_BASE_BACKOFF_MS` (2_000), `OUTBOX_MAX_BACKOFF_MS` (60_000) — outbound send-queue drain + retry budget.
- `SEND_RATE_CAPACITY` (20), `SEND_RATE_REFILL_PER_SEC` (5) — anti-ban send cap.
- `JSON_BODY_LIMIT` (1mb), `UPLOAD_MAX_BYTES` (25 MiB), `TRUST_PROXY` (1).
- `BCRYPT_COST` (12), `AUDIT_RETENTION_DAYS` (180), `AUTH_RECOVERY_SECRET` (optional).
- `COOKIE_SAMESITE` (prod `None`, else `Strict`), `COOKIE_SECURE` (tracks prod) — session-cookie overrides; set `Lax`/`false` for plain-HTTP same-origin prod (see Gotchas).
- `LOG_LEVEL` (info in prod, debug elsewhere — pino, PII paths redacted regardless).
- `PG_POOL_MAX`, `PG_STATEMENT_TIMEOUT_MS`, `PG_IDLE_TX_TIMEOUT_MS`, `SESSION_CACHE_*`, `SYNC_IDLE_MS` — perf knobs.
- `UPLOADS_TTL_DAYS` (30) — age threshold for `npm run media:cleanup`. `DRY_RUN=1` flips the script to log-only.
- `SOCKET_CORS_ORIGIN` — overrides `FRONTEND_ORIGIN` for socket.io CORS; comma-separated list allowed.
- `BACKUP_DIR`, `BACKUP_RETENTION_DAYS` (14) — used by `scripts/backup.sh`.
- `SKIP_DB=1` — in-memory chat-only dev mode; auth still needs Postgres; prod boot refuses.
- `VAPID_PUBLIC`, `VAPID_PRIVATE`, `VAPID_SUBJECT` — Web Push keys. Generate once with `npx web-push generate-vapid-keys`. **Long-lived** — rotating invalidates every existing browser subscription (each agent re-enables push). Treat as `AUTH_PEPPER`-level secret. Prod boot refuses without all three; dev runs with push as a no-op.
- `FIREBASE_SERVICE_ACCOUNT_JSON` (inline JSON) / `FIREBASE_SERVICE_ACCOUNT` (file path) / `GOOGLE_APPLICATION_CREDENTIALS` — pick ONE; the FCM sender credential. Treat as `AUTH_PEPPER`-level. Missing/blank → FCM is a clean no-op (boot does NOT refuse, unlike VAPID). See `FCM_PUSH.md`.
- `MEDIA_SWEEP_TICK_MS` (900_000), `MEDIA_SWEEP_DAYS` (`0,6`), `MEDIA_SWEEP_HOUR` (18), `MEDIA_SWEEP_MIN_BYTES` (20 MiB), `MEDIA_SWEEP_MIN_AGE_DAYS` (14 — do NOT lower below WhatsApp's ~14d media TTL or swept files become unrecoverable), `MEDIA_SWEEP_EXTS`, `MEDIA_SWEEP_PACING_MS` (25), `MEDIA_SWEEP_DRY_RUN` — weekend large-media sweep.
- `WA_LONG_DISCONNECT_MS` (900_000) — threshold the admin banner / `wa_alert` socket emit fires at.

## Gotchas

- **Scratch artifacts at repo root are noise, not signal.** Loose dev logs (`backend-dev.log`, `backend-mentions-dev.log`, `dev-run.log`, `dev-server.log`, `devstack.log`, `frontend-dev.log`, `run.log`, `frontend-run.log`, plus the whole `logs/` tree) are **gitignored** (`*.log` / `logs/` in `.gitignore`), so they no longer surface in `git status` — but they're stale debugging output, not architecture. Don't treat any of them as authoritative or wire them into anything. (The old `New folder/` stray dir and the tracked scratch note `whatsapp-edited-message-fix.md` have been deleted.)
- **`backend/server.js` has an embedded NUL byte** inside a regex character class (`/[\x00-\x1f\x7f]/g` written as a literal NUL by a prior PowerShell write). Valid JavaScript — runs fine — but `grep`/`rg` / `git diff` treat the file as binary. Use the `Read`/`Edit` tools (they decode UTF-8 correctly); use `grep -a` if you really need shell grep. Worth fixing in a follow-up by rewriting the file as clean UTF-8 with explicit escapes.
- **`logs/edit-debug.jsonl` is an always-on Baileys event firehose.** `sessionManager.js` appends a `BAILEYS_EVENT` line for **every** non-suppressed Baileys event (plus a `boot-v2` line at module load) to `<cwd>/logs/edit-debug.jsonl`. Marked "DEBUG (temporary)" in code but live in prod — append-only and unbounded; prune/rotate it or disk grows with all inbound traffic.
- **`start.bat`/`stop.bat` launch the PROD profile, not dev.** The launcher pair now targets the correct PM2 names (`whatsapp-backend` / `portal-frontend`; teardown moved from the old `start.bat stop` subcommand to `stop.bat`), but the cold-start path still runs `pm2 start ecosystem.config.cjs --env development` — which selects nothing (no `env_development` block exists; both apps hard-code `NODE_ENV=production`) — so a PM2 launch always yields prod cookies (the redirect-loop gotcha below) and runs the frontend as `next start`, which needs a prior `next build`. Also note `stop.bat` force-kills (`taskkill /F`) whatever is listening on :3000/:4000 as its orphan-cleanup fallback. Prefer `npm run dev` for local work.
- **Cookie security is decoupled from `NODE_ENV`.** `src/auth/config.js` reads `COOKIE_SAMESITE` (default `None` in prod, `Strict` elsewhere) and `COOKIE_SECURE` (default tracks prod) as explicit overrides. By default, prod cookies become `SameSite=None; Secure` and require HTTPS — so on plain-HTTP localhost, browsers silently drop them, producing an infinite `/login?next=...` redirect loop. **Two fixes:** (a) for local dev, run `npm run dev` — `NODE_ENV` is left unset, so cookies default to `SameSite=Strict` / non-`Secure` and work over plain-HTTP localhost. (Note: `ecosystem.config.cjs` hard-codes `NODE_ENV=production` for both apps and has **no** `env_development` block, so launching it via PM2 always yields prod cookies — don't rely on a `--env development` flag; it has nothing to select.) (b) for a plain-HTTP same-origin prod host (e.g. the live VPS), set `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false` in `backend/.env` while keeping `NODE_ENV=production`. Reserve the all-defaults config for prod hosts behind TLS.
- **No migration tool.** All schema changes go through `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema` function. Don't introduce a runtime migration without re-architecting boot.
- **`/media/*` requires auth.** It is NOT a public static mount — frontend `<img src="/media/...">` works only because `next.config.js` forwards cookies on the `/media/:path*` rewrite. Hot-linking from outside the portal will 401.
- **Constitution + render.yaml + DEPLOY.md + .vercelignore + `baileys Readme doc.md`** are absent from this repo and not in the single-commit git history — they cannot be fetched, only re-supplied. Current deploy notes live in `docs/deploy.md` + `docs/backup-restore.md`.
- **Capacitor `android/local.properties` MUST use forward slashes** for `sdk.dir`. The Java `.properties` parser treats `\` as an escape char, so a Windows path with single backslashes mangles to a nonexistent dir and Gradle fails (`IOException: The filename, directory name, or volume label syntax is incorrect`) during `compileDebugJavaWithJavac`. The file is git-ignored and regenerated per machine — fix it the same way on any new build host. See `ANDROID_CAPACITOR.md`.
- **`google-services.json` is git-ignored and per-Firebase-project.** It lives at `frontend/android/app/google-services.json`; `android/app/build.gradle` conditionally applies the google-services plugin only when the file is present, so the APK builds without it. Adding it is a native-config change → needs `cap:sync` + an APK rebuild (the one rebuild FCM activation requires).

## Key paths

- `backend/server.js` — HTTP + Socket.IO + media static + boot phases + graceful shutdown + DLQ scheduling
- `backend/src/index.js` — Phase 1 mount
- `backend/src/whatsapp/sessionManager.js` — Baileys lifecycle, watchdog, `_persistIncomingMessage` (normalize + DLQ) and `_persistInBackground` (eager-media download + the dedup-gated `new_notification` emit via `maybeEmitNotification`)
- `backend/src/notifications/service.js` — `shouldNotify` rule + `buildNotificationPayload` + `maybeEmitNotification` (the only thing that fires `new_notification`)
- `backend/src/whatsapp/media.js` — shared download / dedupe / concurrency / year-month layout helper
- `backend/src/whatsapp/avatars.js` — profile-pic fetch / cache / 24h refresh / backfill
- `backend/src/whatsapp/dlq.js` — append-only JSONL DLQ + `replayDlq` (inbound-persistence failures)
- `backend/src/whatsapp/outbox.js` — append-only JSONL outbound send queue + `enqueueOutbox` / `drainOutbox` (replay-on-reconnect, retry budget, dead-letter)
- `backend/src/whatsapp/voice.js` — `transcodeToWhatsAppVoice` WebM/Opus → Ogg/Opus PTT remux (bundled `ffmpeg-static`) + waveform/duration
- `backend/src/whatsapp/company-routes.js` — shared inbox REST (incl. `/connection-events`)
- `backend/src/whatsapp/collab-routes.js` + `collab.js` — locks, notes, agent activity
- `backend/src/whatsapp/maintenance-routes.js` — `/api/whatsapp/{resync,recover}` for non-admin self-service
- `backend/src/whatsapp/events.js` — `wa_connection_events` schema + recorder (`recordConnectionEvent`, `closeOpenEvent`)
- `backend/src/whatsapp/health-detector.js` — pure-read drift detector (`detectSessionHealth`, `detectAllSessionHealth`) used by admin health endpoints
- `backend/src/whatsapp/support-routes.js` — Phase 2A support-CRM (claim/status/tags/bulk/mute)
- `backend/src/whatsapp/canned-routes.js` — Phase 2B canned replies (per-user + org-shared)
- `backend/src/whatsapp/profile-routes.js` — Phase 2B `customer_profiles` per-`(session,jid)` CRM record
- `backend/src/whatsapp/export-routes.js` — Phase 3H streaming CSV transcript export
- `backend/src/whatsapp/agent-sla.js` — Phase 2C nightly SLA aggregator (`computeAgentSlaDaily`, `getAgentSla`) → `agent_sla_daily`
- `backend/src/whatsapp/name-repair.js` — historical sender-name backfill: harvests recent `push_name` per `messages.sender` JID and upserts into `contacts` so the read-time COALESCE in `getMessages` resolves group bubbles saved before the live group-participant persist landed. Idempotent (keyset paginated, candidate predicate self-excludes repaired rows); never overwrites `name` / `custom_name`. Module-level `_running` set guards re-entry. `isNameRepairRunning(sessionId)` exposed for status surfaces.
- `backend/src/whatsapp/group-lid-backfill.js` — one-shot historical fix for group `messages.sender` rows still stored as `<digits>@lid` (because `key.participantPn` was absent at ingest and the `lidToPn` cache was cold). Reads `group_metadata.participants[]` JSONB, flips `sender` LID→PN in a single CTE UPDATE, then upserts both PN-keyed and LID-keyed `contacts` rows so any rows that couldn't be flipped still resolve a name. `COALESCE(contacts.X, EXCLUDED.X)` keeps admin/saved/push names safe. `DRY_RUN_GROUP_LID_BACKFILL=1` gates writes; success marks `app_migrations` so the job runs once per session.
- `backend/src/routes/agent-performance.js` — `/api/admin/agent-performance` + on-demand `/recompute`
- `backend/src/realtime/presence-bridge.js` — `bindRealtime` + `getOnlineUserIds` / `isUserOnline` / `getActiveChatsForUser` / `isUserActivelyViewing` (the seam between `server.js` and background services)
- `backend/src/whatsapp/db.js` — `whatsapp_sessions`, `wa_sync_logs`, `contacts`
- `backend/src/issues/{db,routes}.js` — self-contained internal Issues board (`issues` + `issue_comments`, `/api/issues`); no WhatsApp/notification/presence imports, no delete endpoint
- `backend/src/routes/system.js` — `/api/system/{health,realtime,stats}` admin observability
- `backend/src/notifications/{db,routes}.js` — per-user notification preferences
- `backend/src/notifications/push.js` + `push-routes.js` — Web Push (VAPID, `push_subscriptions`, `sendPushToUser`, 410/404 cleanup) + the additive `/api/push/fcm/*` routes
- `backend/src/notifications/fcm.js` — FCM sender (`initFcmSchema`/`validateFcmBootEnv`/`fanOutFcm`, `device_push_tokens`, `firebase-admin`, dead-token purge); see `FCM_PUSH.md`
- `backend/src/whatsapp/media-sweeper.js` + `backend/scripts/media-sweep.js` — weekend size-based `MEDIA_DIR` sweep (`sweepLargeMedia` / `mediaSweepTick` / `inSweepWindow`) + its manual `--dry`-capable runner
- `backend/scripts/media-cleanup.js` — standalone uploads sweep; realpath-gates writes under `uploads/`, allow-lists extensions, nulls matching `messages.media_url` rows. Safe to cron next to live backend; no Baileys/Socket.IO/Express deps.
- `backend/scripts/reset-admin-password.mjs` — pepper-rotation recovery: rehashes `auth_users` rows with the current `AUTH_PEPPER` from `BOOTSTRAP_ADMIN_PASSWORD` (arg = one username, no arg = bootstrap admin); refuses to run under `NODE_ENV=production`.
- `backend/db.js` — `chats`, `messages`, helpers (`getAllChats`, `getMessages`, `getMessageRaw`, `markMediaDownloaded`, `safeText`, `purgeUnsupportedMessages`)
- `backend/src/auth/config.js` — env validation, cookie name, prod gates
- `frontend/lib/realtime.tsx` + `frontend/lib/company-session.tsx` + `frontend/lib/notification-context.tsx` — socket, session, notification contexts
- `frontend/lib/push.ts` + `frontend/public/sw.js` + `frontend/public/manifest.webmanifest` — Web Push client + service worker + PWA manifest
- `frontend/lib/native/{capacitor,back-button,push-native}.ts(x)` — Capacitor-only client glue (`isNativeApp()` guard, hardware-back interceptor, FCM lifecycle); all no-ops in a plain browser
- `frontend/capacitor.config.ts` + `frontend/android/` + `frontend/capacitor-fallback/` — native Android wrapper (`server.url` → live prod) + offline fallback page; runbook in `ANDROID_CAPACITOR.md`
- `frontend/lib/hooks/{useChatLock,useTypingIndicator,useViewingByChat,useWaTyping}.ts` — collab-lock heartbeat + teammate-typing fan-in + per-chat viewing state + contact-side `wa:typing` decay hook
- `frontend/lib/api.ts` — REST client; `postFormWithProgress` is the XHR-backed upload path (real progress + cancel), error-shape-compatible with `handle()`
- `frontend/app/whatsapp/page.tsx` — `/whatsapp` route host for the inline `WhatsAppWidget`
- `frontend/app/sync/page.tsx` — `/sync` ("Sync & Recovery"): a permanent home for the two `/api/whatsapp/{resync,recover}` actions that used to be Topbar pills visible only on `/whatsapp`. Deliberately **not** `adminOnly` (in the page or the sidebar entry), matching the role-gate-free backend routes. Reuses the same calls/payloads/error mapping as the Topbar did — no new API surface.
- `frontend/next.config.js` — backend proxy rewrites + security headers
- `ecosystem.config.cjs` — PM2 prod runner
- `scripts/backup.sh` — full snapshot (DB + AUTH_DIR + MEDIA_DIR + DLQ_DIR). Parses `backend/.env` **literally** (`KEY=VALUE` line-read, never `source`) — a Neon `DATABASE_URL` carries `&`/`?` that the shell would treat as operators and blank the var, silently dropping the DB dump to the empty PGHOST branch. Don't switch it back to `source`.
- `scripts/verify-push.ps1` — Web Push smoke harness (subscribe → send → receive)
- `ARCHITECTURE.md` — full system-architecture writeup (backend boot, WA engine, persistence, data schema, realtime, frontend, deploy); deepest single doc, companion to this file
- `docs/deploy.md`, `docs/backup-restore.md` — deployment + recovery runbooks
- `ANDROID_CAPACITOR.md` — native Android (Capacitor) build/sign/release runbook; `FCM_PUSH.md` — Firebase Cloud Messaging setup + integration seam (companion to the notification pipeline)
- `docs/runbook.md` — one-page operator playbook (first-time setup, daily ops, incident triage, VAPID key handling)
- `docs/PROJECT_OVERVIEW.md` — product/architecture writeup (companion to `project.md` + `README.md`); `docs/notification-testing.md` — manual notification acceptance pass
- `IMPLEMENTATION_PLAN.md` — north star for current 002 branch work
