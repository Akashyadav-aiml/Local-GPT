# 4XBO Portal — System Architecture

> **Audience:** engineers, ops, and architects working on the 4XBO Portal.
> **Scope:** the full system — backend, frontend, data, realtime, WhatsApp engine, deployment, and operations.
> **Companion docs:** `CLAUDE.md` (working contract + load-bearing conventions), `README.md` (quick-start), `project.md` (product spec), `IMPLEMENTATION_PLAN.md` (the 24×7 persistence north star), `docs/deploy.md`, `docs/runbook.md`, `docs/backup-restore.md`, `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`, `desktop/README.md`, `Meet Scheduler/CLAUDE.md`.

---

## 1. What this system is

**4XBO Portal** is an internal operations portal built around a **single shared company WhatsApp inbox**. Multiple employees ("agents") read and reply to one company WhatsApp number from one web app. Around the inbox it provides:
- multi-agent collaboration: chat claiming, advisory typing locks, internal notes, teammate @mentions;
- a support-CRM layer: status, tags, per-user mute, SLA;
- an employee/HR directory, role-based access control and an audit trail;
- real-time presence;
- notifications: in-app, Web Push, and FCM for the Android app;
- an internal Issues board;
- a Forex-news broadcaster to WhatsApp groups;
- a Meetings page that frames the separate Meet Scheduler app.

Thin Capacitor-Android and Tauri-desktop shells wrap the live prod site.

The defining architectural goal is **24×7 durability**: the WhatsApp connection and message persistence run entirely in the backend, **decoupled from any browser**. The phone can be linked once; messages keep flowing into PostgreSQL whether or not anyone has the web app open. The frontend is a *view* over that durable store, never the source of truth.

### Primary capabilities

| Capability | Surface |
|---|---|
| Shared WhatsApp inbox (read/send text + media, reactions, edits, groups) | `/whatsapp` |
| Multi-agent collaboration (claim, advisory lock, internal notes, typing/viewing presence) | inbox + collab API |
| Support CRM (status `open/in_progress/resolved/closed`, tags, mute, bulk actions, customer profiles) | inbox filter bar + support API |
| Canned replies (org-shared + per-user) | composer + `/settings/canned-replies` |
| Employee directory + departments (HR) | `/employees`, `/admin/departments` |
| RBAC (admin / operator / employee), audit log, login lockout | auth layer + `/admin/*` |
| Real-time presence + admin activity tracking | `/admin/presence`, `/admin/activity` |
| Notifications (in-app sound/popup + Web Push + FCM to the Android app) | global provider + `/api/push` |
| System health + WhatsApp connection-status observability | `/admin/system-health`, `/admin/whatsapp-status` |
| Transcript export (CSV) | export API |
| CSV/audit export, connection-event audit | admin APIs |
| Issues board (internal tracker, comments, admin status) | `/issues` |
| Forex News broadcaster (calendar scrape + daily group broadcast) | `/news-bot` (admin) |
| Meetings (Google Meet booking via the framed Meet Scheduler) | `/meetings` |
| Native apps (Capacitor Android + FCM, Tauri Windows) | thin shells around the live site |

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
| **Push** | Web Push (VAPID) via `web-push`, service worker, PWA manifest; FCM via `firebase-admin` for the Android app |
| **Media** | `sharp` (image processing/avatars), Multer (uploads), on-disk media cache |
| **Logging** | `pino` (structured JSON, PII-redacted; Baileys' own logging silenced) |
| **Process mgr** | PM2 (single-instance fork, graceful SIGTERM) — `ecosystem.config.cjs` |
| **Voice notes** | `ffmpeg-static` (WebM/Opus → Ogg/Opus PTT remux) |
| **Native shells** | Capacitor (Android), Tauri v2 (Windows) |
| **Meetings sidecar** | `Meet Scheduler/`: Node ≥ 22.13 (`node:sqlite` without a flag), Express 5, Google Calendar/Gmail APIs |

Frontend libraries already vendored (prefer before adding new): `sonner` (toasts), `lucide-react` (icons), `framer-motion`, `clsx`, `emoji-mart` + `@emoji-mart/data` + `@emoji-mart/react`.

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
                          │   ├ activity prune                           │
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

**Key invariant:** the WhatsApp engine and persistence pipeline live in the backend and run independently of browser sessions. Socket.IO is a *realtime nudge*; PostgreSQL is the *source of truth*. The persistent volumes (§5) hold the durable side-state: Baileys creds, media, uploads/outbox buffers, the DLQ and outbox JSONL, and employee avatars.

**Sidecar and shells:**
- The Next.js frontend also proxies `/meet/*` to the separate **Meet Scheduler** process (`:3100`, with its own SQLite DB; §16). In portal mode the scheduler validates the portal cookie by calling the backend's `GET /api/auth/me` server-to-server.
- The Capacitor Android app and the Tauri desktop app (§13) are WebViews pointed at the live prod site; they bundle no backend.
- OS push fans out through Web Push (browsers/PWA) and FCM (the Android app).

---

## 4. Repository layout

```
4xbo-chat/
├── package.json                 # root: concurrently runner (backend,frontend,meet) + media:cleanup scripts
├── ecosystem.config.cjs         # PM2 prod runner: whatsapp-backend, portal-frontend, meet-scheduler (fork, kill_timeout 30s)
├── start.bat / stop.bat         # Windows launcher/teardown (PM2 prod profile + Docker `wa-postgres`)
├── releases/                    # TRACKED prebuilt binaries: Android APK + Windows NSIS installer (§13.3)
│
├── backend/                     # Node + Express + Socket.IO + Baileys
│   ├── server.js                # HTTP + Socket.IO handlers + /media + /healthz,/readyz + boot phases + shutdown + background jobs (not valid UTF-8)
│   ├── db.js                    # PG pool; initSchema (chats/messages/contacts + Phase 2A/2B/2C tables); helpers; safeText (not valid UTF-8)
│   ├── package.json             # baileys 7, express, socket.io, pg, pino, sharp, web-push, firebase-admin, ffmpeg-static
│   ├── scripts/                 # media-cleanup.js, media-sweep.js, reset-admin-password.mjs
│   └── src/
│       ├── index.js             # Phase 1 mount (auth + HR + presence routers)
│       ├── auth/                # config (env gates, cookies), sessions, lockout, audit, bootstrap admin
│       ├── routes/              # auth, users, system (health/realtime/stats)
│       ├── hr/                  # employees, departments, activity, avatar upload (HR_AVATAR_DIR)
│       ├── presence/            # online/offline tracking + presence log + manual-status gate
│       ├── middleware/          # requireAuth, requireCsrf, requireRole, rateLimit, securityHeaders, jsonErrorFallback
│       ├── realtime/            # presence-bridge.js (io/userSockets seam for services)
│       ├── notifications/       # service (shouldNotify/evaluatePushPolicy/maybeEmitNotification), db, routes, push, push-routes, fcm
│       ├── issues/              # Issues board (db, routes) — §14
│       ├── news/                # Forex News (db, routes, service) — §15
│       ├── ai/                  # AI "Improve" writing help (improve, routes) — §12.9
│       └── whatsapp/            # the WhatsApp engine + all wa/* routers (see §6, §7)
│
├── frontend/                    # Next.js 14 App Router
│   ├── next.config.js           # rewrites (/api,/media,/socket.io → BACKEND_URL; /meet → MEET_URL); security headers
│   ├── tailwind.config.js       # design tokens (text-text-*, bg-bg-*)
│   ├── app/                     # pages (login, whatsapp, sync, employees, issues, news-bot, meetings, me, admin/*, settings/*)
│   ├── components/              # AuthGate, WhatsAppWidget, ChatList/Panel, ContactInfoPanel, inbox/*, issues/*, news/*, shell/*, ui/*
│   ├── lib/                     # api, auth, socket, realtime, company-session, notification-context, push, linkify, native/ + hooks/
│   ├── public/                  # sw.js, manifest.webmanifest, icons/, sounds/incoming.wav
│   ├── capacitor.config.ts      # Capacitor shell (server.url → live prod) — §13.1
│   ├── capacitor-fallback/      # bundled offline page
│   └── android/                 # Android project (gradle)
│
├── desktop/                     # Tauri v2 Windows shell (own package.json, not an npm workspace) — §13.2
├── Meet Scheduler/              # separate Google Meet booking app (Node ≥ 22.13, Express 5, SQLite in data/), own CLAUDE.md + tests — §16
├── News Bot Md Files/           # Forex News spec (the four UPPERCASE files)
├── design-system/whatsapp-operations-portal/MASTER.md   # design-token source of truth
├── docs/                        # PROJECT_OVERVIEW, deploy, runbook, backup-restore, notification-testing, PROJECT_AND_RATE_LIMITING
├── scripts/                     # verify-24x7.ps1, verify-push.ps1, dlq-recovery-test.mjs, backup.sh, purge-stale-push.sql, fix-postgres.ps1, verify-production.sh
└── specs/                       # 001-portal-auth-rbac, 003-employee-mgmt (OpenAPI contracts), 004-multi-session-portal
```

> **Note on missing files:** `.specify/` (constitution), `render.yaml`, `DEPLOY.md` and `specs/005-shared-company-inbox/` are referenced historically but are **not present** in this repo. Whether older commits hold them is unverified. The README still references some of these and lists Baileys 6.7; `CLAUDE.md` and this document are the current source of truth.

---

## 5. Backend boot sequence (`backend/server.js`)

Boot is **single-shot and phase-gated**, but not every phase is fatal:
- **Phases 1–2 are fatal.** `boot_auth_hr_failed` / `boot_schema_failed` → `process.exit(1)`, so the port is never bound over a half-initialized schema. A `bootstrapAdmin` error is caught and only logged.
- **Phase 3** (`listen`) has no exit path.
- **Phase 4 is best-effort.** Errors log `boot_resume_scan_failed` / `boot_resume_failed`, and the server keeps serving.

### Phase 0 — environment validation
`validateBootEnv` (in `src/auth/config.js`) runs first in Phase 1.
- **Every environment:** it refuses to start when `AUTH_PEPPER` is missing or shorter than 32 chars. Dev is included.
- **Prod** (`NODE_ENV=production`): it also requires `DATABASE_URL` and `FRONTEND_ORIGIN` and rejects `SKIP_DB=1`. When they are set, it length-checks `AUTH_RECOVERY_SECRET` (≥ 32) and `BOOTSTRAP_ADMIN_PASSWORD` (12–24).

`validatePushBootEnv()` exits 1 in prod if `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT` are missing. `validateFcmBootEnv()` is non-fatal: missing Firebase creds just log `fcm_not_configured`, and FCM becomes a no-op.

### Persistent-directory readiness (before binding the port)
`server.js` resolves `AUTH_DIR`, `UPLOAD_DIR` and `MEDIA_DIR` and **probes them writable** before listen (`ensureRequiredDir` → `boot_dir_ready` / fatal `boot_dir_unwritable`).

`DLQ_DIR` is resolved separately by `dlq.js` / `outbox.js` and created lazily on first write. A bad mount therefore surfaces later as `dlq_write_failed_critical` / `outbox_write_failed_critical`, not at boot.

| Env var | Dev default | Holds |
|---|---|---|
| `AUTH_DIR` | `backend/auth/` | Baileys multi-file creds per session. **Losing this forces a fresh QR scan.** |
| `MEDIA_DIR` | `backend/media/` | Cached inbound media (`<yyyy-MM>/`) + avatars (`avatars/{groups,users}/`); served by the auth-gated `/media/*`. |
| `UPLOAD_DIR` | `backend/uploads/` | Multer temp files + durable outbox media buffers (`outbox/`). |
| `DLQ_DIR` | `backend/dlq/` | `inbound.jsonl` / `inbound.dead.jsonl` (DLQ) and `outbox.jsonl` / `outbox.dead.jsonl` (outbound queue). Created lazily, not boot-validated. |
| `HR_AVATAR_DIR` | `backend/uploads/avatars` | Employee avatar uploads (`hr/photo.service.js`). Not boot-validated. |

Set all of them explicitly on the VPS. Three repo-relative fallbacks remain in code:
- `health-detector.js` falls back to `process.cwd()/auth`, not `backend/auth`.
- `scripts/media-cleanup.js` always sweeps `<repo-root>/uploads` and ignores `UPLOAD_DIR`.
- `photo.service.js` defaults to `backend/uploads/avatars`.

### Phase 1 — auth + HR (`mountAuthAndHr(app)` in `src/index.js`)
`validateBootEnv` → `initAuthSchema` → `initHrSchema` → `initActivitySchema` → `initPresenceSchema` → `ensureAvatarDir` → `bootstrapAdmin` → mount `/api/auth`, `/api/users`, `/api/system`, `/api/employees`, `/api/departments`, `/api/presence`.

### Phase 2 — schemas (order is load-bearing)
The schema inits run in this order:

1. `initWhatsAppSessionSchema`.
2. `initSchema` (`backend/db.js`): chats, messages and contacts, with an FK → `whatsapp_sessions`.
   - Chats gain `claimed_by_user_id`, `claimed_at`, `status`, `resolved_at` and `resolved_by_user_id`.
   - Per-chat mute is **not** a chats column. It is a per-user `chat_user_prefs` row.
   - `initSchema` also creates the Phase 2A/2B/2C tables `tags`, `chat_tags`, `canned_replies`, `customer_profiles` and `agent_sla_daily` (the last unused since 2026-11-17; see its entry in the table list). The router modules contain no DDL.
3. `initCollabSchema`: locks, notes, activity, `chat_user_prefs` and the custom chat lists (`chat_lists` + `chat_list_members`); adds `replied_by_user_id` to messages.
4. `initWaEventsSchema`: `wa_connection_events`.
5. `initNotificationSchema`: `notification_settings`.
6. `initIssuesSchema`: `issues` + `issue_comments` (`boot_issues_schema_ready`), then `initDevelopmentSchema`: `mobile_dev_projects` + `mobile_dev_tasks` (`boot_development_schema_ready`, §14.2).
7. `initNewsSchema`: the four `news_*` tables (`boot_news_schema_ready`).
8. `initCredentialsSchema` + `initVaultSchema` (`boot_credentials_schema_ready`, §22).
9. `initTicketingSchema`: `ticket_tags` + `ticket_tag_groups`, then `initTicketsTables` (`schema.js`, one transaction: `tickets`, `ticket_events`, `ticket_messages`, `ticket_notes`, `ticket_sla`, `ticket_categories`, plus the idempotent v1 → v2 backfill; `ticket_sla` rows are filled in when missing, `ticket_categories` is seeded only when first created) → `boot_ticketing_schema_ready` (§14.1). Created whether or not `TICKETING_ENABLED` is set; then `checkNewsTimezone`.
10. `initPushSchema`: `push_subscriptions`.
11. `initFcmSchema`: `device_push_tokens` (`boot_fcm_schema_ready`).
12. `initFcm()`: boots Firebase Admin when creds are present.

`validatePushBootEnv()` (fatal in prod) and `validateFcmBootEnv()` (non-fatal) run alongside.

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
| watchdog | `WA_WATCHDOG_INTERVAL_MS` (30 s) | detect half-open sockets (see §6) |
| outbox drain (`drainOutbox`) | one-shot 20 s post-boot, then every `OUTBOX_DRAIN_INTERVAL_MS` (30 s) | backstop replay of queued outbound sends (§6.10) |
| `mediaSweepTick(MEDIA_DIR)` | every `MEDIA_SWEEP_TICK_MS` (15 min) | weekend size-based media sweep; the tick itself decides window + once-per-day (§6.11) |
| historical name repair | per session, +30 s | `name-repair.js`; emits `repair:progress` / `repair:complete` / `history_updated` (§6.9) |
| group LID→PN backfill | per session, +45 s, once (`app_migrations` key `backfill_group_participant_pn_v1:<sessionId>`) | `group-lid-backfill.js`; honours `DRY_RUN_GROUP_LID_BACKFILL` (§6.9) |
| news scrape (`runNewsScrape`) | warm fetch ~20 s post-boot, then `NEWS_SCRAPE_INTERVAL_MS` (30 min) | Forex calendar scrape (§15) |
| news session tick (`runSessionBroadcasts`) | `NEWS_SESSION_TICK_MS` (30 s) | daily auto-broadcast (§15) |

Name repair and the group backfill both bulk-touch `messages`. Phase 4 is best-effort: per-session failures are logged and boot continues.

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
- **Identity change** (a different number pairs onto the company session): on `connection.open`, if `sock.user.id` ≠ stored phone, in order:
  - `purgeSessionData` (chats, messages → receipts, contacts) + `purgePriorAccountState` (`group_metadata`, `wa_message_secrets`, `conversation_locks`, `chat_user_prefs`, `chat_lists` → members) + `_resetAccountCaches()` (all in-memory name / LID↔PN / group / secret maps).
  - `discardSessionOutbox` / `discardSessionDlq` archive the old account's queued sends and inbound retries to the `.dead.jsonl` files with `archivedReason: "account_changed"`; a per-session cutoff makes a concurrently running drain/replay archive them too, so nothing is sent from (or written into) the new number.
  - Store the new phone and profile name (`device_name` is overwritten even with null), then emit `reset`; `CompanySessionProvider` refetches on `reset` and on every `status` connect, `useChats` refetches on `reset`.
  - **Kept on purpose:** internal notes, chat tags, customer profiles and Forex News target groups (business data; re-point News groups by hand).
- **Anti-ban / privacy:**
  - `markOnlineOnConnect: true`. It is required so WhatsApp streams contact typing presence for `wa:typing`, and it means the number shows as online to contacts.
  - `sock.rejectCall` on every call offer.
  - Only `@s.whatsapp.net` and `@g.us` become chats. `@lid` chat ids are **remapped** to the PN JID (via the key alt fields, `senderPn` / `participantPn`, or the `lidToPn` cache) and dropped only when unresolvable. `@bot` and status/broadcast are dropped.
  - Baileys logging is silenced: `pino({level:"silent"})` in sessionManager, plus the no-op `baileysLogger` in `media.js`. Baileys' real logger leaks message bodies.
- **Send rate cap:** token bucket `rateLimit({ capacity: SEND_RATE_CAPACITY (20), refillPerSec: SEND_RATE_REFILL_PER_SEC (5), scope:"send" })`. It is keyed **per user** (`u:<id>`): 20 burst + 5/s per agent, not per paired number.

### 6.2 Watchdog
Every `WA_WATCHDOG_INTERVAL_MS` (30 s) it checks the last Baileys event time. If no event for `WA_WATCHDOG_STALE_MS` (10 min) while still believing `status=connected`, it forces `sock.end("watchdog_stale")` to trigger reconnect. This catches **half-open sockets** where TCP stays alive but no traffic flows.

### 6.3 The single persistence pipeline — `_persistIncomingMessage`

**All inbound flows through one method.** Both `messages.upsert` (live) and `messaging-history.set` (sync/replay) handlers call it. This is a **load-bearing convention**: new ingest paths MUST funnel through here, and it stays a method on `WhatsAppSession` (not extracted to `src/services/`) so it can touch `sock`, `room`, `syncState`, `_normalize`, and the contact map without parameter churn.

```
Baileys event ─┬─ messages.upsert (source: "live")
               └─ messaging-history.set (source: "history")
                         │
                         ▼
              _normalize(rawMessage)         ── remaps @lid→PN; drops unresolved lid / @bot / protocol / broadcast
                         │                       (wa_message_skipped reason=normalize_skip)
                         ▼
              insertMessage(...)             ── INSERT ... ON CONFLICT DO NOTHING
                         │                       PK (session_id, chat_id, id)  → idempotent
              ┌──────────┴───────────┐
              │ inserted?            │ duplicate? (wa_message_duplicate)
              ▼                      ▼
   setImmediate:                  (no-op)
   _persistInBackground(row)      ── only when newly inserted
              ├─► downloadAndPersistMedia   ── eager media (inbound, !fromMe, EAGER_MEDIA_TYPES), fire-and-forget
              ├─► maybeEmitNotification     ── shouldNotify → socket new_notification + Web Push + FCM fan-out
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
An inbound message qualifies for eager download when all of these hold: `type ∈ {image, video, audio, sticker, document}` (`EAGER_MEDIA_TYPES`), `!fromMe`, and not already downloaded.

`_persistIncomingMessage` schedules `_persistInBackground` via `setImmediate`. For qualifying messages, `_persistInBackground` kicks off `downloadAndPersistMedia` fire-and-forget: a bare `.then().catch()`, never awaited, and not `queueMicrotask`.

This closes Baileys' ~14-day media-URL TTL: an employee can be offline for weeks and still view gap media, because the file is already on disk. Downloads are bounded by per-session concurrency (3) and de-duped through an in-flight Map.

- **On-disk layout:** new writes partition by year-month — `$MEDIA_DIR/<yyyy-MM>/<sessionId>-<msgId>.<ext>`. Legacy flat files still resolve via `findExistingMediaFile`. `messages.media_url` stores the relative URL.
- **One pipeline, three call sites:** the eager hook, the primary REST route (`company-routes.js`), and the legacy REST route (`server.js`) all call `downloadAndPersistMedia`. Don't reintroduce inline download logic.
- **Serving:** `/media/*` is **auth-gated** static (requireAuth + `..` traversal guard + 30-day immutable cache). It works in `<img src>` only because `next.config.js` forwards cookies on the `/media/:path*` rewrite — hot-linking from outside 401s.

### 6.5 Avatars (`avatars.js`)
Avatar fetches are scheduled on `chats.upsert` / `contacts.upsert` / `contacts.update` / `groups.upsert` / `groups.update` / live inbound.
- **Query:** groups use `sock.profilePictureUrl(jid, "image", 15 s)`. Users go through `queryUserPictureUrl`, a hand-built `w:profile:picture` IQ. Baileys 7.0.0-rc13 sends the contact's privacy token (`tctoken`) **next to** `<picture>`; WhatsApp never answers that, so every contact photo timed out at 60 s and was stored as "no picture". The helper nests the token inside `<picture>` with its `t` attribute, as rc14 does (WhiskeySockets/Baileys PR #2607). It reads the LID and token from the local key store only (no USync). **Delete it and use `sock.profilePictureUrl` after upgrading Baileys to rc14+.** The 15 s `PICTURE_QUERY_TIMEOUT_MS` keeps a silent server from holding one of the 3 gate slots for a minute.
- **Picture changes are pushed, not polled:** WhatsApp's `picture` notification reaches `_onContacts` as `contacts.update` with `imgUrl: "changed" | "removed"`, usually keyed by the person's `@lid`. `_onContacts` maps the LID to the phone JID (`lidToPn`, then the Signal store's `getPNForLID`, local only) and fetches with `force`, bypassing the 24 h window. This covers group icons too (the push carries the group JID).
- **Refresh window:** 24 h (`AVATAR_REFRESH_MS`) for everything that isn't a change push.
- **Outcomes:** a new image writes the file and advances `avatar_updated_at` / `avatar_hash` (identical bytes only bump `avatar_checked_at`). `item-not-found` (404 — removed or never set) clears `avatar_url` / `avatar_hash`, deletes the file and emits `avatar:updated` with a null URL, as WhatsApp does. `not-authorized` (401 — the contact's privacy hides it from this number), timeouts and failed downloads only stamp `avatar_checked_at` and keep any known photo. The staleness gate reads `checkedAt ?? updatedAt`.
- **Concurrency:** a per-session 3-parallel gate plus an in-flight dedup Map.
- **Storage:** files land under `$MEDIA_DIR/avatars/{groups,users}/<safeJid>.jpg`. The non-group subdir is `users`, not `contacts`. The relative URL persists to `chats.avatar_url` / `contacts.avatar_url` with a `?v=<ms>` cache-buster.
- **Bulk re-fetch:** `backfillSessionAvatars`, wired into the maintenance routes.
- **Events:** a change or removal emits `avatar:updated` (plus the legacy duplicate `contact_avatar_updated`, same payload) to `wa:<sessionId>`; `useChats` and `ContactInfoPanel` patch the row in place.

### 6.6 Reactions, edits, mention resolution (`sessionManager.js` + `db.js`)
- **Reactions** (`applyReaction` in `db.js`): one row per `(message, sender)`. Re-reacting overwrites; an empty emoji retracts.
  - LID/PN gotcha: the stored `chat_id` form may differ from the route param. A chat-id-agnostic fallback SELECT returns the real chat id through a non-enumerable `_chatId` tag, so the caller emits `message-update` to the right `wa:<sessionId>` room.
  - Emoji are safe: `safeText` now strips only NUL bytes and lone surrogates (§8). It used to collapse codepoints above U+00FF to `""`, which read as a retract.
  - Self-react echoes resolve the sender to `sock.user.id` (Baileys leaves `key.participant` empty for `fromMe`), so the local apply and the WA echo dedup to one row.
  - **Who reacted** (`ReactionDetails` in `ChatPanel.tsx`): `sender` is whatever JID WhatsApp sent, often a privacy `<digits>@lid` whose digits are **not** a phone number (the sheet used to print them as one, e.g. "+766 9101 9952 268"). Opening the sheet calls `GET /api/wa/company/chats/:chatId/people?jids=` (`company-routes.js`, read-only, ≤ 100), which returns `{ people: [{ jid, self, name, phone, pnJid, avatarUrl }] }`: group members resolve like the info drawer (`resolveGroupParticipants`), anyone else through `resolveLidsToPns` + `resolveMentionsForText` + the cached contact photo; the company number (phone JID or its own LID) is `self` → "You". Rows show photo, name and phone; with no name the phone, and with neither "Hidden number". Tapping a row with a `pnJid` opens that person's chat with Contact info (`onOpenContact` from `WhatsAppWidget`; in their own 1:1 chat it just opens Contact info).
- **Edits** (`extractProtocolEdit` + `applyMessageEdit`):
  - Edit envelopes are unwrapped through `MESSAGE_WRAPPERS` before probing `protocolMessage`: deviceSent, ephemeral, viewOnce, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `documentWithCaptionMessage`, secretEncrypted. Ordering uses `protocolMessage.timestampMs`.
  - `applyMessageEdit` is idempotent via a WHERE-clause guard. It returns `{applied, stale, missing, text, preview, chat_id}`, so the caller can tell "applied" from "older edit ignored" from "target not found".
  - Unrecognized wrap shapes are captured to the edit-debug JSONL (§21) for diagnosis.
- **Outbound edit ownership + mentions** (`sessionManager.editMessage` + `/messages/:chatId/:msgId/edit` in `company-routes.js`): the edit is a Baileys `edit` send within WhatsApp's ~15-min window. **Only the portal user who sent the message may edit it** — `editMessage` compares `messages.replied_by_user_id` to the acting `req.user.id` and throws **403** on mismatch (admins are NOT exempt; the shared inbox shows every agent the same outbound row). The frontend `EditModal` gate mirrors it (`m.senderId === user.id`, `senderId` comes from `replied_by_user_id`) so the affordance only appears on your own rows. Mentions survive the edit: the box shows `@Name` (resolved from the stored `@<digits>` wire form via `m.mentions`) and on save the frontend reconstructs the wire text. `editMessage` then re-derives `mentionedJid` **backend-side by re-resolving the edited wire text through `resolveMentionsForText`** (the same resolver the send/socket path uses — **frontend-independent**, so it re-tags even when a stale client sends no `mentions`; any caller-passed jids whose `@<digits>` token survives are merged in too). **Must be attached as Baileys' `mentions` shorthand, NOT a top-level `contextInfo`:** in `generateWAMessageContent`, `mentions` is applied to the inner text message BEFORE the `edit` wrap (so mentionedJid lands in `editedMessage.extendedTextMessage.contextInfo` where WhatsApp reads it), whereas a top-level `contextInfo` is merged AFTER the wrap onto `protocolMessage` and ignored → recipient sees a bare `@<number>`.
- **Group mention names**: `getMessages` / `getAllChats` / `getChatById` (read path) and `resolveMentionsForText` (live socket-emit path) chain three lookups — `contacts@lid` → `group_metadata.participants` PN → `contacts@s.whatsapp.net`, then fall back to participant `name`/`verifiedName`/`notify`. Keep the read-path and emit-path chains identical or an optimistic bubble will paint a different name than the REST refetch.
- **Optimistic mention dedup** (`sendText` in `ChatPanel.tsx` ↔ `mergeIncoming` in `useMessages.ts`): a freshly-sent mention's optimistic `local-*` bubble stores the WhatsApp-**wire** text (`@<digits>`) — NOT the display `@Name` — plus a resolved `mentions` array. `mergeIncoming` collapses the WhatsApp echo onto the pending bubble by **exact text**, and the echo carries the wire form; storing `@Name` there flashed a duplicate "ghost bubble" for 1-2s until reconcile/refetch cleared it. The bubble still renders `@Name` (MessageBodyText resolves the `@<digits>` token via `mentions`). Keep the optimistic and echo text in the SAME (wire) form or the ghost returns.
- **Outbound mentions:** WhatsApp tags a person only when the text holds `@<digits>` **and** the JID rides `mentionedJid`; the portal draws `@Name` either way, so a missing JID looks fine here and plain on the phone. Fresh sends go through `_resolveOutgoingMentions` (`sessionManager.js`): `@Name` → wire token from the composer's picked `mentions` (an already-wire `@<digits>` of a picked mention counts too, e.g. the client's retry) and, in groups, the chat's known senders. `sendText` attaches `contextInfo.mentionedJid`; `sendMedia` rewrites the caption and passes Baileys' `mentions` shorthand, kept in the outbox entry for replay. `/send/media` takes `mentions` as a JSON-string form field (`parseWaMentions`). Where only stored wire text is left — `/send/retry` of a dead-lettered text or caption, and forwards — `_mentionJidsFromWireText` re-derives the JIDs; media forwards must pass them as `mentions` because Baileys' forward builder wipes the caption's `contextInfo`. Captions, retries and media forwards went out untagged before 2026-11-10.
- **"@all" tags everyone in a group:** any whole-word `@all` (any case) in a group text, caption or edit makes the backend set WhatsApp's mention-everyone flag (`mentionsEveryone()` → `contextInfo.nonJidMentions = 1`, or Baileys' `mentionAll` for media/edits; kept through the outbox and `/send/retry`). DMs and words like "@allowance" don't count. The group picker lists "all" first (`MENTION_ALL` in `useGroupParticipants`, no JID); being in `nameSet` also makes bubbles highlight `@all` (`renderTextSegment` matches whole names, any case).
- **Replies with a file or voice note:** `/send/media` and `/send/voice` take `quoted` (JSON-string field `{ id, chatId, sender? }`, `parseQuotedField`); `sendMedia` attaches `_quoteContext()` (the same `stanzaId` / `participant` / `quotedMessage` sendText builds), which Baileys merges with the caption's `mentions`. A quote of your own message names this account (device-less `sock.user.id`) as `participant`, never the row's `sender` (history rows can hold the group JID there); in the UI such quotes read "You" (`authorNameById`), and a document's quote shows its file name (`replyPreview`). The outbox entry keeps only the `quoted` reference and rebuilds the quote on replay. In `ChatPanel`, every attach path (Audio sends at once; Photos & videos, Document, the gallery's "+" and paste stage first) and the voice recorder (`replyToRef`, its `onstop` is a stale closure) take the open `replyTo` (first file only) and clear it.
- **A sent message's pushName is the company's own name, never the customer's.** Only inbound messages may write a 1:1 contact's `push_name` / chat name (the `!norm.fromMe` guard in `_persistIncomingMessage`'s live push-name block). Without it every chat the company wrote to from its phone was renamed after the company ("New"). Rows written before 2026-11-10 are fixed by `backend/scripts/repair-self-pushname.mjs` (dry run by default, `--apply` to write; run once on the VPS after deploying). Contact info's header uses the chat list's order (custom → push → saved → verified → notify), so one chat shows one name. **Rename** (Contact info → `PUT /contacts/:chatId/name`, sets `custom_name`, which wins everywhere) is admin + operator since 2026-11-10; it was admin-only while the button showed for everyone, so employees' renames failed silently. The button is hidden for viewers and a failure shows a toast; group-member renames stay admin-only.
- **A quote's author comes from the original message when it is loaded** (`authorNameById` → `QuotedBlock`): the server's `quoted.senderName` (`getMessages`, keyed on `quoted_sender`) is often the person's LID alias, whose contact row still holds their old WhatsApp name after a portal rename saved on the phone JID ("vc" vs "Rishi"). Only when the original isn't loaded does the server name (then the digits harvest) apply, so an old, unloaded original can still show the old name; fixing that needs `getMessages` in grep-proof `db.js` to resolve via the original row's sender.

### 6.7 Dead-letter queue (`dlq.js`)
Single-writer JSONL at `$DLQ_DIR/inbound.jsonl`. `_persistIncomingMessage` catches any persistence error (DB down, pool exhaustion) → `writeToDlq({sessionId, rawMessage, error})`. `writeToDlq` never throws back — a DLQ-write failure logs `dlq_write_failed_critical` but the Baileys event handler must not crash. `replayDlq(sessionManager)` runs once 15s post-Phase-4 and every `DLQ_REPLAY_INTERVAL_MS` (default 5min) — covers DB-recovers-after-boot. Replay is **not** unbounded: after `DLQ_MAX_ATTEMPTS` (50) replays or `DLQ_MAX_AGE_MS` (30 days) in queue, an entry is archived to `inbound.dead.jsonl` with `archivedReason: max_age|max_attempts` — the inbound mirror of the outbox's dead-letter. `scripts/dlq-recovery-test.mjs` exercises the path.

### 6.8 Health detector (`health-detector.js`)
`detectSessionHealth` / `detectAllSessionHealth` form a pure-read drift detector. They return `ok | credsless_connected | logged_out_pending_repair | stale_event_loop`, surfacing three misalignments faster than the watchdog:
- creds are gone but the DB says connected;
- the account was unlinked during an outage;
- a half-open socket is about to fire.

The detector **never mutates**. It is exposed only through:
- admin-only `GET /api/system/health` (fields `sessionHealth` and `drifted`);
- `POST /api/whatsapp/repair`, which acts on its result (§7.1).

There is no `/api/wa/company/health` and no `/api/system/wa-health`.

Its `AUTH_DIR` fallback is `process.cwd()/auth`. With `AUTH_DIR` unset and a cwd other than `backend/`, every session reports `credsless_connected`, and `/repair` would then wipe it.

### 6.9 Historical repair jobs
- `name-repair.js` — harvests recent `push_name` per `messages.sender` JID into `contacts` so read-time COALESCE resolves group bubbles saved before group-participant persist landed. Idempotent, keyset-paginated, never overwrites saved/custom names.
- `group-lid-backfill.js` — one-shot fix flipping group `messages.sender` rows stored as `<digits>@lid` to PN using `group_metadata.participants[]`; upserts both PN- and LID-keyed contacts. `DRY_RUN_GROUP_LID_BACKFILL=1` gates writes; marks `app_migrations` so it runs once per session.
- Both jobs run from Phase 4, per session:
  - Name repair runs at +30 s. `isNameRepairRunning(sessionId)` / the module-level `_running` set guard against re-entry.
  - The group backfill runs at +45 s.

### 6.10 Outbound send queue (`outbox.js`)
The outbox is the **outbound** counterpart to the DLQ, and the two never share state:
- DLQ: inbound messages whose persistence failed.
- Outbox: outbound sends that couldn't reach the Baileys socket.

`sessionManager.sendText` / `sendMedia` may be unable to deliver right now: the session is mid-reconnect, there is no live socket, or `sock.sendMessage` threw transiently. In that case they call `enqueueOutbox` **instead of throwing**. The entry carries everything needed to re-issue the send with the **same message id**, so the eventual WA echo dedups via the `(session_id, chat_id, id)` PK.

- **What exists in Postgres while queued:**
  - Text: the PENDING `messages` row is already inserted.
  - Media: no row is written while queued. The row appears with the WA echo, or as a failed placeholder at dead-letter.
  - Only image/video/document/audio payloads are queueable. Contact (vCard), location and forward payloads still throw 503 when offline.
- **Storage:** append-only JSONL at `$DLQ_DIR/outbox.jsonl` (dead-lettered to `outbox.dead.jsonl`); queued media buffers copied durably to `$UPLOAD_DIR/outbox/` so a media send survives a restart after the multer temp file is gone. Same atomic tmp-rename, single-writer discipline as `dlq.js`.
- **Drain:**
  - Call chain: `manager._drainOutbox()` → `drainOutbox(manager)` → per entry, `manager._executeQueuedSend` / `_failQueuedSend` (in `sessionManager.js`).
  - Each session's `onConnected` hook kicks a drain of the **whole** outbox, across all sessions.
  - `server.js` calls `drainOutbox(sessionManager)` as the backstop: one-shot 20 s post-boot, then every `OUTBOX_DRAIN_INTERVAL_MS` (default 30 s).
  - Entries for a **disconnected** session are skipped without spending an attempt, so a multi-hour outage can't exhaust the retry budget before a single real send was tried.
- **Backoff + death:** connected-but-failed retries use exponential backoff with ±20% jitter (`OUTBOX_BASE_BACKOFF_MS` 2s → `OUTBOX_MAX_BACKOFF_MS` 60s, mirroring reconnect backoff). After `OUTBOX_MAX_ATTEMPTS` (8) connected failures or `OUTBOX_MAX_AGE_MS` (24h) in queue, the entry is archived and the row stamped `send_failed_at` so the UI shows a failed bubble with a retry affordance.

### 6.11 Weekend large-media sweep (`media-sweeper.js`)
This is the **disk-pressure** counterpart to `scripts/media-cleanup.js`, and works on a different axis:
- `media-cleanup.js` sweeps `<repo-root>/uploads/{images,videos,audio,documents}` by **age**. Its root is hard-coded, it ignores `UPLOAD_DIR`, and it only deletes allow-listed extensions.
- The media sweeper sweeps `MEDIA_DIR` by **size**.

It is wired into Phase 4 as a plain `setInterval` (`MEDIA_SWEEP_TICK_MS`, default 15 min) calling `mediaSweepTick(MEDIA_DIR)`. This is the same wall-clock-tick idiom as the news scheduler and the SLA aggregator, with no cron or Redis. `server.js` owns the resolved `MEDIA_DIR` and passes it in; the sweeper never guesses the path.

- **Off-hours only, by design.** `inSweepWindow()` gates on `MEDIA_SWEEP_DAYS` (default `0,6` = Sun/Sat, `Date#getDay`) **and** `MEDIA_SWEEP_HOUR` (default 18, server-local). A day's run is claimed once, so the 15min tick can't re-sweep.
- **Never blocks the event loop, never throws.** Files are unlinked one at a time with a `MEDIA_SWEEP_PACING_MS` (25ms) pause between them, so Baileys / Socket.IO / inbound persistence keep their timeslice. Every failure (locked file, EACCES, DB reset) is logged and skipped — the interval must survive it.
- **What happens to the message row: it is NOT deleted.** `media_url` is nulled and `media_downloaded` reset to false — byte-identical to the state of a never-fetched message, so the bubble renders the normal "tap to load" tile and re-downloads on demand. **Caveat that sets the floor:** that re-download only works inside WhatsApp's ~14-day media-URL TTL, which is exactly why the sweeper refuses anything newer than `MEDIA_SWEEP_MIN_AGE_DAYS` (14).
- **Allow-list, not block-list.** Only `MEDIA_SWEEP_EXTS` (archives + video: `.zip,.rar,.7z,.tar,.gz,.apk,.exe,.iso,.mp4,.mov,.mkv,.webm,.avi`) over `MEDIA_SWEEP_MIN_BYTES` (20 MiB) are candidates; an unrecognised extension is left alone rather than guessed at. Cheap documents (pdf/docx/txt) are intentionally absent. The `avatars/` tree is excluded **structurally** (not by size) — re-fetching avatars costs a round trip per contact.
- **Path safety:** the root is `realpath`'d once at start and every candidate compared against it (`media_sweep_skip_outside_root`), same discipline as `assertUnderMediaDir`.
- **Manual runner:** `backend/scripts/media-sweep.js` (`--dry` / `MEDIA_SWEEP_DRY_RUN=1`) — for dry-running before trusting the schedule, and for reclaiming disk mid-incident without waiting for the weekend. Safe to run alongside the live backend.

### 6.12 Voice notes / PTT (`voice.js`)
True WhatsApp push-to-talk requires **Opus-in-Ogg** (`audio/ogg; codecs=opus`); browsers (Chrome MediaRecorder) only produce **Opus-in-WebM**. Sending WebM bytes with an Ogg label is what triggers WhatsApp's "something is wrong with the audio file". `transcodeToWhatsAppVoice` (called from the company voice-send route in `company-routes.js`) remuxes WebM/Opus → Ogg/Opus (mono, ~24kbps, voip profile) via the bundled **`ffmpeg-static`** binary (no system install; ships a Linux binary for the VPS), and derives `seconds` + a 64-byte `waveform` so the bubble renders as a native voice note. Waveform/duration are best-effort — failure logs `voice_waveform_failed` / `voice_duration_failed` and WhatsApp draws generic bars. Scoped to the voice path only; touches no text/media/queue/session logic.

If the transcode itself throws (`voice_transcode_failed`), the route only logs it and **still sends** the raw WebM bytes labelled `audio/ogg; codecs=opus`. The send is not aborted, and WhatsApp may show its corrupt-audio error.

The browser recorder also needs `Permissions-Policy: microphone=(self)` from `next.config.js`.

---

## 7. WhatsApp HTTP surface — many routers, one engine

| Router (base path) | File | Role | Notes |
|---|---|---|---|
| `/api/wa/company` | `company-routes.js` | **primary surface** | Single global pairing: everyone reads, admin pairs/disconnects, admin+operator send. Also `/connection-events` (admin), `/search`, `/chats/:chatId/messages/search`, `/sync` + `/recover-missing`, and per-chat prefs. |
| `/api/wa/company/collab` | `collab-routes.js` + `collab.js` | multi-agent locks, internal notes, agent activity, teammate @mentions | The lock is **advisory**: TTL 90 s (`LOCK_TTL_MS`), acquired via REST on chat open, refreshed only by `agent:typing{isTyping:true}` / `agent:lock op=refresh`. There is no periodic heartbeat. Sends always go through, and **no override audit row is written**. |
| `/api/wa/company/support` | `support-routes.js` | support-CRM | Claim/unclaim, assign (admin), status (`open\|in_progress\|resolved\|closed`, CHECK-constrained), tags (8-color palette, app-validated by `TAG_COLORS`), bulk (`claim\|release\|status\|tag\|untag` in one transaction; no mute). |
| `/api/wa/company/canned` | `canned-routes.js` | canned replies | `user_id IS NULL` = org-shared; `user_id=self` = private; PATCH/DELETE for owner or admin. |
| `/api/wa/company/profiles` | `profile-routes.js` | per-(session,jid) `customer_profiles` | survives WhatsApp address-book resets. PUT upsert (admin+operator), DELETE (admin). |
| `/api/wa/company/export` | `export-routes.js` | CSV transcript export | streams in 1k-row pages, no on-disk staging; CSRF-protected. |
| `/api/wa/company/lists` | `chat-list-routes.js` | custom chat lists | Private per user, scoped to the session; GET (with `chatIds`), POST `{name, chatIds}`, PUT `{name?, chatIds?}` (replaces members), DELETE. Names unique per user case-insensitively (409), max 40 chars, 20 lists, 1000 chats each. Members have no `session_id`; every query goes through the owning `chat_lists` row. |
| `/api/wa/sessions` | `routes.js` | legacy per-user sessions | back-compat; shared-inbox UI doesn't use it. |
| `/api/whatsapp/{resync,recover,repair}` | `maintenance-routes.js` | admin resync/recover + admin repair | resync/recover: admin + CSRF, one per-admin bucket shared with `/api/wa/company/{sync,recover-missing}` (`wa-maint`, 1 token / `WA_MAINT_COOLDOWN_S`, 900 s). `repair`: admin + CSRF, destructive. |
| `/api/system/health` | `routes/system.js` → `health-detector.js` | drift detector surface | admin-only; returns `sessionHealth` + `drifted`. |

**Claim vs lock (don't conflate):** a *claim* is persistent ownership (`chats.claimed_by_user_id`). A *lock* is a transient 90 s typing lock in `conversation_locks`, refreshed by typing but not by viewing. A user can hold a claim on a chat another agent is currently typing in.

### 7.1 Router details
- `/api/wa/company` (`src/whatsapp/company-routes.js`) — **primary surface**. Single global pairing; everyone reads, admin pairs/disconnects, admin+operator send. UI uses this exclusively.
- `/api/wa/company/collab` (`src/whatsapp/collab-routes.js`): multi-agent locks, internal notes, agent activity.
  - **Lock:** advisory; sends always go through. TTL is 90 s (`LOCK_TTL_MS`).
    - `useChatLock` acquires it once via REST `POST /collab/locks/:chatId`, about 1 s after the chat opens.
    - Only `agent:typing{isTyping:true}` or `agent:lock op=refresh` refresh it. `LOCK_HEARTBEAT_MS` (30 s) is defined, but no periodic heartbeat exists.
    - The lock therefore lapses 90 s after the last keystroke, even while the chat stays open.
    - No `lock_override_send` audit row is written, although comments and the `ContactInfoPanel` renderer mention that kind.
  - **Teammate @mention alert path:** a second, deliberate notification channel outside the `service.js` gate.
    - Note mentions (inside `POST /notes/:chatId`) and `POST /mention-notify` emit `note:mention` / `chat:mention` directly to `user:<id>` rooms (plus `NOTE_ADDED` / `NOTE_DELETED`). A ticket note's mentions emit `ticket:mention` the same way (§14.1).
    - `GET /chat-members/:chatId` scopes the mention picker to agents who worked the chat (`getActiveChatAgents`).
    - The frontend `NotificationProvider` gives each mention its own DND-gated chime/popup and a per-chat `mentionUnreadByChat` pill.
  - **Pending attribution:** `collab.js` also hosts the registry (`registerPendingAttribution` / `consumePendingAttribution`) that race-proofs `replied_by_user_id` stamping on outbound sends.
- `/api/wa/company/support` (`src/whatsapp/support-routes.js`, Phase 2A): the support-CRM surface.
  - **Claim**: persistent ownership, distinct from the transient typing lock. Also unclaim.
  - **Assign**: admin-only reassign of the claim; records `chat_assigned`.
  - **Status**: `open|in_progress|resolved|closed`, CHECK-constrained; re-opening is allowed.
  - **Tags**: CRUD on `tags` (create: admin+operator; rename/delete: admin), apply/remove via the `chat_tags` m2m. The 8-color palette is app-validated by `TAG_COLORS`.
  - **Bulk**: multi-row `claim|release|status|tag|untag` in one transaction. There is **no mute op**, despite the stale header comment.
  - **Per-chat mute is not on this router.** It is `PUT /api/wa/company/chats/:chatId/prefs` in `company-routes.js`, writing the per-user `chat_user_prefs` row (§8).
  - **Emits:** claim / unclaim / assign / status / bulk emit `chat:update` to `wa:<sessionId>` and record an `agent_activity` row. Tag apply/remove emit `chat:update` only. Tag CRUD emits nothing.
- `/api/wa/company/canned` (`src/whatsapp/canned-routes.js`, Phase 2B) — canned replies. `user_id IS NULL` = org-shared (admin-curated); `user_id = self` = private. PATCH/DELETE allowed for owner OR admin; `POST /:id/use` bumps a usage counter. Composer matches on `/shortcut` prefix.
- `/api/wa/company/profiles` (`src/whatsapp/profile-routes.js`, Phase 2B) — per-`(session,jid)` `customer_profiles` row that survives WhatsApp's address-book resets. PUT upsert (admin+operator), DELETE (admin only).
- `/api/wa/company/lists` (`src/whatsapp/chat-list-routes.js`) — the user's own named chat lists behind the "+" chip under the chat search. The inbox (`WhatsAppWidget` + `inbox/ChatFilterChips` + `inbox/ChatListDialog`) shows chips **All / Unread / Groups / my lists / +**: Unread and Groups filter client-side from the per-user unread map (`useNotification().unreadByChat`, falling back to `chats.unread`); counts are unread chats (Groups = groups with unread), taken from the current archive view; the open chat stays visible under Unread after it is read. Clicking the active list chip (or right-clicking any list chip) edits it; delete re-confirms with `useConfirm`. Pinned chats still sort first; tag chips (`FilterBar`) and search combine with the chip filter.
- `/api/wa/company/export` (`src/whatsapp/export-routes.js`, Phase 3H) — `POST /chat/:chatId` streams CSV transcript in 1k-row pages (no async job, no on-disk staging). CSRF-protected because the download is an audit-worthy side effect.
- `/api/wa/sessions` (`src/whatsapp/routes.js`) — legacy per-user sessions. Kept for back-compat; shared-inbox UI doesn't hit it.
- `/api/wa/company/connection-events` (in `company-routes.js`) — admin-only read of the `wa_connection_events` audit trail powering `/admin/whatsapp-status`.
- **Drift detector** (`src/whatsapp/health-detector.js`): see §6.8. It is exposed through admin-only `GET /api/system/health` (`sessionHealth`, `drifted`); there is no dedicated WA health route. The unauthenticated `GET /healthz` / `GET /readyz` probes in `server.js` serve uptime monitors (§17).
- `/api/whatsapp/{resync,recover}` (`src/whatsapp/maintenance-routes.js`):
  - **Access:** admin + CSRF (`requireRole("admin")`); the Sync & Recovery page is hidden from everyone else.
  - **Rate limit:** one per-admin bucket (scope `wa-maint`, 1 token per `WA_MAINT_COOLDOWN_S`, default 900 s, raised from 120 s on 2026-08-17 after a resync caused a multi-hour outage), shared with `POST /api/wa/company/{sync,recover-missing}`, so a resync spends the admin's recover token too. The limiter runs **before** `requireCsrf`, so a request missing its CSRF token still spends the token.
  - **Emits:** `history_updated` to `wa:<sessionId>` on success, so connected clients refetch.
- `POST /api/whatsapp/repair`, on the same router, is **admin-only + CSRF, and destructive**. It is driven by `detectSessionHealth`:
  - For `credsless_connected` / `logged_out_pending_repair` it calls `sessionManager.destroy()`, which wipes Baileys creds, chats, messages and contacts and resets the row to `pending` for a fresh QR pair.
  - For `stale_event_loop` it only forces `sock.end()` to trigger a reconnect.
  - It emits `wa_alert` (`manual_repair_kickoff`) to `role:admin` and records a `manual_repair` connection event.

### 7.2 Manual history sync: one engine, several triggers
1. **`POST /api/wa/company/sync`** (admin only, `wa-maint` limiter, `requireCompanyConnected`):
   - Walks the top N chats by recency (body `chats`: default 20, max 100; `perChat`: default 50, max 200) and calls `sock.fetchMessageHistory(perChat, oldest.key, oldest.ts)` for each.
   - Results land via `messaging-history.set` → `_persistIncomingMessage`, and duplicates are dropped by the PK. Concurrent runs get 409.
   - `POST /api/wa/company/recover-missing` is an undocumented alias on the same engine; it and `/sync` are admin-only and spend the shared `wa-maint` token.
   - Every run is recorded in `wa_sync_logs` (`trigger`, `started_at`, `chats_added`, `messages_added`, `contacts_added`, `status`).
2. **Auto-backfill:**
   - A 12 s timer is armed on **every** `connection === "open"`: pairing, reconnects and boot resume, guarded per connection cycle.
   - It runs `runManualSync({cutoffDays:7, perChat:200, throttleMs:200})` over all anchored chats (`auto_backfill_started` / `_failed`).
3. **`POST /api/whatsapp/{resync,recover}`** (any authed user + CSRF):
   - UI: the `/sync` page ("Sync & Recovery" in the sidebar; these used to be Topbar pills).
   - `resync` covers 20 chats × 50 with no cutoff. `recover` covers 50 chats × 100 with a 7-day cutoff.
   - Both share the `wa-maint` bucket and emit `history_updated` on success.
   - The admin-only avatar-reload button (`RefreshCw`) in the ChatPanel header reuses `resync` with `refreshAvatars`.
   - Nothing in the frontend calls `/api/wa/company/sync`.

---

## 8. Data layer (PostgreSQL)

PostgreSQL is the **source of truth**. There is **no migration tool** — every schema is created on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER TABLE … ADD COLUMN IF NOT EXISTS` inside the matching `init*Schema` function. Schema changes go through those functions; do not introduce a runtime migration without re-architecting boot.

### Tables (by domain)

**Auth & audit**
- `auth_users` — accounts (username, bcrypt+pepper hash, role, status).
- `auth_sessions` — server-side sessions (httpOnly cookie `portal_session`). TTLs default to ~10 years; cookie `Max-Age` ~400 days. No idle expiry by default.
- `auth_login_attempts` — login-lockout tracking.
- `audit_log` — mutating-action audit trail. `AUDIT_RETENTION_DAYS` appears in `.env.example`, but **no code reads it**: there is no pruning job.

**HR / presence / activity**
- `hr_employees`, `hr_departments` — directory. Removing an employee is two steps: `POST /api/employees/:id/archive` terminates (status `terminated`, login disabled, sessions revoked), then `DELETE /api/employees/:id` (terminated only, 409 otherwise) deletes permanently. That never hard-deletes `auth_users` (its cascades would wipe the person's issues, comments, canned replies and any WhatsApp session they own): `deleteTerminatedEmployee()` renames the login to `<username>~deleted-<id>` (freeing the unique `username_lc`; the email is already free once terminated) and sets `auth_users.deleted_at`. Every list filters `deleted_at IS NULL`: the employee queries (`BASE_JOIN` + the count), `/api/users`, the presence list and Credentials provisioning/Access. History keeps the same user id.
- `hr_roles` — custom employee roles (`name` + case-insensitive unique `name_lc`, optional `description`, `color` from the 8-name tag palette, `created_at`, `created_by`), referenced by the nullable `hr_employees.role_id` (`ON DELETE SET NULL`). A label only: access stays `auth_users.role`. Routes `GET|POST /api/employees/roles`, `PATCH|DELETE /api/employees/roles/:id` (`hr/routes/roles.js`, mounted inside the employees router before `/:id`; reads any signed-in user, writes admin + CSRF; audit `employee_role.created|updated|deleted`). DELETE unassigns every employee with the role and deletes it in one transaction, answering `{ ok, unassigned }`; the list's `employee_count` is that number. `GET /api/employees` takes `role_id=<id>|none`, and `q` also matches the role name. UI only on the Employees page: **Manage roles** (`components/employees/ManageRolesDialog.tsx`), the ROLE column and **All roles** filter, and a Role select on New employee and the edit form.
- **Role members:** `POST /api/employees/roles` also takes `employee_ids`, and `PUT /api/employees/roles/:id/members { employee_ids }` (admin + CSRF) makes them exactly the role's current members, in one transaction: ticked people move from their old role (one role each), unticked ones are unassigned, terminated employees are left alone and can't be added (400 `field: "employee_ids"`). Audit `employee_role.members_set` with added/removed ids. UI: the People picker (`components/employees/MemberPicker.tsx`) in Manage roles, on the new-role form and on each role's edit panel ("N people" opens it). The Role select on the edit form and on New employee ends in "+ New role…" (`components/employees/SelectWithCreate.tsx`), which creates the role via `POST /api/employees/roles` and selects it.
- **Admin edit** (`PATCH /api/employees/:id`, admin + CSRF): the edit form on `/employees/[id]` (the list's Edit action opens it as `?edit=1` and returns to the list after saving) sends name, email, phone, role and status; `updateEmployeeAdmin` writes and audits (`employee.updated`, `changed: [...]`) only what differs, and leaves omitted fields as they are. Department and manager are no longer shown anywhere on the Employees pages (list columns, department filter, mobile card, edit form, 2026-11-04); the columns, `/api/departments` and the API fields remain, so stored values survive an edit. An optional `password` (blank = unchanged) is checked by `validatePasswordPolicy` (12–24 chars, 3 of 4 classes), hashed by `hashPassword` in the same transaction, then every session of that login is revoked (`revokeAllForUser`, which now also evicts the session cache), their sockets are disconnected and login lockout cleared; audited as `user.password_reset` with no value. Errors carry `field` so the form shows them inline; an email used by another active employee is 409 `field: "email"`.
- `hr_activity_log` — admin activity events (also socket-emitted to `role:admin`).
- `user_presence`, `user_presence_log` — online/offline tracking (90-day log retention).

**WhatsApp core**
- `whatsapp_sessions` — one row per session (status, phone, timestamps). FK target for everything below.
- `chats` — PK `(session_id, chat_id)`. Support-CRM columns: `claimed_by_user_id`, `claimed_at`, `status`, `resolved_at`, `resolved_by_user_id`; plus `avatar_url`, `custom_name`. Per-chat mute is **not** here (see `chat_user_prefs`).
- `messages` — **PK `(session_id, chat_id, id)`** (the idempotency guarantee). Columns include `from_me`, `sender`, `type`, `text`, `media_url`, `timestamp`, `reactions`, edit fields, `replied_by_user_id`.
- `contacts` — PK `(session_id, jid)`. JID → name resolution (`name`, `custom_name`, `push_name`, `verified_name`, `notify`, `phone`, `avatar_url`, `tags`, `pinned`, `important`, `muted_until`); holds `@lid` mappings for in-group display.
- `group_metadata` — PK `(session_id, group_id)`. `participants` JSONB (each with `jid`, `pn`, `name`, `isAdmin`) — the source for LID→PN resolution and mention names. `pn` comes from Baileys 7's `participant.phoneNumber` (LID-addressed groups) or `participant.id` (phone-addressed); `normalizeGroupMeta` used to read a non-existent `participant.jid`, so every row had `pn: null` and Group Info showed "WhatsApp user ####". `_hydrateGroups` now stores every participating group's metadata on connect, and `_indexGroupMetaParticipants` accepts both the stored and the raw Baileys shape. Group Info flags the company number with `isSelf` ("You") and fetches member photos by the phone JID.
- `wa_sync_logs` — every history-sync run (`trigger`, `started_at`, `chats_added`, `messages_added`, `contacts_added`, `status`).
- `wa_connection_events` — connection audit trail (powers `/admin/whatsapp-status`).
- Table creation: `contacts` is created by `initSchema` in `backend/db.js`. `backend/src/whatsapp/db.js` creates only `whatsapp_sessions`, `group_metadata` and `wa_sync_logs`; for contacts it holds only custom-name/phone query helpers.

**Collaboration & support-CRM**
- `conversation_locks` — PK `(session_id, chat_id)`. Advisory typing-lock; `user_id`, `acquired_at`, `expires_at`, `refreshed_at` (TTL 90 s).
- `agent_activity` — append-only audit (`kind ∈ typing|viewing|send|lock_acquired|lock_released|note_added`, `payload` JSONB).
- `internal_notes` — per-`(session,chat)` agent annotations.
- `chat_user_prefs` — PK `(session_id, chat_id, user_id)`. Holds:
  - per-user mute (`muted_until`);
  - pin/archive flags;
  - `last_read_ts`, the per-user unread marker (fallback: `notification_settings.unread_baseline_ts`).

  Written by `PUT /api/wa/company/chats/:chatId/prefs` (plain auth, no role gate). Bulk-read via `GET /chats/prefs/all`.
- `message_pins` — PK `(session_id, chat_id, message_id)`; `pinned`, `action_ts`, `expires_at`, `actor_jid`, `actor_user_id`. WhatsApp message pins (§12.8). `message_stars` — PK `(session_id, chat_id, message_id, user_id)`; per-user stars. Both in `whatsapp/message-marks.js`, created from `initCollabSchema`.
- `tags` + `chat_tags` (m2m). `tags.color` is `TEXT NOT NULL DEFAULT 'gray'` with **no** DB CHECK. The palette `gray|red|orange|yellow|green|blue|purple|pink` is enforced only by `TAG_COLORS` in `support-routes.js`, which returns 400 `invalid color`.
- `canned_replies` (org-shared `user_id IS NULL` + per-user).
- `customer_profiles` — PK `(session_id, jid)`; `display_name`, `company`, `email`, `custom_fields` JSONB.
- `agent_sla_daily` — PK `(user_id, date)`; `first_response_avg_ms`, `resolution_avg_ms`, `chats_claimed`, `chats_resolved`, `messages_sent`. **Unused since 2026-11-17:** the admin Agent Performance dashboard (`/admin/agent-performance`, `/api/admin/agent-performance`) and its nightly aggregator (`computeAgentSlaDaily`) were removed on request; `initSchema` still creates the table and its old rows stay, but nothing writes or reads it.
- `app_migrations` — PK `name`; marks one-shot backfills/repair jobs as done.

**Notifications & push**
- `notification_settings` — per-user prefs (sound, desktop, volume, mute-until, quiet-hours, and `time_zone`: the IANA zone the quiet hours were set in).
- `push_subscriptions` — per-endpoint Web Push rows (with `user_agent`).
- `device_push_tokens` — one row per Android app install (FCM `token` UNIQUE, `fail_count`).

**Issues & news**
- `issues` + `issue_comments` — internal Issues board (§14).
- `news_sources` (+ throttle columns `last_fetch_at`, `cooldown_until`, `fail_streak`), `news_events`, `news_groups`, `news_deliveries` — Forex News (§15).

### `safeText` (`backend/db.js`, module-private)
`safeText` strips only NUL bytes and unpaired UTF-16 surrogates, which Postgres UTF8 rejects. The old strip-above-U+00FF guard (for WIN1252 databases) is retired because the prod DB is confirmed UTF8. `NON_LATIN1_RE` is retained but unused, so emoji, Hindi and Chinese persist, and reaction emoji are safe.

Create the DB as UTF8 (§18.3) and verify with `SELECT pg_encoding_to_char(encoding) FROM pg_database WHERE datname='wa';`.

`backend/db.js` contains literal NUL / Latin-1 bytes in these regexes, so it is not valid UTF-8. grep tools return nothing for it; read it with `:raw` and line ranges.

### Performance knobs
`PG_POOL_MAX` (20), `PG_STATEMENT_TIMEOUT_MS` (15000), `PG_IDLE_TX_TIMEOUT_MS` (30000), `PG_CONNECTION_TIMEOUT_MS` (30 s), `PG_SSL` / `PGSSLMODE`, `SESSION_CACHE_TTL_MS` (15000), `SESSION_CACHE_MAX` (5000), `SYNC_IDLE_MS` (60000).

---

## 9. Realtime (Socket.IO)

Socket.IO with `connectionStateRecovery` (2 min buffer). Auth is read from the session cookie in an `io` middleware in `server.js`. The client never picks the session id for the shared inbox — the server derives `wa:<id>` from the company session row.

### Rooms

| Room | Joined by | Receives |
|---|---|---|
| `user:<userId>` | every connected client | `note:mention` / `chat:mention` (teammate @mention alerts from collab-routes); `ticket:mention` (tagged in a ticket note, §14.1); `message-update` for delete-for-me (`deletedForUserIds`); `notification_settings` (the user's saved prefs, after every `PATCH /api/notification-settings`); `stars:changed` (`{ chatId, messageId, starred }`, §12.8) |
| `role:admin` | admins | QR codes, admin broadcasts, `activity:update`, `wa_alert` |
| `wa:<sessionId>` | every authed client (auto-joined to the **company** session) | `status`, `ready`, `qr`, `reset`, `chats`, `chat:update`, `message`, `new_message`, `message-update`, `new_notification`, `sync:start/progress/complete`, `group_updated`, `group_members_updated`, `history_updated`, `avatar:updated` (+ legacy `contact_avatar_updated`), `contact_updated`, `repair:progress` / `repair:complete`, `AGENT_ACTIVE`, `AGENT_TYPING`, `LOCK_ACQUIRED`, `LOCK_RELEASED`, `NOTE_ADDED` / `NOTE_DELETED`, `ticketing:changed` (`{ ids }`, §14.1), `chat:pins` (`{ chatId }`, §12.8), and `wa:typing` (contact typing/recording, from Baileys `presence.update` via `_onPresenceUpdate`; distinct from the teammate-side `AGENT_TYPING`) |
| *(every socket)* | `io.emit` | `presence:update` |

`new_notification` goes through `WhatsAppSession#emit`, which is overridden to `io.to(this.room)`, i.e. `wa:<id>`.

Support-CRM claim, assign and status changes, and tag apply/remove, all re-use `chat:update` with the freshly-joined row. They surface as in-place patches via `applyDelta`; there is no separate `chat:claimed` event. Tag create/rename/delete emit nothing.

### Client → server inbound events
Socket handlers live in `server.js`'s `io.on("connection")`:
- `presence:active_chat` → sets `socket.data.activeChatId` (drives OS-push active-chat suppression) **and** calls `sessionManager.subscribePresence(sid, chatId)`. The subscribe is load-bearing for `wa:typing` on chats outside the boot-time top-N.
- `agent:typing` → when `isTyping` is true, refreshes the collab-lock TTL. Emits `AGENT_TYPING` with `until = now + 10 s`.
- `agent:viewing` → emits `AGENT_ACTIVE` only. It does **not** refresh the lock, and the frontend doesn't currently emit it.
- `agent:lock {chatId, op: acquire|release|refresh}` → emits `LOCK_ACQUIRED` / `LOCK_RELEASED`.
- `wa:subscribe` / `wa:unsubscribe` → legacy per-session rooms (owner-checked).

### Presence bridge (`src/realtime/presence-bridge.js`)
The **agreed seam** between `server.js` (owns `io` + `userSockets`) and background services. `bindRealtime({io, userSockets})` is called once after socket setup; consumers use `getOnlineUserIds()`, `isUserOnline(userId)`, `getActiveChatsForUser(userId)`, `isUserActivelyViewing(userId, chatId)`. **Never `require("../../server")` from a service** — it creates a circular import that crashes boot.

> **Event-name note:** older docs used `message:new` / `chatlist:bump`; the code emits `message` / `chats` / `chat:update`. Same semantics; the current names are kept to avoid a frontend rewrite. **Don't rename.**

---

## 10. Auth & RBAC

bcrypt (`bcryptjs`, cost `BCRYPT_COST` default 12) + **server-side pepper** (`AUTH_PEPPER`), httpOnly session cookie (`portal_session`), CSRF **double-submit**. Every mutating route stacks:

```js
requireAuth(), requireSessionOwner()?, requireCsrf(), requireRole('admin'|'operator')?
```

- Middleware location:
  - `requireAuth` / `requireCsrf` / `requireRole` / `rateLimit` live in `src/middleware/`.
  - `requireSessionOwner` is exported from `src/whatsapp/routes.js`.
- The role/CSRF stacking order varies by router. `/send/media` runs `requireAuth → requireRole → sendLimiter → requireCsrf`; news and issues put `requireCsrf` before `requireRole`.
- Login lockout: `src/auth/lockout.js`. Audit: `src/auth/audit.js`. Activity events get `recordActivity()` plus a `role:admin` socket emit.
- Optional admin self-recovery via `AUTH_RECOVERY_SECRET` (≥32 chars); unset disables `/forgot-password`.
- **Sessions don't auto-expire on inactivity** (`src/auth/sessions.js`): default idle/absolute TTLs ~10 years, cookie `Max-Age` ~400 days (Chrome cap). Exits: explicit logout, admin revoke, password change. Tighten with `SESSION_IDLE_MS` / `SESSION_ABS_MS` / `SESSION_COOKIE_MAX_AGE_SECONDS`.
- **Cookie security is decoupled from `NODE_ENV`.**
  - `COOKIE_SAMESITE` defaults to `None` in prod and `Strict` elsewhere. `COOKIE_SECURE` tracks prod. `AUTH_COOKIE_NAME` overrides the cookie name.
  - On plain HTTP the prod defaults silently drop the cookie, producing an infinite `/login?next=` loop.
  - Fix for local dev: `npm run dev` (NODE_ENV unset).
  - Fix for a plain-HTTP same-origin prod host: `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false`.
  - `pm2 … --env development` does **not** help: `ecosystem.config.cjs` has no `env_development` block and hard-codes `NODE_ENV=production`.

### Demo bypass (dev only)
- **Backend** `DISABLE_AUTH=1` (`backend/.env`) is gated on `NODE_ENV !== "production"` in `requireAuth`, `requireCsrf` and the socket middleware.
- **Frontend** `NEXT_PUBLIC_DISABLE_AUTH=1` (`frontend/.env.local`) is **not** NODE_ENV-gated: `AuthGate.tsx` checks only the flag. It only skips client redirects; the backend still enforces auth.

### 10.1 Daily unlock (password today; Face unlock paused)

Security feature (not attendance): each signed-in device passes a check once a day before it can use the portal. `DAILY_LOCK` (`src/face/config.js`) picks how:

- **`DAILY_LOCK=password` (current):** applies to **every** user. A password sign-in that day counts as the day's check (`login`); a session signed in on an earlier day is locked at the reset (after the carry-over below) and the lock screen (`FaceLockScreen`, `faceLock.method === "password"`) shows only the password form (`POST /api/face/unlock-password`). Face templates are ignored (`enrolled: false`, `available: false`), every face route answers 503 `face_disabled`, and the Face unlock UI (Settings item, `/settings/security`, the `/admin/users` columns) hides via `faceUnlockOn()` in `lib/face.ts`.
- **`DAILY_LOCK=face`:** Face unlock as described below; needs a valid `FACE_ENC_KEY`. Paused on 2026-11-16 at the user's request; the code, models and tables stay so it can come back by changing the variable.
- **Empty:** off.

Design, thresholds and rollout: `docs/face-unlock.md`. The rest of this section describes face mode; the gate, the day, the carry-over, the push rule and the Socket.IO handling are the same in password mode.

- **Who it applies to:** users who set it up (Settings → Face unlock, `/settings/security`), plus everyone when an admin turns on "Require Face unlock for everyone" (`/admin/users`). Unenrolled users then get the setup screen; the password always works instead.
- **The day** starts at `FACE_DAY_RESET_HOUR` (5) in `FACE_TIME_ZONE` (Asia/Kolkata), `src/face/day.js`. A session passes today's check when it passed a face check (`face`), a password unlock (`password`) or setup (`enroll`), or **carried over**: it passed yesterday's check and was used within `FACE_IDLE_GRACE_MS` (30 min) of the reset. A carry-over lasts only while the session keeps being used and never carries again. A password sign-in today (`login`) counts only for users without Face unlock: once set up, every new sign-in asks for the face (the push decision follows the same rule). Rows: `face_session_unlocks (sid, unlock_day)`, pruned after 7 days.
- **Scanner UI** (`components/face/FaceCamera.tsx`, `lib/face-mesh.ts`): the camera preview is a biometric HUD (blue tint, grid, corner brackets, a sweeping scan line, a status chip and a step progress bar) with the live MediaPipe face mesh drawn on a mirrored canvas over the video. Colours come only from the scoped `--face-*` tokens in `globals.css` (Tailwind `face-*`). Display only: the mesh never leaves the browser.
- **Gate** (`src/face/gate.js`): `requireAuth()` calls `checkFaceGate()` after `loadSession()`, sets `req.faceLock` and answers **403 `face_required`** (never 401) for a locked session on everything except `GET /api/auth/me`, `POST /api/auth/logout` and `/api/face/{status,challenge,frame,verify,enroll/confirm-password,enroll,unlock-password}`. `/api/auth/me` returns `user.faceLock`. The Socket.IO handshake refuses locked sessions (`face_required`) and a once-a-minute sweep emits `face:required` to sockets whose session turned locked, then disconnects them. `AuthGate` renders `FaceLockScreen` instead of the app tree (no socket, company session or notification providers) and reloads `/me` on any `face_required`.
- **Matching is server-side** (`src/face/engine.js`, onnxruntime-node, models in `backend/models/face/` with licences in its README): YuNet detection + 5 landmarks, SFace 128-d embeddings on an aligned 112×112 crop, MiniFASNet V2 anti-spoofing (class 1 = live). The client (`lib/face-capture.ts`, MediaPipe Face Landmarker self-hosted under `/face/`) only guides the steps and captures frames. **Each step's frame is checked on its own** (`POST /api/face/frame`, `checkStep()` in `src/face/checks.js`): one face, liveness, the head pose against the challenge's centre frame, same person as the centre frame; verify also matches the centre frame against the template at once. An accepted step stays on the challenge and is never asked again; a refused one is retaken alone (12 refusals end the challenge). `POST /verify` / `POST /enroll` then finish from the accepted steps. Up/down (setup only) are not enforced: the 5-landmark pitch is too coarse, and those frames only widen the template; the setup audit row logs their pose deltas for calibration. Challenges: verify `center`, `left` or `right`, `blink` (2 min); enroll the six angles (4 min); bound to the session.
- **Templates** (`face_enrollments`): only embeddings (one per enrollment angle), AES-256-GCM with `FACE_ENC_KEY`, AAD `face:<userId>`, decrypted only in `loadTemplate()`. No images are stored and no endpoint returns embeddings or scores. Setup checks the password first (`POST /api/face/enroll/confirm-password`, valid 10 min for that session, in memory); until then an enroll challenge or upload gets 403 `password_required`, so a wrong password never opens the camera. Removal needs the password too. Deleting a terminated employee deletes the template. Changing a model needs a new `MODEL_VERSION` (`store.js`) and everyone re-enrolls.
- **Limits:** 3 refused face checks (mismatch or not live) in 10 min → password only for the rest of the window (in memory). Password unlocks use the login lockout and rate limit (`lockout.js`).
- **Push:** while none of a user's sessions has passed today's check, Web Push and FCM keep delivering but carry no sender or text ("4XBO Portal" / "New message"), `pushForFaceLock()` in `notifications/service.js`. The decision is per user, not per device (push subscriptions aren't tied to sessions).
- **Admin:** `/api/face/admin/users` (enrolled flag per login), `POST /api/face/admin/users/:id/reset`, `PUT /api/face/admin/settings`. All audited (`face.*` events in `audit_log`, with match/liveness scores on verify rows for threshold tuning).
- **Rollback:** `DAILY_LOCK=` + restart: the gate is off, nobody is signed out, the tables stay. `DELETE FROM face_enrollments` erases all biometric data.

---

## 11. Notifications, Web Push & FCM

A single trigger fans out to both in-app (socket) and lock-screen (push) so they can never drift.

### Backend gate — `shouldNotify` (`src/notifications/service.js`)
`maybeEmitNotification` is the **only** thing that fires `new_notification`. `shouldNotify` passes only for `source=live, type=notify, !fromMe`. It is called from `_persistInBackground` gated on the row being newly **inserted**, so the chime fires exactly once per genuinely-new message — history sync / reconnect replay / DLQ replay never alert.

**Convention:**
- The backend **always** emits the socket `new_notification` (to `wa:<sessionId>`).
- The **frontend** `NotificationProvider` applies user prefs (sound, volume, mute-until, quiet hours) for in-app sound and popups.
- Don't add server-side gating to the socket emit; it breaks the "all my devices chime consistently" UX.
- The two OS-push channels, Web Push and FCM, are different. They are gated server-side in `service.js` by:
  - `evaluatePushPolicy`: mute, quiet hours (read in the user's saved `time_zone`, not the server's) and per-chat mute, shared by both channels;
  - active-chat suppression;
  - the manual Online/Offline gate.
- Never duplicate those gates into `push.js` / `fcm.js`, and never extend them to the socket path.

### In-app (frontend)
`NotificationProvider` (`frontend/lib/notification-context.tsx` + `notification-sound.ts`) decides whether to play sound / show desktop popup based on prefs and active-chat/visibility. Flood protection collapses bursts to one `Name (N new messages)` card + one debounced ding. Observable signals: backend `[NOTIFICATION_SENT]`, frontend `[POPUP_SHOWN]` / `[SOUND_PLAYED]` / `[NOTIFICATION_SKIPPED]{reason}`.

### Web Push (`/api/push`, `src/notifications/push.js` + `push-routes.js`)
- `GET /public-key` — VAPID public key (no auth gate; safe to expose).
- `POST /subscribe` (auth+csrf) — upserts a `push_subscriptions` row keyed by endpoint. `user_agent` captured for the settings UI ("Chrome on Pixel 7").
- `DELETE /subscribe` (auth+csrf) — revoke a single device. Also: `GET /subscriptions` (list own devices), `POST /test` (self-test push), `POST /test/:userId` (**admin** — test push to any user's devices).
- Fan-out: `sendPushToUser(userId, payload)` reads `push_subscriptions WHERE user_id = $1`, calls `webpush.sendNotification` **once** per row (no per-send retry; all rows fan out in parallel via `Promise.all`), **purges rows on 404/410** (expired endpoint), and on any other (transient) error increments that row's `fail_count` — purging it once `fail_count` reaches 5. Skipped entirely when `webPushEnabled()` is false so dev without VAPID keys keeps running. Both OS-push channels also throttle per `(userId, chatId)` — max 1 push / 15s (`shouldThrottle`, mirrored in `push.js` + `fcm.js`, logs `push_throttled` / `fcm_throttled`) — and web pushes go out with TTL 24h / urgency high.
- Active-chat suppression: `presence-bridge.isUserActivelyViewing(userId, chatId)` — if the user has a tab with that chat open via `socket.data.activeChatId`, the push is skipped (socket emit still fires the in-app sound + popup; lock-screen ping would be redundant).
- Boot gate: `validatePushBootEnv()` exits 1 in prod when any of `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT` are missing.
- Frontend: `frontend/lib/push.ts` (registers `/sw.js`, subscribes after user gesture, detects iOS standalone-PWA requirement) + `frontend/public/sw.js` (service worker — handles `push` event → `showNotification`, focuses or opens the chat on click) + `frontend/public/manifest.webmanifest` + `frontend/public/icons/*`. Permission prompt is **only** fired from the Mobile Push settings panel — never automatically.
- Verification: `pwsh scripts\verify-push.ps1` walks the subscribe → send → receive path locally.
- Stale-subscription cleanup: `scripts/purge-stale-push.sql` removes web-push rows orphaned by the domain migration (`*.nip.io` → `chat.4xbo.com`). The origin is never stored (only the push-service `endpoint`), so the discriminator is **time** — `created_at < cutover`. DELETE-only, touches **only** `push_subscriptions` (never `device_push_tokens`), idempotent, dry-run by default (deletes require `-v confirm=yes`). Mode A = before-cutover, Mode B = all (force re-register). Run against prod with `psql "$DATABASE_URL" -f`.
- **VAPID keys are long-lived** — rotating invalidates every existing browser subscription. Treat as `AUTH_PEPPER`-level secret. Generate once: `npx web-push generate-vapid-keys`.

### Client (PWA)
`frontend/lib/push.ts` registers `/sw.js`, subscribes **only after a user gesture** from the Mobile Push settings panel (never automatic), detects iOS standalone-PWA requirement. `frontend/public/sw.js` handles the `push` event → `showNotification` and focuses/opens the chat on click. `manifest.webmanifest` + `icons/` make it installable. Verify end-to-end with `scripts/verify-push.ps1`.

### Native Android push (FCM)
`src/notifications/fcm.js` + the FCM routes in `push-routes.js` — the **third** fan-out channel, a sibling of Web Push for the Capacitor Android app (the Android WebView can't run the Web Push API). Documented in full in `FCM_PUSH.md`. The single integration seam is `fanOutFcm(session, payload)` in `service.js`, called once right after `fanOutWebPush` inside `maybeEmitNotification`. It **reuses the exact same gate helpers** (`getAudienceUserIds`, `isUserActivelyViewing`, `getOrCreateSettings`, `evaluatePushPolicy`) so mute / quiet-hours / per-chat-mute / active-chat suppression are decided once and apply identically across socket, web push, and FCM — the same "gate lives once" rule, extended. The web-push path is byte-for-byte unchanged.

- Storage: `device_push_tokens` (one row per app install, `token` UNIQUE; `fail_count` drives dead-token purge after ≥5 failures or an FCM `unregistered` response). **New table only — no existing schema altered.**
- Routes (additive, under `/api/push`): `GET /fcm/status`, `POST /fcm/register` (auth+csrf, upsert token), `DELETE /fcm/register` (auth+csrf), `GET /fcm/devices`, `POST /fcm/test` (auth+csrf).
- Gate: **no-op until a Firebase service account is configured** (`FIREBASE_SERVICE_ACCOUNT_JSON` inline / `FIREBASE_SERVICE_ACCOUNT` file path / `GOOGLE_APPLICATION_CREDENTIALS`). Missing → `fcm_not_configured`, push still works for web/socket. `firebase-admin` is the sender SDK. Treat the service-account key as `AUTH_PEPPER`-level.
- Frontend: `frontend/lib/native/push-native.ts` (FCM lifecycle, all gated on `isNativeApp()`); `AuthGate` binds listeners + `registerNativePushQuietly()` on native login (re-registers if already granted — **never prompts**) and listens for the `4xbo:open-chat` window event for tap deep-linking to `/whatsapp?chat=<chatId>`. Permission is requested once, only from the Settings "Enable notifications" gesture. Notification channel id `4xbo_messages_v2`, importance HIGH (bumped from `4xbo_messages` to force a sound-enabled channel — Android channels are immutable after creation). The `fcm.js` payload `channelId` must match this constant.
- Log keys: `fcm_configured` / `fcm_not_configured`, `boot_fcm_schema_ready`, `fcm_token_registered`, `[FCM_SENT]`, `[FCM_SEND_FAILED]`, `[FCM_TOKEN_PURGED]`, `fcm_throttled`.

### Notification preferences + manual Online/Offline gate
`/api/notification-settings` (`src/notifications/routes.js`) — per-user prefs (sound on/off, desktop on/off, volume, mute-until, quiet hours start/end) persisted in `notification_settings`. Backend trigger is `maybeEmitNotification` (`src/notifications/service.js`): `shouldNotify` passes only for `source=live, type=notify, !fromMe`, and it's called from `_persistInBackground` (NOT `_persistIncomingMessage`) gated on the row being newly `inserted`, so the chime fires exactly once per genuinely-new message — history sync / reconnect replay / DLQ replay never alert. The **frontend** `NotificationProvider` (`frontend/lib/notification-context.tsx` + `notification-sound.ts`) consults user prefs to decide whether to play the sound / show the desktop popup. AuthGate wraps the tree with `NotificationProvider` after login.

**Manual Online/Offline gate (commit `feeca1e`).** The employee's manual Online/Offline toggle is the single source of truth for OS-push delivery. Inside `service.js`, both `fanOutWebPush` and `fanOutFcm` call `presence/db.js → canReceiveNotifications(userId)` per recipient and **skip** that user when it returns false. `canReceiveNotifications` reads `getManualStatus` — the latest `user_presence_log` row with `source LIKE '%manual%'` — and blocks **only** on an explicit `offline` toggle; never-toggled (`null`) and `online`/`away` stay eligible (no regression for teams that never touch the button). It is deliberately independent of socket connect/disconnect, app open/close, and idle churn — a reconnect cannot re-enable a user who manually went offline. The socket `new_notification` emit itself is **unchanged** (still always fires); the frontend `NotificationProvider` seeds its in-app sound/popup gate from `getMyPresence().manual_status` and reacts only to `presence:update` events tagged `source:'manual'`. Debug log lines: `[Notifications] Blocked because user offline` / `[Notifications] Allowed for user` (with `channel`).

**Idle presence (shown status ≠ toggle).** `user_presence.status` is what coworkers see (Employees list, admin presence); the toggle above is separate and only it gates notifications. `src/presence/idle.js` (wired in `server.js`, reachable via `idleTracker()` / `isUserIdle()`) drives the shown status: toggle OFF → offline, and neither a reconnect nor input brings it back (a connect writes `socket-connect:toggle-off`; before this, a reload showed a toggled-off user as online). Toggle ON → online while the person uses the portal, `away` (source `idle`, labelled **Inactive** in the Employees list, the admin presence page and "Became inactive" in Activity) after `PRESENCE_IDLE_MS` (default 60 min, min 60 s; sweep every `min(60 s, idle/2)`) with no input while still connected, and `online` (source `activity`) on the next input. Closing the last tab/app → offline (`socket-disconnect`, after the debounce). "Last seen" is set to the last input, also when an inactive user disconnects. Input = pointer/keys/touch/wheel/scroll/focus/tab becoming visible (`frontend/lib/user-activity.ts`, started in `AuthGate`): `presence:activity` at most every 30 s plus the first input after a pause, and `auth.idleMs` in every socket handshake so an automatic reconnect of an idle tab isn't activity. None of these sources contains `manual`, so `canReceiveNotifications` never sees them. An inactive user is not "actively viewing" a chat (`isUserActivelyViewing` in the presence bridge), so they get the OS push even for the chat left open on screen. On disconnect a toggled-off user isn't rewritten. Online-minute totals count only `online` rows, so inactive time is not counted. Tests: `backend/test/presence-idle.test.js`.

**Settings reach every device; quiet hours follow the user's zone.** `PATCH /api/notification-settings` emits the saved settings as `notification_settings` to `user:<id>`, and `NotificationProvider` applies them (ignoring a copy older than its `updatedAt`) and re-fetches on socket reconnect, so a mute, an unmute or new quiet hours apply on every open tab and app without a reload (before, each device kept the prefs it loaded at sign-in). The settings page sends the device's IANA zone with each quiet-hours change (`timeZone` → `time_zone`), the provider backfills it once for rows that have quiet hours but no zone, and `evaluatePushPolicy` reads the hour in that zone: on a UTC server, 10 PM → 7 AM set in India had silenced pushes 3:30 AM → 12:30 PM IST. The top-bar switch (`PresenceIndicator`) and the `/me` card (`PresenceCard`) show `manual_status ?? "online"`, the gate's own default, so someone who never toggled no longer sees OFF while notifications are on.

**Custom notification sound.** Settings → Notifications → Notification sound lets each user upload their own chime: `POST /api/notification-settings/sound` (multipart field `sound`, auth + CSRF, ≤ 1 MB via multer memory storage, 413 above). The type comes from the file's first bytes (`sniffAudioMime` in `notifications/db.js`: WAV, MP3, OGG, FLAC, WebM, MP4/M4A, AAC), never the browser's Content-Type or name, so anything else is 415. It is stored in Postgres (`notification_sounds`: user_id PK, name, mime, size, data BYTEA, updated_at; in the nightly DB backup) and served only to its owner by `GET /api/notification-settings/sound` (`private, immutable`; the client asks for `?v=<updatedAt>`). `DELETE …/sound` goes back to the default. Settings carry `customSound: { name, updatedAt } | null` (never the bytes); every change bumps `updated_at` and is emitted as `notification_settings`, so all of the user's open devices switch at once. `NotificationProvider.applySound()` points the shared `notificationSound` element at it (`setSource`; same element, so autoplay stays unlocked; a sound that can't load falls back to `/sounds/incoming.wav`). It replaces the in-app chime only: OS notifications from Web Push/FCM while the portal is closed keep the device's sound (a site can't set it). Tests: `backend/test/notification-sound.test.js`.

---

## 12. Frontend architecture

### 12.1 App Router pages (`frontend/app/`)
Root `layout.tsx` wraps every route: `ThemeProvider` → `AuthGate` → `AppShell` → `AppToaster`. `components/AppToaster.tsx` is the one sonner `<Toaster>` for every `notify.*` / `toast.*` call: top-right below the top bar (`offset` / `mobileOffset`), up to 3 visible, 3 s, a compact 300 px card through `toastOptions.classNames` (small tinted icon tile per kind from `icons`, a short title, an optional description clamped to two small lines, close button on hover) in design tokens, so both themes follow; no `richColors`. Restyle toasts there, not per call site, and keep messages short (e.g. "Avora code copied", "Move TFB's accounts first").

- **Public/self:** `/login`, `/forgot-password`, `/me`, `/me/change-password`, `/settings/notifications`, `/settings/canned-replies`.
- **Inbox:** `/whatsapp` (full-height two-pane `WhatsAppWidget`; the module label is rebranded **"4XBO Chat"**) and `/sync` ("Sync & Recovery": resync/recover; deliberately not admin-only).
- **Directory:** `/employees`, `/employees/new`, `/employees/[id]` (a read-only detail page with admin Edit/Archive; it replaced the old side-drawer).
- **Admin:** `/admin/{activity, departments, presence, settings, system-health, tags, users, whatsapp-status}`.
- **Modules:** `/issues` and `/issues/[id]` (Issues board, §14), `/news-bot` ("Forex News", admin-only, §15), `/meetings` (Meet Scheduler frame, §16).
- **Root `/`:** `AppShell` one-shot redirects `/` → `/whatsapp`. Where a fresh login lands is unverified: `login/page.tsx` calls `router.replace("/")` while `AuthGate` replaces to `/employees`, and the final page depends on render timing.

Branded route loading is centralized in `RouteLoader` (anti-flicker delay) via per-route `loading.tsx` files.

### 12.2 Components (`frontend/components/`)
- **Auth/shell:**
  - `AuthGate` loads `/api/auth/me` and redirects to `/login` on 401. It wires `NotificationProvider`, service-worker registration and push auto-resubscribe; on native it binds the FCM listeners.
  - `shell/{AppShell, Sidebar, Topbar}`.
- **Inbox:**
  - `WhatsAppWidget`: inline full-page two-pane (`ChatList` + `ChatPanel`). There is no floating window or FAB; the old `WhatsAppFab.tsx` / `WhatsAppWindow.tsx` are deleted, so don't reintroduce them.
    - **List width (md+):** 30% of the inbox by default, as WhatsApp Web, the same whether a chat is open or not. Dragging the divider resizes it (`useResizablePane` in `lib/hooks/`, a `role="separator"` on the list's right edge; arrow keys nudge, Home or a double-click resets). Bounds: list ≥ 320px, chat ≥ 400px. The share is kept per device in localStorage `wa-chat-list-width` (removed when back at the default). Phones keep the single-pane stack.
  - `ChatList`, `ChatPanel`, `ChatHeaderMenu` (admin-only chat rename).
  - `ContactInfoPanel`, including a tabbed **Media / Docs / Links** panel (`MediaLinksDocs`). It is fed by `GET /api/wa/company/contacts/:chatId/info` (`recentMedia`, `recentDocs`, `recentLinks`, `mediaCount`, `docCount`).
    - **Group members:** tapping a member opens a WhatsApp-style **Message / View** menu (not for "You", nor for members whose number WhatsApp hides). Both call the widget's `openMemberChat`, which hits `POST /api/wa/company/chats/:chatId/open`: a bare `ensureChat` (no WhatsApp traffic) that also copies a cached contact photo onto the new chat row. The widget keeps the returned row as `openedChat`, because 1:1 chats with no message are not listed (`getAllChats`, and `applyDelta` in `useChats` applies the same rule to `chat:update`, so an opened-but-empty chat never appears in other agents' lists). "View" also reopens Contact info for that person via `showInfoAfterSwitchRef`. The chat joins the list with its first message.
    - **Groups in common** (1:1 chats, 2026-11-26): which groups this person is in, so an agent can tell which client a private message comes from. `GET /api/wa/company/contacts/:chatId/groups` (any signed-in user; non-phone ids get `[]`) → `getCommonGroups()` (`src/whatsapp/db.js`), a Postgres-only read of `group_metadata.participants`: a roster entry matches on `pn` or `jid` equal to the phone JID, or on a privacy LID whose contact row has the same phone (`setContactPhone`). Only groups with a `chats` row are listed (every row opens), newest activity first, with member count and whether the person is a group admin. The panel fetches it beside `/info` (one failing never leaves the other loading), shows 5 then "See all", and a tap calls `onOpenGroup` (the widget's `setActiveChatId`). Accuracy follows `group_metadata`, refreshed on every connect (`_hydrateGroups`) and on `groups.update` / participant events; a group the company has left can still be listed while its rows remain.
  - `MessageSearchPanel` (in-chat search) and `MediaViewer` (lightbox). The viewer portals to `<body>`, takes any `ViewerItem` (a `Message` subset), and claims Escape (`preventDefault`) so closing it never also closes the chat or panel behind it. Contact info's Media tab wraps its grid in its own `MediaViewerProvider`, so tiles open in-app (←/→ across that tab) instead of a new browser tab.
  - `EmojiPicker`: custom, with data from `@emoji-mart/data`. `@emoji-mart/react`'s `<Picker>` is still a dependency but no longer rendered.
  - `mentions/{MentionDropdown, MentionInputOverlay, MentionRenderer}`, `inbox/{FilterBar, BulkActionBar}`, `QRLogin`. The composer is a transparent-text `<textarea>` over `MentionInputOverlay`, which paints the visible text; both take `COMPOSER_TYPO` (`ChatPanel.tsx`), including `scrollbar-gutter: stable` and a pinned `text-rendering`, and mentions are coloured but not bold. Any difference in width, scrollbar, glyph weight or kerning makes the two wrap differently, and the caret then sits away from the text once a message runs long (fixed 2026-11-05).
- **Presence/notifications:** `PresenceCard`, `PresenceIndicator`, `NotificationSettings` (holds the "Mobile push" / "Enable notifications" UI), `Avatar`.
- **Modules:** `issues/{IssuesBoard, IssueDetail, shared}`, `news/ForexNewsConsole`.
- **UI primitives:** `ui/{Card, Skeleton, EmptyState, RouteLoader, PageSkeletons, AppBootScreen}`.
- **Confirm popup** (`ConfirmDialog.tsx`): anything that signs someone out or cuts a connection re-confirms with `const [confirm, confirmDialog] = useConfirm()`, `if (!(await confirm({ title, body, confirmLabel }))) return;`, rendering `{confirmDialog}` once (it portals to `<body>`, because the Topbar's `backdrop-blur` would clip a fixed overlay). Cancel has focus first; Escape and a scrim click cancel. Current users:
  - Topbar: Sign out, Disconnect 4XBO.
  - Going offline from the `/me` card (`PresenceCard`, `GO_OFFLINE_CONFIRM` in `lib/presence.ts`); turning back on doesn't ask. The Topbar switch (`PresenceIndicator`) toggles without asking, despite the `lib/presence.ts` comment.
  - Push unregister/disable (`NotificationSettings`); repair/force reconnect (`/admin/whatsapp-status`); role change, disable and password reset on `/admin/users` (all revoke the user's sessions); employee archive on `/employees/[id]` (the `/employees` list's terminate / delete-permanently uses its own inline modal); deleting a custom chat list (`WhatsAppWidget`).
  - Credentials: credential delete, the Access page (reset authenticator, disable a login, allow PDF export) and `CredentialFormModal`'s discard-changes prompt.
  - Other plain deletes (tags, canned replies, departments) still use native `confirm()`.

### 12.3 State & data layer (`frontend/lib/`)
- **Context providers:**
  - `RealtimeProvider` (`realtime.tsx`) — owns the single Socket.IO connection; exposes `useConnectionState`, `useSocketEvent(event, handler)`, `useOnReconnect(cb)`.
  - `CompanySessionProvider` (`company-session.tsx`) — resolves the shared company session (`paired`, `connected`, `qr`, `isAdmin`, `canSend`); REST seed + live patch on `status`/`ready`/`qr`/`reset`.
  - (The legacy multi-account `WhatsAppSessionProvider` in `session-context.tsx` has been deleted along with the old floating-widget components — the company-session model is the only session surface.)
  - `NotificationProvider` (`notification-context.tsx`) — the **single** `new_notification` subscriber; owns unread counts, desktop popups, sound, tab title, and DND policy.
  - `ThemeProvider` (`theme.tsx`) — dark/light token switch via `html[data-theme]`.
- **API & socket:** `api.ts` (typed fetch wrapper, CSRF header injection, 401→`/login`), `auth.ts` (login/logout/me/change-password/recovery), `socket.ts` (Socket.IO singleton).
- **Notifications:** `notification-sound.ts` (debounced chime), `notification-desktop.ts` (OS popups), `push.ts` (Web Push client / SW registration), `notify.ts`.
- **Domain helpers:** `types.ts`, `presence.ts` (`getMyPresence`, used by the manual Online/Offline gate), `activity.ts`, `sender.ts`, `datetime.ts`, `mentions.ts`, `linkify.tsx`, `news.ts`, `issues.ts`.
- **Native (Capacitor only):** `native/{capacitor.ts (isNativeApp), back-button.tsx, push-native.ts}` (§13.1).

### 12.4 Hooks (`frontend/lib/hooks/`)
- Data and sync: `useChats`, `useMessages`, `useSyncState`, `useRepairState`, `useNotifications`.
- Collaboration: `useChatLock`, `useViewingByChat`.
- Typing: `useTypingIndicator` (teammates, `AGENT_TYPING`) and `useWaTyping` (contacts, `wa:typing`).
- Mentions: `useChatMembers`, `useMentionableUsers` and `useGroupParticipants` power the @mention picker and the group-participant surfaces.

**The rehydrate-from-REST pattern (load-bearing):** the frontend **always rehydrates from REST, never trusts websocket history.** `useChats` / `useMessages` refetch on **mount, socket reconnect (`useOnReconnect`), and `visibilitychange`**. Live socket events only *append* (`mergeIncoming` / `applyDelta`) — they never trigger a re-fetch. This keeps the durable Postgres store authoritative and the socket a pure nudge.

### 12.5 Config (`frontend/next.config.js`)
- **Backend proxy:** rewrites `/api/*`, `/media/*` and `/socket.io/*` to `BACKEND_URL`, so **cookies stay first-party**. This applies **only when `BACKEND_URL` is set**; if it is empty there is no backend proxy at all.
- **Socket.IO:** two `/socket.io/` rewrites are required, a literal `/socket.io/` plus `/socket.io/:path+`. Next 14 collapses the trailing slash on `:path*`, which breaks the polling handshake.
- `skipTrailingSlashRedirect: true` is load-bearing.
- **Meet Scheduler:** `/meet` and `/meet/:path*` rewrite to `MEET_URL` (default `http://127.0.0.1:3100`; empty disables). These rewrites are added even when `BACKEND_URL` is unset (§16).
- **Security headers:**
  - The global rule sets `X-Frame-Options: DENY`. A later rule gives `/meet/:path*` `SAMEORIGIN`.
  - `Permissions-Policy` includes `microphone=(self)`. The voice-note recorder needs it; removing it breaks voice notes silently.

### 12.6 Design tokens
`frontend/app/globals.css` + `frontend/tailwind.config.js`, sourced from `design-system/whatsapp-operations-portal/MASTER.md`. **No hex in components** — use `text-text-*` / `bg-bg-*` token classes.

### 12.7 Sidebar (`components/shell/Sidebar.tsx`)
- **Top (`TOP_NAV`):** a hardcoded **Chat** link (`/whatsapp`, unread badge) then **Credentials** (`Lock`, `/credentials`, admin + operator: `visible: canAccessCredentials`, §22), **Meetings** (`CalendarClock`, `/meetings`, not admin-only), **Employees** (`/employees`), **Tickets** (`Ticket`, `/tickets`, §14.1, every role, `requiresTicketing`; badge = every not-done ticket in the session, the same number for every employee whoever opened it (since 2026-11-10; before, only the viewer's own), `openNow` from `GET /api/ticketing/tickets/summary`, reloaded every 60 s, on focus, on navigation and on `ticketing:changed`) and **Development** (`Smartphone`, `/development`, every role, §14.2). `Sidebar` takes the user's `role` for these per-item `visible` checks.
- **Bottom (`BOTTOM_NAV`):** pinned under the main nav (border-top), in both the desktop aside and the mobile drawer: System Health, Sync & Recovery, Forex News, **Ticketing** (`Tags`, `/ticketing/tags`, admin-only, §14.1), Download Apps, and last a **Settings** group (`SETTINGS_NAV`): a button with a chevron that opens an indented list of **Notifications** (`/settings/notifications`) and **Issues** (`/issues`). It opens by itself while one of those pages is showing and is highlighted when closed over one.
- **Admin-only items** (System Health, Sync & Recovery, Forex News, Ticketing) are hidden by `shown()` (`!it.adminOnly || isAdmin`); `requiresTicketing` items (Tickets, Ticketing) also need `TICKETING_ENABLED` (`getTicketingConfig()`, asked once).
- **Unlisted pages:** Chat Tags and Canned Replies are intentionally left out, so several pages are reachable by URL only.
- Item rendering is factored into `navLink(it)`.

### 12.8 Chat-UI behaviours (`ChatPanel.tsx` + friends)

#### Clickable URLs + WhatsApp text formatting (`frontend/lib/linkify.tsx`)
Turns URL substrings inside already-rendered plain message text into safe external links. Called from `ChatPanel`'s `MessageBodyText` on the **non-mention text segments only**, so mentions, alignment, reactions, replies, and edited-message rendering are untouched. Two security layers: (1) the regex matches `http(s)://` / bare `www.` only — every other scheme (`javascript:`, `data:`, …) is structurally unmatchable; (2) `safeHref` re-parses with the `URL` constructor and hard-fails anything not http/https. Web → `<a target="_blank" rel="noopener noreferrer">`. Native (Capacitor Android) → the tap calls `window.open`, which `MainActivity`'s new-window handler (APK 1.0.4+, §13.1) sends to the phone's default browser, so the chat WebView never navigates away. Capacitor alone has no new-window handling, so APKs before 1.0.4 don't open these links reliably.

**WhatsApp inline markdown** (`formatWhatsAppText` in `ChatPanel.tsx`, commit `e3061e7`) renders `*bold*` → `<strong>`, `_italic_` → `<em>`, `~strikethrough~` → `line-through`, and ` ```monospace``` ` → `<code>`. It runs in the **same non-mention pipeline** as `linkify` (the plain segments between mentions/team-name highlights), recurses to support nesting, and delegates each leaf text run to `linkify` — so formatting, links, mentions, and team-name highlighting compose without any of them clobbering the others. Keep this ordering intact: mention/team-name split first, then `formatWhatsAppText`, then `linkify` on the leaves.

#### Message action menu (`wa-menu-in` keyframe)
WhatsApp-Web-style per-message actions (commit `007c75e`):
- **Trigger:** a single `⌄` (`ChevronDown`) pinned to each bubble's top-right corner. It is hidden by default and revealed by **hover** on desktop (`group-hover/bubble:opacity-100`) or by **bubble-tap** on touch. Touch is detected via `isTouch` = `matchMedia("(hover: none)")`, and tapping a bubble toggles `touchActionsOpen`.
- **Dropdown items:** React / Reply / Edit (own text messages only, §6.6) / Forward / Pin or Unpin (admin + operator) / Star or Unstar / Open ticket (client messages in a tagged group, admin + operator, while Ticketing is on; §14.1) / Message info (own sent messages only, below) / Delete.
  - React swaps in a 6-emoji quick-picker (`👍 ❤️ 😂 😮 😢 🙏`).
  - Delete opens `DeleteMessageDialog` (for me / for everyone), then calls `onDelete(scope)`.
- **Popovers:** both render through `AnchoredPopover`, which portals to `<body>` with viewport-clamped fixed positioning and its own `fixed inset-0` dismiss overlay. The scrolling list therefore can never clip them.
- **Animation:** entrance via `animate-[wa-menu-in_120ms_ease-out]` (keyframe in `globals.css`).
- **State:** `menuOpen`, `reactOpen`, `touchActionsOpen`, `deleteOpen`, `menuTriggerRef`.

**Invariant:** the menu only changes the *access pattern*. It calls the existing `onReact` / `onReply` / `onEdit` / `onForward` / `onPin` / `onStar` / `onInfo` / `onDelete` handlers. Don't reintroduce inline action handlers on the bubble.

#### Message info (Read by / Delivered to)
WhatsApp-style per-recipient receipts for an **outgoing** message, opened from the action menu's **Message info** item.
- **Storage:** `message_receipts` (`backend/src/whatsapp/receipts.js`, `initReceiptsSchema` in Phase 2 right after `initCollabSchema`): one row per `(session_id, chat_id, message_id, user_jid)` with `delivered_at` / `read_at` / `played_at` (epoch ms). Repeats and out-of-order receipts converge on the **earliest** time per column. The FK to `messages(session_id, chat_id, id)` is `ON DELETE CASCADE ON UPDATE CASCADE`, so purges and chat-id remaps carry the receipts with them. `messages.status` is unchanged and still drives the bubble tick.
- **Capture** (`sessionManager.js`, fire-and-forget, `recordReceipt` never throws):
  - Groups: `_onReceiptUpdate` stores `message-receipt.update`'s `receipt.userJid` (device suffix stripped, LID→PN when `lidToPn` already knows it). Receipts from our own devices (`sock.user.id` / `sock.user.lid`) are skipped. Baileys reports a group *played* receipt as `readTimestamp`, so groups have no played time.
  - 1:1 chats: the status branch of `_onMessagesUpdate` stores status 3/4/5 with `messageTimestamp` (the receipt's time) under the chat JID. Status 2 (server ack) is not a receipt.
  - `INSERT … SELECT … FROM messages WHERE from_me`, so read-self receipts on inbound rows and receipts for unknown ids write nothing.
- **Read:** `GET /api/wa/company/messages/:chatId/:msgId/info` (any signed-in user; 404 unknown, 400 `info_outgoing_only` for inbound). It resolves leftover LIDs via `resolveLidsToPns` and merges a person's LID and PN rows, then names each recipient with the same priority as `GET /groups/:groupId/info`.
- **UI:** `components/MessageInfoDialog.tsx`, portaled to `<body>`. 1:1 shows Read / Delivered (+ Played for voice notes); groups show "Read by" and "Delivered to" lists. It re-fetches when the live tick advances and every 10 s while open (a later member's read doesn't change `messages.status`), with no new socket event. Receipts are recorded from the moment this shipped; older messages show "Time not recorded" based on the stored status.
- **Known gap:** a group bubble still turns blue on the *first* member's read (`_onReceiptUpdate` infers status 4 from any read receipt), unlike WhatsApp, which waits for every member. Message info shows who actually read it.

#### Pinned and starred messages (`whatsapp/message-marks.js`, `lib/message-marks.ts`)
- **Pins are WhatsApp's own.** Pin (24 hours / 7 days / 30 days, `PinDurationDialog`) and Unpin send a `pinInChatMessage` through Baileys (`sessionManager.pinMessage`, `POST|DELETE /api/wa/company/messages/:chatId/:msgId/pin`, admin + operator, `send` bucket, CSRF, needs the socket), so everyone in the chat, the client included, sees them. Pins made on the phone or by another member arrive as `pinInChatMessage` and `_persistIncomingMessage` hands them to `_applyInboundPin` as a side effect; the pin envelope still persists as the `[pinned a message]` row, which the chat draws as a centred "X pinned a message" notice (and the list as "📌 Pinned a message"). Unpin envelopes persist nothing (`_normalize` returns null), as WhatsApp shows no line.
- **`applyPinAction`** keeps only the newest action per message (`action_ts`), so history sync replaying old pin/unpin envelopes can't undo a newer one; a 4th pin in a chat unpins the oldest (`MAX_PINS_PER_CHAT` 3); WhatsApp's echo of a portal pin keeps the portal user in `actor_user_id`. A pin ends at `expires_at`; reads filter on it, nothing sweeps.
- **Banner:** `PinnedBanner` under the chat header (`GET /chats/:chatId/pins`, newest first). With several pins the left bars show which one; a tap jumps to it (`revealMessage`) and moves on to the next. Every change emits `chat:pins { chatId }` on `wa:<sessionId>`; `useMessageMarks` refetches on it, on socket reconnect and when the earliest pin runs out.
- **Stars are private to each portal user** and never sent to WhatsApp (the WhatsApp star is per account, and one account is shared by the team). `PUT /messages/:chatId/:msgId/star { starred }` (any signed-in user, CSRF) emits `stars:changed` to `user:<id>`. A starred bubble shows a ★ before its time (`BubbleMeta`).
- **Starred messages panel** (`StarredMessagesPanel`, `GET /stars[?chatId=]`): opened from the star button in the chat header, the "Starred messages" row in Contact info (this chat) or the star beside the inbox search (all chats; takes the whole right pane when no chat is open). It shares the side slot with message search; a tap opens the message in its chat (`focusMessage` deep-link path) and unwinds on Esc / Android back.

#### Staged attachments (paste / pick → preview → send) + album grid
Pasting (commits `5a00633`, `7b851ac`, `d7465b7`) stages **every** file the clipboard carries: `onComposerPaste` loops all items, and `pastedAttachments` is a list. Since 2026-11-24 the paperclip's **Photos & videos** and **Document** pickers are `multiple` and stage into the same gallery (`stagePickedFiles`) instead of sending at once, as on WhatsApp; **Audio** still sends immediately (`sendFile`).

- **Gallery preview (WhatsApp Web's media preview):** while anything is staged (`staging`), the message list and typing row are replaced by the preview: a header (cancel ×, the shown file's name), the large active preview (image, or a `<video controls>` for videos), then the composer as a centred **caption box** ("Add a caption", emoji, AI; no attach menu, no mic, no send), then a footer with the thumbnail strip (click a thumb to show it; its × appears on hover, always on touch screens), the "add more" **+** tile (a hidden `multiple` input) and the green send button with the file-count badge. Esc closes the preview (claimed on `document` with `preventDefault`, so the widget's Esc doesn't also close the chat), as does the header ×.
- **One caption per file:** each `PastedAttachment` keeps its own `caption`. The composer text is the live caption of the file shown large (`activePasted`); `selectPasted` stores it into that file and loads the chosen file's caption, and removing the active file shows its neighbour's. `mentionTracked` is kept across the batch and reconciled per caption, so each file's @mentions ride only with its own caption.
- **Sending:** each file goes through the **existing** media flow, one `/send/media` upload per file via the shared `uploadOneFile` core, each with its own caption and mentions. The reply (`replyTo`) rides on the first file only, and optimistic `ts` values are staggered to keep the gallery order. No new API was added. A captioned file is its own bubble; consecutive captionless images still group into an album.
- **Anti-ban pacing:** `/send/media` sits behind the per-user `send` bucket (20 burst + 5/s). On a 429, `uploadOneFile` honours `Retry-After` and retries the same file, up to `MAX_RATE_RETRIES` (8).
- **Transparent images:** `uploadOneFile` first runs `prepareImageForSend` (`lib/image-prep.ts`). A PNG/WebP with any see-through pixels is cropped to its non-transparent area and flattened onto white, then sent as PNG, because WhatsApp phones paint transparency black (a padded screenshot reached clients as a small picture in a large black box). Opaque images, other types and any decode failure send the original bytes.
- **Audio vs the rest:** only the Audio picker sends one file immediately; every other attach path stages.
- **Cleanup:** every preview object URL is revoked on remove, send, chat switch and unmount. Revocation is array-aware, with a `pastedUrlsRef` mirror for the unmount closure.

**There is no file-type allow-list.**
- Client: `ACCEPT_FILES = ""`, and `isAllowedFile` accepts any file. It is kept as the single hook point in case a restriction returns.
- Server: `classifyMedia` (`company-routes.js`) picks image, video or audio by MIME prefix or extension, and sends everything else as a document (`application/octet-stream` when the type is blank). `ALLOWED_DOC_MIMES` / `ALLOWED_DOC_EXTS` still exist, but they only choose the bubble kind.
- Size cap: `UPLOAD_MAX_BYTES` (200 MiB, buffered in RAM per send).

**Album grid** (sent/received media, `AlbumBubble` / `AlbumTile` in `ChatPanel.tsx`):
- **Grouping:** `getAlbumRun` (inside the message `.map`) collapses consecutive `image`/`video` messages accepted by `isAlbumMedia` into ONE WhatsApp-style grid bubble. Members must share the same **direction** (`fromMe`) and day, with a gap under `ALBUM_GAP_MS` (60 s). `albumAdjacent` does **not** compare sender identity, so in a group, consecutive captionless images from different participants can merge. The run's lead renders `<AlbumBubble>`; later members `return null`.
- **Layout:** `AlbumBubble` lays out 2/3/4 `<AlbumTile>`s (`grid-cols-2`; in the 3-up case the lead gets a wide `col-span-2`). Each tile is overlaid with its time + `StatusTick`, and the 4th tile is dimmed with a **+N** when the run exceeds 4.
- **Tiles:** every tile opens the shared `MediaViewer`. An `onError` on the tile `<img>` degrades TTL-expired or unfetchable media to a placeholder icon instead of a broken image.
- **Pure rendering:** the grid groups the N separate media rows Baileys already delivers for an album (the `[album × N]` parent stub stays filtered out), and the N rows our own multi-file paste sends. There is no backend or schema change.
- **Exclusions:** `isAlbumMedia` keeps a media row OUT of an album, rendering it as a full `Bubble`, when the grid can't faithfully show it:
  - it carries a caption, a reply (`quoted`), reactions, or an `isForwarded` label;
  - it is a `failed` send (needs the retry affordance);
  - it is a delete-for-everyone tombstone;
  - it is still optimistic (`local-*`).

#### Message search, jump-to-message, upload progress, typing, pairing splash
Four surfaces that landed together (`ea8e328` + `fbca29a`); all are UI/route additions — none touches the persistence pipeline.

- **Two different search engines, deliberately.** `GET /api/wa/company/search` (global) is **word-level tsvector** over the `messages.search_tsv` GIN index with `ts_headline` snippets. `GET /api/wa/company/chats/:chatId/messages/search` (in-chat, `components/MessageSearchPanel.tsx`) is a case- and accent-insensitive **substring** match accelerated by `pg_trgm`, because the panel searches as-you-type and `"hell"` must find `"Hello"` — a tsquery can't do that. `unaccent` is probed once lazily and skipped when the extension isn't installed (degrades to accent-sensitive, never fails). Keyset-paginated (`"<ts>_<id>"` cursor), newest first, with optional `senderId` / `before` filters; an unparseable `before` is **ignored, not rejected**, so a half-typed date can't break the panel. **Highlight offsets are computed server-side** and re-based onto the truncated `snippet` (`buildMatch`), so the client never reasons about the truncation offset — keep that split. `chatId` is never trusted alone: every query is scoped by the server-resolved `req.companySession.id`.
- **`MessageSearchPanel` owns its own state** and talks to the thread through exactly two callbacks (`onJump`, `onClose`). It never reads or mutates thread message state, so opening search can't disturb scroll position or live socket updates.
- **Jump-to-message** — tapping a quoted reply, a search hit or a deep link (`focusMessageId`) goes through one path, `ChatPanel.revealMessage`. Already rendered → scroll and play the `wa-jump-flash` keyframe (`globals.css`). Otherwise it **loads the message first** (2026-11-05; before that it toasted "That message isn't loaded yet"): `GET /api/wa/company/messages/:chatId/:msgId/locate` returns `{ chatId, ts }`, then the thread pages older rows **from Postgres only** (`pageOlderFromDb`, pages of 500, at most 20 = 10,000 rows, never the anti-ban-sensitive WhatsApp history fetch) until the message is in, the DB runs out, or the oldest row is older than `ts`, under a "Loading the message…" toast; then it scrolls and flashes. Other outcomes are toasts: 404 → "isn't saved in the portal" (nothing is paged), loaded but not drawn (deleted for you, a stub) → "can't be shown here", the 10,000-row cap → "too far back". A newer jump or a chat switch cancels an older one (`revealSeqRef`). An album's members anchor on the lead's wrapper (`data-album-ids`). The flash carries a **nonce** so it replays when the same message is jumped to twice; React bails on identical state, so without it the second tap looks dead.
  - **"Reply privately" quotes jump to the group**, like WhatsApp. `_normalize` stores `quoted_chat_id` from `contextInfo.remoteJid` when it is a group JID other than the current chat (anything else keeps the current chat: a 1:1 `remoteJid` can be a LID/device form of the same chat, a status reply names `status@broadcast`). `ChatPanel.jumpToQuoted` hands a quote whose `chatId` differs to the widget's `onOpenChatAt`, which reuses the ticket deep-link path (`setActiveChatId` + `focusMessage`, so the target thread reveals it the same way). Rows stored before this fix still carry the 1:1 chat's id: when `/locate` (read-only, prefers `:chatId`, 404 unknown or status) names another chat, the quote opens that chat instead. It scans the session's `messages` (no `(session_id, id)` index) and runs only on a tap.
- **Real upload progress** — `postFormWithProgress` in `frontend/lib/api.ts` uses `XMLHttpRequest` purely for `upload.onprogress` (`fetch` can't report request-body progress). Its thrown-error shape is kept byte-compatible with `handle()` (`{status, body}`), so the existing 429 / `Retry-After` pacing in `ChatPanel` works unchanged — don't "modernize" it back to `fetch`. 100% means *the backend has the bytes*, not delivered; the bubble's tick still owns delivery state. Cancel aborts the XHR and drops the bubble; a genuine failure keeps the bubble with Retry and holds the `File` so the retry can re-send it.
- **Contact typing indicator** — `useWaTyping` (`frontend/lib/hooks/useWaTyping.ts`) subscribes **once, chat-list-wide** (the sidebar must show "X is typing…" for chats that aren't open) to the `wa:typing` socket event, and sweeps on a 1s tick against each entry's `until` so a lost "paused" packet, a closed socket, or a backend restart clears the bubble on its own. Purely ephemeral — nothing persisted. Sibling of `useTypingIndicator` (teammates, `AGENT_TYPING`); don't merge them.
- **The pairing splash is keyed on `paired`, not `connected`.** Reads are DB-backed (`/chats` and `/messages` carry no `requireCompanyConnected`), so a two-second socket drop must leave the inbox up — keying it on `connected` blanked the whole inbox and falsely told the user an admin had to re-scan a QR. `ConnectionBanner` covers the gap.

#### WhatsApp look (bubbles, emoji, composer)
- **Emoji font:** `app/emoji-font.css` declares `"WA Emoji"` — Noto Color Emoji (SIL OFL, vendored in `public/fonts/noto-color-emoji/`, 11 `unicode-range` chunks, ~2 MB total, the browser fetches only the chunks in use). It is the **last** family in the body and Tailwind `sans` stacks, so text and digits never come from it; emoji do instead of Windows' Segoe UI Emoji, whose side bearings put a gap between every emoji. `size-adjust: 118%` draws inline emoji a size above the text; `tech(color-COLRv1)` makes Safari skip the face and keep Apple's emoji. The picker (`EmojiPicker`) renders `e.native` with the same stack, so it matches the bubbles.
- **Jumbo emoji:** `jumboEmojiCount` (grapheme count via `Intl.Segmenter`, every grapheme must hold `\p{Extended_Pictographic}` / a regional indicator / a keycap) — a text bubble of only 1/2/3 emoji renders at 36/30/26 px.
- **Bubble meta:** the time + ticks (`BubbleMeta`) sit absolute in the bubble's bottom-right; an `invisible select-none` copy at the end of the text reserves its width, so short messages keep time on the last text line (WhatsApp's trailing-spacer trick). Caption-less media keep the flex row under the media. Padding `6/7/8/9` px and `--wa-bubble-shadow` match WhatsApp Web. `formatMessageTime` uppercases the day period whatever the locale prints ("5:09 PM").
- **Composer:** the bar is `wa-chat-bg` (wallpaper) holding one rounded pill (`--wa-composer`: white light / `#2A3942` dark) with attach → emoji → text box → AI → mic (plain icon) or green send. Reply preview and canned matches are cards on the same wallpaper; the attach menu uses the AI menu's card style with WhatsApp's document/media/audio colours (`--wa-attach-*`).
- **Light theme** copies WhatsApp Web's current light look (sampled 2026-11-10: `--wa-primary` #1DAA61, blue read ticks, green `--wa-link` for links and @mentions, `--wa-chip-on-*`, `--wa-quote-bg`, per-person group name colours `--wa-sender-0…7` picked by `senderColorVar()` in `ChatPanel.tsx`). Light-only details use the `light:` Tailwind variant (`tailwind.config.js`), so the dark theme stays exactly as it was; keep that split when touching chat colours.
- **Runs, avatars and pins, both themes:** consecutive bubbles from the same author form one run (`grouped` in the `ChatPanel` message loop: same participant `sender` incoming, same portal `senderId` outgoing; a day pill, the first-unread marker or a pin notice ends it). Only the run's first bubble gets the tail, the group sender name / portal-user label and, in groups, the sender's photo (`senderAvatarUrl`, initials fallback) in a 28px gutter that later bubbles and albums (`AlbumBubble indent`) line up with. A pinned message shows a pin before its time (`BubbleMeta pinned`); the "X pinned a message" notice is a plain pill; `PinnedBanner` always draws its position bars and puts Go to message / Unpin behind a ⌄ menu.
- **Media not cached on disk** (`MediaSlot`, both themes; mostly outgoing sends, since the eager download skips `fromMe`): photos and stickers load at once from the on-demand route like album tiles (`ImageMedia`: grey tile + spinner, then a tap-to-retry download circle on failure); voice notes use `preload="none"`, documents are the normal `DocumentTile` link, videos wait behind a play box. There is no Open/Download card any more. `?download=1` names a file-less photo/video/audio `WhatsApp Image <YYYY-MM-DD> at <HH.MM.SS>.<ext>` (`waDownloadName` in `company-routes.js`) from the message `ts`, in the browser's zone (`lazyMediaUrl` adds `&tz=`; unknown → server zone); documents keep their own name.
- **Documents look like WhatsApp's** (2026-11-10, `DocumentTile` + `DocIcon` in `ChatPanel.tsx`, also the in-flight `UploadingTile`): a page icon in the kind's colour (`DOC_KIND`: X = sheet, W = Word, P = slides, PDF), the name (two-line clamp), "KIND • size", a plain download arrow (the only click target). Size comes from a HEAD on the file, **only when it is already on our disk** and only from an OK, non-JSON answer: a HEAD on the on-demand route makes the server fetch the document from WhatsApp, and its JSON error ("media download failed", 33 bytes) used to show as "33 B". Size and PDF page previews aren't stored per message (no `fileLength` / `jpegThumbnail` column), so not-yet-downloaded files show just the kind.

#### Drafts and loading states
- **Drafts, like WhatsApp** (2026-11-10, `frontend/lib/drafts.ts`): each chat keeps its unsent composer text and tracked @mentions per portal user in this browser's localStorage (`wa-drafts:v1:<userId>`, never on the server, like WhatsApp Web). `ChatPanel` stays mounted across chat switches, so its switch effect flushes the old chat's pending draft, then restores the new chat's; a skip flag stops the post-switch render from recording the old text under the new chat. Typing saves after 400 ms; a send empties the text, which deletes the draft. `ChatList` shows a green "Draft: …" for every chat but the open one (contact "typing…" still wins).
- **Loading states show skeletons, never stale or empty answers.** Tickets: `viewKey` (tab, search, filters, Done's dates) vs `shownKey` (the view the rows came from) in `TicketsPage`; a mismatch shows `TicketTableSkeleton`, while background refreshes of the same view keep the rows. Chat: `useMessages().ready` is false until the open chat's first REST load finishes, and `ChatPanel` shows `MessageListSkeleton` rather than "No messages yet" until then.

### 12.9 AI "Improve" (composer writing help)
An agent can turn a rough draft into clear, professional English before sending it. **Suggestion only**: nothing in this path sends a WhatsApp message; the result replaces the composer `text` and the agent presses Send as usual. Plan and rationale: `docs/ai-improve-text.md`.

- **Backend** — `backend/src/ai/{improve,routes}.js`, mounted at `/api/ai`. Self-contained: imports nothing from WhatsApp, notifications or presence, owns no tables. `GET /config` (any authed user) → `{ improve, styles: [{ id, label }] }`; `POST /improve` (any authed user, CSRF, limiter `ai-improve` 10 burst / 0.2 per s per user) `{ text, keep[], mode?: "fix"|"professional", style? }` → `{ text, changed, mode, style }`. A changed placeholder or number gets one retry before the 422. Calls the Claude Messages API with Node `fetch` (`AI_IMPROVE_MODEL`, default `claude-haiku-5-5`; `output_config.effort` `AI_IMPROVE_EFFORT`, default `low`; `max_tokens` 4096 because adaptive thinking counts toward it; `AI_IMPROVE_TIMEOUT_MS` 15 s).
- **On/off** — `ANTHROPIC_API_KEY` present or not. No key: `/config` says `false`, the button never renders, `/improve` returns 503 `ai_not_configured`. Read at boot from `backend/.env`.
- **Guards** — links and the tracked `@DisplayName` mentions (`keep`) are swapped for `[[n]]` placeholders before the call and restored after. The rewrite is rejected (422 `ai_output_rejected`) if any placeholder count changes, any number differs (multiset compare), the output is empty, more than ~2× longer, or cut off at `max_tokens`. Drafts over `AI_IMPROVE_MAX_CHARS` (2000) → 400 `text_too_long`; a draft that itself contains `[[n]]` → 400 `unsupported_text`. Upstream errors → 502 `ai_upstream_failed`, timeout → 504 `ai_timeout`. The draft and result are **never logged**: only lengths, timing, model and reason.
- **Frontend** — `frontend/lib/ai.ts` (`aiConfig()` caches `/config` — `{ improve, styles }` — per tab, not on failure; `improveDraft()`), and in `ChatPanel.tsx` a Sparkles button between the composer and Send, shown when the key is on, the recorder is idle, the draft is non-empty and no canned-reply match is open. It opens a menu: **Fix**, and **Professional**, which expands in place into every style from `/config` in `PRO_STYLES` order (Short, Medium, Long, Formal, Friendly, Points); the applied style shows a check. While the last professional result is still untouched in the box, picking another style rewrites the agent's original draft, not the AI output. The handler drops the result if the chat changed (`chatIdRef`) or the agent kept typing (`textRef`), shows "Looks good already" / "<Style>: no change needed" for `changed: false`, and otherwise replaces the draft silently (no success toast, no Undo). Errors leave the draft untouched and branch on `e.body.code` / status 429. Native shells get it with no rebuild.

---

## 13. Native shells (Android + Windows)

### 13.1 Native Android app (Capacitor)
`frontend/capacitor.config.ts` + `frontend/android/` — an installable Android APK that is a **thin native shell** around the live production portal. Capacitor's `server.url` points the WebView at the prod HTTPS host, so auth, Socket.IO, media, routing, and notifications all run against prod exactly as the browser does — **a new VPS deploy updates the app with no APK rebuild**. The only bundled web asset is `frontend/capacitor-fallback/index.html` (a tiny offline page shown on load failure). There is no second frontend, embedded DB, or offline clone. `appId` `com.fourxbo.portal`, `appName` `4XBO Support`. Full build/sign/release runbook: `ANDROID_CAPACITOR.md`.

- Native-only client glue lives in `frontend/lib/native/`: `capacitor.ts` (`isNativeApp()` guard), `back-button.tsx` (hardware-back interceptor registry — chat view is React state not a route, so a plain `history.back()` isn't enough: Chat → Inbox → Exit), `push-native.ts` (FCM, above). Everything is `isNativeApp()`-gated so the same bundle runs unchanged in a plain browser.
- **Downloads (every APK; storage permission from 1.0.3):** every file is offered as an http(s) URL that answers `Content-Disposition: attachment`, so the WebView hands it to `MainActivity`'s `DownloadListener`, which copies the session cookie onto a `DownloadManager` request (otherwise every file comes back as a 401 page). Chat files (document button, viewer Download, contact-info files) link to `/api/wa/company/media/:chatId/:msgId?download=1` (real filename). Files the server builds on request (chat CSV export, Credentials PDF) can't be blobs here (the WebView can't save `blob:`): in the app the page POSTs with `X-Download-Ticket: 1` (`postForDownloadLink`, `lib/api.ts`), the route parks the bytes in memory (`backend/src/util/download-tickets.js`: 256-bit token, owner-only, 2 min, reusable because the WebView and DownloadManager each fetch it once, ≤ 50 MiB per file / 200 MiB total) and answers `{ url, filename }`; `openDownload()` (`lib/native/save-file.ts`) opens `GET /api/downloads/:token` (`src/routes/downloads.js`, `requireAuth`, 404 for anyone else or after expiry). So a web deploy alone fixes downloads in old APKs. Android 6–9 also needs `WRITE_EXTERNAL_STORAGE` (`maxSdkVersion 28`), which only APK 1.0.3 declares and asks for on the first download.
- **Links (APK 1.0.4):** `MainActivity.installNewWindowHandler()` turns on multiple windows and replaces Capacitor's chrome client with a `BridgeWebChromeClient` subclass (file chooser, permissions and console kept) whose `onCreateWindow` hands each new-window request (`<a target="_blank">`, the chat's `window.open`, from the page or a frame such as Meetings) to a throwaway WebView; its first URL goes to `openLink()`: the portal's own host (`bridge.getAppUrl()`) loads in the app WebView (so a file link still reaches the `DownloadListener`), http(s) / `mailto:` / `tel:` go out as an `ACTION_VIEW` + `CATEGORY_BROWSABLE` intent (the default browser or app), anything else is dropped; a window that never navigates is destroyed after 10 s. Popups are never attached to a window, so their cleanup runs on a main-looper `Handler` (`View.post` would never fire). Same-window links keep Capacitor's rule (`Bridge.launchIntent`: other hosts go to the browser). Checked on an emulator: external `window.open` and a tapped `_blank` link open Chrome and leave the app on its page, a same-host popup navigates the app, `javascript:` does nothing, and no popup WebView is left behind.
- The APK loads code from `server.url`, so client changes (e.g. the back-button hook) reach the app only **after** the frontend is deployed to the VPS. Only a native change (`MainActivity`, `AndroidManifest.xml`, adding `google-services.json`) needs an APK rebuild + `cap:sync`.
- **Composer Enter divergence:** in `ChatPanel`'s textarea `onKeyDown`, an `isNativeApp()` gate makes Enter insert a newline (send is Send-button-only) on native Android, while web/PWA keeps Enter-to-send / Shift+Enter-for-newline. Same single bundle, branched on the platform guard — don't unify them.

### 13.2 Native Windows desktop app (Tauri)
`desktop/` (**not** part of the npm workspace — its own `package.json`, run from inside `desktop/`) — a **Tauri v2** thin-shell Windows client, the desktop sibling of the Capacitor Android app. The WebView2 window simply loads the live prod site (`DEFAULT_URL = "https://chat.4xbo.com"` in `src-tauri/src/lib.rs`, override at runtime via `FOURXBO_URL`), so auth, Socket.IO, media, RBAC, routes, and notifications all run against prod unchanged — **a new VPS deploy updates the desktop app with no rebuild**. It bundles **no** backend, DB, Express, API, or Baileys; the only bundled asset is `desktop/src/index.html` (the offline fallback, reused from the Android offline page). `productName` `4XBO Support`, `identifier` `com.fourxbo.support.desktop`. Full runbook in `desktop/README.md`.

- **Commands (run from `desktop/`):** `npm install` (installs `@tauri-apps/cli`) → `npm run dev` (window on the live site) / `npm run build` (compiles + emits `msi` + `nsis` installers under `src-tauri/target/release/bundle/`) / `npm run icon` (regenerate `src-tauri/icons/*` from `icons/app-icon.png`). Build host needs Rust stable + MSVC C++ Build Tools + WebView2 (preinstalled on Win 10/11).
- **Native glue in `src-tauri/src/lib.rs`:** single-instance focus, system tray (Open · Reload · Start-with-Windows · Quit), minimize-to-tray on window close (quit only from tray) and launch-on-startup (`tauri-plugin-autostart`). **Notifications:** WebView2 reports the web `Notification` permission as `denied` and has no Web Push, so the site detects the app (`frontend/lib/native/tauri.ts`, `window.__TAURI_INTERNALS__`) and `notificationDesktop` reports `granted` and raises toasts by invoking `plugin:notification|notify` directly (no click-to-open). Settings shows the Mobile push row as "Desktop app" there. The 1.0.0 shell also injected a bridge wrapping `window.Notification`; with the plugin's own `Notification` it recursed forever, so it was removed from `lib.rs` (old installs keep it, but the site no longer calls `new Notification` in the app). `capabilities/remote.json` grants the live site **notification access only**, so on any other origin the toast call is refused. **Downloads:** WebView2 saves every download (blob or server file) into the Downloads folder (unique name) on its own but shows nothing. Shell 1.0.1 adds `.on_download`, which keeps that path and toasts "Saved to Downloads: <name>" / "Download failed. Try again." when it ends, and sets `window.__FOURXBO_DOWNLOAD_TOASTS__` (init script). Without that flag (1.0.0) the site itself shows an in-page "Saving <name> — it goes to your Downloads folder" toast on any `a[download]` click (`watchDesktopDownloads`, mounted in `AuthGate`), so a web deploy alone gives 1.0.0 users feedback.
- **Links (1.0.2):** WebView2 inside Tauri opens no window for `target="_blank"` (every chat link, `lib/linkify.tsx`), so taps did nothing. `.on_new_window` → `new_window_response` sends http(s) / `mailto:` / `tel:` URLs to the default browser (`tauri_plugin_opener::open_url`, a Rust-only helper; no opener command is exposed to the website) and denies the window; a URL on the app's own origin is allowed as an in-app window (same cookies); anything else (`file:`, `javascript:`) is denied. Same-window navigations are untouched (`on_navigation` not set), so Meetings' Connect Google keeps running inside the app. Shells before 1.0.2 open nothing; only installing 1.0.2 fixes them.
- **Native OS toasts only fire for an *installed* build** (MSI/NSIS) — in `npm run dev` they show under the "PowerShell" name. The in-window sound/popup the site already renders work as-is regardless.
- Auto-updater is **not** enabled (needs signing keys + a release endpoint); `desktop/README.md` documents the opt-in steps.

### 13.3 Prebuilt binaries (`releases/`)
`releases/4XBO-Support-1.0.4-release.apk` (versionCode 5; 1.0.4: links open in the phone's browser, §13.1; signed with the same certificate as 1.0.0–1.0.3) and `releases/4XBO-Support_1.0.2_x64-setup.exe` (1.0.2: links open in the default browser, §13.2) are **tracked in git** (the installer since commit `c40449f`; there is no `.gitignore` rule for them). Both shells load the live site, so they only need rebuilding, and replacing here, after a native change.

- **One file per platform; don't add binaries casually.** After a native change, rebuild and replace. Bump `versionCode`/`versionName` in `frontend/android/app/build.gradle`, and the desktop version in all of `desktop/package.json`, `desktop/src-tauri/{Cargo.toml,tauri.conf.json}` and both lockfiles. The APKs are signed with the original `4xbo-release.keystore` certificate (SHA-256 `a9269727…f9393`); an APK signed with anything else installs as a separate app.
- **Desktop build needs the Windows SDK** (`rc.exe`, the Windows `.lib` files). It had gone from this dev box by 2026-11 (build failed with "Are you sure you have RC.EXE in your $PATH"); `winget install --id Microsoft.WindowsSDK.10.0.26100` (admin prompt) restores it.
- **APK build on the Windows dev box:** `JAVA_HOME` points to a JDK that is no longer installed, so pass the installed one per command: after `npm --prefix frontend run cap:sync`, from `frontend/android/` run `JAVA_HOME='C:\Program Files\Microsoft\jdk-21.0.12.8-hotspot' ./gradlew.bat assembleRelease --no-daemon`. `apksigner.bat` breaks on the space in the user folder; use `java -jar <build-tools>/lib/apksigner.jar verify --print-certs` and check the certificate before replacing the APK.
- **Desktop build on the Windows dev box:** Git's `C:\Program Files\Git\usr\bin\link.exe` is first on `PATH` and shadows the MSVC linker, so `npm --prefix desktop run build` fails to link from a plain shell. Run it from a cmd.exe that first calls `"C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Auxiliary\Build\vcvars64.bat"`, then `npm run build` in `desktop/`; `desktop\_build_msvc.cmd` does exactly that. Installers land in `desktop/src-tauri/target/release/bundle/{msi,nsis}/`.
- **`/apps` installers are served by nginx, not Next:** `/var/www/4xbo-downloads/` at `/app-files/`, `auth_request`-gated, described by `manifest.json`. Every `scripts/deploy.sh` run calls `scripts/publish-app-file.sh --releases`, which publishes the newest `releases/*.exe` (windows) and `releases/*.apk` (android) with the version taken from the file name, unless the manifest already lists that file; so a new installer reaches `/apps` by committing it to `releases/` and deploying. A failure there only warns (rerun `bash scripts/publish-app-file.sh --releases`). By hand: `scripts/publish-app-file.sh <windows|android> <file> [version]`; `APP_FILES_DIR` overrides the directory (tests). No rebuild or restart.

---

## 14. Issues board
`/api/issues` (`src/issues/routes.js` + `src/issues/db.js`) — a **self-contained** internal issue tracker for the support team, fully decoupled from the WhatsApp engine. The router owns only its two tables (`issues` + `issue_comments`) and never imports WhatsApp / notification / presence code; its schema inits in Phase 2 (`initIssuesSchema`, `boot_issues_schema_ready`). `GET /` (any authed user, `?status=` filter) / `POST /` (any authed user, create) / `GET /:id` (detail + comment thread) / `POST /:id/comments` (any authed user) / `PATCH /:id` (**admin only** — status change: Mark Solved / Reopen / In Progress). All mutations are CSRF-protected. **There is intentionally no delete endpoint** — issues are permanent by spec. Frontend at `/issues` + `/issues/[id]`. (The older standalone Support Center module and its `/api/support` routes/tables were removed in 3d92d8b — not to be confused with the WhatsApp support-CRM at `/api/wa/company/support`, which is untouched.)

### 14.1 Ticketing — WhatsApp tickets and Group tags
`/api/ticketing` (`src/ticketing/{db,schema,tickets,engine,sla,routes}.js`; design and history `docs/ticketing-plan.md`). **Mounted only when `TICKETING_ENABLED=1`**; while off, only `GET /config` answers `{ enabled: false }` and both sidebar items hide. **v2 (2026-11-03)** added statuses, priorities, SLA, manual tickets without a chat message, linked chat messages and a table UI; the v1 board of ticket-shaped cards is gone.

**Idea.** One client usually has several WhatsApp groups; an admin puts them under one **Group tag** per client. **Tickets open only by hand** (since 2026-11-09, on request): **Open ticket** in a client message's ⌄ menu in the chat (`ChatPanel` `onOpenTicket` → `POST /tickets { chatId, messageId }`, shown only to writers in a group listed in `ticketingAccess().tagged` from `lib/ticketing.ts`) or the **New ticket** form (channel Phone call / Email / Tagged group / Internal request, optional client message of a tagged group); both are source `manual`. **Tickets close only by hand** (Close ticket / Not a ticket on the Tickets page). Nothing typed in the chat opens or closes a ticket: before 2026-11-09 a portal reply with an "open" phrase ("checking") opened one (source `chat`; those tickets, their `reply` links and their "time to reply" stay readable), and before 2026-11-05 a "done" reply closed one. **There is no assigning:** `opened_by_user_id` is the owner for good. Any writer may close a ticket (`closed_by_user_id` records who). Reopening (done → open) keeps the **same ticket** (`reopen_count` + 1, `closed_*` cleared) and is allowed to the owner, whoever closed it (undoing their own close), or an admin (`assertCanReopen` in `tickets.js`, else 403 `not_your_ticket` naming who may). Clients never see anything and nothing is sent to WhatsApp.

- **Boundary** (plan §1): sends nothing, writes no chat table, only reads `chats`, `messages`, `contacts`, `group_metadata`; imports nothing from `sessionManager`, Baileys, `notifications/`, `push`, `fcm`, `outbox` or `server.js` (a test parses the imports). Every query scopes by the company session (`getCompanySession()`; 503 `no_company_session` while none).
- **Group tags** (`db.js`): `ticket_tags` (`name` unique per session in any case via `ux_ticket_tags_name` on `lower(name)`, chat-tag palette `color`, app-validated, optional `description` ≤ 200) and `ticket_tag_groups` (PK `(tag_id, chat_id)`, **`UNIQUE (session_id, chat_id)` = one tag per group**, cascade from the tag). No FK to `whatsapp_sessions`/`chats`: tags survive a re-pair, like chat tags. Adding groups is all-or-nothing (400 `not_a_group` / `unknown_group`, 409 `group_in_other_tag` naming the group and its tag; already in this tag = no-op). Group names: `chats.name`, then `group_metadata.name`, then the JID.
- **Schema and upgrade** (`schema.js` `initTicketsTables`, one transaction at every boot, each step re-runnable; rollback `src/ticketing/down.sql`, run by hand with psql before deploying the old code).
  - `tickets`: `ticket_no` (generated `TKT-<id>`), `source` `chat|manual`, `channel` (manual: `phone|email|tagged_group|internal`), `chat_id` (the group; null for phone/email/internal), `tag_id`, `client_name` (default the tag's name), `mt5_login` (digits), `subject`, `description`, `category`, `priority` `urgent|high|normal|low`, `status` `open|waiting_client|done` (`waiting_finance` was removed on 2026-11-10: `retireWaitingFinance()` moves such a ticket back to `open` at boot and writes a system `status_changed` event, `waiting_finance` → `open`, note `status_retired`), `close_reason` `done|not_a_ticket`, `opened_by_user_id` / `opened_message_id` / `opened_at`, `closed_*`, `sla_due_at`, `reopen_count`, `created_at`, `updated_at`, and a copy of the client message (`source_message_id`, `source_sender`, `source_sender_name` resolved like the inbox, `source_text`, `source_ts` = client message time; manual without a message: opened time). The API uses the spec's names: `chat_message_id` ↔ `source_message_id`, `client_message_at` ↔ `source_ts`, `group_id` ↔ `chat_id`. **`ux_tickets_chat_message`** (unique `(session_id, chat_id, source_message_id)` where not null) = one ticket per client message, ever.
  - `ticket_events` (`user_id` = actor, null for the system; `kind` = event type, CHECKed: `opened`, `status_changed`, `priority_changed`, `category_changed`, `note_added`, `closed`, `reopened`, `sla_breached`, `done_ignored`, `message_linked`, `message_moved`; `from_value`, `to_value`, `note`, `message_id`). **Every ticket change writes one row per changed field in the same transaction.** `ux_ticket_events_sla` (partial unique on `ticket_id` where `kind = 'sla_breached'`) = one breach per ticket.
  - `ticket_messages` (PK `(session_id, chat_id, message_id)` → `ticket_id`, `role` `client|reply|internal`, CHECKed from `MESSAGE_ROLES`; `reply` only on old chat tickets; `internal` = a team-group message tagged on with Attach to ticket): the chat messages that belong to a ticket, one ticket each. `ticket_notes`, `ticket_sla (priority, minutes)` (seeded 30 / 60 / 240 / 1440), `ticket_categories`. The retired engine's `ticket_keywords` and `ticket_engine_seen`, and the retired follow-up linker's `ticket_engine_state`, are no longer created or read; an existing database keeps them untouched.
  - v1 → v2 backfill (rows without a `subject`): `closed` → `done`, `auto` → `chat` (v1 `manual` stays manual with channel `tagged_group`), subject = first non-blank line of the message, client name = tag name, priority normal, SLA from the client message time, missing `opened` / `closed` events added, v1 event kinds renamed (`category`, `note`, `joined` → `category_changed`, `note_added`, `message_linked`), v1's message pointers linked in `ticket_messages`. v1 allowed a second ticket on a message whose first had closed: the newest keeps `source_message_id`, older ones drop it (their `source_text` copy stays). Indexes on status, owner, opened, closed, SLA due, group and (group, sender) for not-done tickets.
- **Opening rules** (`createTicketByHand` in `tickets.js`, the New ticket form and the chat menu alike): 409 `already_open` for a message that already started a ticket; 409 `taken_by_other` (naming the ticket and its owner) for a message attached to **another employee's** not-done ticket (`heldByAnotherEmployee`: a query one employee took stays theirs); a message attached to the opener's **own** open ticket moves to the new one (`claimMessage`, which writes `message_moved` with the new ticket's number on the old ticket), so an owner can split off a separate query; once the old ticket is done, anyone may. Attach to ticket is the other manual way to move a message between tickets.
- **No auto-linking** (2026-11-10, on request): a client's later messages join a ticket only through Attach to ticket. The follow-up linker (`engine.js` `runTicketTick`, every `TICKET_ENGINE_TICK_MS`, which linked a client's messages sent after their ticket opened as a system `message_linked`) was removed with its `ticket_engine_state` table and log keys `ticket_link_failed` / `ticket_engine_tick` / `ticket_engine_tick_failed`. Its existing links stay on their tickets and still read "Added automatically" / "Client wrote again (message added)". `startTicketEngine` now only starts the SLA job. `claimMessage` still throws 409 `message_busy` (rolling back) when a concurrent attach took the message between the caller's checks and its insert.
- **History** (2026-11-05 → 11-09): a "close" phrase stopped closing tickets; old `done_ignored` events and `closed` events carrying a chat reply's `message_id` ("from a chat reply") stay readable, and `closed_message_id` is no longer written. Old `opened` events with note `chat` read "From a “checking” reply".
- **Stale panels:** the side panel reloads on `ticketing:changed` for its ticket, the list also refreshes its "Opened by" / "Closed by" choices, and `PATCH` reopens a done ticket only on an explicit `status: "open"` (any other status → 409 `ticket_closed`), so a click on a panel that still showed it open can't undo someone's close.
- **SLA** (`sla.js` `runSlaTick`, started by `startTicketEngine`, every 60 s, first run 20 s after boot): one `INSERT … SELECT` writes `sla_breached` (actor null, `to_value` = the deadline) for every not-done ticket past `sla_due_at` that has none yet; logs `ticket_sla_breached`, `ticket_sla_tick_failed`. The deadline is client message time + `ticket_sla` minutes for the priority; a priority change recomputes it unless the ticket is done. Waiting statuses do not pause it. Changing the SLA minutes affects new tickets and later priority changes only.
- **Categories**: `ticket_categories (name)` are no longer shown anywhere in the UI (2026-11-03) but the table, the API's `category` fields and the stored values remain (five forex categories seeded when the table is first created). SLA minutes are admin-edited on **Ticketing → Settings**.
- **Routes:** `GET /config` (`{ enabled, canAdmin, canWrite }`). Everyone signed in reads: `GET /tickets?tab=mine|tagged|open|waiting|overdue|done&q=&priority=&category=&openedBy=&tagId=&source=chat|manual&from=&to=` (`{ tickets, limited }`; open tabs = every not-done ticket whatever the dates, sorted overdue first, then priority, then deadline, with the **viewer's own first** (see **For you first**); `from`/`to` epoch ms apply to `done` only, by `closed_at`, latest 200; `q` matches ticket no, client, MT5 login, subject, `%`/`_` literal; all filters combine), `GET /tickets/summary?dayStart=&from=&to=` (stats row `openNow`, `pastSla`, `waiting`, `closedToday`, plus `mine` and `tabs`; no `dayStart` = the server's midnight, as the sidebar badge asks), `GET /tickets/filter-options` (`{ users, tags }`: everyone who opened a ticket, and the session's Group tags, for viewers too), `GET /tickets/:id` (`{ ticket, events (newest first), messages (linked, oldest first), notes }`), `GET /settings` (`{ categories, sla }`). Admin + operator write (CSRF; the actor is always the session user): `POST /tickets` (form body, or `{ chatId, messageId }` from the chat menu; 400 with `field`, 409 `already_open` / `taken_by_other` as above), `PATCH /tickets/:id { status?, closeReason?, priority?, category?, assigneeUserId? }` (open ↔ waiting and closing by anyone who writes; reopening a done ticket by the owner, whoever closed it, or an admin; for `assigneeUserId` see **Assignee**), `POST /tickets/:id/notes { body, mentions?: [{ userId }] }` (see **Note mentions**), `GET /picker/groups`, `GET /picker/messages?chatId=` (latest 40 client messages; `hasTicket` = a ticket was opened on it). Admin only: `PUT /settings` (`categories`, `sla` minutes 1..43200), and the tag routes `GET|POST /tags`, `PATCH|DELETE /tags/:id`, `GET /groups/available`, `POST /tags/:id/groups { chatIds[] }`, `DELETE /tags/:id/groups/:chatId`. Ticket writes emit `ticketing:changed`.
- **For you first (2026-11-17):** on the Tickets page's open tabs (All open, My open, Tagged me, Waiting, Overdue), the tickets **assigned to the viewer** or with a **note that @mentions them** come first, then every other ticket; both groups keep the usual order (overdue, priority, deadline). Nothing is hidden, and each viewer gets their own order (Sachin's list leads with Sachin's, Dinesh's with Dinesh's). `listTickets` does it only with `forMeFirst` (set by `GET /tickets`; the Attach to ticket picker keeps the plain order), never on Done (its 200-row limit must keep the newest closes). Every list row carries `forMe: { assigned, mentioned }` (computed for the viewer in SQL, on all tabs); the table shows an accent edge on the row's first cell plus **Assigned to you** / **Mentioned you** pills under the subject (cards: same edge and pills). After assigning from the table the flag and position update on the refetch. Test: `ticketing-tickets.test.js` "the viewer's tickets lead the open tabs …".
- **Assignee (2026-11-17):** `tickets.assignee_user_id` (FK `auth_users`, `ON DELETE SET NULL`, null = unassigned) is who works the ticket now; it does **not** change ownership (the opener still owns it; reopen rights are unchanged). Every ticket in lists and detail carries `assignee: { id, name } | null`. `PATCH /tickets/:id { assigneeUserId }` (a user id, or `null` to unassign) by any writer: the assignee must be an enabled, not-deleted **admin or operator** (else 400 `unknown_assignee`; viewers can't take tickets), never on a done ticket (409 `ticket_closed`: reopen first); a real change writes one `assignee_changed` event whose `from_value` / `to_value` are the assignees' **names** at the time (null = unassigned), the same id again writes nothing. UI: `components/tickets/AssigneePicker.tsx`, the **Assigned to** column of the table (last, after Opened by) and an **Assigned to** fact in the side panel: the assignee (photo or initials) or a dashed **Assign** chip; a click opens a searchable list (portalled to `<body>`, fixed position, so the table's rounded frame can't clip it; clicks stop there so the row doesn't open) of every enabled admin/operator from `GET /api/presence` (photo, job title · department or role, online dot; the current assignee first with a check, **Unassign** last so Enter on a fresh list keeps the current one; arrows / Enter / Escape, Escape claimed so the panel stays open). Read-only (name or "—") for viewers and on done tickets. The table updates the row at once, toasts, and refetches. The timeline shows "assigned / reassigned / unassigned the ticket" with from → to chips (folded like the other value changes). No alert reaches the assignee (ticketing may not import `notifications/`). Rollback to code before this: `DELETE FROM ticket_events WHERE kind = 'assignee_changed'` first (`down.sql` header), or the boot's kind CHECK rebuild fails. Test: `ticketing-tickets.test.js` "assign: …".
- **Note mentions (2026-11-10):** typing `@` in the drawer's note box (`TicketNoteForm.tsx`) lists every enabled portal login except the writer (`useMentionableUsers`, the `/api/presence` roster). Picked names still in the text on save go as `mentions`; `noteMentions()` (`tickets.js`) keeps only enabled, not-deleted logins other than the author (≤ 50, each once, the name rebuilt server-side) and stores them in `ticket_notes.mentions` (JSONB, null when none; GIN index `ix_ticket_notes_mentions`), which the detail returns and `MentionRenderer` highlights. The route then emits `ticket:mention { sessionId, ticketId, ticketNo, subject, fromUserId, fromUserName, preview (≤ 140 chars), ts }` to each tagged teammate's `user:<id>` room. `NotificationProvider` shows a card that stays until dismissed (Open → `ticketNotesHref(id)` = `/tickets?ticket=<id>`, or `OPEN_TICKET_NOTES_EVENT` when the Tickets page is already up; `TicketsPage` reads and strips `?ticket=` and opens the panel on its **Notes** tab via `TicketDrawer initialTab`), plus the chime and a desktop card under mute / quiet hours; an Offline user gets no alert. The **Tagged me** tab (`tab=tagged`, count `tabs.tagged`) lists every not-done ticket with a note that tags the viewer (`mentions @> [{ userId }]`), so a tag missed while offline is still found there. Socket only: no Web Push / FCM (ticketing may not import `notifications/`), so a teammate with no portal tab or app open gets no alert, only the tab. Test: `ticketing-tickets.test.js` "a note's @mentions …".
- **Pages:** `/tickets` (`components/tickets/{TicketsPage,TicketStats,TicketFilters,TicketTable,TicketDrawer,NewTicketDialog,TicketBits,TicketDateRange,AssigneePicker}.tsx`): stats row (Open now / Past SLA / Waiting on client / Closed today), tabs **All open** (selected on load) **/ My open / Tagged me / Waiting / Overdue / Done** with counts, search + Tag / Priority / Source (From chat · Manual) / Opened by filters with a **Clear filters** button while any is set, a table with Ticket, Message (header renamed from "Subject and client" on 2026-11-26; the cell still shows the subject with the client line under it), Tag (the admin's Group tag as a `TagPill`; the WhatsApp group name is its tooltip; the client line skips a client name equal to the tag), Notes (2026-11-17: how many internal notes the ticket has, from `noteCount` = a `ticket_notes` count in the shared ticket `SELECT`; "—" when none; on the cards it shows only when > 0; a new note emits `ticketing:changed`, so the count refreshes live), Priority, Status, Opened by, Assigned to (2026-11-17, the picker in **Assignee** above; the cards show "· Assigned to <name>" as text, since a card is itself a button). **Layout follows the list's own width** (CSS container queries on `TicketTable`'s wrapper, 2026-11-26), not the viewport, because the sidebar and browser zoom eat the space: every column but Message has a fixed width, Notes and Opened by drop out below 70rem, and below 57rem the list shows stacked cards, so Message keeps ≥ ~200px. The old `table-fixed` with percentage columns squeezed that column to nothing when zoomed in, its header spilling over Tag; change a column width and the breakpoints together (comment in `TicketTable.tsx`). No category, time-open or SLA columns; SLA shows only as the Past SLA tile and the Overdue tab. The date filter (Today / 7 days / 30 days / All / **Custom** from–to days, local calendar days, both inclusive) shows on the Done tab only and filters by closed date. A row opens the side panel: a status select and a row of priority buttons (`PriorityPicker`: Urgent / High / Normal / Low, the pressed one in its `PRIORITY_TONE` colour; one click saves), buttons Close ticket / Not a ticket / Waiting on client / Back to open / Reopen (close shown to every writer; reopen only to the opener, whoever closed it, or an admin; anyone else sees who can), opened by, assigned to (the same picker), opened at, time to reply "checking" (old chat tickets only), closed by, reopen count, and right under those the tabs **Message / Notes / Activity** (2026-11-10). Message is selected on open and holds the client's message, "Added later", "Team replies" (staff replies, only on old tickets from the retired "checking" engine), "From team chat" and Details; these used to sit above the tabs and pushed them out of sight. A Chat tab that repeated them as bubbles was removed the same day. A tag alert opens on Notes. The client's message and every listed message are **Open in chat** links (`chatMessageHref` → `/whatsapp?chat=<jid>&msg=<id>`); image and sticker messages show their picture through `/api/wa/company/media/:chatId/:msgId` (detail `messages[].type`). `WhatsAppWidget` reads `msg` next to the existing `chat` deep link and passes it to `ChatPanel` as `focusMessageId`: after the first load it reveals the message like a quote tap or a search hit (`revealMessage`, §12.8: pages older rows from Postgres only until it is loaded, then scrolls to it and flashes it). The New ticket form has no category. Admin: `/ticketing/tags` (`GroupTagsPage.tsx`) and `/ticketing/settings` (`TicketSettingsPage.tsx`: SLA minutes), switched by `TicketingAdminNav`. Client: `lib/ticketing.ts`. Colours come from tokens (`TicketBits.tsx`), so both themes work.
- **Tests:** `ticketing-api.test.js` (tags), `ticketing-migration.test.js` (v1 database → v2 backfill, idempotent second run, DB constraints), `ticketing-tickets.test.js` (the chat menu opens one ticket owned by the clicker, 409 `already_open`; an attached message stays its owner's (`taken_by_other`), the owner's split; opening takes only its own message; closing by hand; SLA breach once; API: roles, detail, manual form + chat-menu body, every change one event, close/reopen rule, priority moves the deadline, open tabs ignore dates, search and filters, SLA settings, CSRF; import boundary). The chat-menu helpers freeze `Date` (`mock.timers`) so tickets open and messages attach at test time.
- **Per-employee counts:** `GET /tickets/by-employee?from=&to=` (everyone signed in; mounted before `/tickets/:id`) returns `{ counts: [{ userId, done, pending }] }`: `done` = tickets the person **closed** (`closed_by_user_id`, whoever opened them; any close reason) with `closed_at` in `from`..`to` (epoch ms, like the Done tab's range), so a ticket Akash opens and Dinesh closes is Dinesh's done; `pending` = tickets the person **owns** (`opened_by_user_id`) in any other status, any date (like All open). The Employees page shows them as a **Tickets** column of count buttons (`[1 done] [0 pending]`, tone-tinted with `TONE`; a zero is a dimmed chip; a line on the mobile cards) only while Ticketing is on, with a **Tickets done** range picker in the filter bar (the Done tab's `TicketDateRange`: Today by default, 7 days / 30 days / All / Custom days), refetching on `ticketing:changed`. Done links to `/tickets?closedBy=<userId>&tab=done&range=<preset>[&from=YYYY-MM-DD&to=YYYY-MM-DD]`, pending to `/tickets?openedBy=<userId>&tab=open`; `TicketsPage` reads them once on mount (Done opens on the same range, All when none) and strips them from the URL. The list's `closedBy` filter backs a **Closed by** select (choices: `filter-options` `closers`) shown and applied on the Done tab only. Test: `ticketing-tickets.test.js` "per-employee counts".
- **Attach to ticket** (chat menu, beside Open ticket; writers only, from `ticketingAccess()` in `lib/ticketing.ts`; not `local-*`, not revoked). Two cases, by the chat the message is in:
  - **A client's group** (in a Group tag; a client message): puts it on an **existing** ticket of the **same client** (the group's Group tag, so any of that client's groups), open or done, for when the same issue comes back. Since 2026-11-09 the picker shows only that client (the 2026-11-05 cross-client chips and search were removed on request): `GET /picker/tickets?chatId=&messageId=&q=&scope=` (writers) pins `scopeTagId` to the group's tag whatever `scope` asks (`scope` is still validated: 400 for a bad id), searches with `q` inside it, and returns `{ tag, team: false, tags, scopeTagId, startedTicketId, onTicketId, tickets }`: that tag's not-done tickets in list order, then its latest 30 done, each with `canReopen` for the caller (`mayReopen` in `tickets.js`, the reopen rule), `tags` = just that tag (shown as "this chat's client"), the ticket the message opened (it can't move off that one) and the ticket holding it now. `q` here and on the Tickets page also matches the ticket's Group tag name and its WhatsApp group's name (`listTickets`). The side panel names the group ("in …") of any added message from a chat other than the ticket's. `POST /tickets/:id/messages { chatId, messageId, reopen? }` (writers + CSRF; `attachMessage`) runs in one transaction on the locked ticket: 409 `other_client` when the ticket's `tag_id` isn't the group's tag; 400 `unknown_message` / `not_a_client_message`; 409 `message_has_ticket` (the message opened another ticket) or `already_attached`; with `reopen: true` a done ticket first reopens as the same ticket (`reopenTicket`, shared with `PATCH`; 403 `not_your_ticket` and nothing changes when the caller may not); then `claimMessage` (a message linked to another ticket moves, `message_moved` there) and a `message_linked` event **with the actor** (only the retired linker's old links have none). The reopen keeps the original `sla_due_at`, so a recurrence reopened days later is overdue at once (same as a drawer reopen).
  - **A team group** (2026-11-05; any other `@g.us`, i.e. the team's own group): **any** message, an employee's included (not a failed send), goes on any client's **open** ticket as `ticket_messages.role = 'internal'`, so the team's discussion of the case sits on it. The picker returns `team: true`, `tag: null`, starts on every client (the chips narrow it) and lists not-done tickets only (no done list, no reopen); `POST` refuses a done ticket (409 `ticket_closed`) and a one-to-one chat (400 `not_a_group`); `already_attached` as above. The `message_linked` event carries note `internal` ("Team chat message tagged" in Activity). The side panel's Message tab lists them under **From team chat** (sender, "in <group>", "Tagged by <name>").
  - Both emit `ticketing:changed` for this ticket and the one it moved from. UI: `components/tickets/AttachTicketDialog.tsx` (search, the chat's own client tag in a client's group or the client chips in a team group, Open / Done (latest) lists, "This message is here", a **Reopen** checkbox on a done ticket defaulting on when `canReopen`, else a note naming who can; claims Escape on `document` so the chat stays open). Tests: `ticketing-tickets.test.js` "attach to ticket" and "team chat: …".
- **@tags read as names** (2026-11-05): a ticket's `subject` / `sourceText` and its linked messages' `text` are stored as sent ("@<digits>", often a LID), and the API adds `mentions` (`attachMentions` in `tickets.js`: `resolveMentionsForText`, the resolver of the chat's live emits and alerts, one lookup per chat) to every ticket in lists and detail, every linked message, and the New ticket picker's messages. The UI shows texts through `renderMentionedText(text, mentions, useSelfDigits())` (`lib/sender.ts`), so a tag reads "@Name" or "@You" as in the chat; render any new ticket text the same way. Search (`q`) still matches the stored digits, not names. A failed lookup logs `ticket_mentions_resolve_failed` and leaves the digits. Test: `ticketing-tickets.test.js` "@tag".
- **Messages added later** (2026-11-05): the list row shows only the ticket's subject, the client's first message; messages added later are not counted or previewed there (an earlier "+N more messages" / "N from team chat" line was removed on request, along with the API's `added` / `teamCount` row fields). The side panel labels the first one "Client's first message" when others exist and lists the rest under **Added later (N)**, oldest first, each with sender, time, text, "Attached by <name> · <time>" (a `message_linked` event with an actor) or "Added automatically" (a system link from the follow-up linker, removed 2026-11-10; only old links), and Open in chat (`AddedMessages` in `TicketDrawer.tsx`). The Activity tab names those events "Message attached" / "Client wrote again (message added)". Media markers ("[image]") show as "📷 Photo" there (`prettifyMediaMarker`).
- **Not built yet** (plan §11): tag members / round robin, employee activity reports.

### 14.2 Development board
`/api/development` (`src/development/{db,routes}.js`, added 2026-11-13; the page, API and files were first named `mobile-dev` and renamed the same day, while the tables kept their `mobile_dev_*` names) — the mobile app's task board, self-contained like Issues: owns two tables, only reads `auth_users` + `hr_employees` for names (HR name over the username), never imports WhatsApp / notification / presence code. Schema in Phase 2 right after Issues (`initDevelopmentSchema`). There is no priority or platform (removed on request the same day); tasks group into **projects the users make themselves**.
- **Tables:** `mobile_dev_projects(name ≤ 40, unique on lower(name), created_by_user_id, created_at, updated_at)`; `mobile_dev_tasks(title ≤ 200, description ≤ 5000, status todo|in_progress|testing|done (CHECK), project_id → projects ON DELETE SET NULL, assignee_user_id, created_by_user_id, created_at, updated_at, deleted_at, deleted_by_user_id)`, partial index on live rows. Ref `MOB-0001`.
- **Routes** (every one `requireAuth`, writes CSRF; any role, viewers included, like Issues): `GET /` → `{ tasks, projects }` (tasks newest change first, projects by name); `POST /` `{ title, description?, status?, projectId?, assigneeUserId? }` → 201, defaults `todo` / no project / unassigned; `PATCH /:id` sets only the keys sent (400 "Nothing to change." when none; `null` clears the project or assignee; 400 `project_not_found`; an assignee must be an enabled, not-deleted login); `DELETE /:id` soft, by whoever added the task or a portal admin (403 otherwise) → 204. Projects (mounted before `/:id`): `POST /projects { name }` → 201, `PATCH /projects/:pid { name }` (409 `project_exists` on a case-insensitive clash, spaces collapsed), `DELETE /projects/:pid` only while no live task is in it (409 `project_not_empty`; a soft-deleted task just loses the link). Deleted tasks 404 everywhere. No events, audit or notifications.
- **Page** `/development`, sidebar **Development** (`components/development/DevelopmentBoard.tsx`, client `lib/development.ts`): four lanes (To do, In progress, Testing, Done; each with a status-coloured top bar, a count badge, and its own scroll, filling the page height; on narrow screens they scroll sideways), cards newest change first, showing ref, title, a two-line description preview, the assignee's initials avatar and the date the task was added (tooltip: full time + last change; no project pill, since the section names it); drag a card onto another lane to move it (HTML5 drag, optimistic, reverted with a toast on failure; touch devices use the Status field instead), or click it to edit title, description, status, assignee and project in a dialog (Delete there for the adder or an admin, behind `useConfirm`; the dialog shows who added it, when, and the last change). **Sections are the user-made projects only** (2026-11-17, on request): no built-in section (no "All", no "General"); the board shows one project at a time. Chips: one per project (by name), each with a count taken from all loaded tasks, then **New project** / **Projects**, which opens the projects dialog (add, rename inline, delete: the bin is disabled while the project has tasks). The chosen project is remembered in this browser (`localStorage` `dev-board-section:v1`); otherwise, or once that project is gone, the first project shows. With no projects (and no old unassigned tasks) the board shows a **Create a project first** empty state and hides New task. **Every task goes into a project:** the dialog's Project select has no empty choice and Save stays disabled until one is picked; New task and the lanes' + preselect the active project; saving a task into another project switches the board to it; a new project becomes the active one. The API still accepts `projectId: null` (unchanged contract). Tasks from before this rule with no project show under a **No project** chip only while some exist, so they can be opened and given a project. The header's task count and **Done** progress bar (done / tasks on screen, so it also follows the date filter and search; from `sm` up) are the active project's. **Added** date filter: the shared `TicketDateRange` (Today, 7 days, 30 days, All (default), Custom from–to days, local calendar days) with `label="Added"`, filtering client-side on `createdAt`. Both dialogs close on Escape or the scrim, but not while their delete confirm is open (`useStackedConfirm`: a ref cleared on a timer after the confirm resolves, since both listen on `document`). Search (title, ref, assignee) within the project. Assignee options come from `GET /api/presence` (enabled users). Polls every 25 s and on focus; there is no refresh button. **Loading:** until the first load the task count, the chip row and two cards per lane are `Skeleton`s (`components/ui/Skeleton.tsx`), and the dialog's Assignee field is a skeleton until the roster arrives (an empty roster on error). **No example placeholders** in any input (search, title, description, project name), on request; fields carry labels or `aria-label`. The status list is duplicated in `db.js` and `lib/development.ts`; change both. Tests: `backend/test/development-api.test.js`.

### 14.3 Telegram inbox
`/api/telegram` (`src/telegram/{config,client,pairing,service,ingest,normalize,db,media,dlq,realtime,routes}.js`, added 2026-11-16; plan and as-built notes `docs/telegram-inbox-plan.md`). It is the company **Telegram account** (a real user account over MTProto via GramJS, npm `telegram`), paired by an admin **scanning a QR code**; admins and operators read and answer its chats. It is **fully separate from WhatsApp**: own `tg_*` tables, Socket.IO room and events, media folder and frontend components. A test checks that nothing in `src/telegram/` imports WhatsApp, Baileys, `sessionManager`, `notifications/`, presence or `server.js`.
- **Switch:** `TELEGRAM_ENABLED=1` plus a valid `TELEGRAM_ENC_KEY` (32 bytes, never change it) turns the section on (`telegramConfig().enabled`). Otherwise `GET /config` answers `{ enabled: false }`, every other route 503 `telegram_disabled`, and the sidebar item hides. The router is always mounted; the schema always inits in Phase 2 (`initTelegramSchema`, `boot_telegram_schema_ready`); `telegramService.boot()` reconnects the stored account at the end of Phase 4 and never throws. Shutdown closes the socket and keeps the session.
- **The portal's app** (`appConfigured`): pairing and the live connection also need the portal's own api_id/api_hash from my.telegram.org, because Telegram makes a login QR only for a registered app.
  - **From `.env`:** `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`; these win (`appSource: "env"`).
  - **From the page:** otherwise an admin enters them once in **Set up Telegram** (`TgAppSetup`, `PUT /account/app`; `appSource: "portal"`). Telegram checks them first with `auth.exportLoginToken` (the token is thrown away). `help.getNearestDc` does **not** check the app: Telegram answered it for a made-up api_id. A refusal → 400 `app_rejected`, nothing saved.
  - **Storage and use:** one row in `tg_app`, with `api_hash` encrypted (`TELEGRAM_ENC_KEY`, AAD `tg-app`). `loadAppCredentials()` reads it into `config.js` at schema init and on save. The hash is never returned; `/config` gives admins `apiId` only. Audited `telegram.app_saved` (api_id only). Without an app, `qr/start` → 409 `app_not_configured`. A pairing refused with `API_ID_INVALID` reports `code: "app_rejected"`, and the QR screen then offers **Change api_id / api_hash** (page-set app only).
- **Pairing** (`pairing.js`, admin only): raw `auth.exportLoginToken` (≤ 30 s tokens; QR of `tg://login?token=<base64url>`, rendered server-side with `qrcode`), re-exported before expiry until `UpdateLoginToken`, with DC migration via `ImportLoginToken`. A cloud password goes through GramJS `signInWithPassword` (wrong one → 403 `bad_password`, the step stays open, audited `telegram.password_failure`). The fallback is phone number → code (`sendCode` + `auth.SignIn`). There is one pairing at a time, and it stops after `TELEGRAM_PAIRING_TIMEOUT_MS` (3 min) without a scan. State goes out as `tg:pairing` to `role:admin` only. The QR, codes and passwords are never stored or logged. On success, `saveConnectedAccount()` stores the session **AES-256-GCM encrypted** (`TELEGRAM_ENC_KEY`, AAD `tg:<id>`; decrypted only in `accountSession()`). The same Telegram user reuses its row and chats; a different one gets a new row and the old row becomes `replaced`, its data kept. The live client is handed to `telegramService.adopt()`.
- **Live connection** (`service.js`): handlers for `NewMessage`, `EditedMessage`, `DeletedMessage`, and `Raw` read-history updates (outbox → `status = 'read'`; inbox read on the phone → unread count). Every connect runs a **sync**: the newest `TELEGRAM_SYNC_CHATS` (100) dialogs, their unread/pin/archive/read state, and the messages newer than the DB holds (≤ 50 per chat). Older history loads only when a page asks for it (`GET /chats/:peerId/messages` pages Postgres first, then `fetchOlder()` from Telegram). A 60 s `updates.GetState` health check turns `AUTH_KEY_UNREGISTERED` / `SESSION_REVOKED` / … into `logged_out` (session wiped, data kept, audited `telegram.logged_out_remotely`). `FLOOD_WAIT` ≤ 120 s is waited out in background work; on a send it returns 429 `flood_wait`. **One connection only:** never run two backends with the same session.
- **Single pipeline** (`ingest.js` `persistTelegramMessage()`): live updates, sync, history paging, portal sends and DLQ replays all go through it. It does an idempotent upsert keyed `(account_id, peer_id, msg_id)`; the `DO UPDATE` runs only when content changed, and never undoes `deleted_at`, `media_path`, a `read` status, `client_id` or `sent_by_user_id`. It bumps unread only for a live, newly inserted incoming message, then emits `tg:message` (insert) or `tg:message-update`, plus that chat in `tg:chats`. A DB failure goes to `$DLQ_DIR/telegram.jsonl` (replayed every 5 min; dead after 20 tries in `telegram.dead.jsonl`), never swallowed. `normalize.js` is the only code that reads TL objects. Peer ids are GramJS marked ids as strings (users > 0, basic groups negative, channels/supergroups ≤ -1000000000000).
- **Tables:** `tg_accounts` (status `disconnected|connected|logged_out|replaced`, encrypted session); `tg_peers` (PK `(account_id, peer_id)`, access hash, title, unread, read cursors, pinned/archived, last message); `tg_messages` (PK `(account_id, peer_id, msg_id)`, FK to `tg_peers` ON DELETE CASCADE, entities JSONB with UTF-16 offsets, media meta + `media_path`, `deleted_at`, `status`, unique `client_id`, `sent_by_user_id`). Rollback: `src/telegram/down.sql`.
- **Routes:** see the header of `routes.js`. writer = admin | operator (viewers 403); admin for pairing, Disconnect and Delete data; CSRF on writes; rate buckets `tg-send` (30, 1/s), `tg-pair`, `tg-secret`. Sends dedupe by `clientId` (a retry returns the same message). Edit: only the portal user who sent it (403 `not_sender`). Delete for everyone: company messages only; the row stays with `deletedAt`. Voice uploads (`voice=1`) are converted to Ogg/Opus with the bundled ffmpeg. Files: `GET /chats/:peerId/messages/:msgId/media` downloads on first request (one download per message at a time). Photos, voice notes and stickers ≤ 5 MB are fetched eagerly. An upload is stored from the bytes already in hand, not downloaded back. Files live in `TELEGRAM_MEDIA_DIR` (default `backend/media-telegram`, **outside `MEDIA_DIR`**: the WhatsApp sweeper and `/media/*` must never see it; traversal-guarded by `absMediaPath()`; backed up by `scripts/backup.sh`). Avatars are cached for 7 days in `avatars/`. TelegramHttpErrors keep their user-facing message even at 5xx (the module's own `asyncRoute`).
- **Disconnect never deletes data** (lesson from the 2026-11-16 WhatsApp wipe): `POST /account/disconnect` calls `auth.LogOut`, wipes the session and keeps every chat readable. `DELETE /account/data` is separate: admin only, refused while connected (409 `disconnect_first`), and needs the account name typed exactly (400 `confirm_mismatch`). Every connect, disconnect and delete is audited (`telegram.*` in `audit_log`).
- **Realtime** (`realtime.js`): admin/operator sockets join `tg:inbox` on connect (`joinTelegramRoom` in `server.js`). Events: `tg:status`, `tg:message`, `tg:message-update`, `tg:chats` (changed chats only), `tg:sync` (first-connect progress) to `tg:inbox`; `tg:pairing` and `tg:status` to `role:admin`. WhatsApp's event names are not reused.
- **Frontend:** sidebar **Telegram** right after Development (`visible: canUseTelegram`, `requiresTelegram` via `/config`; the unread badge refreshes every 60 s and on `tg:chats` / `tg:message` / `tg:status`). Page `/telegram` (`components/telegram/TelegramPage.tsx`):
  - **No stored account:** admins get `TgConnect` (QR tile, steps, cloud password, phone fallback); operators get "Ask an admin".
  - **A stored account, connected or not:** `TgInbox` (`TgChatList` | `TgChatPanel` + `TgBubble` + `TgComposer`). It has an admin ⋮ (`TgAccountMenu`: Connect / Disconnect / Delete data) and a disconnected banner; the composer is disabled while offline.
  - **Client code:** `lib/telegram.ts` and `lib/hooks/useTgMessages.ts` (optimistic sends by `clientId`, dedupe by `msgId`, reload on socket reconnect). `TgBubble` renders entities by UTF-16 offset; deleted messages show red with a "deleted" mark, like the WhatsApp inbox. Drafts are kept in localStorage `tg-drafts:v1:<userId>`. WhatsApp's `ChatPanel` / `QRLogin` / `MediaViewer` are not used.
- **Not built yet** (each needs its own approval): OS push and sound for Telegram (it would touch the notification gate), claims, notes, tickets from Telegram messages, canned replies, AI Improve, more than one account, the composer emoji picker.

---

## 15. Forex News module
`/api/news` (`src/news/{db,routes,service}.js`) — a **self-contained, additive** module that scrapes a forex economic calendar into PostgreSQL and broadcasts curated events to WhatsApp groups, both **manually** (operator picks events/groups, clicks Send) and on a **daily auto-schedule** (Phase 2, now shipped — see Daily scheduler below). Spec lives in `News Bot Md Files/` — the four UPPERCASE files (`00-ARCHITECTURE`, `01-BACKEND-SPEC`, `02-FRONTEND-SPEC`, `03-BUILD-CHECKLIST`) are the authoritative set. (The folder once also carried an unrelated lowercase spec set for a trading/backtest system that was never implemented in this repo — those files have been deleted; if a stray copy resurfaces, ignore it.)

- **Owns only its four tables** (`news_sources`, `news_events`, `news_groups`, `news_deliveries`); schema inits in Phase 2 (`initNewsSchema`, `boot_news_schema_ready`). Auto-seeds one `news_sources` row (Forex Factory weekly JSON feed `ff_calendar_thisweek.json`).
- **The hard constraint (C1–C6 in the spec): it never touches Baileys or the inbound pipeline.** It is a *caller* of the engine, never a modifier. The **only** outbound path is `sessionManager.sendText` — which is what inherits the anti-ban rate cap, the durable outbox, and `(session_id, chat_id, id)` dedup. There is **no direct `@whiskeysockets/baileys` import** anywhere under `src/news/`, and no `require("server")` (would be a circular import). Every row scopes by `session_id` (resolved via `getCompanySession()`).
- **Scraper** = one low-frequency `setInterval` registered in **Phase 4** (default `NEWS_SCRAPE_INTERVAL_MS` 30min, one warm fetch ~20s post-boot), same wall-clock idiom as the media sweep — **no cron/Redis/BullMQ**. `runNewsScrape` **never throws** (a down feed logs `news_fetch_failed` and the interval keeps running). **Outbound throttle state lives on the `news_sources` ROW, not in a module variable** (`last_fetch_at`, `cooldown_until`, `fail_streak`, added by `initNewsSchema`) — the thing that actually hammered Forex Factory into 429s was *process restarts*: every boot fires a warm scrape, so `node --watch` / a crash loop / a deploy issues one request per restart and an in-memory cooldown resets with it. The attempt is stamped **before** the request, so a crash mid-fetch still consumes the budget. `fetchJson` **never retries a 429/503 inline** (the old 1.5s retry doubled the request count against a server that had just asked us to slow down) — it breaks out, honours `Retry-After` when present, and otherwise backs off exponentially (`NEWS_FETCH_BACKOFF_MS` 60s → `NEWS_FETCH_MAX_BACKOFF_MS` 30min). `getEnabledSources` **must keep selecting the three throttle columns** — an absent column reads as `undefined` and silently disables both gates. Idempotent upsert: `news_events` UNIQUE `(source_id, session_id, dedup_key)` where `dedup_key = external_id || sha1(eventTime|currency|title)`, `ON CONFLICT DO UPDATE` refreshes only the volatile released values (`actual/forecast/previous/fetched_at`).
- **Daily scheduler** (`runSessionBroadcasts` in `service.js`): the Phase-2 auto-broadcast. It is a second wall-clock tick (~30 s, `NEWS_SESSION_TICK_MS`), also registered in Phase 4.
  - **One daily all-currency broadcast, not two market sessions.**
    - The scheduler loop iterates only `["london"]`, and the frontend renders one panel.
    - The `us` session is dormant: its schema columns, `/session/us` routes, `NEWS_LONDON_CURRENCIES` / `NEWS_US_CURRENCIES`, `assignSession`, `NEWS_SESSION_HEADING` and the 🇬🇧/🇺🇸 headings are dead code kept for rollback.
    - The live `london` slot is repurposed as the all-currency daily: `NEWS_SESSIONS.london.currencies = [...NEWS_CURRENCIES]` (default USD/EUR/GBP/CAD).
  - **Send time (per group):**
    - Each group has its own `london_send_time` (UAE "HH:MM"), set from the console's clock icon on the group chip (or the Manage-groups modal). New groups default to **08:00** (`london_send_time` default `'08:00'`). Existing rows keep their stored time, and nothing rewrites a stored time on boot, so any minute sticks. The old every-boot `'09:30'` → `'11:00'` rewrite is gone.
    - **The news day follows the send time.** A group's broadcast covers the 24 h window from its send time to the same time next day: an 08:00 group gets 08:00 → 08:00 news, a 14:30 group gets 14:30 → 14:30. `listTodayByCurrency` / `listUpcomingTodayByCurrency` take `dayStartMin` (minutes past midnight UAE; it is a bound SQL parameter). `NEWS_DAY_START` (default `08:00`) is only the fallback anchor when no group time resolves.
    - The header's `*Time*` line shows **each group's configured send time**, rendered 12-hour via `hhmmTo12h`. `NEWS_DISPLAY_TIME` (default: `NEWS_DAY_START` as 12-hour, so "08:00 AM") is only the fallback.
  - **Tick:**
    - Each tick coalesces one pre-send scrape. Then, for each enabled slot inside its catch-up window (`NEWS_SEND_WINDOW_MIN`: 90 min after send time by default, max 360) that hasn't sent in its current news day, it dispatches via the same `sendNewsToGroups` pipeline, attributed to a synthetic **"News Bot"** profile.
    - Send-once is guaranteed by an atomic per-news-day claim (`claimSessionSend(…, dayStartMin)`): `*_last_sent_on` stores the UAE date of `now()` minus the send time, so a catch-up window that crosses midnight still claims once. For any send time whose window doesn't cross midnight, this equals the calendar date, so rows claimed before the change stay valid. A failed tick releases the claim, so a later tick in the window retries.
    - Changing a group's time mid-day: moving it later on a day it already sent doesn't send again that news day. Moving it earlier (e.g. 11:00 → 08:00) takes effect the next morning. Events already delivered to that group are skipped by the per-`(event_id, group_jid)` dedup, so the overlap is never repeated. Setting a time the clock is currently inside (within the catch-up window) on a day the group hasn't sent yet sends on the next tick.
  - **Clock:**
    - All times resolve in UAE (`Asia/Dubai`, `NEWS_TIMEZONE`). The `uaeHhmm` gate is ICU-validated at boot (`checkNewsTimezone` → `news_timezone_ok` / `news_timezone_unresolved`).
    - If ICU can't resolve the zone, the gate falls back to a fixed offset (`NEWS_UTC_OFFSET_MIN` 240, no DST). That failure mode would otherwise silence auto-send while the manual button, which has no time gate, still works.
  - **Impact set: `high` / `medium` / `holiday`.**
    - `listTodayByCurrency` / `listUpcomingTodayByCurrency` filter `impact IN ('high','medium','holiday')`, so low impact is excluded.
    - Titles matching `NEWS_TITLE_OVERRIDES` (case-insensitive substrings, default `FOMC,Crude Oil Inventories,Natural Gas Storage`) pass regardless of impact.
  - **Daily list** (`buildSessionTodayList` → `dedupeNewsEvents`):
    - It is **uncapped**: it sends every qualifying event in the group's current "news day" (send time → same time next day, above).
    - `dedupeNewsEvents` first collapses near-duplicate feed rows (same identity, drifted time → keep the earliest).
    - `NEWS_SESSION_MAX` / `selectNewsMessageEvents` only govern the dormant `buildSessionSelection` and the legacy `POST /send` picker. That picker caps at `NEWS_MESSAGE_MAX` and excludes holidays.
    - A day with no qualifying event sends nothing (the manual send returns `no_eligible_news`).
  - **Message body** (`formatSessionMessage` ignores the key and always emits `formatMessage`):
    - Header: `📊 *Forex News Today*` + `*Date*` + `*Time*: <send time> UAE TIME`.
    - One block per event: 🔴/🟠 by impact, bold currency + title, UAE 12-hour 🕒 time, `*Forecast …*` | `*Previous …*` (both bold, **never Actual**).
    - Events are grouped by UAE calendar day. Events after midnight follow a `━━━━━━━━━━━━` divider and a `📅 *Tomorrow — <date>*` (or bare date) heading.
    - Market **holidays render last**, as 🎌 blocks with a `• 📅 *<date>*` line.
    - Sign-off: `Best regards,` + `*4XBO Team*`, with WhatsApp single-asterisk bold.
  - **Send serialization:** `sendNewsToGroups` serializes the claim→send→mark section per group JID (`runExclusivePerGroup`), so a manual Send and the auto tick can't split a day's events. Sends are also spaced by `NEWS_SEND_SPACING_MS`.
  - **Failed sends are retried:** `claimDeliveries` takes back a `(event_id, group_jid)` row whose status is `failed`; rows that are `queued`/`sent` stay untouched. The next tick inside the catch-up window (or a manual Send) therefore resends exactly once. Before this, a failure row blocked its own retry, so the group got nothing that day, and the manual button reported "already sent".
- **Routes — the whole module is admin-only:** every route stacks `requireAuth → requireRole("admin")` (mutations also `requireCsrf`); a non-admin gets **403** (`role_denied`). `GET /released-today` (today + released + impact-filtered, default high-only per D8, pre-formatted `pasteLine` + `asOf`), `GET /groups` (picker), `GET /groups/available` + `POST /groups` + `DELETE /groups/:id` + `PATCH /groups/:id/schedule` (curate the picker + each group's per-session `london`/`us` enable + send-time schedule from the live `chats` group list — read-only against `chats`), `GET /session/:key[?at=HH:MM]` (read-only: the news day starting at `at` (default: the earliest opted-in group's time, else `NEWS_DAY_START`), with a preformatted `message`, `status`/`asOf`, `dayStart` and `times` (every opted-in group's distinct send time). The live UI only calls `london`, though `us` is still routable), `POST /session/:key/send` (manual "Send" to the groups opted into that slot; groups are **bucketed by send time**, and each bucket gets its own news day and `*Time*` line), `POST /refresh` (fires the **same** overlap-guarded `runNewsScrape` the scheduler uses — read-from-source + idempotent upsert, sends nothing; rate-limited 3 burst / 1-per-min on top of admin+CSRF, because admin+CSRF stops strangers, not an admin holding the button down), `POST /send` (the manual event→group send). The send paths dedup per `(event_id, group_jid)` so the same event can't go to the same group twice, and **space sends** (`NEWS_SEND_SPACING_MS`) so a multi-group burst never starves live agent replies on the shared send budget.
- **Frontend:** `/news-bot` route (label "Forex News") → `components/news/ForexNewsConsole.tsx` + `lib/news.ts`. **Admin-only surface** — the sidebar item carries `adminOnly: true` (hidden for non-admins by the `MENU.filter((it) => !it.adminOnly || isAdmin)` in `Sidebar.tsx`, same as System Health), and `ForexNewsConsole` renders an inline `useAuth` "Admin only." guard (mirroring `/admin/users`) so a direct visit to `/news-bot` by a non-admin is blocked, not the console. **A single daily panel** (one `SessionPanel`, still keyed `london` under the hood but titled "📊 Forex News Today" / "Daily"):
  - A **News window** line ("08:00 AM → 08:00 AM UAE"), with a **Show for** select when the opted-in groups have more than one send time.
  - The news table. An event whose UAE date isn't today gets a "· Mon 19" suffix, because a window can start yesterday.
  - Per-group chips: the name toggles `london_enabled`, and the **clock icon + time** half opens an inline editor that saves that group's `london_send_time` (`PATCH /groups/:id/schedule`).
  - An "Auto-sends at …" line listing the opted-in times, plus a manual **Send**.

  The US panel was removed (the backend `us` slot is dormant, above). The Manage-groups modal curates membership **and** edits each group's send-time + scrape-before-min schedule (`GroupScheduleEditor`, UAE times). No socket subscription (non-goal); the panel polls, refetches on focus, and reloads after any group change, like the Issues board.
- **Log keys:**
  - **Boot:** `boot_news_schema_ready`. `news_timezone_ok` / `news_timezone_unresolved` is the scheduler-clock self-check; `unresolved` means ICU can't resolve `NEWS_TIMEZONE` and the fixed-offset fallback is in use.
  - **Scrape:**
    - `news_fetch_start/ok/failed`, `news_scrape_done`.
    - `news_fetch_skip_overlap` / `news_fetch_skip_no_session` / `news_fetch_skip_no_source`: scrape no-ops.
    - `news_fetch_throttled` (WARN): the outbound gate held a request back; fields `reason=cooldown|min_interval` + `waitMs`.
    - `news_event_upsert_failed`: one row failed mid-scrape; the loop continues.
    - `news_dedupe`: near-duplicate feed rows were collapsed.
  - **Send:** `news_send_attempt/ok/skip_dup/failed`, `news_session_assignment` (per-session event counts).
  - **Scheduler tick:**
    - `news_session_scrape`, `news_session_sent` (carries `uaeNow` + `lateMin`), `news_session_skip_empty`, `news_session_failed`.
    - `news_session_window_open` (INFO): the first in-window tick of the day per `(group, session)`. It is the **clock heartbeat**: if it is missing at the group's configured send time (UAE), the clock is the suspect.
    - `news_session_skip_claimed` (DEBUG): already sent today.
    - `news_session_tick` (DEBUG): a per-tick dump of `uaeNow` plus every candidate's window status. Set `LOG_LEVEL=debug` to see exactly why nothing fired.
- **Env knobs:** `NEWS_TIMEZONE` (`Asia/Dubai`), `NEWS_UTC_OFFSET_MIN` (240 = UTC+4 — ICU-free fallback clock for the send-time gate), `NEWS_CURRENCIES` (`USD,EUR,GBP,CAD` — the daily broadcast's whole allow-list), `NEWS_TITLE_OVERRIDES` (`FOMC,Crude Oil Inventories,Natural Gas Storage` — titles matching any of these substrings bypass the high/medium/holiday impact gate; empty string disables), `NEWS_DAY_START` (`08:00` — **fallback** anchor of the 24h news day when no group send time resolves; normally each group's window starts at its own send time), `NEWS_DISPLAY_TIME` (default `NEWS_DAY_START` as 12-hour, e.g. `08:00 AM` — **fallback** for the header's `*Time*` line, which normally renders the group's configured send time; the fallback shows only when no schedule time resolves, e.g. the legacy `POST /send` picker), `NEWS_LONDON_CURRENCIES` (`EUR,GBP,CHF`) / `NEWS_US_CURRENCIES` (`USD,CAD`) — **dormant** (only feed the unused `us` slot), `NEWS_SESSION_MAX` (5) / `NEWS_MESSAGE_MAX` (20 — these now only cap the legacy `POST /send` event-picker; the daily auto/manual send is uncapped), `NEWS_SESSION_TICK_MS` (30_000), `NEWS_SEND_WINDOW_MIN` (90, max 360 — catch-up horizon), `NEWS_SEND_SPACING_MS` (600), `NEWS_SCRAPE_INTERVAL_MS` (30min), `NEWS_FETCH_TIMEOUT_MS` (12s), plus the outbound-throttle set: `NEWS_MIN_FETCH_INTERVAL_MS` (5min — persisted floor between any two feed fetches, boot + manual included), `NEWS_FETCH_BACKOFF_MS` (60s) / `NEWS_FETCH_MAX_BACKOFF_MS` (30min), `NEWS_REFRESH_RATE_CAPACITY` (3) / `NEWS_REFRESH_RATE_REFILL_PER_SEC` (1/60).
- **Rollback is clean** (additive): `news_sources.enabled=false` stops scraping; `DROP TABLE news_*` + revert the four append-only wiring edits removes it with zero effect on chat/Baileys.

---

## 16. Meetings (Meet Scheduler)

`Meet Scheduler/` is a **separate sub-project**: a Google Meet booking app with public booking links, an `/admin` team panel, Google Calendar events with Meet links, Gmail confirmations and day-of reminders.

- **Stack:** Node ≥ 22.13 (`node:sqlite` without a flag) and Express 5. SQLite lives at `Meet Scheduler/data/scheduler.db`.
- **Repo status:** tracked in this repo since `268eab5` (merged to `feat/main` by PR #3). Its own `Meet Scheduler/.gitignore` keeps out `node_modules/`, `.env` and `data/*.db*`.
- **Guide and tests:** its own guide is `Meet Scheduler/CLAUDE.md`, and its own tests run with `npm --prefix "Meet Scheduler" test` (node:test). It is **not** an npm workspace.
- **Process:**
  - Runs on `:3100`. Root `npm run dev:meet` starts it alone, and it is part of `npm run dev` / `npm start` (concurrently names `backend,frontend,meet`). Root `install:all` installs it.
  - PM2 app `meet-scheduler`: cwd `./Meet Scheduler`, script `src/server.js`, flag `--disable-warning=ExperimentalWarning`.
  - The VPS needs Node ≥ 22.13 for it (22.5–22.12 would need `--experimental-sqlite`, which PM2 does not pass), while the portal's engines are `>=20 <25`. Production runbook: `docs/deploy-meetings-release.md`.
- **Portal wiring (the CRM backend code is unchanged):**
  - `frontend/next.config.js` rewrites `/meet` and `/meet/:path*` to `MEET_URL`. The default is `http://127.0.0.1:3100`; an empty value disables it. The rewrite is added even when `BACKEND_URL` is unset. `MEET_URL` is documented in `frontend/.env.example`.
  - A later header rule gives `/meet/:path*` `X-Frame-Options: SAMEORIGIN`. The global rule is `DENY`.
  - The sidebar link **Meetings** (`CalendarClock`, `/meetings`, not admin-only) sits in `TOP_NAV` (§12.7).
- **`/meetings` page** (`frontend/app/meetings/page.tsx`; Topbar keeps the default "4XBO Support", as on Forex News):
  - Header in the Forex News layout: `CalendarClock` icon tile, **Meetings**, subtitle "Google Meet · booking links · scheduling · reminders", a Google status (dot + connected account, "Google not connected" or "Reconnect Google", from `GET /meet/api/admin/overview`, re-read on every frame load), and, once Google is usable, a **Schedule meeting** button and a settings icon that set the frame's hash (`#schedule`, `#settings`).
  - Frames `/meet/admin`. Framed, the panel's `theme.js` adds `in-portal` and `admin.css` lays it out for the frame: its own top bar is hidden, its card menu becomes a row of tabs (Dashboard, Bookings) above the content, and its `.portal-dup` copies of what the header or the tabs offer (Bookings' **Schedule a meeting**, **Settings** in its menu, the Dashboard's **All bookings**) are hidden, so each action appears once.
  - Client pages (booking links `<CLIENT_BASE_URL>/<link ending>-<link_key>`, cancel links `<CLIENT_BASE_URL>/cancel/<token>`) show only the booking UI: no signed-in line even in a browser signed in to the portal, and they call only the scheduler's `/api/public/*` (there is no `/api/admin/me`).
  - **Clients' own address** (`MEET_CLIENT_BASE_URL`, production `https://meetings.4xbo.com`, setup in `docs/deploy.md` §6a; `Meet Scheduler/src/links.js`): every client link (booking and cancel links, the links in client emails) is built on it, so clients never see `chat.4xbo.com` or `/meet`. It is a separate host pointed at the scheduler (nginx `proxy_pass http://127.0.0.1:3100` with `proxy_set_header Host $host` and `X-Forwarded-Host $host`). On it only the client pages, `/css|js|img` and `/api/public/*` answer; `/`, `/admin`, `/api/admin/*` and `/auth/google` are 404. The scheduler tells the hosts apart by `req.host` (`trust proxy` loopback); Next's proxy always forwards the portal's own host, so the panel is never taken for the clients' host. A client page opened at the portal's `/meet/...` answers 302 to the same path on the clients' address. Host emails link to the portal's `/meetings`.
  - First health-checks `/meet/api/public/config` (15 s timeout). If that fails, it shows a full-size card: "You're offline" (re-checked by itself on the `online` event) or "Meetings is not available right now", each with **Try again**; while checking, a spinner. On phones the header drops its subtitle and the shortcuts shrink (Instant as an icon, "Schedule", 40 px tap areas).
  - Forwards `?google=` / `?welcome=` (Connect Google results) into the frame src once, then strips them from its own URL. A ref guard keeps this to one pass under React Strict Mode.
  - Syncs the portal theme into the frame by writing `ms-theme` to localStorage and setting the frame's `data-theme`.
  - On Capacitor (`isNativeApp()`) shows a note: Google blocks its sign-in inside apps, so connect once from a browser.
- **Portal mode** (scheduler env `CRM_API_URL`, e.g. `http://127.0.0.1:4000`):
  - **Session binding:** the middleware in `Meet Scheduler/src/crm.js` guards `/admin`, `/api/admin` and `/auth/google`. It reads the `portal_session` cookie (the proxy forwards it) and keeps the scheduler's own session bound to an HMAC of that cookie.
  - **Re-validation:** when the cookie changes, it asks the portal `GET /api/auth/me` server-to-server (`CRM_API_URL`, default `http://127.0.0.1:4000`). A portal sign-out (which clears the cookie), or a different portal user, ends the scheduler session. A server-side revocation that leaves the cookie unchanged (admin disable, password change elsewhere, recovery) does **not**: the scheduler session lasts 30 days with daily renewal (`Meet Scheduler/src/auth.js`). An unreachable portal gives 503, not a sign-out.
  - **No passwords:** login, forgot, reset and account-password return 404. `/admin` without a session serves `portal.html`, which points to `/login?next=%2Fmeetings`.
  - **Per-user dashboards:** each portal user gets their own dashboard by connecting their own Google account. Table `crm_users` maps portal user id → dashboard. In simulation mode (no Google client) the scheduler creates a placeholder dashboard `portal-user-<id>@portal.local`.
- **Config:**
  - Settings live in the portal's `backend/.env` as `MEET_` keys (`Meet Scheduler/src/config.js` reads only those, prefix dropped; `PORTAL_ENV_FILE` points elsewhere; a real env var or a stand-alone `Meet Scheduler/.env` also work, in that precedence after the real env). `MEET_PUBLIC_BASE_URL` must be the portal origin + `/meet`. Dev: `http://localhost:3000/meet`. Prod: e.g. `https://chat.4xbo.com/meet`.
  - The Google OAuth client must list `<PUBLIC_BASE_URL>/auth/google/callback` as a redirect URI.
- **Gotchas:**
  - Connect Google navigates the **whole window**, because Google refuses to be framed. It returns to `/meetings?google=<result>`.
  - Google blocks OAuth inside the Capacitor WebView.
  - The dev portal cookie may be `SameSite=Strict`, in which case it is not sent on Google's redirect. The bridge therefore lets `/auth/google/callback` through when the portal cookie is absent.
  - The scheduler's SQLite file is not covered by `scripts/backup.sh`.
  - With an OAuth client configured, every `/meet/api/admin/*` call except `/overview` and `/google/*` returns 409 `google_required` until that user connects Google. Expect it before any 404/422 when testing panel APIs.
  - The portal header shows **Schedule meeting** and settings once Google is no longer required (connected, or simulation mode), and **Instant meeting** only while Google is connected and needs no reconnect. Changing `MEET_TOKEN_KEY` or the OAuth client means everyone reconnects Google.
  - Booking link cards (`linksView` in `Meet Scheduler/public/js/admin.js`): the click handler resolves `e.target.closest('[data-act]')` because buttons hold SVG icons; the on/off control is a `role="switch"` button. Look rules: `Meet Scheduler/docs/DESIGN.md`.

---

## 17. Observability

Structured `pino` logs are the contract for verification and ops dashboards. Set `LOG_LEVEL=debug` to enable DEBUG rows (default `info`). PII paths are redacted regardless. Don't rename keys without updating `scripts/verify-24x7.ps1`.

Full key table:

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
| `wa_messages_upsert` | INFO | Baileys `messages.upsert` batch handled | `count`, `type`, `emitted` |
| `wa_history_set` | INFO | Baileys `messaging-history.set` chunk handled | `count`, `inserted`, `isLatest`, `progressTotal` |
| `wa_message_persisted` | DEBUG | one row inserted via `_persistIncomingMessage` | `id`, `chatId`, `type`, `fromMe`, `source` |
| `wa_message_skipped` | DEBUG | `_normalize` returned null (causes: unresolved lid / bot / protocol / broadcast) | `id`, `reason` (always `normalize_skip`), `source` |
| `wa_message_duplicate` | DEBUG | `insertMessage` hit `ON CONFLICT DO NOTHING` | `id`, `chatId`, `source` |
| `wa_reaction_outbound_emitted` / `wa_reaction_inbound_emitted` | INFO | `applyReaction` updated a row and emitted `message-update` (local-apply vs WA echo) | `msgId`, `chatId`, `count`, `emoji` (+ `sender` inbound) |
| `wa_reaction_target_not_found` | WARN | reaction arrived for a message id not in `messages` (even after the chat-id-agnostic fallback SELECT) | `msgId` |
| `media_downloaded` | DEBUG | `downloadAndPersistMedia` wrote file | `sessionId`, `chatId`, `msgId`, `bytes`, `relUrl` |
| `media_download_failed` | WARN/ERROR | download failed (`expired:true` for 410 TTL) | `err`, `sessionId`, `chatId`, `msgId`, `expired` |
| `eager_media_failed` | ERROR | eager hook in `_persistIncomingMessage` rejected | `err`, `msgId`, `chatId` |
| `dlq_write_failed_critical` | ERROR | `writeToDlq` itself failed (disk full / EACCES) | `err`, `sessionId` |
| `dlq_drain_cycle` / `dlq_drain_failed` | INFO/ERROR | scheduled `replayDlq` tick (cycle logs only when entries are pending) | `pendingBefore`, `replayed`, `failed`, `archived`, `remaining` / `err` |
| `socket_emit_success` | DEBUG | live emit after persist completed | `id`, `chatId`, `source`, `emit_latency_ms` |
| `outbox_enqueued` | INFO | a send was queued (session mid-reconnect or inline send threw) | `sessionId`, `chatId`, `id`, `kind` |
| `outbox_drain_cycle` / `outbox_send_retry` | INFO/WARN | scheduled `drainOutbox` tick / a connected retry failed and re-queued | `sent`, `retried`, `dead`, `remaining` / `id`, `attempt` |
| `outbox_write_failed_critical` | ERROR | `enqueueOutbox` itself failed to append (disk full / EACCES) | `err`, `sessionId`, `id` |
| `voice_duration_failed` / `voice_waveform_failed` | WARN | PTT transcode produced bytes but duration/waveform derivation failed (non-fatal) | `err` |
| `voice_transcode_failed` | ERROR | company voice-send route transcode threw; the send **proceeds** with the raw WebM bytes (corrupt-audio risk) | `err` |
| `media_sweep_window_open` / `media_sweep_done` | INFO | weekend sweep entered its window / finished a pass | `day`, `hour` / `trigger`, `dryRun`, `scanned`, `deleted`, `failed`, `mbFreed`, `minMb`, `minAgeDays`, `durationMs` |
| `media_sweep_would_delete` | INFO | dry-run candidate (nothing unlinked) | `relUrl`, `bytes` |
| `media_sweep_skip_no_dir` / `_skip_unreadable` / `_skip_outside_root` / `_unlink_failed` / `_db_reset_failed` / `media_sweep_failed` | WARN/ERROR | one candidate skipped, or the whole pass aborted (never rethrown) | `trigger` (no_dir/unreadable), `rel` (outside_root), `err` |
| `LONG_DISCONNECT` | WARN | no Baileys event for `WA_LONG_DISCONNECT_MS`, regardless of connected state; fires the `wa_alert` admin banner | `idleMs`, `connected` |
| `ai_improve_ok` | INFO | `/api/ai/improve` returned a rewrite (§12.9) | `ms`, `inLen`, `outLen`, `model` |
| `ai_improve_failed` | WARN | Claude API non-2xx, network error or timeout | `status` / `errName` / `timeoutMs`, `model` |
| `ai_improve_rejected` | WARN | rewrite failed a guard, so the draft was kept | `reason` (`empty`/`too_long`/`placeholder_changed`/`numbers_changed`/`max_tokens`), `model` |
| `ticket_sla_tick_failed` | ERROR | the minute SLA pass failed; the next one retries | `err` |
| `ticket_sla_breached` | INFO | tickets passed their SLA deadline (one event each, once) | `count` |

Other boot/ops keys:
- `boot_resume_failed`, `boot_resume_scan_failed`
- `boot_purge_unsupported_failed`, `boot_name_repair_failed`, `boot_group_lid_backfill_done` / `_failed`
- `outbox_drain_tick_failed`, `media_sweep_tick_failed`
- `auto_backfill_started` / `_failed`
- `boot_receipts_schema_ready`; `wa_receipt_record_failed` (WARN — one receipt row failed to write; the WhatsApp event loop is unaffected)
- `dlq_replay_done`

Feature-specific keys:
- FCM: §11.
- Forex News: §15.
- Manual notification signals (`[NOTIFICATION_SENT]`, `[POPUP_SHOWN]`, `[SOUND_PLAYED]`, `[NOTIFICATION_SKIPPED]{reason}`): §19.2.

### Liveness / readiness (unauthenticated, for load balancers & uptime probes)
- `GET /` — service info / docs pointer.
- `GET /healthz` — liveness: 200 whenever the process is responsive.
- `GET /readyz` — readiness: 200 only when DB + WhatsApp session are healthy, 503 otherwise. Wire alerting to flip after 3 consecutive non-200s.

### System health surface (`/api/system/*`, admin-only, read-only)
- `GET /health` — flat status (db, sessions, pending media, `messagesToday`) plus per-session drift (`sessionHealth`, `drifted` via `detectAllSessionHealth`). Built for a 5 s poll.
- `GET /realtime` — Socket.IO snapshot (room counts, connected clients).
- `GET /stats` — extended counters + per-session breakdown. It is heavier than `/health`; use it sparingly, not for high-frequency polling.

Feeds `/admin/system-health`. `wa_alert` socket emit fires to `role:admin` when the watchdog flags a long disconnect (`WA_LONG_DISCONNECT_MS`, 15 min).

---

## 18. Deployment & operations

### 18.1 Process model
PM2 runs everything as a single-instance **fork**. Never cluster: Baileys holds one socket per session plus in-process state. Settings: `autorestart`, graceful SIGTERM, `kill_timeout: 30_000` (`ecosystem.config.cjs`).

| PM2 app | Runs | Port |
|---|---|---|
| `whatsapp-backend` | cwd `./backend` | `:4000` |
| `portal-frontend` | `next start -p 3000` (needs a prior `next build`) | `:3000` |
| `meet-scheduler` | cwd `./Meet Scheduler`, `src/server.js` | `:3100` |

The frontend proxies `/api`, `/media` and `/socket.io` to the backend and `/meet` to the scheduler, so everything is same-origin.

`start.bat` / `stop.bat` are the Windows wrappers. They also create, start and stop the Docker `wa-postgres` container, which has a hard-coded password; `stop.bat --keep-db` leaves it running.

```bash
npm run install:all                       # root + backend + frontend + Meet Scheduler deps
npm run dev                               # concurrently: backend (node --watch) + frontend (next dev) + Meet Scheduler
pm2 start ecosystem.config.cjs            # prod — NODE_ENV=production is hard-coded; there is no env_development block,
                                          # so `--env development` selects nothing
```

### 18.2 Persistent volumes (mount on VPS, point envs at them)
- `AUTH_DIR`, `MEDIA_DIR` and `UPLOAD_DIR` are validated writable at boot. `DLQ_DIR` and `HR_AVATAR_DIR` are not (§5).
- **Losing `AUTH_DIR` forces a fresh QR scan.**
- The Meet Scheduler's SQLite file lives in `Meet Scheduler/data/`.

### 18.3 Database bootstrap (UTF8 mandatory)
```bash
psql -U postgres -c "CREATE DATABASE wa WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"
# scripts/fix-postgres.ps1 is NOT a UTF8 setup: it resets a hard-coded postgres password (pg_hba trust flip) and creates `whatsapp_demo` with the default encoding
```
No migrations — schema auto-creates on boot.

### 18.4 Backups (`scripts/backup.sh`)
Full snapshot of DB + `AUTH_DIR` + `MEDIA_DIR` + `DLQ_DIR` → `tar.gz`, retention via `BACKUP_DIR` / `BACKUP_RETENTION_DAYS` (14). See `docs/backup-restore.md`.

```bash
ENV_FILE=/srv/4xbo/backend/.env scripts/backup.sh
```

`backup.sh` parses `backend/.env` **literally**, reading `KEY=VALUE` line by line and never using `source`. A Neon `DATABASE_URL` carries `&` / `?`, which the shell would treat as operators. That blanks the variable and silently drops the DB dump into the empty-PGHOST branch. Don't switch it back to `source`.

### 18.5 Maintenance
```bash
npm run media:cleanup        # delete <repo-root>/uploads/{images,videos,audio,documents} files older than UPLOADS_TTL_DAYS (30); ignores UPLOAD_DIR
npm run media:cleanup:dry    # DRY_RUN=1 prefix is POSIX-only; on Windows: $env:DRY_RUN='1'; npm run media:cleanup
node --env-file=.env scripts/media-sweep.js [--dry]   # from backend/: manual weekend large-media sweep (§6.11)
```

- **`backend/scripts/media-cleanup.js`:** standalone, with no Baileys, Socket.IO or Express dependencies, so it is safe to cron next to the live backend. It realpath-gates writes under `<repo-root>/uploads/`, allow-lists extensions (`.jpg .jpeg .png .webp .mp4 .mp3 .pdf .doc .docx`) and nulls matching `messages.media_url` rows.
- **`backend/scripts/reset-admin-password.mjs`:** pepper-rotation recovery. It rehashes `auth_users` rows with the current `AUTH_PEPPER` from `BOOTSTRAP_ADMIN_PASSWORD`. With one username as the argument it resets that user; with no argument, the bootstrap admin. It refuses to run under `NODE_ENV=production`.
- **Backend dev watch:** `npm --prefix backend run dev` uses `node --watch-path=server.js --watch-path=db.js --watch-path=src`, scoped to source on purpose. A bare `--watch` also reacted to AUTH_DIR/MEDIA_DIR runtime writes, so every inbound media file bounced the server (~60 s Neon reboot).

### 18.6 Environment variables (full list)
Beyond the obvious (`DATABASE_URL`, `AUTH_PEPPER`, `FRONTEND_ORIGIN`, `BOOTSTRAP_ADMIN_*`):

- `AUTH_DIR`, `MEDIA_DIR`, `UPLOAD_DIR` (validated writable at boot), `DLQ_DIR` (created lazily; a bad mount surfaces as `dlq_write_failed_critical` / `outbox_write_failed_critical`) — persistent volume mounts.
- `HOST` (`::`) — listener bind address. Keep dual-stack on Windows.
- `PRESENCE_IDLE_MS` (3_600_000, min 60_000) — no input for this long → shown **Inactive** (`away`) to coworkers while the Online/Offline toggle (and notifications) stay on (§11).
- `WA_WATCHDOG_INTERVAL_MS` (30_000), `WA_WATCHDOG_STALE_MS` (600_000) — half-open socket detection.
- `DLQ_REPLAY_INTERVAL_MS` (300_000) — background DLQ drain cadence; `DLQ_MAX_ATTEMPTS` (50) + `DLQ_MAX_AGE_MS` (30d) — replay budget before an entry archives to `inbound.dead.jsonl`.
- `OUTBOX_DRAIN_INTERVAL_MS` (30_000), `OUTBOX_MAX_ATTEMPTS` (8), `OUTBOX_MAX_AGE_MS` (86_400_000), `OUTBOX_BASE_BACKOFF_MS` (2_000), `OUTBOX_MAX_BACKOFF_MS` (60_000) — outbound send-queue drain + retry budget.
- `SEND_RATE_CAPACITY` (20), `SEND_RATE_REFILL_PER_SEC` (5) — anti-ban send cap.
- `JSON_BODY_LIMIT` (1mb), `UPLOAD_MAX_BYTES` (200 MiB — the whole file is buffered in RAM per send), `TRUST_PROXY` (1).
- `BCRYPT_COST` (12). `AUTH_RECOVERY_SECRET` (optional; if set it must be ≥ 32 chars — prod boot refuses a shorter one, dev silently disables recovery). `AUDIT_RETENTION_DAYS` is in `.env.example` but **unused** (no pruning job reads it).
- `COOKIE_SAMESITE` (prod `None`, else `Strict`), `COOKIE_SECURE` (tracks prod) — session-cookie overrides; set `Lax`/`false` for a plain-HTTP same-origin prod host (§10).
- `LOG_LEVEL` (info in prod, debug elsewhere — pino, PII paths redacted regardless).
- `PG_POOL_MAX`, `PG_STATEMENT_TIMEOUT_MS`, `PG_IDLE_TX_TIMEOUT_MS`, `PG_CONNECTION_TIMEOUT_MS`, `PG_SSL` / `PGSSLMODE`, `SESSION_CACHE_*`, `SYNC_IDLE_MS` — perf knobs (defaults in §8).
- `UPLOADS_TTL_DAYS` (30) — age threshold for `npm run media:cleanup` (which sweeps `<repo-root>/uploads`, not `UPLOAD_DIR`). `DRY_RUN=1` flips the script to log-only.
- `SOCKET_CORS_ORIGIN` — overrides `FRONTEND_ORIGIN` for socket.io CORS; comma-separated list allowed.
- `BACKUP_DIR`, `BACKUP_RETENTION_DAYS` (14) — used by `scripts/backup.sh`.
- `SKIP_DB=1` — in-memory chat-only dev mode; auth still needs Postgres; prod boot refuses.
- `VAPID_PUBLIC`, `VAPID_PRIVATE`, `VAPID_SUBJECT` — Web Push keys. Generate once with `npx web-push generate-vapid-keys`. **Long-lived** — rotating invalidates every existing browser subscription (each agent re-enables push). Treat as `AUTH_PEPPER`-level secret. Prod boot refuses without all three; dev runs with push as a no-op.
- `FIREBASE_SERVICE_ACCOUNT_JSON` (inline JSON) / `FIREBASE_SERVICE_ACCOUNT` (file path) / `GOOGLE_APPLICATION_CREDENTIALS` — pick ONE; the FCM sender credential. Treat as `AUTH_PEPPER`-level. Missing/blank → FCM is a clean no-op (boot does NOT refuse, unlike VAPID). See `FCM_PUSH.md`.
- `MEDIA_SWEEP_TICK_MS` (900_000), `MEDIA_SWEEP_DAYS` (`0,6`), `MEDIA_SWEEP_HOUR` (18), `MEDIA_SWEEP_MIN_BYTES` (20 MiB), `MEDIA_SWEEP_MIN_AGE_DAYS` (14 — do NOT lower below WhatsApp's ~14d media TTL or swept files become unrecoverable), `MEDIA_SWEEP_EXTS`, `MEDIA_SWEEP_PACING_MS` (25), `MEDIA_SWEEP_DRY_RUN` — weekend large-media sweep.
- `WA_LONG_DISCONNECT_MS` (900_000) — threshold the admin banner / `wa_alert` socket emit fires at.
- `HR_AVATAR_DIR` (`backend/uploads/avatars`) — employee avatar uploads; point it at a persistent volume.
- `AUTH_COOKIE_NAME` — overrides the `portal_session` cookie name.
- Frontend: `BACKEND_URL` (proxy target; empty means no proxy), `MEET_URL` (`http://127.0.0.1:3100`; empty disables `/meet`), `NEXT_PUBLIC_DISABLE_AUTH`.
- Meet Scheduler (`MEET_`-prefixed keys in `backend/.env`; this backend ignores them): `MEET_PUBLIC_BASE_URL` (portal origin + `/meet`), `MEET_CLIENT_BASE_URL` (the clients' own address for booking/cancel links; blank = `MEET_PUBLIC_BASE_URL`), `MEET_CRM_API_URL` (portal mode), `MEET_SESSION_SECRET`, `MEET_TOKEN_KEY`, the `MEET_GOOGLE_*` OAuth client vars, `MEET_DB_PATH`. Template: `backend/.env.example`; meanings: `Meet Scheduler/.env.example`.
- AI Improve (§12.9): `ANTHROPIC_API_KEY` (empty = feature off), `AI_IMPROVE_MODEL` (`claude-haiku-5-5`), `AI_IMPROVE_EFFORT` (`low`), `AI_IMPROVE_TIMEOUT_MS` (15_000), `AI_IMPROVE_MAX_CHARS` (2000).
- Credentials (§22): `CREDENTIALS_ENC_KEY` — 32 bytes base64 (or 64 hex). Empty = module answers 503. **Never change or lose it**: stored values and authenticator secrets become unreadable. Treat as `AUTH_PEPPER`-level; `scripts/backup.sh` does not copy `.env`. `CREDENTIALS_VAULT_TTL_MS` (3_600_000) — how long a vault sign-in stays unlocked.
- Ticketing (§14.1): `TICKETING_ENABLED` (`1` = mount `/api/ticketing`, start the SLA job, show the sidebar items; unset = off).
- Forex News knobs: §15.

---

## 19. Verification harnesses & governance

### 19.1 24×7 persistence harness
`scripts/verify-24x7.ps1` automates the acceptance test for 24×7 persistence:

```powershell
pwsh scripts\verify-24x7.ps1                                     # auto-detect first session
pwsh scripts\verify-24x7.ps1 -SessionId company-mpd1v79k
pwsh scripts\verify-24x7.ps1 -SessionId <id> -BackendLog backend.log
```

Walks: snapshot DB → prompt to close browser → prompt to send N msgs from another phone → re-snapshot → assert delta > 0, ts advanced, zero duplicates, optional log correlation. Read-only against the running DB. Safe to repeat.

`scripts/dlq-recovery-test.mjs` exercises the DB-down → DLQ → recover → replay path. `scripts/verify-production.sh` is the staging/prod smoke harness. `scripts/verify-push.ps1` walks the VAPID-key → subscribe → fan-out → receive path for the Web Push surface.

`verify-24x7.ps1` also takes `-DockerContainer` (default `wa-postgres`), `-PgUser` and `-PgDb`. It queries through `docker exec … psql`, so it only works against the local Docker Postgres, not Neon or a remote `DATABASE_URL`. `verify-push.ps1` has the same limitation; it takes `-UserId` and `-BackendLog`.

### 19.2 Notification verification
`docs/notification-testing.md` is the **manual** two-device acceptance pass for the shared-inbox notification system (sound + desktop popup + unread badge + tab title). Run it before merging notification changes. It covers:

- shared notifications (every logged-in role alerts)
- active-reader suppression (no sound/popup on the chat you're reading + visible)
- flood protection (burst collapses to one `Name (N new messages)` card, one debounced ding)
- browser-minimized behaviour (popup still fires)
- WhatsApp reconnect (history replay is `source:"history"` → **no** `[NOTIFICATION_SENT]`, so no storm)
- mute + quiet hours (no alert, badge still increments)

Each step is tied to an observable log signal so a pass is objective, not eyeballed: backend `[NOTIFICATION_SENT]` and frontend-console `[POPUP_SHOWN]` / `[SOUND_PLAYED]` / `[NOTIFICATION_SKIPPED]{reason}`. The persistence/reconnect mechanics behind those tests are also exercised automatically by `scripts/verify-24x7.ps1`.

### 19.3 Governance + specs
`.specify/memory/constitution.md` (v1.1.0) was the binding governance doc. **The entire `.specify/` tree is absent from this repo**; whether older commits hold it is unverified (the history has many commits, including a `filter-branch` rewrite). Its rules (auth/RBAC/audit/secrets/design-token governance) still apply. Re-supply the file if you need to amend them.

Feature specs present in `specs/`:
- `001-portal-auth-rbac` — auth + RBAC (OpenAPI contracts only)
- `003-employee-mgmt` — HR directory (OpenAPI contracts only)
- `004-multi-session-portal` — multi-session model (predecessor to current shared-inbox surface)

`005-shared-company-inbox/DESIGN.md` is referenced elsewhere but is **not present** in this repo. Re-supply it if needed. `IMPLEMENTATION_PLAN.md` remains the 24×7 persistence north star.

---

## 20. Architectural invariants (do not violate)

These are the load-bearing rules that keep the system correct under failure and concurrency:

1. **Multi-tenancy** — every chat/message/media/lock/note query scopes by `session_id`.
2. **Single persistence pipeline** — all inbound funnels through `_persistIncomingMessage`; idempotent via `messages` PK `(session_id, chat_id, id)`.
3. **DLQ on persistence failure** — never swallow an insert error silently; write to the DLQ.
4. **Single media pipeline** — all downloads via `downloadAndPersistMedia`; no inline route logic.
5. **Postgres is truth, socket is a nudge** — frontend rehydrates from REST, socket events only append.
6. **Notifications fire once; the socket emit is never gated server-side.** The backend always emits `new_notification`, and `NotificationProvider` applies prefs in-app. The OS-push gates (`evaluatePushPolicy`, active-chat suppression, manual Online/Offline) live once in `service.js` and apply to Web Push + FCM only.
7. **Locks are advisory**: never block a send. No override audit row is written today.
8. **Claim ≠ lock** — persistent ownership vs transient typing-lock; different tables.
9. **Presence-bridge for services** — services import `presence-bridge.js`, never `server.js`.
10. **Only `@s.whatsapp.net` / `@g.us` become chats.** `@lid` is remapped to PN and dropped only if unresolvable; `@bot` and broadcast are dropped. Keep LID→name in `contacts`.
11. **No hardcoded hex** in frontend components — design tokens only.
12. **Tag colors are app-validated** (`TAG_COLORS`, no DB CHECK). Extend the constant and the frontend palette together.
13. **Boot order is load-bearing** — Phase 2 schema init order, Phase 4 auto-resume, `jsonErrorFallback` registered last, `HOST=::` dual-stack.
14. **AI is suggestion-only** — `/api/ai` never sends; the agent's Send button is the only send path for an improved draft, and the draft/result are never logged.

---

## 21. Known gotchas

- **`backend/server.js` and `backend/db.js` are not valid UTF-8.**
  - server.js has a literal NUL in its `safeContentDispositionFilename` regex.
  - db.js has NUL + Latin-1 bytes in `NON_LATIN1_RE` / `safeText`.
  - grep tools silently return nothing for them, and `git diff` treats them as binary. Read them with line ranges (`:raw` for db.js), or use `grep -a`.
- **`/media/*` requires auth** — it's not a public mount; works in `<img>` only via the cookie-forwarding rewrite.
- **No migration tool** — all schema via `CREATE TABLE IF NOT EXISTS` / `ALTER … ADD COLUMN IF NOT EXISTS`.
- **Cookie/`NODE_ENV` decoupling** — see §10; the #1 cause of local prod-mode login loops.
- **Stale README:** it lists Baileys 6.7 and references the absent `.specify/` / `specs/005`. `CLAUDE.md` + this doc are current.
- **Absent from this repo:** `.specify/` constitution, `render.yaml`, `DEPLOY.md`, `specs/005-shared-company-inbox/`, `.vercelignore`, `baileys Readme doc.md`. Git history has many commits, including a `filter-branch` rewrite; whether older commits hold these files is unverified. Re-supply them if needed. Current deploy notes live in `docs/deploy.md` + `docs/backup-restore.md`.
- **`logs/edit-debug.jsonl` is an opt-in Baileys event firehose** (`WA_EDIT_DEBUG=1`; off by default).
  - When on, `sessionManager.js` writes a `BAILEYS_EVENT` line synchronously (`appendFileSync`) on the hot event path for every event except creds/connection/presence/blocklist updates, to `<cwd>/logs/edit-debug.jsonl` (`backend/logs/` under both dev and PM2). It used to be always-on and grew unbounded; enable it only while diagnosing edits.
- **`/api/whatsapp/repair` is destructive** for `credsless_connected` / `logged_out_pending_repair`. It wipes creds, chats, messages and contacts, and forces a fresh QR. Combined with the cwd-relative `AUTH_DIR` fallback in `health-detector.js`, an unset `AUTH_DIR` is dangerous.
- **`releases/` holds tracked binaries** (§13.3).
- **`sw.js` references a non-existent `/icons/badge.png`**, so the push badge falls back to the OS default.
- **Capacitor:** `android/local.properties` `sdk.dir` must use forward slashes (`.properties` treats `\` as an escape). `google-services.json` is gitignored and applied conditionally; adding it requires `cap:sync` + an APK rebuild.
- **Meetings:** see §16 for the OAuth, framing and Node-version gotchas.

## 22. Credentials

Client logins (RDP, MT5 manager, CRM…) per project, so operators stop pasting master passwords into chats. Mirrors the planner.4xbo.com Credentials screen but is a **separate store**: the planner lives in its own Supabase project, and its credentials are plain JSON there. Nothing syncs between them.

- **Module:** `backend/src/credentials/{crypto,validate,db,routes,totp,vault,vault-routes,authenticators,authenticator-routes}.js`, mounted at `/api/credentials`. It owns its ten tables, reads `auth_users` for names, and imports no WhatsApp, notification or presence code. Tests: `backend/test/credentials-*.test.js` (`npm --prefix backend test`).
- **Tables** (`initCredentialsSchema`, after the news schema in Phase 2; `down.sql` reverses it):
  - `credential_projects(name, status active|inactive, tags TEXT[], deleted_at, deleted_by_user_id)`: soft delete via `deleted_at`, by a Credentials admin with a fresh authenticator code only (the option was removed for everyone on 2026-10-27/28 and brought back admin-only with the code on 2026-10-29); a Credentials admin restores it. Names are unique case-insensitively among live projects only (`ux_credential_projects_live_name`, partial; it replaced `ux_credential_projects_name`, which `initCredentialsSchema` drops). PATCH sets only the keys sent. A deleted project hides its credentials everywhere (list, view, edit, delete/restore, audit, export) without touching their own `deleted_at`, so restoring the project brings them back as they were.
  - `credentials(project_id, summary, created/updated/deleted by + at)`: soft delete via `deleted_at`, by a Credentials admin only (the row's bin is hidden for vault users).
  - `credential_fields(name, value_encrypted, iv, auth_tag, is_secret, sort_order)`.
  - `credential_versions(credential_id, summary, saved_at/by, replaced_at/by)` + `credential_version_fields` (same columns as `credential_fields`, keyed by `version_id`): the summary and fields an update replaced, newest 20 per credential; both cascade with the credential.
  - `credential_audit_logs(user_id, username, action, credential_id, project_id, authenticator_id, detail, ip, created_at)`. Actions: view, reveal, copy, create, update, delete, restore, view_version, project_create, project_update, project_delete, project_restore, vault_unlock, vault_failed, vault_enroll, vault_lock, vault_account_create/update/delete, export, otp_create/update/delete/restore/view/copy/share, otp_section_create/update/delete (`AUDIT_ACTIONS`; the CHECK constraint is dropped and re-added on every boot so a new action applies to old databases, which also means a code rollback that drops actions must first delete their rows, see `down.sql`). `detail` holds field names, counts, ids and timestamps, never values.
  - `credential_authenticators(name, account, issuer, secret_encrypted/iv/tag, algorithm SHA1|SHA256|SHA512, digits 6–8, period 10–120 s, section_id, created/updated/deleted by + at)`: the Authenticator page's shared TOTP keys (below). Created after the audit table, which then gets the nullable `authenticator_id` column. `credential_authenticator_sections(name unique case-insensitively, created_by, created_at, updated_at)` groups them (TFB, Centroid, Internal…); `section_id` is nullable (`ON DELETE SET NULL`), null = "No section".
  - `credential_vault_accounts(user_id PK, username = authenticator label (portal username for new logins; older rows keep their old login email), role admin|user, can_export, totp_secret/iv/tag, totp_last_step, enrolled_at, failed_attempts, locked_until, disabled_at, last_unlock_at)` and `credential_vault_sessions(token_hash, user_id, portal_sid, expires_at)` (`initVaultSchema`, right after `initCredentialsSchema`). `password_hash` (now nullable) and `needs_password` are left over from the removed email + password sign-in and are no longer read; the unique index on `username` is dropped on boot.
- **Vault sign-in** (`vault.js`, routes in `vault-routes.js` at `/vault`): an authenticator-code sign-in in front of every Credentials data route (`requireVault()` after the `/vault` and `/authenticators` mounts → 401 `vault_locked`). The Authenticator page is outside it (portal login only, since 2026-11-13). There is no vault email or password; the portal login is the first factor.
  - Every portal admin/operator has a login without anyone creating it: `provisionVaultAccounts()` inserts the missing rows from `auth_users` (`ON CONFLICT DO NOTHING`) whenever one is needed (`accountOf()` for status and sign-in, the Access list, an admin PATCH), with portal admins as Credentials `admin` and operators as `user`, `can_export` off. There is no create or delete endpoint; disabling is how someone is shut out. Old `vault_account_create/delete` audit rows stay valid.
  - Setup (first visit, or after an admin resets the authenticator): `POST /vault/enroll` returns a 5-minute in-memory challenge with a fresh secret, its otpauth QR (`qrcode`, data URL) and the base32 key (409 `already_enrolled` once set up). `POST /vault/verify { challengeId, code }` checks the RFC 6238 code (`totp.js`: SHA-1, 30 s, 6 digits, ±1 step, a step is accepted once via `totp_last_step`), stores the secret AES-GCM-encrypted (AAD `vault-totp:<userId>`, guarded by `enrolled_at IS NULL` against two tabs), and sets `portal_vault` (httpOnly, `Path=/api/credentials`, sha256 stored server-side).
  - Afterwards `POST /vault/unlock { code }` opens a session (`quickVaultUnlock`; 401 `enroll_required` before setup). `loadVaultSession` only accepts sessions of enrolled logins. Setup is trust-on-first-use: whoever first opens Credentials with a person's portal session binds that person's authenticator. Until then Access shows "Scans QR code on first visit"; an admin can disable the login or reset the authenticator if the wrong device set it up (`vault_enroll` is in Activity).
  - A session is bound to the user and the portal session (`portal_sid`), so signing out of the portal ends it; it expires after `CREDENTIALS_VAULT_TTL_MS` (default 1 h, absolute, not sliding).
  - Five wrong codes set `locked_until` (+15 min, 423 `vault_locked_out`). PATCH `/vault/accounts/:userId` can unlock, reset the authenticator (ends their sessions, next visit shows a new QR), change the role, toggle `canExport`, disable.
  - **Roles:** in-vault admin features (deleting projects with a fresh authenticator code, restoring credentials and projects, both Recently deleted lists, Activity) check the login's own `role` (`requireVaultAdmin()`, 403 `vault_admin_required`), not the portal role. Any role creates and edits (name, tags, active/inactive) projects, and adds, edits and (soft-)deletes credentials. Managing logins (`/vault/accounts`) uses `requireAccessAdmin()`: a portal admin always (no vault needed, so a lost authenticator, even their own, can be reset), otherwise a Credentials admin with an unlocked vault. `GET /vault/status` returns `role`, `enrolled`, `canManageAccess`.
  - The Access page is outside the gate for portal admins only; a Credentials admin who isn't a portal admin unlocks first. The Authenticator page is outside it for everyone (`layout.tsx` skips `VaultGate` on `/credentials/authenticator`).
- **Activity** (`GET /activity`, admin + vault): `credential_audit_logs` newest first by id cursor (`before`), filters `action`, `userId`, `projectId`; joins the live credential summary and project name. `/activity/users` feeds the user filter.
- **Encryption:** AES-256-GCM, random 12-byte IV per value, AAD `credential:<id>` so a ciphertext copied into another credential fails to decrypt. Key `CREDENTIALS_ENC_KEY` (32 bytes, base64 or hex), read from the env on each use. No key → every route answers 503 `credentials_not_configured`, and boot logs `credentials_not_configured` (otherwise `credentials_configured`). There is no key rotation: a new key makes old values unreadable.
- **PDF export** (`POST /export`, `export-pdf.js`): needs `credential_vault_accounts.can_export` (admin-granted on Access, `canExport` in status/list/PATCH), a fresh authenticator code (`confirmFreshCode()`, same replay guard and lockout as sign-in), a PDF password (8–64) and the `cred-export` limiter (5, then 1/min). Scope: one project (any status) or all active projects, `includeInactive` for the rest; empty projects are skipped in a full export. The `export` audit row (scope, counts) is written before the file is built. pdfkit renders A4 with built-in Helvetica/Courier (WinAnsi only; other characters become `?` with a note), repeats "<project> (continued)" on spill-over pages, footers every page, and encrypts with AES-256 (PDF 1.7 ext 3, random owner password, copying allowed, editing off). The frontend posts through `postForBlob()` (`lib/api.ts`) and saves the blob with `saveBlob()` (`lib/native/save-file.ts`). In the Android app it sends `X-Download-Ticket: 1` instead and gets `{ url, filename }`: the encrypted PDF waits in memory for 2 minutes behind an owner-only link (§13.1).
- **Only `getCredential()`, `getCredentialVersion()` and `loadCredentialsForExport()` decrypt credential values** (plus `getAuthenticatorCodes()` and `shareAuthenticator()` for Authenticator keys, below, and `vault.js` for the sign-in TOTP secret). `getCredential()` writes the `view` audit row before returning and fails closed if that insert fails. The list queries select counts and summaries only. Update replaces the whole field list in one transaction, first snapshotting the old summary and fields into `credential_versions` + `credential_version_fields` (ciphertexts copied as-is; the AAD is `credential:<id>`), keeping the newest 20 (`MAX_VERSIONS`). `GET /:id/versions` lists them (summary, field count, saved/replaced at + by; no values; `versionCount` is on the credential summaries); `GET /:id/versions/:versionId` decrypts one, spends the `cred-reveal` limiter and writes a `view_version` audit row (detail: `versionId`, `replacedAt`) before returning. A deleted credential or project hides its history (404). The project page shows a History button on credentials with versions (`CredentialHistoryDialog`: list, then "Show values" per version, secrets masked, copy/reveal reported like current values).
- **Access:** `requireAuth` + `requireRole("admin","operator")` on the whole router, then `/vault`, then `/authenticators` (no vault session), then `requireVault()`. Credentials-admin only (vault role): credential soft delete (`DELETE /:id`; 403 for vault users, and the bin isn't rendered for them), project delete (`DELETE /projects/:projectId` with `{ code }`: a fresh authenticator code via `confirmFreshCode(…, "delete_code")`, checked after the admin role and after the project is found, so a non-admin or a missing project never uses up a code), restore (`POST /:id/restore`, `POST /projects/:projectId/restore`), the deleted lists (`GET /projects/:projectId/deleted`, `GET /projects/deleted`), Activity. Any role: project create and edit; credential add, edit, and its previous versions (`GET /:id/versions[/:versionId]`). A restore whose project name is now taken answers 409 `project_exists`. Login management: portal admin or Credentials admin. Export needs the per-login `can_export` grant (any role). Writes need CSRF. All responses are `Cache-Control: no-store`. Limiters `cred-reveal` (on `GET /:id` and `GET /:id/versions/:versionId`), `cred-audit`, `cred-vault-login` (enroll, verify, unlock), `cred-export`, `cred-project-delete` (5, then 1/min).
- **Browser-reported events:** reveal (first eye-toggle per field) and copy (one field or the whole credential) are posted to `POST /:id/audit`; reporting never blocks the action.
- **Authenticator** (`authenticators.js`, routes `authenticator-routes.js` mounted at `/authenticators` right after `/vault` and **before** `requireVault()`, so it needs only the portal login (admin/operator), no vault unlock (removed on request, 2026-11-13); also before every `/:id` route, which would read "authenticators" as a credential id): the 2FA codes of shared company accounts, like a phone authenticator app, grouped in the page's own sections (TFB, Centroid, Internal…; not Credentials projects). Every portal admin/operator sees every entry.
  - **The setup key leaves the server only through Share (below).** It is stored base32, AES-256-GCM encrypted with AAD `authenticator:<id>` (the id is taken with `nextval` before the insert). `getAuthenticatorCodes()` is the vault's fourth decrypting path: `GET /authenticators` returns each live entry's `code`, `next` and `expiresAt` (server clock, plus `now`), never the key. It writes an `otp_view` audit row (detail `count`) before decrypting, at most once per user every 10 minutes (`VIEW_AUDIT_EVERY_MS`), because the page polls; a failed insert fails the request. An entry whose key won't decrypt comes back with `code: null`. Limiter `cred-otp` (20, then 1 per 3 s).
  - **Writes:** `POST /` takes `{ name, account?, issuer?, secret, algorithm?, digits?, period? }` or `{ name?, account?, uri }` (an `otpauth://totp/Issuer:account?secret=…` link; the name falls back to its issuer, then account). The UI always sends the first form (it parses links and exports itself). `PATCH /:aid` renames or changes the account; a `secret` or `uri` there replaces the key and its settings, never the name. Setup keys are normalised (spaces, dashes, `=`, lower case) and must be 16–205 base32 characters (16 is Google Authenticator's minimum). Refused with their own codes: `otp_invalid_secret`, `otp_invalid_uri`, `otp_hotp_unsupported` (counter-based keys) and `otp_migration_unsupported` (a Google Authenticator export sent as `uri`; the browser unpacks those, below). Limits are duplicated in `validate.js` (`AUTHENTICATOR_LIMITS`) and `lib/credentials.ts`.
  - **Delete:** any vault user, soft (`DELETE /:aid`, `otp_delete` with the name). There is no restore and no deleted list in the API or UI (removed on request, 2026-11-12); the row stays so Activity keeps the name, and `otp_restore` stays in `AUDIT_ACTIONS` only for old rows. Copies are browser-reported (`POST /:aid/audit { action: "copy" }` → `otp_copy`). The Activity feed joins the entry name (`authenticator` on each item).
  - **Share** (added 2026-11-15, so an employee can put an account on their own phone): `POST /:aid/share` (any portal admin/operator, CSRF, POST so it is never prefetched; limiter `cred-otp-share`, 20 then 1 per 15 s) is the fifth decrypting path and the only one that returns a key. `shareAuthenticator()` reads and decrypts the live entry (409 `otp_key_unreadable` if the key won't decrypt or decode, nothing audited), writes `otp_share` (detail `name`, never the key; a failed insert fails the request), then returns the summary plus `secret` (base32), `uri` and `qr` (`qrcode` PNG data URL of `uri`). `shareUri()` titles the link with the entry's portal name (the page's "Issuer"): `otpauth://totp/<name>:<account>?secret=…&issuer=<name>&algorithm=…&digits=…&period=…`, or just `<name>` with no `issuer` when there is no account (Google Authenticator would otherwise show "Name (Name)"); `:` in either part becomes a space, every part is percent-encoded (never `+`), and the entry's own algorithm/digits/period always go along so the phone makes the portal's codes. The UI is `AuthenticatorShareModal`: QR in a white tile, two scan steps, the key in groups of four with Copy (`copySecret`), the settings line when they aren't SHA1/6/30, an "Open in authenticator app" `otpauth:` link on coarse-pointer (touch) devices only, and a warning that whoever holds the key makes codes until the website's 2FA is reset. It fetches once per open (a ref absorbs React Strict Mode's second effect, so one open = one audit row), drops a reply that lands after close, and clears the key from state on close. Activity labels it "Shared authenticator key" (red, like a PDF download). Reverting only Share: relabel the rows first (`down.sql`), or the CHECK rebuild stops the boot.
  - **Sections** (`POST /sections`, `PATCH /sections/:sid`, `DELETE /sections/:sid`, all any vault user; mounted before `/:aid`): `GET /` returns `sections` beside `items`, and every item carries `sectionId`. `POST /` and `PATCH /:aid` take `sectionId` (null = no section; an unknown id → 400 `section_not_found`, checked `FOR SHARE` so a concurrent delete can't orphan it). Names are unique case-insensitively (409 `section_exists`). A section is deleted only while it holds no live account (409 `section_not_empty`); soft-deleted accounts in it just lose their section. Audited as `otp_section_create/update/delete` (detail: `sectionId`, `name`, `previousName`).
  - **Page** (`app/credentials/authenticator/page.tsx`, menu item below Projects; wrapped in `Suspense` for `useSearchParams`): opens on section cards (name, account count, ⋮ Rename/Delete, plus a "No section" card while unsectioned accounts exist) with **New section** and a "Search all accounts" box that lists matching codes from every section with a section chip. A card opens `?section=<id>` (or `?section=none`): back arrow, the section name, **Add account** (new accounts go into that section), its code rows. Each row: issuer as the name, account, the code grouped 3+3 or 4+4, a countdown ring, ⋮ Share/Edit/Delete (no Share on an entry whose key is unreadable; section cards have only Rename/Delete); a code turns red in its last 5 s; tapping it copies through `copySecret`. It refetches about a second after the earliest `expiresAt` (so `next` is always on hand and shown the moment a code expires), stops while the tab is hidden and refetches on return, and corrects the countdown by the server-clock skew. **Add account** (`AuthenticatorAddModal`, modelled on the "Authenticator - 2FA" browser extension) has three tabs: **QR code** ("Paste QR screenshot" reads an image or `otpauth` link with `navigator.clipboard.read()`, so the browser asks once for clipboard access, hidden where the API is missing; "Upload QR image"; Ctrl+V) adds right away; **Manual** (Issuer, Account, Secret, Type = Time-based only, Algorithm, Digits, Period) → Save; **Paste** (otpauth links, one per line, or a Google Authenticator `otpauth-migration://` export) → Import. There is no "select QR on page": a web page can't read another tab without the browser's screen-share picker (an extension can), so the screenshot is taken with Win+Shift+S. QR images are decoded in the browser with `jsqr`, never uploaded. `parseAuthenticatorImport` (`lib/credentials.ts`) unpacks Google exports (a small protobuf reader) into one create per account, skipping counter-based or too-short ones by name; the toast lists what was skipped or failed. **Edit account** (`AuthenticatorEditModal`) changes Issuer, Account and Section and can take a new secret. The dialogs reset while rendering when they open (not in an effect), so a reopened dialog never shows the previous text for a frame. Live camera scanning is not built: `next.config.js` sends `Permissions-Policy: camera=()`, and the Android app would need the CAMERA permission and an APK rebuild.
  - The codes follow the server clock: keep NTP on the VPS. The PDF export does not include authenticator keys.
- **Frontend:** `app/credentials/layout.tsx` gives the section its own menu: **Credentials**, **Projects**, **Authenticator** (everyone), **Activity** (Credentials admins) and **Access** (portal admins and Credentials admins); a rail at `lg+` (headed by a Vault locked/unlocked tile), a segmented switch below (icon over label on phones, so all five fit at 360 px); hidden for viewers. Activity, Access and Authenticator share `PageHeader` (accent eyebrow, large title, actions) and `Panel` (empty/error states) from `components/credentials/ui.tsx`; the Credentials, Projects and project pages keep their own original layout. It wraps everything in `VaultProvider` (status, 1-hour expiry timer, `VAULT_LOCKED_EVENT` from any API call that gets `vault_locked`) and shows `VaultGate` instead of the page until unlocked, except on Access for portal admins. `VaultGate` shows the QR setup (`vaultEnroll` + `vaultVerify`) when the login isn't enrolled and just the code (`vaultQuickUnlock`) otherwise; an expired setup fetches a new QR, and a changed setup state re-reads the status (the form is keyed on `enrolled`). Page-level admin checks read `useVault().status.role`, not the portal role. There is no unlocked badge or manual lock in the UI: the session ends only when the hour runs out (the "Credentials locked" toast) or the portal session ends; `POST /vault/lock` stays in the API but nothing in the frontend calls it. `/credentials` is the credential picker (project grid + counts, search, Download PDF); it has no New Project button, and its empty state links to Projects. `/credentials/projects` is the client list: New Project, cards with modules (tags), status, credential count and a ⋮ menu (View credentials, Edit project, Mark active/inactive, and Delete project for Credentials admins), and for Credentials admins a Recently deleted list with Restore. `/credentials/[projectId]` holds Edit project, Delete project (Credentials admins; back to `/credentials` after), the accordion, add/edit, delete and Recently deleted, and counts as the Credentials item. Both Delete project entries open `DeleteProjectDialog`: a warning naming how many credentials disappear and that an admin can restore it, a 6-digit `CodeInput`, and a red Delete project button that stays disabled until six digits are in; a wrong code clears the boxes and shows the server message. `/credentials/authenticator` is the Authenticator page (above). `/credentials/activity` is the audit feed with action/user filters. `/credentials/access` lists every admin/operator (all have a login): a plain title with Refresh / Add employee, a toolbar (name search, status filter All / Active / Awaiting setup / Needs attention = locked or disabled, role filter, each with counts), then one plain card each (you first, then locked, disabled, awaiting setup, active; no animation or pulsing) with initials, portal role + relative last unlock, a neutral role badge, a status badge whose colour is the only colour on the card (green Active, yellow Awaiting setup, red Locked until … / Disabled), a PDF export badge, one state-based quick action (Active → Reset authenticator, Locked → Unlock, Disabled → Enable) and a keyboard-navigable ⋮ menu (change role, PDF, reset authenticator, unlock, disable/enable). The state precedence lives in `stateOf()`. Components: `components/credentials/*`; client: `lib/credentials.ts` (data calls go through `guarded()` so a `vault_locked` answer re-locks the UI). Expanding a row fetches its values; collapsing drops them. `copySecret` blanks the clipboard 1 minute later (`CLIPBOARD_CLEAR_MS`; the copy toast is `COPIED_LABEL`, "Copied · clears in 1 min") if the tab still has focus. The secret-name pattern (`pass|pin|secret|key|token`) and the length limits are duplicated in `lib/credentials.ts` and `validate.js`, so change both.

---

*Generated from the live codebase and the verified `CLAUDE.md` contract. Keep this document in sync when boot phases, the persistence pipeline, the realtime event set, or the data schema change.*
