# 4XBO Portal — Project Overview & Implementation Writeup

## What the project is

**4XBO Portal** is an internal operations portal built around a **shared company WhatsApp
inbox**. Instead of one person owning the business WhatsApp number on a phone, the whole
team works the same conversation stream from a web app — every logged-in employee sees the
same chats, messages, and customer history in real time. Around that inbox sit the
supporting systems an operations team needs: an employee directory, role-based access
control (admin / operator / viewer), an audit log, live presence, admin activity tracking,
and lightweight multi-agent collaboration (chat locks + internal notes).

It runs 24×7 on a VPS as a persistent service: the WhatsApp connection lives in the backend
and stays alive even when no browser is open, so no message is ever missed.

## Tech stack

| Layer | Tech |
|---|---|
| Frontend | Next.js 14 (App Router), React 18, TypeScript, Tailwind |
| Backend | Node 20, Express 4, Socket.IO, Baileys 6.7 (`@whiskeysockets/baileys`) |
| Database | PostgreSQL 14+ |
| Process mgmt | PM2 (`whatsapp-backend` + `portal-frontend`) |
| Realtime | Socket.IO rooms (`wa:<sessionId>`, `role:admin`, `user:<id>`) |

## Architecture — the load-bearing ideas

A few design decisions define how the whole system behaves:

- **PostgreSQL is the source of truth; Socket.IO is just a realtime nudge.** Every inbound
  message flows through a single persistence pipeline (`_persistIncomingMessage` →
  `_persistInBackground`), is written idempotently (`ON CONFLICT DO NOTHING` on the
  `(session_id, chat_id, id)` primary key), and only *then* broadcast to connected clients.
  The frontend always rehydrates from REST and treats sockets as live deltas — never the
  other way around.
- **Decoupled from the browser lifecycle.** Baileys listeners attach at backend boot
  ("Phase 4") and stay attached with zero connected clients. An employee can be offline for
  weeks and still see everything when they return.
- **Durability under failure.** If the database is down, messages are written to an
  append-only dead-letter queue (`inbound.jsonl`) and replayed when Postgres recovers — the
  WhatsApp event handler never crashes.
- **Anti-ban + resilience.** Send rate limiting, a watchdog that force-reconnects half-open
  sockets, eager media download (to beat WhatsApp's ~14-day media URL expiry), and
  exponential reconnect backoff.

---

## What was implemented

This body of work centered on **two systems**: verifying the real-time notification stack,
and then a multi-stage fix for **sender/customer name resolution** — the most visible UX
problem in a shared inbox, where messages were showing a generic "WhatsApp System" label
instead of the actual person's name.

### 1. Real-time shared notifications (verified end-to-end)

The portal alerts **every** logged-in user simultaneously when a customer messages in —
desktop popup, sound chime, unread badge, highlighted chat row, and a browser-tab title
counter. Key engineering choices:

- **Provenance-gated, fired exactly once.** The backend emits a `new_notification` only for
  genuinely-new live messages (`source=live`, `type=notify`, not from us), and only *after*
  the row is confirmed newly inserted — so history sync, reconnect replay, and DLQ drains
  never cause a notification storm.
- **Backend gates provenance; frontend gates preferences.** The server decides "is this a
  real new message?"; the client decides "should *I* be alerted?" (sound/desktop toggles,
  mute, quiet hours, and suppression when you're already reading that chat). This split
  keeps "all my devices chime consistently" working.
- **Flood protection** — a burst from one chat collapses into a single desktop card
  ("Rahul (5 new messages)"), with the sound globally debounced to 1.5s and a single shared
  audio element preloaded once.

This was **verified against live production traffic**: three real `[NOTIFICATION_SENT]`
events firing on actual inbound messages with ~0ms emit latency, the chime asset serving
correctly, and the Socket.IO transport live and auth-gated.

### 2. Sender name resolution — the core fix (three stages)

The root problem: in this codebase, an **incoming** message's display name is resolved
**at read time** by a database `COALESCE` that joins the `contacts` table on the sender's
JID:

```
custom_name → name → push_name → verified_name → notify → message push_name → phone number
```

"WhatsApp System" was never a *stored* value — it was the **frontend's last-resort
fallback** when that whole chain came back empty. That happens when a sender has no
`contacts` row, carries no pushName, and arrives as a privacy-style `@lid` JID (which can't
be formatted as a phone). This is common for **group participants**.

**Stage A — Custom renames win on the live path.** When an admin renames a contact, the
change was written to the database but the in-memory name map (read first on the hot path)
wasn't updated, so live group bubbles showed the old name until a refetch. The rename now
updates that map immediately, plus observability log keys (`[CONTACT_RESOLVED]`,
`[CONTACT_UPDATED]`, `[DISPLAY_NAME_SELECTED]`).

**Stage B — Group sender resolution.**
- The live ingest pipeline now **persists a group participant's pushName** under the
  *participant's* JID (not the group's), so future messages from them resolve — and the
  `upsertContactPushName` helper was extended to accept `@lid` JIDs (it previously rejected
  them outright, which is *why* LID participants never got a name).
- The frontend now renders **"Unknown"** for a genuinely unresolvable participant rather
  than "WhatsApp System" — because true system events (joins/leaves/encryption notices) are
  filtered out server-side, so any *rendered* group message always has a real sender.
- Added `[GROUP_PARTICIPANT_FOUND]` / `[GROUP_SENDER_RESOLVED]` / `[GROUP_FALLBACK_USED]`
  logs so any future "wrong name" report is triageable from logs without a reproduction.

**Stage C — Historical repair (backfill for old messages).** Stages A and B fix *new*
messages, but rows saved before them still misrendered. Rather than updating every message
row (which **wouldn't work** here — incoming names aren't read from the message row at
all), the correct and far cheaper fix is to **backfill the `contacts` table** keyed by the
participant JID, harvesting each sender's most-recent pushName from message history. The
existing read-time `COALESCE` then resolves *all* of that sender's old rows at once. Built
as:
- A repair engine (`repairHistoricalSenderNames`) using **keyset pagination, 500 senders
  per batch, autocommit (no table locks)**, and self-idempotent logic (a repaired sender
  automatically drops out of future runs).
- It runs **automatically on backend startup** (deferred so it never competes with the
  initial sync, and skipped entirely when there's nothing to do) **and on demand** via an
  **admin-only "Repair historical names"** action in Settings, which streams live `N/M`
  progress over Socket.IO and emits `history_updated` so open chats relabel **without a
  manual refresh**.
- Full log coverage: `[HISTORY_NAME_REPAIR_STARTED / REPAIRED / SKIPPED / REPAIR_COMPLETE]`.

### Engineering principles applied throughout

- **Root-cause before coding.** Each "implement X" needed investigation first — several
  requested features already existed, and the headline bug ("employee messages show
  WhatsApp System") wasn't reproducible as described; the real bug was the LID/group-
  participant path. Fixes targeted the actual cause, not the assumed one.
- **Reuse over reinvention** — the repair leans on the existing `upsertContactPushName`, the
  boot-job pattern, the sync-progress socket convention, and the existing `history_updated`
  refetch wiring.
- **Idempotent, non-locking, safe to re-run** — important because this is a live production
  system.
- **Never overwrite human intent** — custom/saved names are always preserved; only empty
  slots get filled.

---

## Commit trail (branch `feat/notifications-hardening`)

| Commit | What |
|---|---|
| `c54807b` | fix(wa): custom rename wins on live name path + contact log keys (Stage A) |
| `0b6da45` | fix(wa): resolve group sender names, never fall back to system label (Stage B) |
| `aa5f5bd` | feat(wa): historical sender-name repair / contacts backfill (Stage C) |
| `87328bb` | docs: correct CLAUDE.md drift on the hardening branch |

All changes are backend syntax-checked and frontend type-checked, ready to deploy with a
`pm2 restart whatsapp-backend`.
