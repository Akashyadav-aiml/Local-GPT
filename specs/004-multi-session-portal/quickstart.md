# Quickstart: Live Relay Mode

End-to-end walkthrough for a developer landing on this feature.

## Prereqs

- Node 20+, Postgres running (or `SKIP_DB=1` for ephemeral dev).
- `backend/.env` with `DATABASE_URL`, `AUTH_PEPPER`,
  `BOOTSTRAP_ADMIN_PASSWORD`, `FRONTEND_ORIGIN=http://localhost:3000`.
- `frontend/.env.local` with `BACKEND_URL=http://localhost:4000`.

## First run

```bash
# 1. start backend (also runs idempotent migrations: drops chats+messages,
#    keeps whatsapp_sessions + contacts)
cd backend
npm install
npm run dev    # listens on :4000

# 2. start frontend
cd ../frontend
npm install
npm run dev    # localhost:3000
```

## Smoke test

1. Open `http://localhost:3000`, sign in as `admin`.
2. Click the WhatsApp FAB → "Add account" → scan QR with your phone.
3. Pairing completes → "Syncing chats from phone…" banner shows.
4. Within ~2–5 s chats appear progressively as Baileys streams history.
5. Send yourself a message from another phone → message appears in the
   portal in < 1.5 s, with the sender's name above the bubble.
6. In a group, send a message from a second participant → that
   participant's saved name (or pushName fallback) renders above the
   bubble; group name remains in the header.

## Verifying no DB chat growth

```sql
-- before sending a few messages
SELECT relname, n_live_tup FROM pg_stat_user_tables
WHERE relname IN ('messages','chats','whatsapp_sessions','contacts');

-- send 50 messages through the portal, then re-run.
-- whatsapp_sessions + contacts row counts may grow.
-- messages + chats: tables don't exist → query returns no rows.
```

If `chats` or `messages` is still present, migrations didn't run — check
`initSchema()` output in backend logs.

## Cache behavior tour

```bash
# tail the backend log while clicking around in the UI:
cd backend && npm run dev | tee /tmp/wa.log

# look for:
# cache.hit  chatId=... session=...
# cache.miss chatId=... requested=200  → triggers fetchMessageHistory
# cache.evict chatId=... reason=lru   → after browsing >200 chats
```

## Switching accounts

1. From the session picker dropdown (top of widget), pick a second
   account.
2. Confirm chat list immediately re-renders with the second account's
   chats only. No leakage from the first.
3. Watch backend logs — `wa:unsubscribe` for session A precedes
   `wa:subscribe` for session B. The Socket.IO room change is the
   isolation seam.

## Deleting an account

1. Hover the account row in the dropdown → trash icon → confirm.
2. Backend: cache for that session is purged synchronously; `DELETE`
   cascades remove the session row and its `contacts` rows.
3. Frontend: the picker refreshes and falls back to "No WhatsApp account"
   if it was the last one.

## Reconnect drill

1. Open DevTools → Network → set offline.
2. Wait > 2 minutes (past Socket.IO `connectionStateRecovery` window).
3. Set back online.
4. Socket reconnects, frontend emits `wa:subscribe` automatically.
5. Server replays status + sync state + chat snapshot. Cached messages
   for the active chat appear within one render. No DB roundtrip.

## Production deploy

- Render free tier: cache lives in process. Sleep after 15 min idle =
  cache evaporates; next wake-up re-syncs from Baileys.
- Upgrade to Render Starter ($7/mo) for no-sleep + persistent disk if
  pairing every wake is unacceptable.
- Vercel frontend: no changes; build artifact unchanged.

## Rollback

1. Revert the `initSchema()` DROP TABLE statements.
2. Re-add chat/message persistence in `sessionManager.js` event
   handlers (git revert the cache module + handler diffs).
3. Frontend continues to work unchanged — same socket contract.
