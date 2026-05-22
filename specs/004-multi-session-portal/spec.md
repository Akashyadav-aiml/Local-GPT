# Feature Spec: Live Relay Mode (no DB chat history)

**Branch**: `002-whatsapp-portal-v2`
**Date**: 2026-05-14
**Status**: Draft

## Summary

Refactor the WhatsApp portal so it behaves like real WhatsApp Web — live
message forwarding, sender identification, group-style messaging — without
permanently storing full chat history in Postgres. Existing multi-session
isolation, auth, and RBAC remain in place; only the message persistence
layer is replaced.

## Background

Today the backend persists every WhatsApp chat and message to Postgres,
partitioned by `session_id`. That solves cold-load and replay but creates
two problems:

1. DB growth is unbounded — every paired account accumulates years of
   history that the portal does not need to keep.
2. The current "load history then live-update" UX confuses operators when
   pairing fresh, because chats appear progressively over 10–60 seconds
   instead of immediately.

The new model: Postgres keeps only the **session + identity + contacts**
graph. Chat headers and recent messages live in an in-process LRU cache
keyed by `(sessionId, chatId)`. Anything older than the cache window is
lazy-fetched from WhatsApp via Baileys' history API on demand, never
persisted.

## User Stories

- **As an operator**, when someone messages me on WhatsApp, I see the
  message appear in the portal within a second — without refreshing the
  page — alongside the sender's display name.
- **As an operator**, in a group chat I see the participant name above
  every incoming message ("Akash:", "Rahul:"), not just the group name.
- **As an admin**, deleting a paired session removes its in-memory cache
  immediately and leaves zero chat rows behind in Postgres.
- **As an admin**, the DB size stays roughly constant regardless of how
  many messages flow through the portal day-to-day.

## Functional Requirements

1. Incoming WhatsApp messages from a paired account stream to the portal
   over Socket.IO without page reload.
2. Sender name resolution: personal chats show the contact name (or
   `pushName` fallback); group chats show the participant name extracted
   from `m.key.participant`.
3. Recent-messages cache holds the last N messages per chat (default
   N = 100) for the lifetime of the process or until eviction.
4. Cache eviction: LRU on `(sessionId, chatId)` pairs once the cache
   reaches a tunable size cap; default 200 chats per session.
5. Chat list cache holds the per-session list of chat headers (name,
   last message preview, last timestamp, unread count) in memory.
6. Postgres tables for chats and messages are dropped; `whatsapp_sessions`
   and `contacts` remain.
7. Logout/destroy session: cache for the session is purged immediately;
   Baileys auth dir is wiped.
8. Reconnect: on socket reconnect the client receives the current
   in-memory cache snapshot for the active session in one push.
9. Lazy history backfill: when a user scrolls past the cached window,
   the client may request older messages via the existing
   `fetchMessageHistory` Baileys path. The fetched messages stream in
   over the socket but are NOT persisted.
10. Media: metadata (mimetype, filename, type) stays in the cached
    message record; the binary payload is downloaded on demand and
    cached on disk per session, same as today.

## Out of Scope

- Multi-instance horizontal scaling (would require Redis pubsub +
  shared cache; deferred).
- Archival of full message history to cold storage.
- Search across the cache (cache window is too narrow to be useful).

## Success Criteria

- New incoming WhatsApp message visible in the portal in p95 ≤ 1.5 s end
  to end (phone → Baileys → Socket.IO → React render).
- Group messages render with participant name 100 % of the time when a
  saved/push name is available on Baileys' side.
- Database row count for chat/message data stays at zero after the
  migration drops the legacy tables.
- Switching between two paired accounts in the picker shows ONLY the
  active session's cached chats — no cross-leak.
- `npm run build` green; `node --check` green on all backend files.
