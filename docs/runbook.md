# 4XBO Portal — Operator Runbook

One-page playbook for the admin who keeps the portal alive. Read this once
on first install; bookmark it for the rare days the inbox stops behaving.

---

## 1. First-time setup checklist

### Backend

```bash
npm --prefix backend install
```

Edit `backend/.env`. Required (boot refuses without these in prod):

| Variable | Source / value |
|---|---|
| `DATABASE_URL` | `postgres://user:pass@host/db?sslmode=require` (or no `?sslmode` for local) |
| `AUTH_PEPPER` | `openssl rand -hex 32` |
| `FRONTEND_ORIGIN` | `https://portal.your-domain.example` (no trailing slash) |
| `BOOTSTRAP_ADMIN_USER` / `BOOTSTRAP_ADMIN_PASSWORD` | seed admin (used once) |
| `VAPID_PUBLIC` / `VAPID_PRIVATE` / `VAPID_SUBJECT` | `npx web-push generate-vapid-keys` — paste the two keys, set subject to `mailto:ops@your-domain` |

Optional but recommended on prod:

| Variable | Why |
|---|---|
| `AUTH_RECOVERY_SECRET` (32+ chars) | enables `/forgot-password` for locked-out admins |
| `BACKUP_DIR` + cron `scripts/backup.sh` | nightly snapshot of DB + AUTH_DIR + MEDIA_DIR + DLQ_DIR |
| `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false` | only when serving prod over plain HTTP (otherwise leave defaults) |

### Frontend

```bash
npm --prefix frontend install
```

`frontend/.env.local`:

```ini
BACKEND_URL=http://localhost:4000
```

### Database

```bash
psql -U postgres -c "CREATE DATABASE wa WITH ENCODING 'UTF8' TEMPLATE template0 LC_COLLATE='C' LC_CTYPE='C';"
```

**UTF8 is non-negotiable for emoji + reactions + non-Latin1 customer names.**
If you inherit a WIN1252 DB, `backend/db.js#safeText` silently strips
emoji codepoints — fine for ASCII text but breaks reactions. See section 6.

### PWA icons

`frontend/public/icons/icon.svg` is a placeholder brand mark. For production
generate PNG sizes per `frontend/public/icons/README.md`:

```bash
npx -y sharp-cli -i icon.svg -o icon-192.png resize 192 192
npx -y sharp-cli -i icon.svg -o icon-512.png resize 512 512
npx -y sharp-cli -i icon.svg -o icon-maskable-192.png resize 192 192
npx -y sharp-cli -i icon.svg -o icon-maskable-512.png resize 512 512
# 72×72 monochrome status-bar badge:
npx -y sharp-cli -i icon.svg -o badge.png resize 72 72
```

---

## 2. Day-1 smoke test

Order matters — earlier steps unblock later ones.

1. **Backend boots.** `pm2 start ecosystem.config.cjs` → tail logs → expect
   `boot_listening`, `boot_push_schema_ready`, `boot_resume_scheduled`.
2. **Admin login.** Hit `https://portal/login` with bootstrap creds → first
   visit redirects to `/whatsapp`.
3. **WhatsApp pair.** `/whatsapp` shows a QR. Scan with the company phone.
   Wait for `wa_connected` log line.
4. **First message round-trip.** Have a customer phone send to the paired
   number; expect the message to land in the inbox within 2 seconds.
5. **Mobile push.** Install the PWA on your phone (Add to Home Screen on
   iOS, "Install app" on Android Chrome). Open Settings → Notifications →
   **Enable push**. Close the app. Send another message from the
   customer phone → expect lock-screen push within 5 seconds.
6. **24×7 verification.** `pwsh scripts/verify-24x7.ps1` walks the close-
   browser / send-from-other-phone / reopen flow with DB-side assertions.

---

## 3. Where to look when something breaks

| Symptom | First place to check |
|---|---|
| Inbox stops updating | `/admin/whatsapp-status` — drift banner reveals credsless / logged-out / stale-event-loop. One-click Re-pair button on banner. |
| WA session shows "connected" but no messages | Same page. The watchdog auto-forces reconnect after 10 min of silence; impatient admins click "Force reconnect" in the drift banner. |
| Push not landing on iPhone | Settings → Notifications → check permission pill. iOS only delivers push to **installed PWAs** (Add to Home Screen), never to Safari tabs. |
| Push not landing on any device | `pwsh scripts/verify-push.ps1` — confirms VAPID config, lists subscriptions, dispatches a test push, checks `last_push_at` advanced. |
| Customer messages persisting late / not at all | `/admin/system-health` shows `pendingMedia` + `lastEvent`. Tail backend logs for `dlq_write_failed_critical` (disk full / EACCES) or `eager_media_failed`. |
| "Unknown" sender label on group messages | After a re-pair the boot-time `backfill_contact_push_name_v1` migration runs once (gated on `app_migrations`). If the migration ran but names are still missing, the participants never had a `pushName` captured — check Baileys logs for `wa_messages_upsert` count. |
| Two agents both replying to the same customer | The transient lock (90s TTL) tells one agent the other is typing; the persistent claim is the contractual ownership. Both surface in the chat header + the Support Workflow section in ContactInfoPanel. |
| Slow first-paint of `/whatsapp` | Run `EXPLAIN ANALYZE` on `getAllChats` query. The `idx_chats_session_last_ts_desc` index handles ordering; if it's missing, re-run `initSchema`. |

---

## 4. Greppable log keys (production dashboard contract)

Pino structured logs. Filter by these keys in your log aggregator:

| Severity | Key | Meaning |
|---|---|---|
| INFO | `boot_listening` | server ready to accept connections |
| INFO | `wa_connected` | Baileys handshake complete |
| WARN | `wa_watchdog_stale_forcing_reconnect` | half-open socket detected, reconnect triggered |
| ERROR | `wa_connection_close` with `loggedOut: true` | phone unlinked the account |
| INFO | `wa_history_set` | history sync chunk landed |
| INFO | `wa_history_gap_observed` | message timestamp jumped — likely a backend outage. `gapSeconds > 3600` also emits `wa_alert` to admins |
| ERROR | `dlq_write_failed_critical` | DB AND DLQ both unavailable. Disk full or perms broken |
| INFO | `dlq_drain_cycle` | scheduled DLQ replay tick |
| INFO | `[NOTIFICATION_SENT]` | in-app socket alert fanned out |
| INFO | `[PUSH_SENT]` | mobile push accepted by gateway |
| INFO | `[PUSH_SUB_PURGED]` | subscription dropped (browser revoked / expired) |
| INFO | `agent_sla_computed` | nightly SLA aggregation finished |

Set `LOG_LEVEL=debug` temporarily when triaging delivery; default `info`.

---

## 5. Backup and restore

Add to crontab (replace path):

```cron
0 2 * * * ENV_FILE=/srv/4xbo/backend/.env /srv/4xbo/scripts/backup.sh
```

Backup snapshots: PG dump + `$AUTH_DIR` (Baileys creds — losing means QR
re-scan) + `$MEDIA_DIR` (cached media) + `$DLQ_DIR`.

Retention controlled by `BACKUP_RETENTION_DAYS` (default 14).

Restore: stop backend, restore the tar.gz, restart. The auto-resume on
Phase 4 boot resumes Baileys from the restored creds; PG dump restores
chat + message history.

**Treat VAPID keys as backup-critical.** Rotating invalidates every
existing browser subscription (every agent has to re-Enable push). The
keys live in `backend/.env` — the backup script captures the env file
when `BACKUP_DIR` is set.

---

## 6. Edge cases worth knowing

- **WhatsApp logout from the phone is destructive.** When the account is
  unlinked from the device, `loggedOut` fires and the loggedOut handler
  in `sessionManager.js` calls `purgeSessionData` — this DELETEs every
  chat, message, contact, and portal attribution for the session. The
  `wa_alert` to admins includes `dataLoss: "all_chats_messages_contacts"`
  so the operator banner can warn. Rationale: a re-pair usually means a
  new device or phone, and keeping stale data attributed to a session
  that no longer exists causes more confusion than it solves.

- **`safeText` strips codepoints > U+00FF** until the DB is rebuilt as
  UTF8. Symptom: emoji disappear from message text and reactions
  (reaction storage relies on the emoji literal in JSONB). Fix: drop +
  recreate the DB with `template0` + `LC_COLLATE='C'` (section 1),
  restore from backup. After that `safeText` becomes a no-op.

- **PWA on iOS only works when installed.** Push refuses to subscribe in
  Safari tabs. Surface the iOS install instructions in
  `/settings/notifications` (the page already has a collapsible panel
  for this on detected iOS devices).

- **VAPID rotation invalidates subscriptions.** Don't rotate unless you
  have a clear reason; every agent has to re-enable push afterwards.

- **PM2 graceful shutdown is 25s.** The `gracefulShutdown` handler closes
  Socket.IO, drains sessions, ends the PG pool. PM2's `kill_timeout:
  30_000` wraps this. Don't add unbounded async work to the shutdown
  path — it'll get hard-killed.

- **Manual repair wipes auth.** `POST /api/whatsapp/repair` from the
  admin drift banner calls `sessionManager.destroy(sessionId)` which
  removes the Baileys auth folder AND all chats. Double-confirm in the
  UI is enabled. There's no undo.

---

## 7. Routine maintenance

| Task | Cadence | How |
|---|---|---|
| Verify push end-to-end | After every prod deploy | `pwsh scripts/verify-push.ps1 -UserId 1` |
| Verify 24×7 persistence | After any sessionManager change | `pwsh scripts/verify-24x7.ps1` |
| Notification UX pass | Before merging notification changes | `docs/notification-testing.md` two-device walkthrough |
| Backup validation | Quarterly | Restore most recent snapshot to a sandbox, boot, login, send a test message |
| Rotate `AUTH_PEPPER` | Never except after a known compromise | Plan downtime: invalidates every existing session cookie. All users sign in again |
| Prune media older than 30 days | Daily cron | `npm run media:cleanup` (or `media:cleanup:dry` first) |

---

## 8. Who owns what (for incident escalation)

- **Backend down** → check Phase 1 boot. `boot_dir_unwritable` = volume mount.
  `boot_schema_failed` = PG creds. `boot_auth_hr_failed` = bootstrap admin
  password too weak (≥12 chars, 3 of upper/lower/digit/symbol).
- **WhatsApp down** → drift banner on `/admin/whatsapp-status` explains.
- **Push down** → `pwsh scripts/verify-push.ps1` — almost always VAPID env
  missing, browser permission revoked, or subscription went 410-stale.
- **DB down** → DLQ buffers up to `DLQ_MAX_ATTEMPTS` × `DLQ_MAX_AGE_MS`
  (defaults: 50 attempts, 30 days). After that messages are archived to
  `inbound.dead.jsonl` — not lost, but no longer auto-replayed.
- **Single message stuck on PENDING clock forever** → look up `wa_message_persisted`
  for the id; if missing, the Baileys send threw before persist landed —
  check `send_text_failed` / `send_media_failed` log lines.

---

## 9. What's intentionally NOT implemented

Document so a future operator doesn't waste time looking:

- **WhatsApp Business catalog integration** — `productMessage` /
  `orderMessage` render as previews only; no shopping-cart UI.
- **Outbound polls / button messages / interactive lists** — render-only on
  inbound; sending these requires WhatsApp Business API, not Baileys.
- **Forward as media re-upload** — `forwardMessage` uses Baileys' `{forward}`
  envelope (preserves "forwarded" tag in customer's app). If the original
  media is older than WhatsApp's TTL and we don't have it cached, the
  forward falls back to a text placeholder.
- **PDF export of transcripts** — only CSV today (`/api/wa/company/export/chat/:chatId`).
  Add `puppeteer` if PDF becomes a hard requirement.
- **Native iOS / Android apps** — the PWA covers 95% of mobile use; native
  apps remain a roadmap item that adds 2-3 months and app-store overhead.
