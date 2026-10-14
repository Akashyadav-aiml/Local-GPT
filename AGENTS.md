# Agent Instructions

4XBO Portal — internal ops portal around a **shared company WhatsApp inbox** (Baileys) + support-CRM, RBAC, realtime presence, Web Push / native Android (FCM), a Forex-news broadcaster, and thin Capacitor-Android + Tauri-desktop shells. Backend = Node 20 / Express 4 / Socket.IO / Baileys 7 + PostgreSQL; frontend = Next.js 14 (App Router) / React 18 / Tailwind.

**Read `CLAUDE.md` first** — it is the load-bearing architecture, conventions, gotchas, log keys, and key-paths map. Deeper: `ARCHITECTURE.md` (full system), `project.md` (product), `docs/{deploy,backup-restore,runbook,notification-testing}.md`, `FCM_PUSH.md`, `ANDROID_CAPACITOR.md`. News module spec: the four UPPERCASE files in `News Bot Md Files/`.

## Package Manager
Use **npm** (Node `>=20 <25`). Monorepo via `npm --prefix`; `desktop/` is separate (run from inside it).
```bash
npm run install:all   # root + backend + frontend
npm run dev           # concurrently: backend :4000 (node --watch) + frontend :3000
```
Prefer `npm run dev` over `start.bat`/PM2 locally — those run the prod profile (cookie redirect-loop gotcha).

## Verify Changes
No test framework, no backend lint. Confirm behavior by driving the actual flow.

| Task | Command |
|------|---------|
| Frontend typecheck | `npm --prefix frontend exec -- tsc -p frontend --noEmit` (`-p frontend` is load-bearing) |
| Backend file syntax | `node --check backend/path/to/file.js` |

`next lint` prompts/hangs — use the tsc line instead. 24×7/DLQ/push acceptance harnesses live in `scripts/verify-*.ps1` + `scripts/dlq-recovery-test.mjs`.

## Surgical Mode — do not touch unless the issue requires it
Auth, RBAC, `_persistIncomingMessage`, the notification gate (`service.js` → `shouldNotify`/`maybeEmitNotification`), Socket.IO event names + rooms, WhatsApp session handling, DB schema, existing public APIs, historical repair jobs. Lead non-trivial changes with PLAN / ROOT CAUSE / RISKS / EDGE CASES / ROLLBACK.

## Load-Bearing Conventions (full list in `CLAUDE.md`)
- **Multi-tenancy:** every chat/message/media/lock/note row scopes by `session_id` — never omit it.
- **Single pipelines:** new inbound ingest funnels through `_persistIncomingMessage`; all media download through `downloadAndPersistMedia` (`whatsapp/media.js`); persistence errors go to the DLQ (`writeToDlq`), never swallowed.
- **Notifications gate lives once** in `service.js` (`shouldNotify`, plus fan-out active-chat suppression + manual online/offline gate) — don't duplicate into `push.js`/`fcm.js`, don't gate the socket `new_notification` emit.
- **Service modules import `src/realtime/presence-bridge.js`** for `io`/presence — never `require("../../server")` (circular import crashes boot).
- **Design tokens:** `frontend/app/globals.css` + `tailwind.config.js`; no hex in components (`text-text-*`/`bg-bg-*`). Source: `design-system/whatsapp-operations-portal/MASTER.md`.
- **`safeText`** (`backend/db.js`) strips only NUL bytes + unpaired surrogates (prod DB is UTF8); the old > U+00FF strip is dead — don't re-wire it.
- **Schema:** no migration tool — auto-created on boot via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` in the matching `init*Schema`.
- **News module** never imports Baileys — its only outbound path is `sessionManager.sendText`; admin-only routes.

## Gotchas (see `CLAUDE.md` → Gotchas)
- `backend/server.js` and `backend/db.js` contain literal NUL bytes → `grep`/`git diff` treat them as binary. Use `read`/`edit` tools; `grep -a` if shelling out.
- `/media/*` is auth-gated, not a public static mount.
- `securityHeaders()` **is** mounted (`server.js:145`) and sends CSP/HSTS/frame headers — but only on `/api/*` + `/media/*`; the Next pages come from nginx, so check that config, not this middleware.
- Root `*.log` files + `logs/` are gitignored scratch — not authoritative.
- Windows checkout: benign `LF→CRLF` git warnings; PowerShell needs `$env:VAR='v'; cmd`, not `VAR=v cmd`.

## Commit Attribution
AI commits MUST carry a `Co-Authored-By:` trailer naming the model that wrote them, e.g.
```
Co-Authored-By: Claude <noreply@anthropic.com>
```
(Don't hard-code a model version here — it goes stale every release; use whatever your harness supplies.)
