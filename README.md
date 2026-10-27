# 4XBO Portal

Internal operations portal with a **shared company WhatsApp inbox** (Baileys), employee directory, RBAC, audit log, real-time presence, admin activity tracking, and multi-agent collaboration (chat locks + internal notes). Includes a support-CRM layer (claim / status / tags / mute), canned replies, customer profiles, agent SLA reporting, Web Push + native Android (FCM) notifications, and an installable Android app (Capacitor).

> Quickest orientation for AI tooling and new contributors is [`CLAUDE.md`](./CLAUDE.md) — it carries the load-bearing architecture, conventions, and gotchas. Detailed product spec and feature inventory live in [`project.md`](./project.md); full system architecture (backend boot, WhatsApp engine, persistence pipeline, data schema, realtime, frontend, deployment) in [`ARCHITECTURE.md`](./ARCHITECTURE.md). Deployment + recovery runbooks are in [`docs/deploy.md`](./docs/deploy.md) and [`docs/backup-restore.md`](./docs/backup-restore.md); native Android in [`ANDROID_CAPACITOR.md`](./ANDROID_CAPACITOR.md) and FCM in [`FCM_PUSH.md`](./FCM_PUSH.md). This README is the quick-start.

---

## Stack

| Layer | Tech |
|---|---|
| Frontend | Next.js 14 (App Router), React 18, TypeScript, Tailwind; Capacitor 7 (Android) |
| Backend | Node 20 (`>=20 <25`), Express 4, Socket.IO, Baileys 7 (`@whiskeysockets/baileys@^7.0.0-rc13`) |
| Database | PostgreSQL 14+ (UTF8 recommended — see notes below) |
| Push | Web Push (VAPID) + Firebase Cloud Messaging (native Android) |
| Realtime | Socket.IO rooms (`user:*`, `role:admin`, `wa:<sessionId>`) |
| Auth | bcrypt + server-side pepper, httpOnly cookies, CSRF double-submit |

---

## Quick start (Windows / dev)

```bash
git clone <your-repo-url>
cd <repo-folder>

# install root + backend + frontend deps
npm run install:all

# env: backend
cp backend/.env.example backend/.env
# edit DATABASE_URL, AUTH_PEPPER (32+ chars), BOOTSTRAP_ADMIN_*

# env: frontend
cp frontend/.env.example frontend/.env.local
# BACKEND_URL=http://localhost:4000

# create the database (UTF8 from template0)
psql -U postgres -c "CREATE DATABASE wa WITH ENCODING 'UTF8' TEMPLATE template0;"

# run backend, frontend and Meet Scheduler (:3100)
npm run dev
```

Or on Windows, double-click `start.bat` — auto-seeds env files, pings Postgres, opens browser. With PM2 installed it starts the **production** profile (`NODE_ENV=production`: VAPID keys required, `next start` needs a prior build), so prefer `npm run dev` for development.

Backend → `http://localhost:4000`
Frontend → `http://localhost:3000`

---

## Demo / dev shortcuts

The dev environment supports a no-login bypass for demos. The backend flag **refuses to engage in production**.

```ini
# backend/.env
DISABLE_AUTH=1     # skip cookie/CSRF checks; impersonate first admin row

# frontend/.env.local
NEXT_PUBLIC_DISABLE_AUTH=1   # skip /login redirect; fallback to admin
```

Only `DISABLE_AUTH` is gated on `NODE_ENV !== "production"`. `NEXT_PUBLIC_DISABLE_AUTH` is not gated (`frontend/components/AuthGate.tsx`): it only skips the client-side `/login` redirect, and the backend still enforces auth.

To restore login: remove the two flags + restart.

---

## Repo layout

```
.
├── backend/                Node + Express + Socket.IO + Baileys
│   ├── server.js           HTTP + WebSocket entry
│   ├── db.js               Postgres pool + chats/messages helpers
│   ├── src/
│   │   ├── auth/           bcrypt, sessions, lockout, audit, bootstrap
│   │   ├── routes/         auth, users
│   │   ├── hr/             employees, departments, activity, photos
│   │   ├── presence/       online/offline tracking
│   │   ├── middleware/     requireAuth, requireCsrf, requireRole,
│   │   │                   rateLimit, securityHeaders
│   │   ├── whatsapp/       sessionManager (Baileys lifecycle),
│   │   │                   company-routes (shared inbox),
│   │   │                   db (whatsapp_sessions, wa_sync_logs, contacts)
│   │   └── util/           logger, httpError, clientIp
│   ├── auth/<sessionId>/   Baileys multi-file auth (gitignored)
│   ├── media/              Cached inbound media (gitignored)
│   └── uploads/            Multer temp + employee avatars (gitignored)
│
├── frontend/               Next.js 14 (App Router) + Tailwind
│   ├── app/                Routed pages
│   ├── components/         AuthGate, WhatsAppWidget, ChatList, ChatPanel,
│   │                       QRLogin, shell (Sidebar, Topbar, AppShell)
│   └── lib/                api, auth, socket, realtime,
│                           company-session, hooks/useChats, hooks/useMessages
│
├── design-system/whatsapp-operations-portal/MASTER.md   # tokens (constitution-bound)
├── specs/                  Per-feature SDD present in-repo (001-portal-auth-rbac,
│                           003-employee-mgmt, 004-multi-session-portal). The
│                           005-shared-company-inbox spec and .specify/memory/
│                           constitution.md are referenced but ABSENT from this repo
│                           and unrecoverable from git history — re-supply if needed.
│
├── start.bat               Windows dev launcher (env seed, port check, browser open)
├── scripts/fix-postgres.ps1  Admin: reset postgres pw + create app DB
└── project.md              Full product + architecture doc
```

---

## WhatsApp integration (Baileys)

Hardened against the readme best practices. Highlights:

| Concern | Implementation |
|---|---|
| Auth keys | wrapped with `makeCacheableSignalKeyStore` — cuts repeat disk reads |
| Group metadata | `NodeCache` (5min TTL), refreshed on `groups.update` + `group-participants.update` |
| Message retry / poll decrypt | `getMessage` callback backed by `getMessageRaw(sessionId, jid, id)` |
| History window | `browser: Browsers.macOS("WA Demo Portal")` + `syncFullHistory: true` |
| Calls | `sock.rejectCall` on every `offer` (Baileys can't relay) |
| Reconnect | exponential backoff 2s → 60s with jitter |
| Identity-change | on `connection.open`, if `sock.user.id` ≠ stored phone → `purgeSessionData` before persisting new number |
| Notifications | `markOnlineOnConnect: false` so phone keeps receiving pushes |

### Manual history sync

`POST /api/wa/company/sync` (admin/operator) walks the top N chats by recency and calls `sock.fetchMessageHistory(perChat, oldest.key, oldest.ts)` for each. Results land via `messaging-history.set`; duplicates are dropped by the `(session_id, chat_id, id)` PK. Idempotent against concurrent runs (409). Auto-fires once 12s after pair completes.

A persistent `wa_sync_logs` table records every run (`trigger`, `started_at`, `chats_added`, `messages_added`, `contacts_added`, `status`).

UI: Refresh icon in the WhatsApp panel header.

### Inbox filter

Only `@s.whatsapp.net` (1-on-1) and `@g.us` (groups) are persisted as chats. `@lid` (anonymous group-participant aliases) and `@bot` are dropped at every ingest point (`chats.upsert`, `messaging-history.set`, `_normalize`, `_applySavedContacts`). LID → name mappings still land in the `contacts` table so participant display works inside groups.

---

## Key endpoints

### Auth
```
POST   /api/auth/login            { username, password, mode?: 'admin'|'employee' }
POST   /api/auth/logout
GET    /api/auth/me
POST   /api/auth/change-password
POST   /api/auth/recover-password { username, recoverySecret, newPassword }
GET    /api/auth/recover-info
```

### Shared WhatsApp inbox
```
GET    /api/wa/company                       session status
POST   /api/wa/company/connect               admin: start Baileys
POST   /api/wa/company/refresh-qr            admin: rotate QR
POST   /api/wa/company/disconnect            admin: tear down
GET    /api/wa/company/chats                 chat list
GET    /api/wa/company/messages/:chatId      paginated (limit, before)
POST   /api/wa/company/send/text             admin/operator
POST   /api/wa/company/send/media            admin/operator
POST   /api/wa/company/history/:chatId       admin/operator: walk back one page in one chat
POST   /api/wa/company/sync                  admin/operator: walk back N chats
GET    /api/wa/company/sync/logs             recent sync runs
GET    /api/wa/company/media/:chatId/:msgId  lazy media fetch
```

Additional WhatsApp surfaces (see `CLAUDE.md` / `ARCHITECTURE.md` for the full map): `/api/wa/company/collab` (locks, internal notes, agent activity), `/api/wa/company/support` (claim / status / tags / mute / bulk), `/api/wa/company/canned` (canned replies), `/api/wa/company/profiles` (customer profiles), `/api/wa/company/export` (CSV transcript), `/api/admin/agent-performance` (SLA dashboard), `/api/whatsapp/{resync,recover}` (non-admin self-service repair), and `/api/push` + `/api/push/fcm/*` (Web Push + native Android notifications).

### Employees / departments
```
GET    /api/employees           list
GET    /api/employees/me
PATCH  /api/employees/me
POST   /api/employees/me/photo
GET    /api/employees/:id
POST   /api/employees           admin
PATCH  /api/employees/:id       admin
POST   /api/employees/:id/archive  admin: terminate (disable login, history kept)
DELETE /api/employees/:id       admin, terminated only: delete permanently (frees username + email)
GET    /api/departments
POST   /api/departments         admin
PATCH  /api/departments/:id     admin
POST   /api/departments/:id/archive  admin
```

---

## Credentials

`/credentials` keeps client logins (RDP, MT5 manager, CRM…) per project, so nobody pastes master passwords into WhatsApp. Separate from planner.4xbo.com: data lives only in this portal's Postgres.

**Env (backend/.env):** `CREDENTIALS_ENC_KEY`, 32 random bytes as base64. Generate once:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Without it the API answers 503 and the page shows "Credentials are not configured". **Never change or lose it** once values are stored: every value becomes unreadable. Keep a copy outside the server; `scripts/backup.sh` does not back up `.env`.

**Migrations:** none to run. `initCredentialsSchema()` + `initVaultSchema()` create `credential_projects`, `credentials`, `credential_fields`, `credential_audit_logs`, `credential_vault_accounts` and `credential_vault_sessions` on boot. To reverse: `psql "$DATABASE_URL" -f backend/src/credentials/down.sql` (destroys all stored credentials) and remove the `/api/credentials` mount.

**Credentials login:** the whole section sits behind an authenticator code. Every portal admin and operator has a Credentials login automatically, including a newly added employee, so nobody creates one: portal admins start as Credentials **Admin**, operators as **User**. The first time someone opens Credentials they scan a QR code into an authenticator app (Google/Microsoft Authenticator, Authy) and type its 6-digit code. After that, each time the hour (`CREDENTIALS_VAULT_TTL_MS`) runs out they only type the code. There is no separate email or password. On **Credentials → Access** an admin changes someone's role, allows PDF download, **resets the authenticator** (lost phone: a new QR next visit) or disables the login. Five wrong codes lock the login for 15 minutes; an admin can unlock it. The session is an httpOnly cookie bound to the portal session.

**Access:**

| Role in Credentials | Projects | Credentials | Also |
|---|---|---|---|
| Admin | create, edit, active/inactive | view, reveal, copy, add, edit, delete, restore | **Activity** (who did what) and **Access** (roles, PDF permission, reset authenticator, disable) |
| User | browse | view, reveal, copy, add, edit, delete (an admin can restore) | — |

The Credentials role is changed on Access and is separate from the portal role: an operator can be a Credentials Admin. Portal viewers get no link and no login. Portal admins can always open Access without unlocking, so they can reset a lost authenticator, their own included.

**Download as PDF:** only vault logins an admin has allowed (Access page, the row's ⋮ → Allow PDF download) see a **Download PDF** button: on Credentials for all active projects (optionally inactive too), and on a project page for that project. Each download asks for a password to lock the file and a new authenticator code; the server builds the PDF (pdfkit), encrypts it with AES-256 under that password, stamps "CONFIDENTIAL · Exported by … · time" on every page and records it in Activity. Limited to 5, then 1 per minute per user. Values with characters outside Latin-1 print as `?` with a note. On the Android app the download needs a browser (the WebView can't save `blob:` files).

**Security:** values are AES-256-GCM encrypted at rest with a fresh IV per value, bound to their credential; authenticator secrets are encrypted the same way. List endpoints return summaries and counts only. Only `GET /api/credentials/:id` (limited to 30 burst, then 1 per 2 s per user) and the PDF export decrypt, and both write their audit row first. Every view, reveal, copy, create, update, delete, restore, export and vault sign-in (success, failure, enrolment, lock) lands in `credential_audit_logs` (user, credential, project, IP, time), shown on **Activity**. Responses are `Cache-Control: no-store`.

```
GET    /api/credentials/projects                 projects + credential counts
POST   /api/credentials/projects                 admin: create project
PATCH  /api/credentials/projects/:projectId      admin: rename / status
GET    /api/credentials/projects/:projectId      project + summaries (no values)
GET    /api/credentials/projects/:projectId/deleted   admin
POST   /api/credentials/projects/:projectId      create credential
GET    /api/credentials/:id                      decrypted values (audited, rate-limited)
PUT    /api/credentials/:id                      replace summary + fields
DELETE /api/credentials/:id                      soft delete (any role)
POST   /api/credentials/:id/restore              admin
POST   /api/credentials/:id/audit                browser-reported reveal / copy
GET    /api/credentials/activity                 admin: audit feed (?before, limit, action, userId)
GET    /api/credentials/vault/status             this user's vault state
POST   /api/credentials/vault/enroll             first visit / after a reset → QR code + setup key
POST   /api/credentials/vault/verify             { challengeId, code } → stores the authenticator, vault cookie
POST   /api/credentials/vault/unlock             { code } → vault cookie (once the authenticator is set up)
POST   /api/credentials/vault/lock
POST   /api/credentials/export                   { scope: all|project, projectId?, includeInactive?, code, pdfPassword } → encrypted PDF (export permission)
GET    /api/credentials/vault/accounts           admin: every admin/operator and their vault login (automatic)
PATCH  /api/credentials/vault/accounts/:userId   admin: role, reset authenticator, unlock, disable, PDF permission (canExport)
```

Tests: `npm --prefix backend test` (needs a Postgres where the `DATABASE_URL` user may `CREATE DATABASE`; it uses a throwaway database and drops it).

---

## Database

Auto-created on boot (`initSchema()`, `initAuthSchema()`, `initWhatsAppSessionSchema()` etc.) — no migrations to run.

Tables: `auth_users`, `auth_sessions`, `auth_login_attempts`, `audit_log`, `hr_employees`, `hr_departments`, `hr_activity_log`, `user_presence`, `user_presence_log`, `whatsapp_sessions`, `wa_sync_logs`, `contacts`, `chats`, `messages`.

### Encoding note

Postgres on Windows often defaults to **WIN1252** which cannot store emoji / Hindi / Chinese codepoints. Symptom on insert: `character with byte sequence 0xf0 0x9f 0x98 0xad has no equivalent in encoding "WIN1252"` — the entire batch fails.

The app contains a **temporary `safeText` workaround** (`backend/db.js`) that strips codepoints > U+00FF before insert. ASCII / Latin1 content survives. Long-term fix: rebuild the DB as UTF8 (drop + create from `template0`), then the `safeText` calls become no-ops.

```bash
psql -U postgres -c "CREATE DATABASE wa WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"
```

`scripts/fix-postgres.ps1` automates a password reset + DB creation if you've forgotten your postgres password (must be run as Windows admin).

---

## Real-time

Socket.IO rooms:

| Room | Joined by | Receives |
|---|---|---|
| `user:<userId>` | every connected client | personal events (presence echoes) |
| `role:admin` | admin role | QR codes, admin broadcasts |
| `wa:<sessionId>` | every authed client | `status`, `ready`, `qr`, `reset`, `chats`, `chat:update`, `message`, `message-update`, `sync:start`, `sync:progress`, `sync:complete` |

The frontend's `RealtimeProvider` + `CompanySessionProvider` own the socket lifecycle and surface state via React context (`useConnectionState`, `useCompanySession`, `useChats`, `useMessages`, `useSyncState`).

---

## Scripts

| Command | What |
|---|---|
| `npm run install:all` | root + backend + frontend + Meet Scheduler |
| `npm run dev` | concurrently runs `dev:backend` + `dev:frontend` + `dev:meet` |
| `npm --prefix backend test` | backend tests (`node:test`; the Credentials module) |
| `npm run dev:backend` | `node --watch-path=server.js --watch-path=db.js --watch-path=src server.js` |
| `npm run dev:frontend` | `next dev -p 3000` |
| `npm run dev:meet` | Meet Scheduler on :3100 (`node --watch src/server.js`) |
| `start.bat` | Windows launcher: seeds env, pings PG, opens browser when frontend ready |
| `scripts/fix-postgres.ps1` | Admin helper: reset postgres pw via `pg_hba` trust flip; backs up + restores |

---

## Production

Runs under PM2 (`pm2 start ecosystem.config.cjs` — single-instance fork, autorestart, graceful SIGTERM). Deploy + recovery runbooks live in [`docs/deploy.md`](./docs/deploy.md) and [`docs/backup-restore.md`](./docs/backup-restore.md); the one-page operator playbook is [`docs/runbook.md`](./docs/runbook.md). The legacy `render.yaml` / `DEPLOY.md` are not present in this repo.

Boot validation in `backend/src/auth/config.js` refuses to start when `NODE_ENV=production` and any of `AUTH_PEPPER`, `DATABASE_URL`, or `FRONTEND_ORIGIN` is missing — or when `SKIP_DB=1` is set (auth requires Postgres). `validatePushBootEnv()` additionally exits in prod if the `VAPID_*` keys are absent (FCM is a non-fatal no-op when its Firebase creds are missing). Same-origin proxy via `frontend/next.config.js` rewrites is wired and works in dev too.

> **Cookie gotcha:** prod cookies default to `SameSite=None; Secure` and require HTTPS. On a plain-HTTP same-origin host, set `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false` (keeping `NODE_ENV=production`) or browsers silently drop the session cookie, producing a `/login?next=…` redirect loop. See `CLAUDE.md` → Gotchas.

---

## Governance

The governance rules from `.specify/memory/constitution.md` (v1.1.0) still apply to any change touching auth, RBAC, audit, secrets, or design tokens — but the `.specify/` tree is **absent from this repo and not recoverable from git history**; re-supply the file to amend its rules. Design tokens live in `design-system/whatsapp-operations-portal/MASTER.md` and are mirrored in `frontend/app/globals.css` + `frontend/tailwind.config.js` — no hardcoded hex in components.

---

## License

Private — internal 4XBO operations portal. Baileys is MIT-licensed and **not affiliated with WhatsApp / Meta** — see [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) for the disclaimer.


