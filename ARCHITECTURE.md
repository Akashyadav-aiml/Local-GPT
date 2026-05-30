# 4XBO Portal — System Architecture

> **Audience:** engineers, ops, and architects working on the 4XBO Portal.
> **Scope:** the full system — backend, frontend, data, realtime, WhatsApp engine, deployment, and operations.
> **Companion docs:** `CLAUDE.md` (working contract + load-bearing conventions), `README.md` (quick-start), `project.md` (product spec), `IMPLEMENTATION_PLAN.md` (the 24×7 persistence north star), `docs/deploy.md`, `docs/runbook.md`, `docs/backup-restore.md`.

---

## 1. What this system is

**4XBO Portal** is an internal operations portal built around a **single shared company WhatsApp inbox**. Multiple employees ("agents") read and reply to one company WhatsApp number from one web app, with multi-agent collaboration (chat claiming, advisory typing locks, internal notes), a support-CRM layer (status, tags, mute, SLA), an employee/HR directory, role-based access control, an audit trail, real-time presence, and PWA push notifications.

The defining architectural goal is **24×7 durability**: the WhatsApp connection and message persistence run entirely in the backend, **decoupled from any browser**. The phone can be linked once; messages keep flowing into PostgreSQL whether or not anyone has the web app open. The frontend is a *view* over that durable store, never the source of truth.

### Primary capabilities

| Capability | Surface |
|---|---|
| Shared WhatsApp inbox (read/send text + media, reactions, edits, groups) | `/whatsapp` |
| Multi-agent collaboration (claim, advisory lock, internal notes, typing/viewing presence) | inbox + collab API |
| Support CRM (status `open/in_progress/resolved/closed`, tags, mute, bulk actions, customer profiles) | inbox filter bar + support API |
| Canned replies (org-shared + per-user) | composer + `/settings/canned-replies` |
| Agent SLA / performance dashboard | `/admin/agent-performance` |
| Employee directory + departments (HR) | `/employees`, `/admin/departments` |
| RBAC (admin / operator / employee), audit log, login lockout | auth layer + `/admin/*` |
| Real-time presence + admin activity tracking | `/admin/presence`, `/admin/activity` |
| Notifications (in-app sound/popup + Web Push to mobile/desktop) | global provider + `/api/push` |
| System health + WhatsApp connection-status observability | `/admin/system-health`, `/admin/whatsapp-status` |
| Transcript export (CSV) | export API |
| CSV/audit export, connection-event audit | admin APIs |

### Roles

`auth_users.role` is CHECK-constrained to three values in code: **`admin | operator | viewer`**.

- **admin** — full control: pairs/disconnects WhatsApp, manages users/employees/departments/tags, reads audit + activity + SLA, sends messages.
- **operator** — sends messages, uses support-CRM and canned replies, manages own profiles/canned items, runs self-service history repair.
- **viewer** — read access to the inbox + directory; cannot send.

> Note: deployment docs occasionally reference `hr` / `manager` as conceptual roles, but the schema CHECK constraint enforces only `admin | operator | viewer`. The login form's `mode` (`admin` vs `employee`) is a UI affordance, not a stored role.
>
> RBAC is enforced server-side via middleware stacking (`requireRole(...)`); the frontend hides controls but never *is* the gate.

---

## 2. Technology stack

| Layer | Technology |
|---|---|
| **Frontend** | Next.js 14 (App Router), React 18, TypeScript, Tailwind CSS |
| **Backend** | Node 20 (`engines >=20 <25`), Express 4, Socket.IO 4 |
| **WhatsApp** | Baileys 7 — `@whiskeysockets/baileys@^7.0.0-rc13` (multi-file auth, web-socket protocol) |
| **Database** | PostgreSQL 14+ (UTF8 strongly recommended) |
| **Realtime** | Socket.IO with `connectionStateRecovery` (2 min), cookie-auth middleware, room fan-out |
| **Auth** | bcrypt (`bcryptjs`, cost 12) + server-side pepper, httpOnly session cookie, CSRF double-submit |
| **Push** | Web Push (VAPID) via `web-push`, service worker, PWA manifest |
| **Media** | `sharp` (image processing/avatars), Multer (uploads), on-disk media cache |
| **Logging** | `pino` (structured JSON, PII-redacted, no-op Baileys logger) |
| **Process mgr** | PM2 (single-instance fork, graceful SIGTERM) — `ecosystem.config.cjs` |

Frontend libraries already vendored (prefer before adding new): `sonner` (toasts), `lucide-react` (icons), `framer-motion`, `recharts`, `clsx`, `emoji-mart` + `@emoji-mart/data` + `@emoji-mart/react`.

---

## 3. High-level topology

```
                          ┌─────────────────────────────────────────────┐
                          │                  Browser                     │
                          │  Next.js 14 app (React 18, App Router)       │
                          │  ─ RealtimeProvider (Socket.IO client)       │
                          │  ─ CompanySessionProvider                    │
                          │  ─ NotificationProvider (+ service worker)   │
                          └───────────────┬──────────────┬──────────────┘
                                          │ HTTPS         │ WSS (socket.io)
                                          │ (cookies,     │
                                          │  first-party) │
                       same-origin proxy via next.config.js rewrites
                          /api/*  /media/*  /socket.io/*  → BACKEND_URL
                                          │              │
                          ┌───────────────▼──────────────▼──────────────┐
                          │            Node backend (Express)            │
                          │                                              │
                          │  HTTP routers (REST)      Socket.IO (io)     │
                          │   ├ /api/auth, /api/users                    │
                          │   ├ /api/employees, /api/departments         │
                          │   ├ /api/presence, /api/system               │
                          │   ├ /api/wa/company (+ collab/support/...)   │
                          │   ├ /api/push, /api/notification-settings    │
                          │   └ /api/whatsapp/{resync,recover}           │
                          │                                              │
                          │  Background services (boot Phase 4):         │
                          │   ├ WhatsApp sessionManager  ◄── Baileys ───┼──► WhatsApp
                          │   │   (watchdog, reconnect, persist pipeline)│     (phone link)
                          │   ├ DLQ replay loop                          │
                          │   ├ lock sweeper, presence prune             │
                          │   ├ SLA aggregator, activity prune           │
                          │   └ presence-bridge (io seam for services)   │
                          └───────┬───────────────┬──────────────┬───────┘
                                  │               │              │
                       ┌──────────▼───┐   ┌───────▼──────┐  ┌────▼──────────┐
                       │ PostgreSQL   │   │ Persistent   │  │  Web Push     │
                       │ (source of   │   │ volumes:     │  │  (VAPID) ─────┼──► Mobile/
                       │  truth)      │   │ AUTH_DIR     │  │               │   desktop
                       │              │   │ MEDIA_DIR    │  └───────────────┘   lock screens
                       │              │   │ UPLOAD_DIR   │
                       │              │   │ DLQ_DIR      │
                       └──────────────┘   └──────────────┘
```

**Key invariant:** the WhatsApp engine and persistence pipeline live in the backend and run independently of browser sessions. Socket.IO is a *realtime nudge*; PostgreSQL is the *source of truth*; the four persistent volumes hold the durable side-state (Baileys creds, media, uploads, dead-letter queue).

---

## 4. Repository layout

```
4xbo-chat/
├── package.json                 # root: concurrently runner + media:cleanup scripts
├── ecosystem.config.cjs         # PM2 prod runner (fork, autorestart, kill_timeout 30s)
├── start.bat                    # Windows dev launcher (env seed, PG ping, browser open)
│
├── backend/                     # Node + Express + Socket.IO + Baileys
│   ├── server.js                # HTTP + Socket.IO + media static + boot phases + shutdown + DLQ scheduling
│   ├── db.js                    # PG pool; chats/messages helpers; safeText; reactions/edits; purge
│   ├── package.json             # type:module; baileys 7, express, socket.io, pg, pino, sharp, web-push
│   ├── scripts/                 # media-cleanup.js (uploads sweep), media-clean-cache.mjs, reset-admin-password.mjs
│   └── src/
│       ├── index.js             # Phase 1 mount (auth + HR + presence routers)
│       ├── auth/                # config (env gates), sessions, lockout, audit, bootstrap admin
│       ├── routes/              # auth, users, system (health/realtime/stats), agent-performance
│       ├── hr/                  # employees, departments, activity, avatar upload
│       ├── presence/            # online/offline tracking + presence log
│       ├── middleware/          # requireAuth, requireCsrf, requireRole, rateLimit, securityHeaders, jsonErrorFallback
│       ├── realtime/            # presence-bridge.js (io/userSockets seam for services)
│       ├── notifications/       # service (shouldNotify/maybeEmitNotification), db, routes, push, push-routes
│       └── whatsapp/            # the WhatsApp engine + all wa/* routers (see §7)
│
├── frontend/                    # Next.js 14 App Router
│   ├── next.config.js           # /api,/media,/socket.io rewrites to BACKEND_URL; security headers
│   ├── tailwind.config.js       # design tokens (text-text-*, bg-bg-*)
│   ├── app/                     # routed pages (login, whatsapp, employees, me, admin/*, settings/*)
│   ├── components/              # AuthGate, WhatsAppWidget, ChatList/Panel, inbox/*, shell/*, ui/*
│   ├── lib/                     # api, auth, socket, realtime, company-session, notification-context, push + hooks/
│   └── public/                  # sw.js (push service worker), manifest.webmanifest, icons/
│
├── design-system/whatsapp-operations-portal/MASTER.md   # design-token source of truth
├── docs/                        # PROJECT_OVERVIEW, deploy, runbook, backup-restore, notification-testing
├── scripts/                     # verify-24x7.ps1, verify-push.ps1, dlq-recovery-test.mjs, backup.sh, fix-postgres.ps1, verify-production.sh
└── specs/                       # 001-portal-auth-rbac, 003-employee-mgmt, 004-multi-session-portal (OpenAPI contracts)
```

> **Note on missing files:** `.specify/` (constitution), `render.yaml`, `DEPLOY.md`, and `specs/005-shared-company-inbox/` are referenced historically but are **not present** in this repo and not recoverable from git history. The README still references some of these and lists Baileys 6.7 — `CLAUDE.md` and this document are the current source of truth.

---

## 5. Backend boot sequence (`backend/server.js`)

Boot is **single-shot and phase-gated**: each phase must succeed or the process calls `process.exit(1)`. This guarantees the server never binds the port in a half-initialized state.

### Phase 0 — environment validation
`validateBootEnv` (in `src/auth/config.js`) refuses to start when `NODE_ENV=production` and any of `AUTH_PEPPER`, `DATABASE_URL`, `FRONTEND_ORIGIN` is missing, or when `SKIP_DB=1`. `validatePushBootEnv()` exits 1 in prod if `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT` are missing.

### Persistent-directory readiness (before binding the port)
Four volume roots are resolved and **probed writable** (`boot_dir_ready` / fatal `boot_dir_unwritable`):

| Env var | Dev default | Holds |
|---|---|---|
| `AUTH_DIR` | `backend/auth/` | Baileys multi-file creds per session — **losing this forces a fresh QR scan** |
| `MEDIA_DIR` | `backend/media/` | cached inbound media + avatars; served by auth-gated `/media/*` |
| `UPLOAD_DIR` | `backend/uploads/` | Multer temp + employee avatar uploads |
| `DLQ_DIR` | `backend/dlq/` | append-only `inbound.jsonl` dead-letter queue |

### Phase 1 — auth + HR (`mountAuthAndHr(app)` in `src/index.js`)
`validateBootEnv` → `initAuthSchema` → `initHrSchema` → `initActivitySchema` → `initPresenceSchema` → `ensureAvatarDir` → `bootstrapAdmin` → mount `/api/auth`, `/api/users`, `/api/system`, `/api/employees`, `/api/departments`, `/api/presence`.

### Phase 2 — WhatsApp + collaboration + events + notifications + push schemas (order is load-bearing)
`initWhatsAppSessionSchema` → `initSchema` (chats/messages, FK → `whatsapp_sessions`; chats gain `claimed_by_user_id`, `claimed_at`, `status`, `resolved_at`, `resolved_by_user_id`, `muted_until`, `mute_reason`) → `initCollabSchema` (locks/notes/activity; adds `replied_by_user_id` to messages) → `initWaEventsSchema` (`wa_connection_events` audit) → `initNotificationSchema` (`notification_settings`) → `initPushSchema` (`push_subscriptions`).
Sub-phases **2A/2B/2C** create `tags` + `chat_tags`, `canned_replies`, `customer_profiles`, and `agent_sla_daily` lazily inside their router modules at first import.

### Phase 3 — bind port
`app.use(jsonErrorFallback)` is registered **last**, then `httpServer.listen(PORT, HOST)`. Default `HOST=::` (dual-stack v6+v4). On Windows `localhost` resolves to `::1` first, so a v4-only `0.0.0.0` listener costs ~200 ms TCP fallback per request — **don't change without reason** (`boot_listening`).

### Phase 4 — auto-resume WhatsApp sessions (NOT optional)
For each row in `whatsapp_sessions`: if `$AUTH_DIR/<id>/creds.json` exists → `sessionManager.start(s.id)` so Baileys reconnects on boot **independent of any frontend**. If creds are missing but `status=connected`, the row is reset to `pending`. Without Phase 4 the phone shows the device linked but the backend silently drops inbound messages.

Background intervals started here:

| Job | Cadence | Purpose |
|---|---|---|
| `purgeUnsupportedMessages` | one-shot per session | clean unsupported message rows |
| DLQ drain (`replayDlq`) | one-shot 15 s post-boot, then every `DLQ_REPLAY_INTERVAL_MS` (5 min) | recover persistence after DB-down window |
| presence-log prune | hourly | 90-day retention |
| `sweepExpiredLocks` | 30 s | release crashed-agent collab locks (emits `LOCK_RELEASED`) |
| `collabPruneActivity` | 6 h | 30-day retention |
| `computeAgentSlaDaily` | one-shot 60 s post-boot, then every 5 min + once at 02:00 local | idempotent SLA upsert into `agent_sla_daily` |
| watchdog | `WA_WATCHDOG_INTERVAL_MS` (30 s) | detect half-open sockets (see §6) |

### Graceful shutdown
`SIGTERM`/`SIGINT` → `gracefulShutdown`: `httpServer.close()` → `io.disconnectSockets(true)` → `io.close()` → `sessionManager.shutdown()` → `pool.end()`, with a 25 s hard-kill timer. PM2 wraps this with `kill_timeout: 30_000`.

---

## 6. The WhatsApp engine (`backend/src/whatsapp/sessionManager.js`)

One `sessionManager` is shared by every WA router. It is **multi-tenant by `session_id`** — every chat/message/media/lock/note row scopes by it — though the production UI uses a single global "company" session.

### 6.1 Baileys lifecycle & hardening

- **Auth store:** multi-file creds under `$AUTH_DIR/<sessionId>/`, wrapped in `makeCacheableSignalKeyStore` (cuts repeat disk reads).
- **Group metadata:** `NodeCache` (5 min TTL), refreshed on `groups.update` / `group-participants.update`.
- **Message retry / poll decrypt:** `getMessage` callback backed by `getMessageRaw(sessionId, jid, id)`.
- **Reconnect:** exponential backoff 2 s → 60 s with jitter (`wa_reconnect_scheduled/_firing/_failed`).
- **Identity change:** on `connection.open`, if `sock.user.id` ≠ stored phone → `purgeSessionData` before persisting the new number (handles phone swap).
- **Anti-ban / privacy:** `markOnlineOnConnect: false` (phone keeps receiving pushes), `sock.rejectCall` on every call offer, only `@s.whatsapp.net` + `@g.us` JIDs persisted (LID/bot dropped at ingest), `baileysLogger` is a no-op (its real logger leaks message bodies).
- **Send rate cap:** token-bucket `rateLimit({ capacity: SEND_RATE_CAPACITY (20), refillPerSec: SEND_RATE_REFILL_PER_SEC (5), scope:"send" })` protects the number from auto-ban.

### 6.2 Watchdog
Every `WA_WATCHDOG_INTERVAL_MS` (30 s) it checks the last Baileys event time. If no event for `WA_WATCHDOG_STALE_MS` (10 min) while still believing `status=connected`, it forces `sock.end("watchdog_stale")` to trigger reconnect. This catches **half-open sockets** where TCP stays alive but no traffic flows.

### 6.3 The single persistence pipeline — `_persistIncomingMessage`

**All inbound flows through one method.** Both `messages.upsert` (live) and `messaging-history.set` (sync/replay) handlers call it. This is a **load-bearing convention**: new ingest paths MUST funnel through here, and it stays a method on `WhatsAppSession` (not extracted to `src/services/`) so it can touch `sock`, `room`, `syncState`, `_normalize`, and the contact map without parameter churn.

```
Baileys event ─┬─ messages.upsert (source: "live")
               └─ messaging-history.set (source: "history")
                         │
                         ▼
              _normalize(rawMessage)         ── drops @lid / @bot / protocol / broadcast
                         │                       (wa_message_skipped)
                         ▼
              insertMessage(...)             ── INSERT ... ON CONFLICT DO NOTHING
                         │                       PK (session_id, chat_id, id)  → idempotent
              ┌──────────┴───────────┐
              │ inserted?            │ duplicate? (wa_message_duplicate)
              ▼                      ▼
   queueMicrotask:                (no-op)
   downloadAndPersistMedia        ── eager media (inbound, !fromMe, media types)
              │
              ▼
   _persistInBackground(row)       ── only when newly inserted
              │
              ▼
   maybeEmitNotification(...)      ── shouldNotify gate → new_notification + Web Push
              │
              ▼
   Socket.IO emit (message / chat:update)   ── realtime nudge (socket_emit_success)

   On ANY persistence error  ──►  writeToDlq({sessionId, rawMessage, error})
                                  (never throws back; dlq_write_failed_critical if DLQ itself fails)
```

**Why this shape:**
- **Idempotency** via the composite PK means history sync, reconnect replay, and DLQ replay can re-run safely — duplicates are silently dropped.
- **Notifications fire exactly once** because `maybeEmitNotification` is called from `_persistInBackground` gated on the row being *newly inserted* with `source:"live"` — history/replay never chimes.
- **DLQ is the only durability story** for the DB-down window. Any throwing insert path is wrapped to write to the DLQ rather than crash the Baileys handler.

### 6.4 Eager media download (`media.js`)
For inbound messages with `type ∈ {image, video, audio, sticker, document}` and `!fromMe`, `downloadAndPersistMedia` is scheduled via `queueMicrotask`. This closes Baileys' ~14-day media-URL TTL: an employee can be offline for weeks and still view gap media because the file is already on disk. Bounded by per-session concurrency (3) + in-flight de-dup Map.

- **On-disk layout:** new writes partition by year-month — `$MEDIA_DIR/<yyyy-MM>/<sessionId>-<msgId>.<ext>`. Legacy flat files still resolve via `findExistingMediaFile`. `messages.media_url` stores the relative URL.
- **One pipeline, three call sites:** the eager hook, the primary REST route (`company-routes.js`), and the legacy REST route (`server.js`) all call `downloadAndPersistMedia`. Don't reintroduce inline download logic.
- **Serving:** `/media/*` is **auth-gated** static (requireAuth + `..` traversal guard + 30-day immutable cache). It works in `<img src>` only because `next.config.js` forwards cookies on the `/media/:path*` rewrite — hot-linking from outside 401s.

### 6.5 Avatars (`avatars.js`)
Schedules `sock.profilePictureUrl(jid, "image")` on `chats.upsert` / `contacts.upsert` / `groups.upsert` / live inbound, with a 24 h refresh window (failures still stamp `avatar_updated_at` so privacy-restricted profiles aren't reprobed), per-session 3-parallel gate, in-flight dedup. Files land under `$MEDIA_DIR/avatars/{groups,contacts}/<safeJid>.jpg`; relative URL persists to `chats.avatar_url` / `contacts.avatar_url`. Bulk re-fetch via `backfillSessionAvatars`.

### 6.6 Reactions, edits, mention resolution (`sessionManager.js` + `db.js`)
- **Reactions** (`applyReaction`): one row per `(message, sender)` — re-reacting overwrites, empty emoji retracts. Two LID/PN gotchas: the stored `chat_id` may differ from the route param (chat-id-agnostic fallback SELECT returns the real chat id via a non-enumerable `_chatId` tag); and `safeText` is **never** run on emoji (reaction codepoints live above U+00FF and would collapse to `""` = false retract). Self-react echoes resolve sender to `sock.user.id`.
- **Edits** (`extractProtocolEdit` + `applyMessageEdit`): edit envelopes unwrapped through `MESSAGE_WRAPPERS` (deviceSent/ephemeral/viewOnce/secretEncrypted) before probing `protocolMessage`; ordering uses `protocolMessage.timestampMs`. `applyMessageEdit` is idempotent (WHERE-clause guard) and returns `{applied, stale, missing, text, preview, chat_id}`.
- **Group mention names:** read-path (`getMessages`/`getAllChats`/`getChatById`) and emit-path (`resolveMentionsForText`) chain identical lookups — `contacts@lid` → `group_metadata.participants` PN → `contacts@s.whatsapp.net`, then participant `name`/`verifiedName`/`notify`. Keep both chains identical or optimistic bubbles mismatch the REST refetch.

### 6.7 Dead-letter queue (`dlq.js`)
Single-writer JSONL at `$DLQ_DIR/inbound.jsonl`. `_persistIncomingMessage` catches any persistence error and calls `writeToDlq`, which **never throws back**. `replayDlq(sessionManager)` runs once 15 s post-Phase-4 and every `DLQ_REPLAY_INTERVAL_MS` (5 min) to cover DB-recovers-after-boot. Exercised by `scripts/dlq-recovery-test.mjs`.

### 6.8 Health detector (`health-detector.js`)
Pure-read drift detector (`detectSessionHealth` / `detectAllSessionHealth`) returning `ok | credsless_connected | logged_out_pending_repair | stale_event_loop`. Surfaces three misalignments faster than the watchdog: creds gone but DB says connected; account unlinked during outage; half-open socket about to fire. **Never mutates** — safe to poll.

### 6.9 Historical repair jobs
- `name-repair.js` — harvests recent `push_name` per `messages.sender` JID into `contacts` so read-time COALESCE resolves group bubbles saved before group-participant persist landed. Idempotent, keyset-paginated, never overwrites saved/custom names.
- `group-lid-backfill.js` — one-shot fix flipping group `messages.sender` rows stored as `<digits>@lid` to PN using `group_metadata.participants[]`; upserts both PN- and LID-keyed contacts. `DRY_RUN_GROUP_LID_BACKFILL=1` gates writes; marks `app_migrations` so it runs once per session.

---

## 7. WhatsApp HTTP surface — many routers, one engine

| Router (base path) | File | Role | Notes |
|---|---|---|---|
| `/api/wa/company` | `company-routes.js` | **primary surface** | single global pairing; everyone reads, admin pairs/disconnects, admin+operator send. Also `/connection-events`, `/health`. |
| `/api/wa/company/collab` | `collab-routes.js` + `collab.js` | multi-agent locks, internal notes, agent activity | lock is **advisory** (TTL 90 s `LOCK_TTL_MS`, heartbeat 30 s `LOCK_HEARTBEAT_MS`); sends always go through, override audited. |
| `/api/wa/company/support` | `support-routes.js` | support-CRM | claim/unclaim, status (`open|in_progress|resolved|closed`, CHECK-constrained), tags (8-color palette CRUD + apply/remove), mute, bulk (one transaction). Emits `chat:update`. |
| `/api/wa/company/canned` | `canned-routes.js` | canned replies | `user_id IS NULL` = org-shared; `user_id=self` = private; PATCH/DELETE for owner or admin. |
| `/api/wa/company/profiles` | `profile-routes.js` | per-(session,jid) `customer_profiles` | survives WhatsApp address-book resets. PUT upsert (admin+operator), DELETE (admin). |
| `/api/wa/company/export` | `export-routes.js` | CSV transcript export | streams in 1k-row pages, no on-disk staging; CSRF-protected. |
| `/api/admin/agent-performance` | `routes/agent-performance.js` → `agent-sla.js` | admin SLA dashboard | `GET ?from=&to=` (≤365 d) reads `agent_sla_daily`; `POST /recompute?date=ms`. |
| `/api/wa/sessions` | `routes.js` | legacy per-user sessions | back-compat; shared-inbox UI doesn't use it. |
| `/api/whatsapp/{resync,recover}` | `maintenance-routes.js` | self-service repair | **auth-only, no role gate** so any employee repairs their own view; per-user rate-limited (1 token / 120 s); emits `history_updated`. |
| `/api/system/wa-health`, `/api/wa/company/health` | `health-detector.js` | drift detector | pure read. |

**Claim vs lock (don't conflate):** *claim* = persistent ownership (own table); *lock* = transient 90 s typing-lock refreshed by typing/viewing. A user can hold a claim on a chat another agent is currently typing in.

### Manual history sync — two paths, same engine
1. `POST /api/wa/company/sync` (admin/operator) — walks top-N chats by recency, `sock.fetchMessageHistory(...)` each → results land via `messaging-history.set` → `_persistIncomingMessage`. Idempotent (409 on concurrent). Auto-fires 12 s after pairing. Logged to `wa_sync_logs`.
2. `POST /api/whatsapp/{resync,recover}` — UI toolbar; same engine, stricter per-user cap; `recover` sweeps ~7 days/more chats.

---

## 8. Data layer (PostgreSQL)

PostgreSQL is the **source of truth**. There is **no migration tool** — every schema is created on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE … ADD COLUMN IF NOT EXISTS` inside the matching `init*Schema` function. Schema changes go through those functions; do not introduce a runtime migration without re-architecting boot.

### Tables (by domain)

**Auth & audit**
- `auth_users` — accounts (username, bcrypt+pepper hash, role, status).
- `auth_sessions` — server-side sessions (httpOnly cookie `portal_session`). TTLs default to ~10 years; cookie `Max-Age` ~400 days. No idle expiry by default.
- `auth_login_attempts` — login-lockout tracking.
- `audit_log` — mutating-action audit trail (`AUDIT_RETENTION_DAYS` default 180).

**HR / presence / activity**
- `hr_employees`, `hr_departments` — directory.
- `hr_activity_log` — admin activity events (also socket-emitted to `role:admin`).
- `user_presence`, `user_presence_log` — online/offline tracking (90-day log retention).

**WhatsApp core**
- `whatsapp_sessions` — one row per session (status, phone, timestamps). FK target for everything below.
- `chats` — PK `(session_id, chat_id)`. Support-CRM columns: `claimed_by_user_id`, `claimed_at`, `status`, `resolved_at`, `resolved_by_user_id`, `muted_until`, `mute_reason`; plus `avatar_url`, `custom_name`.
- `messages` — **PK `(session_id, chat_id, id)`** (the idempotency guarantee). Columns include `from_me`, `sender`, `type`, `text`, `media_url`, `timestamp`, `reactions`, edit fields, `replied_by_user_id`.
- `contacts` — PK `(session_id, jid)`. JID → name resolution (`name`, `custom_name`, `push_name`, `verified_name`, `notify`, `phone`, `avatar_url`, `tags`, `pinned`, `important`, `muted_until`); holds `@lid` mappings for in-group display.
- `group_metadata` — PK `(session_id, group_id)`. `participants` JSONB (each with `jid`, `pn`, `name`, `isAdmin`) — the source for LID→PN resolution and mention names.
- `wa_sync_logs` — every history-sync run (`trigger`, `started_at`, `chats_added`, `messages_added`, `contacts_added`, `status`).
- `wa_connection_events` — connection audit trail (powers `/admin/whatsapp-status`).

**Collaboration & support-CRM**
- `conversation_locks` — PK `(session_id, chat_id)`. Advisory typing-lock; `user_id`, `acquired_at`, `expires_at`, `refreshed_at` (TTL 90 s).
- `agent_activity` — append-only audit (`kind ∈ typing|viewing|send|lock_acquired|lock_released|note_added`, `payload` JSONB).
- `internal_notes` — per-`(session,chat)` agent annotations.
- `chat_user_prefs` — PK `(session_id, chat_id, user_id)`; per-user mute/pin/archive.
- `tags` + `chat_tags` (m2m; color CHECK-constrained to `gray|red|orange|yellow|green|blue|purple|pink`).
- `canned_replies` (org-shared `user_id IS NULL` + per-user).
- `customer_profiles` — PK `(session_id, jid)`; `display_name`, `company`, `email`, `custom_fields` JSONB.
- `agent_sla_daily` — PK `(user_id, date)`; `first_response_avg_ms`, `resolution_avg_ms`, `chats_claimed`, `chats_resolved`, `messages_sent`.
- `app_migrations` — PK `name`; marks one-shot backfills/repair jobs as done.

**Notifications & push**
- `notification_settings` — per-user prefs (sound, desktop, volume, mute-until, quiet-hours).
- `push_subscriptions` — per-endpoint Web Push rows (with `user_agent`).

### `safeText` workaround (`backend/db.js`)
Strips codepoints > U+00FF before insert. Required because Postgres on Windows often defaults to **WIN1252** and chokes on emoji / Hindi / Chinese (the whole batch fails). Rebuild the DB as UTF8 (`template0`) and `safeText` becomes a no-op. **Never** apply it to reaction emoji. Verify with `SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname='wa';` returning `UTF8`.

### Performance knobs
`PG_POOL_MAX`, `PG_STATEMENT_TIMEOUT_MS`, `PG_IDLE_TX_TIMEOUT_MS`, `SESSION_CACHE_*`, `SYNC_IDLE_MS`.

---

## 9. Realtime (Socket.IO)

Socket.IO with `connectionStateRecovery` (2 min buffer). Auth is read from the session cookie in an `io` middleware in `server.js`. The client never picks the session id for the shared inbox — the server derives `wa:<id>` from the company session row.

### Rooms

| Room | Joined by | Receives |
|---|---|---|
| `user:<userId>` | every client | personal events (presence echoes), `new_notification` |
| `role:admin` | admins | QR codes, admin broadcasts, `activity:update`, `wa_alert` |
| `wa:<sessionId>` | every authed client (auto-joined to company session) | `status`, `ready`, `qr`, `reset`, `chats`, `chat:update`, `message`, `new_message`, `message-update`, `sync:start/progress/complete`, `group_updated`, `group_members_updated`, `history_updated`, `AGENT_ACTIVE`, `AGENT_TYPING`, `LOCK_ACQUIRED`, `LOCK_RELEASED` |

Support-CRM mutations (claim/status/tag/mute) re-use `chat:update` with the freshly-joined row — surfaced as in-place patches via `applyDelta`, no separate event.

### Client → server inbound events
- `presence:active_chat` → sets `socket.data.activeChatId` (drives push suppression).
- `agent:typing` → refreshes collab-lock TTL each keystroke + emits `AGENT_TYPING`.
- `agent:viewing` → refreshes lock TTL + emits `AGENT_ACTIVE`.

### Presence bridge (`src/realtime/presence-bridge.js`)
The **agreed seam** between `server.js` (owns `io` + `userSockets`) and background services. `bindRealtime({io, userSockets})` is called once after socket setup; consumers use `getOnlineUserIds()`, `isUserOnline(userId)`, `getActiveChatsForUser(userId)`, `isUserActivelyViewing(userId, chatId)`. **Never `require("../../server")` from a service** — it creates a circular import that crashes boot.

> **Event-name note:** `IMPLEMENTATION_PLAN.md` uses `message:new` / `chatlist:bump`; the code emits `message` / `chats` / `chat:update`. Same semantics, current names kept to avoid a frontend rewrite — **don't rename**.

---

## 10. Auth & RBAC

bcrypt (`bcryptjs`, cost `BCRYPT_COST` default 12) + **server-side pepper** (`AUTH_PEPPER`), httpOnly session cookie (`portal_session`), CSRF **double-submit**. Every mutating route stacks:

```js
requireAuth(), requireSessionOwner()?, requireCsrf(), requireRole('admin'|'operator')?
```

- Middleware in `src/middleware/`; login lockout in `src/auth/lockout.js`; audit in `src/auth/audit.js`. Activity events get `recordActivity()` + a `role:admin` socket emit.
- Optional admin self-recovery via `AUTH_RECOVERY_SECRET` (≥32 chars); unset disables `/forgot-password`.
- **Sessions don't auto-expire on inactivity** (`src/auth/sessions.js`): default idle/absolute TTLs ~10 years, cookie `Max-Age` ~400 days (Chrome cap). Exits: explicit logout, admin revoke, password change. Tighten with `SESSION_IDLE_MS` / `SESSION_ABS_MS` / `SESSION_COOKIE_MAX_AGE_SECONDS`.
- **Cookie security is decoupled from `NODE_ENV`** via `COOKIE_SAMESITE` (prod default `None`, else `Strict`) and `COOKIE_SECURE` (tracks prod). On plain-HTTP localhost the prod defaults silently drop the cookie → infinite `/login?next=` loop. Fix: local dev → `pm2 start ecosystem.config.cjs --env development`; plain-HTTP same-origin prod → `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false`.

### Demo bypass (dev only)
`DISABLE_AUTH=1` (backend) + `NEXT_PUBLIC_DISABLE_AUTH=1` (frontend), both gated on `NODE_ENV !== "production"`.

---

## 11. Notifications & Web Push

A single trigger fans out to both in-app (socket) and lock-screen (push) so they can never drift.

### Backend gate — `shouldNotify` (`src/notifications/service.js`)
`maybeEmitNotification` is the **only** thing that fires `new_notification`. `shouldNotify` passes only for `source=live, type=notify, !fromMe`. It is called from `_persistInBackground` gated on the row being newly **inserted**, so the chime fires exactly once per genuinely-new message — history sync / reconnect replay / DLQ replay never alert.

**Convention:** the backend **always** emits `new_notification`; the **frontend** `NotificationProvider` is the only place that consults user prefs (sound on/off, volume, mute-until, quiet hours). Don't add server-side pref gating — it breaks the "all my devices chime consistently" UX.

### In-app (frontend)
`NotificationProvider` (`frontend/lib/notification-context.tsx` + `notification-sound.ts`) decides whether to play sound / show desktop popup based on prefs and active-chat/visibility. Flood protection collapses bursts to one `Name (N new messages)` card + one debounced ding. Observable signals: backend `[NOTIFICATION_SENT]`, frontend `[POPUP_SHOWN]` / `[SOUND_PLAYED]` / `[NOTIFICATION_SKIPPED]{reason}`.

### Web Push (`/api/push`, `src/notifications/push.js` + `push-routes.js`)
- `GET /public-key` (no auth) — VAPID public key.
- `POST /subscribe` (auth+csrf) — upsert `push_subscriptions` keyed by endpoint (captures `user_agent`).
- `DELETE /subscribe` (auth+csrf) — revoke one device.
- Fan-out `sendPushToUser(userId, payload)` — per-row `webpush.sendNotification`, **purges rows on 404/410** (expired endpoint), retries once on transient errors. No-op when `webPushEnabled()` is false (dev without VAPID keys).
- **Active-chat suppression:** `presence-bridge.isUserActivelyViewing(userId, chatId)` — if the user has that chat open, the push is skipped (socket emit still fires in-app sound + popup; lock-screen ping would be redundant). **This is the only divergence** between socket alert and push — mute/quiet-hours/`!fromMe` live once in `shouldNotify`, don't re-implement them in `push.js`.
- Boot gate: `validatePushBootEnv()` exits 1 in prod without all three VAPID vars.
- **VAPID keys are long-lived** — rotating invalidates every existing browser subscription. Treat as `AUTH_PEPPER`-level secret. Generate once: `npx web-push generate-vapid-keys`.

### Client (PWA)
`frontend/lib/push.ts` registers `/sw.js`, subscribes **only after a user gesture** from the Mobile Push settings panel (never automatic), detects iOS standalone-PWA requirement. `frontend/public/sw.js` handles the `push` event → `showNotification` and focuses/opens the chat on click. `manifest.webmanifest` + `icons/` make it installable. Verify end-to-end with `scripts/verify-push.ps1`.

---

## 12. Frontend architecture

### App Router pages (`frontend/app/`)
Root `layout.tsx` wraps every route: `ThemeProvider` → `AuthGate` → `AppShell` → `Toaster`.

- **Public/self:** `/login`, `/forgot-password`, `/me`, `/me/change-password`, `/settings/notifications`, `/settings/canned-replies`
- **Inbox:** `/whatsapp` (the full-height two-pane `WhatsAppWidget`)
- **Directory (admin):** `/employees`, `/employees/new`, `/employees/[id]`
- **Admin:** `/admin/{activity, agent-performance, departments, presence, settings, system-health, tags, users, whatsapp-status}`
- **Root `/`** — home dashboard; `AppShell` one-shot redirects first authed visit to `/whatsapp`.

> The `agent-performance` page renders a Recharts dashboard over `agent_sla_daily`. (Earlier `analytics` / `health-analyzer` stubs referenced in older docs are not present in the current `app/` tree.)

### Components (`frontend/components/`)
- **Auth/shell:** `AuthGate` (loads `/api/auth/me`, redirects to `/login` on 401, wires `NotificationProvider` + service-worker registration + push auto-resubscribe), `shell/{AppShell, Sidebar, Topbar}`.
- **Inbox:** `WhatsAppWidget` (inline full-page two-pane: `ChatList` + `ChatPanel`), `ChatList`, `ChatPanel`, `ChatHeaderMenu` (claim/tags/mute/rename), `ContactInfoPanel`, `MediaViewer` (lightbox), `inbox/{FilterBar, BulkActionBar}` (status/tag/claim filters + bulk toolbar over support endpoints), `QRLogin`.
- **Presence/notifications:** `PresenceCard`, `PresenceIndicator`, `NotificationSettings`, `Avatar`.
- **UI primitives:** `ui/{Card, Skeleton, EmptyState, ActivityTimeline, StatCard}`.
- **Legacy (not on the primary inbox path):** `WhatsAppFab`, `WhatsAppWindow` — the floating-window predecessors to the inline `WhatsAppWidget`.

### State & data layer (`frontend/lib/`)
- **Context providers:**
  - `RealtimeProvider` (`realtime.tsx`) — owns the single Socket.IO connection; exposes `useConnectionState`, `useSocketEvent(event, handler)`, `useOnReconnect(cb)`.
  - `CompanySessionProvider` (`company-session.tsx`) — resolves the shared company session (`paired`, `connected`, `qr`, `isAdmin`, `canSend`); REST seed + live patch on `status`/`ready`/`qr`/`reset`.
  - `WhatsAppSessionProvider` (`session-context.tsx`) — the **legacy multi-account** session switcher (localStorage `wa.activeSessionId`, `wa:subscribe`/`wa:unsubscribe`); retained for back-compat alongside the company-session model.
  - `NotificationProvider` (`notification-context.tsx`) — the **single** `new_notification` subscriber; owns unread counts, desktop popups, sound, tab title, and DND policy.
  - `ThemeProvider` (`theme.tsx`) — dark/light token switch via `html[data-theme]`.
- **API & socket:** `api.ts` (typed fetch wrapper, CSRF header injection, 401→`/login`), `auth.ts` (login/logout/me/change-password/recovery), `socket.ts` (Socket.IO singleton).
- **Notifications:** `notification-sound.ts` (debounced chime), `notification-desktop.ts` (OS popups), `push.ts` (Web Push client / SW registration), `notify.ts`.
- **Domain helpers:** `types.ts` (shared `Chat`/`Message`/`Role`/`Employee` types), `presence.ts`, `activity.ts`, `sessions.ts`, `sender.ts`, `datetime.ts`.

### Hooks (`frontend/lib/hooks/`)
`useChats`, `useMessages`, `useSyncState`, `useChatLock`, `useTypingIndicator`, `useViewingByChat`, `useNotifications`, `useRepairState`.

**The rehydrate-from-REST pattern (load-bearing):** the frontend **always rehydrates from REST, never trusts websocket history.** `useChats` / `useMessages` refetch on **mount, socket reconnect (`useOnReconnect`), and `visibilitychange`**. Live socket events only *append* (`mergeIncoming` / `applyDelta`) — they never trigger a re-fetch. This keeps the durable Postgres store authoritative and the socket a pure nudge.

### Config (`frontend/next.config.js`)
Rewrites `/api/*`, `/media/*`, `/socket.io/*` to `BACKEND_URL` so **cookies stay first-party** (same-origin). **Two** `/socket.io/` rewrites are required (a literal `/socket.io/` plus `/socket.io/:path+`) because Next 14 collapses the trailing slash on `:path*` and breaks the polling handshake. `skipTrailingSlashRedirect: true` is load-bearing. Security headers set here too.

### Design tokens
`frontend/app/globals.css` + `frontend/tailwind.config.js`, sourced from `design-system/whatsapp-operations-portal/MASTER.md`. **No hex in components** — use `text-text-*` / `bg-bg-*` token classes.

---

## 13. Observability

Structured `pino` logs are the contract for verification and ops dashboards. Set `LOG_LEVEL=debug` to enable DEBUG rows (default `info`). PII paths are redacted regardless. Don't rename keys without updating `scripts/verify-24x7.ps1`.

Selected keys (full table in `CLAUDE.md`):

| Key | Level | Fires when |
|---|---|---|
| `boot_start` / `boot_listening` | INFO | boot begin / port bind |
| `boot_dir_ready` / `boot_dir_unwritable` | INFO/FATAL | volume writable probe |
| `boot_resume_scheduled` | INFO | Phase 4 session resume |
| `wa_connected` / `wa_connection_close` | INFO | Baileys open/close |
| `wa_reconnect_scheduled/_firing/_failed` | INFO/ERROR | backoff lifecycle |
| `wa_watchdog_stale_forcing_reconnect` | WARN | half-open socket forced reconnect |
| `wa_messages_upsert` / `wa_history_set` | INFO | inbound batches |
| `wa_message_persisted` / `_skipped` / `_duplicate` | DEBUG | per-row persist outcome |
| `wa_reaction_*` | DEBUG/WARN | reaction apply / target-not-found |
| `media_downloaded` / `media_download_failed` | DEBUG/WARN | media pipeline (`expired:true` = 410 TTL) |
| `dlq_write_failed_critical` / `dlq_drain_cycle` | ERROR/INFO | DLQ health |
| `socket_emit_success` | DEBUG | live emit latency |
| `[NOTIFICATION_SENT]` | — | notification fan-out (manual-test signal) |

### Liveness / readiness (unauthenticated, for load balancers & uptime probes)
- `GET /` — service info / docs pointer.
- `GET /healthz` — liveness: 200 whenever the process is responsive.
- `GET /readyz` — readiness: 200 only when DB + WhatsApp session are healthy, 503 otherwise. Wire alerting to flip after 3 consecutive non-200s.

### System health surface (`/api/system/*`, admin-only, read-only)
- `GET /health` — flat status (db, sessions, pending media). 5 s poll target.
- `GET /realtime` — Socket.IO snapshot (room counts, connected clients).
- `GET /stats` — extended counters + per-session breakdown.

Feeds `/admin/system-health`. `wa_alert` socket emit fires to `role:admin` when the watchdog flags a long disconnect (`WA_LONG_DISCONNECT_MS`, 15 min).

---

## 14. Deployment & operations

### Process model
PM2 single-instance **fork** (NOT cluster — Baileys holds one socket per session and in-process state), `autorestart`, graceful SIGTERM, `kill_timeout: 30_000` (`ecosystem.config.cjs`). Backend serves on `:4000`, frontend on `:3000`. Frontend proxies `/api`, `/media`, `/socket.io` to the backend so everything is same-origin.

```bash
npm run install:all                       # root + backend + frontend deps
npm run dev                               # concurrently: backend (node --watch) + frontend (next dev)
pm2 start ecosystem.config.cjs            # prod
pm2 start ecosystem.config.cjs --env development   # local prod-mode with dev cookies
```

### Persistent volumes (mount on VPS, point envs at them)
`AUTH_DIR`, `MEDIA_DIR`, `UPLOAD_DIR`, `DLQ_DIR` — all validated writable at boot. **Losing `AUTH_DIR` forces a fresh QR scan.**

### Database bootstrap (UTF8 mandatory)
```bash
psql -U postgres -c "CREATE DATABASE wa WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"
# Windows pw reset helper: scripts/fix-postgres.ps1 (admin shell)
```
No migrations — schema auto-creates on boot.

### Backups (`scripts/backup.sh`)
Full snapshot of DB + `AUTH_DIR` + `MEDIA_DIR` + `DLQ_DIR` → `tar.gz`, retention via `BACKUP_DIR` / `BACKUP_RETENTION_DAYS` (14). See `docs/backup-restore.md`.

```bash
ENV_FILE=/srv/4xbo/backend/.env scripts/backup.sh
```

### Maintenance
```bash
npm run media:cleanup        # delete UPLOAD_DIR media older than UPLOADS_TTL_DAYS (30)
npm run media:cleanup:dry    # DRY_RUN=1 — log only
```

### Verification harnesses
- `scripts/verify-24x7.ps1` — automates the 24×7 persistence acceptance test (snapshot DB → close browser → send N from another phone → re-snapshot → assert delta>0, ts advanced, zero duplicates). Read-only, repeatable.
- `scripts/dlq-recovery-test.mjs` — DB-down → DLQ → recover → replay path.
- `scripts/verify-push.ps1` — VAPID → subscribe → fan-out → receive.
- `scripts/verify-production.sh` — staging/prod smoke.
- `docs/notification-testing.md` — manual two-device notification acceptance pass.

### Key environment variables
Required in prod: `DATABASE_URL`, `AUTH_PEPPER`, `FRONTEND_ORIGIN`, `BOOTSTRAP_ADMIN_*`, `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT`.
Notable tunables: `AUTH_DIR`/`MEDIA_DIR`/`UPLOAD_DIR`/`DLQ_DIR`, `HOST` (`::`), `WA_WATCHDOG_INTERVAL_MS`/`WA_WATCHDOG_STALE_MS`, `DLQ_REPLAY_INTERVAL_MS`, `SEND_RATE_CAPACITY`/`SEND_RATE_REFILL_PER_SEC`, `COOKIE_SAMESITE`/`COOKIE_SECURE`, `SESSION_*`, `BCRYPT_COST`, `AUDIT_RETENTION_DAYS`, `LOG_LEVEL`, `SOCKET_CORS_ORIGIN`, `WA_LONG_DISCONNECT_MS`, `UPLOADS_TTL_DAYS`, `JSON_BODY_LIMIT`/`UPLOAD_MAX_BYTES`/`TRUST_PROXY`, `SKIP_DB=1` (dev only).

---

## 15. Architectural invariants (do not violate)

These are the load-bearing rules that keep the system correct under failure and concurrency:

1. **Multi-tenancy** — every chat/message/media/lock/note query scopes by `session_id`.
2. **Single persistence pipeline** — all inbound funnels through `_persistIncomingMessage`; idempotent via `messages` PK `(session_id, chat_id, id)`.
3. **DLQ on persistence failure** — never swallow an insert error silently; write to the DLQ.
4. **Single media pipeline** — all downloads via `downloadAndPersistMedia`; no inline route logic.
5. **Postgres is truth, socket is a nudge** — frontend rehydrates from REST, socket events only append.
6. **Notifications fire once, gated frontend-side** — backend always emits; only `NotificationProvider` consults prefs; the push/socket divergence is only active-chat suppression.
7. **Locks are advisory** — never block a send; record the override.
8. **Claim ≠ lock** — persistent ownership vs transient typing-lock; different tables.
9. **Presence-bridge for services** — services import `presence-bridge.js`, never `server.js`.
10. **Drop `@lid`/`@bot` JIDs at every ingest point**; keep LID→name in `contacts`.
11. **No hardcoded hex** in frontend components — design tokens only.
12. **`safeText` never on reaction emoji**; tag colors are CHECK-constrained — update constant *and* DB constraint together.
13. **Boot order is load-bearing** — Phase 2 schema init order, Phase 4 auto-resume, `jsonErrorFallback` registered last, `HOST=::` dual-stack.

---

## 16. Known gotchas

- **`backend/server.js` contains an embedded NUL byte** in a regex char class — valid JS but `grep`/`git diff` treat the file as binary. Use `Read`/`Edit` tools (UTF-8 aware) or `grep -a`.
- **`/media/*` requires auth** — it's not a public mount; works in `<img>` only via the cookie-forwarding rewrite.
- **No migration tool** — all schema via `CREATE TABLE IF NOT EXISTS` / `ALTER … ADD COLUMN IF NOT EXISTS`.
- **Cookie/`NODE_ENV` decoupling** — see §10; the #1 cause of local prod-mode login loops.
- **Stale README** — README lists Baileys 6.7 and references absent `.specify/` / `specs/005`; `CLAUDE.md` + this doc are current.
- **Absent-from-repo, not recoverable from git history:** `.specify/` constitution, `render.yaml`, `DEPLOY.md`, `specs/005-shared-company-inbox/`, `.vercelignore`. Re-supply if needed; current deploy notes live in `docs/deploy.md` + `docs/backup-restore.md`.

---

*Generated from the live codebase and the verified `CLAUDE.md` contract. Keep this document in sync when boot phases, the persistence pipeline, the realtime event set, or the data schema change.*
