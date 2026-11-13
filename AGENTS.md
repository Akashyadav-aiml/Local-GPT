# Agent Instructions

4XBO Portal is an internal ops portal built around a **shared company WhatsApp inbox** (Baileys). Around the inbox it adds:
- support-CRM, RBAC and realtime presence;
- Web Push and native Android push (FCM);
- an Issues board and a Forex-news broadcaster;
- a Meetings page that frames the separate `Meet Scheduler/` app;
- thin Capacitor-Android and Tauri-desktop shells.

Stack: Node 20 / Express 4 / Socket.IO / Baileys 7 + PostgreSQL on the backend; Next.js 14 (App Router) / React 18 / Tailwind on the frontend.

**On the Linux VPS (`/root/4xbo-chat`) the working tree IS live production** — read `CLAUDE.md` → *Host context* before running anything; never `npm run dev`, `git clean`, or bulk-delete under `backend/` there.

**Read `CLAUDE.md` first.** It holds the commands, conventions, gotchas and key paths. Further reading:
- `ARCHITECTURE.md`: the full system, with numbered sections.
- `project.md`: the product.
- `docs/{deploy,backup-restore,runbook,notification-testing}.md`, `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`, `desktop/README.md`.
- `Meet Scheduler/CLAUDE.md`: the scheduler's own guide.
- `News Bot Md Files/` (`00`–`03`): the News module spec.

## Package Manager
Use **npm**. The portal runs on Node `>=20 <25`; Meet Scheduler needs Node ≥ 22.13 (`node:sqlite` without a flag). The monorepo is driven via `npm --prefix`. `desktop/` and `Meet Scheduler/` are separate packages, not workspaces.
```bash
npm run install:all   # root + backend + frontend + "Meet Scheduler"
npm run dev           # concurrently: backend :4000 (node --watch) + frontend :3000 + Meet Scheduler :3100
```
Use `npm run dev` locally rather than `start.bat`/PM2. Those run the prod profile (`NODE_ENV=production`: VAPID keys required, prod cookies unless `backend/.env` overrides them, `next start` needs a build).

## Verify Changes
There is no backend lint; backend tests cover Credentials, Employees, Ticketing, pins/stars, notification sound and idle presence. Confirm behaviour by driving the actual flow.

| Task | Command |
|------|---------|
| Frontend typecheck | `npm --prefix frontend exec -- tsc -p frontend --noEmit` (`-p frontend` is required) |
| Backend file syntax | `node --check backend/path/to/file.js` |
| Backend tests | `npm --prefix backend test` (DB suites create and drop a throwaway Postgres DB) |
| Meet Scheduler tests | `npm --prefix "Meet Scheduler" test` |

`next lint` prompts or hangs; use the tsc line instead. The 24×7/DLQ/push harnesses are `scripts/verify-*.ps1` + `scripts/dlq-recovery-test.mjs`.

## Surgical Mode — do not touch unless the issue requires it
- Auth and RBAC.
- `_persistIncomingMessage`.
- The notification gate (`service.js`: `shouldNotify` / `evaluatePushPolicy` / `maybeEmitNotification`).
- Socket.IO event names and rooms.
- WhatsApp session handling.
- The DB schema and existing public APIs.
- Historical repair jobs.

Lead non-trivial changes with PLAN / ROOT CAUSE / RISKS / EDGE CASES / ROLLBACK.

## Load-Bearing Conventions (full list in `CLAUDE.md`)
- **Multi-tenancy:** every chat/message/media/lock/note row scopes by `session_id`. Never omit it.
- **Single pipelines:**
  - New inbound ingest funnels through `_persistIncomingMessage`.
  - All media downloads go through `downloadAndPersistMedia`.
  - Persistence errors go to the DLQ (`writeToDlq`) and are never swallowed.
- **Notifications:** never gate the socket `new_notification` emit server-side. The OS-push gates (`evaluatePushPolicy`, active-chat suppression, the manual Online/Offline gate) live once in `service.js`. Don't duplicate them into `push.js`/`fcm.js`.
- **Service modules import `src/realtime/presence-bridge.js`.** Never import `../../server.js`; that is a circular ESM import.
- **Design tokens only:** no hex in components. Use `text-text-*` / `bg-bg-*`.
- **Schema:** there is no migration tool. Tables are created via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema`. The DB must be UTF8; `safeText` now strips only NUL bytes and lone surrogates.
- **News module:** never imports Baileys. Its only outbound path is `sessionManager.sendText`, and its routes are admin-only.
- **AI "Improve" (`backend/src/ai/`):** suggestion-only, never sends, imports no WhatsApp/notification/presence code, never logs the draft. Off while `ANTHROPIC_API_KEY` is empty. Keep the `[[n]]` placeholder and number guards (422 on mismatch).
- **Ticketing (`backend/src/ticketing/`):** sends nothing and only reads chat tables (a test checks its imports). Tickets open **only by hand** (the chat menu's Open ticket, or New ticket) and close **only by hand**; no chat reply ("checking", "done") opens or closes one. Chat messages join a ticket **only by hand** too (Attach to ticket): the background follow-up linker was removed on 2026-11-10, so don't add any job or hook that links messages on its own. One ticket per client message (unique index), and a message attached to one employee's open ticket can't get a ticket from another employee; the opener owns it, but any writer may close it (recording `closed_by_user_id`) and the opener, whoever closed it, or an admin may reopen it as the same ticket; the chat menu's "Attach to ticket" adds a client message to an existing ticket of the same client only (the group's Group tag; another client's → 409 `other_client`), optionally reopening it by that same rule, or, in a team (untagged) group, any message to any client's open ticket as role `internal`; every ticket change writes `ticket_events` in the same transaction. Schema and the v1→v2 backfill live in `schema.js` (rollback `down.sql`). Off unless `TICKETING_ENABLED=1`.
- **Credentials (`backend/src/credentials/`):** values are AES-256-GCM encrypted and decrypted only in `getCredential()`, `getCredentialVersion()` (earlier versions kept by `updateCredential()`), the PDF export's `loadCredentialsForExport()` and the Authenticator's `getAuthenticatorCodes()` (returns live 2FA codes, never the setup key) (all audited, fail closed; export also needs the admin-granted `can_export` + a fresh authenticator code). List endpoints never return values; never log bodies or put values in errors. `CREDENTIALS_ENC_KEY` must never change once data exists. Every portal admin/operator has a vault login automatically (`provisionVaultAccounts()`; no create/remove endpoints). Every Credentials data route needs a vault session (`requireVault()`: authenticator only, with QR setup on first visit or after a reset, then the code; 1 h). In-vault admin rights come from the login's Credentials role (`requireVaultAdmin()`), not the portal role; only `/vault/*`, the Authenticator (`/authenticators/*`, portal login only) and, for portal admins, Access are outside the gate. The Authenticator router is mounted before `requireVault()` and every `/:id` route.

## Gotchas (see `CLAUDE.md` → Gotchas)
- **`backend/server.js` and `backend/db.js` defeat grep** (a NUL in each; db.js also has invalid Latin-1 bytes). grep tools silently return nothing for them. Use `read` with line ranges (`:raw` for db.js), or `grep -a`.
- **`/media/*` is auth-gated**, not a public static mount.
- **`releases/` holds tracked APK/installer binaries.** Root `*.log` files and `logs/` are gitignored scratch.
- **Windows checkout:** `LF→CRLF` git warnings are harmless. In PowerShell, use `$env:VAR='v'; cmd`, not `VAR=v cmd`.

## Commit Attribution
AI commits MUST end with a co-author trailer naming the model that made the commit:
```
Co-Authored-By: Claude <model> <noreply@anthropic.com>
```
