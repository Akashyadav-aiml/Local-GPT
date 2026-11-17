# 4XBO Portal

Internal operations portal with a **shared company WhatsApp inbox**
(Baileys), employee directory, RBAC, audit log, real-time presence, and
admin activity tracking. One consolidated project doc. Two load-bearing
documents remain separate because code + governance reference them by path:

- **Constitution** — `.specify/memory/constitution.md`
- **Design tokens (Palette + Typography)** — `design-system/whatsapp-operations-portal/MASTER.md`

OpenAPI contracts live under `specs/001-portal-auth-rbac/contracts/` and
`specs/003-employee-mgmt/contracts/`. Feature specs live under
`specs/00*/`.

---

## Stack

| Layer | Tech |
|---|---|
| Frontend | Next.js 14 (App Router), React 18, TypeScript, Tailwind |
| Backend | Node 20+, Express 4, Socket.IO, Baileys |
| Database | PostgreSQL (single DB; `SKIP_DB=1` falls back to in-memory chat-only mode for dev) |
| Auth | bcryptjs (cost 12 default, env-tunable) + server-side pepper, httpOnly+Strict cookies, CSRF double-submit |
| Realtime | Socket.IO rooms (`user:*`, `role:admin`, `wa:<sessionId>`) |
| Logging | pino, structured JSON, PII redacted |

---

## Repo layout

```
.
├── backend/                Node.js + Express + Socket.IO + Baileys
│   ├── server.js           Entry: HTTP + WebSocket + Baileys driver
│   ├── db.js               Postgres pool + chats/messages helpers
│   └── src/
│       ├── auth/           bcrypt, sessions, lockout, audit, bootstrap
│       ├── routes/         auth, users
│       ├── hr/             employees, departments, activity, photos
│       ├── presence/       user_presence + log + routes
│       ├── middleware/     requireAuth, requireRole, requireCsrf, rateLimit,
│       │                   securityHeaders
│       ├── util/           logger (pino + redaction), httpError, clientIp
│       └── whatsapp/       sessionManager (Baileys lifecycle), routes
│                           (per-user sessions), company-routes (shared inbox),
│                           db (whatsapp_sessions + contacts)
│
├── frontend/               Next.js 14 (App Router) + Tailwind
│   ├── app/                Routed pages — see "Design pages" below.
│   ├── components/         AuthGate, TopNav, PresenceIndicator,
│   │                       WhatsAppWidget, ChatList, ChatPanel, QRLogin
│   └── lib/                api, auth, presence, activity, socket, types,
│                           company-session, session-context
│
├── design-system/whatsapp-operations-portal/
│   └── MASTER.md           Palette + typography (constitution-bound)
│
├── specs/
│   ├── 001-portal-auth-rbac/contracts/      OpenAPI YAML
│   ├── 003-employee-mgmt/contracts/         OpenAPI YAML
│   └── 004-multi-session-portal/            Live-relay spec set
│
├── .specify/
│   ├── memory/constitution.md    Governing rules (v1.1.0)
│   ├── templates/                Spec / plan / tasks / constitution templates
│   └── extensions/git/           Spec-Kit git helpers
│
├── package.json            Root: concurrently runs backend + frontend
├── start.bat               Windows dev convenience
└── project.md              This file
```

---

## First-time setup

```bash
git clone <your-repo-url>
cd <repo-folder>

# install root + backend + frontend
npm run install:all

# configure backend env
cp backend/.env.example backend/.env
# edit backend/.env:
#   DATABASE_URL
#   AUTH_PEPPER              (32+ chars; openssl rand -hex 32)
#   AUTH_RECOVERY_SECRET     (32+ chars; optional — gates /forgot-password)
#   BOOTSTRAP_ADMIN_USER + BOOTSTRAP_ADMIN_PASSWORD

# configure frontend env
cp frontend/.env.example frontend/.env.local
# BACKEND_URL=http://localhost:4000  (proxy target for the Next.js dev server)

# create database
psql -U postgres -c "CREATE DATABASE whatsapp_demo"

# run both servers
npm run dev
```

Backend → `http://localhost:4000`
Frontend → `http://localhost:3000`

Production deployment config is intentionally not included in this branch.

---

## Features

Detailed specs lived under `specs/<feature>/*.md`. Summary of the
current shipped feature set:

### 001 — Portal Auth + RBAC

Username + password sign-in gates the entire portal. Four roles:
`admin / hr / manager / operator` (plus legacy `viewer`). Account
lockout, audit logging, session expiry, CSRF on every unsafe verb.

- Endpoints: `POST /api/auth/login`, `POST /api/auth/logout`,
  `GET /api/auth/me`, `POST /api/auth/change-password`,
  `POST /api/auth/recover-password`, `GET /api/auth/recover-info`.
- Sessions: server-side row in `auth_sessions` (sid + csrf_token + idle/abs
  expiry); `portal_session` cookie (httpOnly+Strict in dev,
  SameSite=None;Secure in prod), `portal_csrf` cookie (JS-readable for
  header double-submit).
- Lockout: 10 fails / 15-min cool-off. Rate limit: 5/min/IP per username.
  Applies uniformly to every account, **admins included** — locked-out
  admins recover via `AUTH_RECOVERY_SECRET` on `/forgot-password`.
- Admin recovery: requires server-side `AUTH_RECOVERY_SECRET` (32+ chars).
  Admin-only; non-admin / unknown / disabled all return generic error.
- Audit events: `login.success`, `login.failure`, `login.locked`,
  `account.locked`, `logout`, `user.role_changed`, `user.disabled`,
  `user.password_changed`, `user.password_reset`, `auth.recovery.*`,
  `role.denied`, `csrf.denied`, `bootstrap.admin.created`.
- Contracts: `specs/001-portal-auth-rbac/contracts/`.

### 002 — WhatsApp Portal v2

WhatsApp pairing + chat surface, plus saved-contact resolution from the
device address book (Baileys). The branded operator UI shell + an
in-memory `SKIP_DB=1` development mode for chat-only work without
Postgres also fall under this banner.

### 003 — Employee Management

Every portal user has an employee profile (name, email, phone, job title,
department, manager, employment status, joining date, photo, bio). Admins
manage the directory; every signed-in user can view + edit their own
profile. Departments are a separate top-level entity (create, rename,
archive). Profile photo upload via `multer` + `sharp` (≤2 MB,
JPEG/PNG/WebP, auto-resized to 512×512 JPEG, MIME-validated).

- Endpoints (admin-gated where noted): `GET /api/employees`,
  `GET /api/employees/me`, `PATCH /api/employees/me`,
  `POST /api/employees/me/photo`, `GET /api/employees/:id`,
  `POST /api/employees` (admin), `PATCH /api/employees/:id` (admin),
  `POST /api/employees/:id/archive` (admin),
  `GET /api/employees/:id/activity` (admin),
  `GET /api/employees/:userId/photo`,
  `GET /api/departments`, `POST /api/departments` (admin),
  `PATCH /api/departments/:id` (admin),
  `POST /api/departments/:id/archive` (admin).
- Contracts: `specs/003-employee-mgmt/contracts/`.

### 004 — Live relay mode

Chat headers + recent messages live in Postgres (per-session, indexed)
and stream over Socket.IO. Per the live-relay plan
(`specs/004-multi-session-portal/`) the chat-message store is being
trimmed to a bounded LRU and lazy history backfill via Baileys'
`fetchMessageHistory` — see that plan for the current migration state.

### 005 — Shared company inbox

A single global WhatsApp pairing is the primary surface. The admin
pairs the phone (QR), and every signed-in user (admin / operator / hr /
manager) reads the same inbox in real time. Admins disconnect /
re-pair; admin + operator can send.

- Routes: `/api/wa/company/*` (status, connect, refresh-qr, disconnect,
  chats, messages, send/text, send/media, history, sync, sync/logs,
  read, media).
- Legacy per-user surface at `/api/wa/sessions/*` is retained for
  back-compat but the UI no longer drives it.

### Activity panel (extension)

Per-employee admin view at `/admin/activity` unions three signals into one
timeline with live socket push (`activity:update`, `presence:update`):

- `hr_activity_log` — WhatsApp send events (`message.text.sent`, `message.media.sent`)
- `user_presence_log` — status transitions
- `audit_log` rows where `actor_user_id = userId OR target_user_id = userId`

Aggregates: messages today, online minutes today, last login.

### Presence

Auto-only — driven by socket connect/disconnect. No manual toggle. Online
on any connected tab; offline after debounce when all tabs close. History
in `user_presence_log` (retained 90 days, hourly prune).

---

## Operational notes

- **Admin reset password** (`/admin/users` → Reset pw): generates a
  14-char temp password (peppered-bcrypt at cost 12 by default), revokes all
  sessions, clears lockout counters, shows the plaintext **once** in a modal.
- **Admin self-recovery** (`/admin` sign-in page → "Forgot password?"):
  requires `AUTH_RECOVERY_SECRET` env set server-side. Constant-time
  compare; admin-only.
- **Presence**: driven by socket lifecycle. Each tab connect → `online`
  (idempotent); last tab disconnect → `offline` after debounce.
- **Activity panel** (`/admin/activity`): per-employee timeline + live
  socket push on `activity:update` and `presence:update`.
- **WhatsApp pairing**: only admins see/scan the QR (emitted to the
  `role:admin` room). Operators see "waiting for admin to connect" until
  pairing finishes.
- **Reconnect**: exponential backoff (2s → 60s) plus jitter on transient
  WhatsApp disconnects. `loggedOut` from the phone wipes creds + chat
  cache before retrying.

---

## Production hardening (active)

- **Structured logger** (`backend/src/util/logger.js`) — pino, JSON,
  level via `LOG_LEVEL`. Redacts cookies, CSRF / auth headers, message
  bodies, QR data, password fields.
- **Generic error responses** (`backend/src/util/httpError.js`) — all
  `5xx` replies return a generic message in prod; full error stack
  logged structurally with the request route. 4xx messages pass through
  intentionally (validation, auth, not-found).
- **Path-traversal guard** on `/media/*` — every `res.sendFile` path is
  resolved + asserted to live under `backend/media/`. Filenames stored
  in DB are the only thing we trust; the route also strips `..` via
  `path.basename`.
- **Content-Disposition sanitizer** — strips CR/LF/quote/backslash, slices
  to 200 chars, encodes via RFC 5987 `filename*` for unicode.
- **Body limits** — JSON capped at `JSON_BODY_LIMIT` (default 1 MB);
  uploads gated by multer with per-route caps.
- **Security headers** (`securityHeaders.js`) — X-Content-Type-Options,
  X-Frame-Options DENY, Referrer-Policy strict-origin-when-cross-origin,
  Permissions-Policy (camera/mic/geo/cohort denied), CORP `same-site`
  by default, `cross-origin` only on `/media/*`, HSTS in prod.
- **Trust-proxy + safe IP** — `clientIp(req)` uses Express `req.ip`,
  which respects `app.set("trust proxy", N)`, and validates IPv4/IPv6
  shape before storing in audit / lockout tables.
- **Bcrypt cost configurable** — `BCRYPT_COST` env (10..15), default 12.
- **Boot env validation** — refuses to start in prod when
  `AUTH_PEPPER`, `DATABASE_URL`, or `FRONTEND_ORIGIN` are missing, or
  when `SKIP_DB=1`, or when `AUTH_RECOVERY_SECRET`/`BOOTSTRAP_ADMIN_PASSWORD`
  are set but too short.

---

## Data + filesystem

PostgreSQL tables:

| Table | Purpose |
|---|---|
| `auth_users` | Accounts (username, bcrypt hash, role, enabled) |
| `auth_sessions` | Active sessions (sid + csrf_token + idle/abs expiry) |
| `auth_login_attempts` | Rate-limit + lockout counter |
| `audit_log` | Auth + admin event log |
| `hr_employees` | Employee profile |
| `hr_departments` | Org units |
| `hr_activity_log` | WhatsApp send events (kind + JSONB detail) |
| `user_presence` | Current online/away/offline per user |
| `user_presence_log` | Status transition history (90-day retention) |
| `whatsapp_sessions` | Paired WhatsApp accounts (owner, label, status, phone) |
| `contacts` | Address-book contacts per WhatsApp session |
| `chats` | WhatsApp chat list (per session) |
| `messages` | WhatsApp messages (per session, with raw JSONB for lazy media) |

Filesystem (excluded from VCS):

| Path | Holds |
|---|---|
| `backend/auth/<sessionId>/` | Baileys multi-file auth state (WhatsApp pairing creds) |
| `backend/media/` | Cached WhatsApp inbound media (served at `/media/*`) |
| `backend/uploads/` | Multer temp dir; employee avatars at `uploads/avatars/` |
| `backend/.env` | Secrets — never committed |
| `backend/data.json` | Legacy local cache; safe to delete |

---

## Governance

`.specify/memory/constitution.md` is binding. Any change touching auth,
RBAC, audit, secrets, or the palette/typography rules requires amending
the constitution with a Sync Impact Report block at the top of the file.
Versioned per its own clause (MAJOR / MINOR / PATCH). Current: **v1.1.0**.

Principles in force:

1. **Security-First Authentication** (NON-NEGOTIABLE)
2. **RBAC With Least Privilege**
3. **Test-First** (NON-NEGOTIABLE)
4. **Observability Without Leakage**
5. **No Auto-Reply**
6. **Secrets Hygiene**
7. **Design Tokens & Visual Hierarchy**

Design tokens live in `design-system/whatsapp-operations-portal/MASTER.md`
and are mirrored in `frontend/app/globals.css` + `frontend/tailwind.config.js`.
No hardcoded hex or `rgba()` in components — every color resolves to a
token. Heading weight ceiling is **600**; hierarchy is carried by size +
color, not weight.
