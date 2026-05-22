# Research: Live Relay Mode (no DB chat history)

Phase 0 output. All NEEDS CLARIFICATION items resolved here.

## 1. Cache backend: in-memory vs Redis

**Decision**: in-process `lru-cache` (Node's `lru-cache` package, MIT) for
v1. Redis adapter is a deliberate non-goal for this iteration.

**Rationale**:
- Single backend instance on Render free tier. Cross-instance coordination
  not required.
- `lru-cache` provides TTL + max-size + dispose hooks in one dependency
  already on track for ecosystem (~200 LOC peer dependency, no native build).
- Falls back gracefully on cache miss: we re-request from Baileys'
  `fetchMessageHistory`, which is the canonical source of truth anyway.

**Alternatives considered**:
- **Redis**: correct for multi-instance scaling. Adds operational
  dependency (managed Redis on Render is paid). Defer until a second
  backend instance is necessary.
- **Plain `Map<>`**: lacks eviction; will leak across long-lived sessions
  if an operator leaves dozens of chats open.
- **SQLite per session**: defeats the purpose (we are explicitly removing
  the SQL chat store).

## 2. Cache window: how many messages per chat

**Decision**: 100 messages per `(sessionId, chatId)` by default, env
override `MSG_CACHE_PER_CHAT`. 200 chats per session, env override
`MSG_CACHE_CHATS_PER_SESSION`.

**Rationale**:
- 100 messages × ~1 KB ≈ 100 KB per chat. 200 chats × 100 KB = 20 MB
  per session — fits Render free-tier 512 MB easily across 5 sessions.
- 100 messages cover ~1 day of normal chat. Backfill via Baileys handles
  the long tail.
- Hard cap on top-level chat count prevents a session with thousands of
  groups from blowing RAM.

**Alternatives considered**:
- **50 messages**: too short — operator scrolls through morning context
  and hits backfill on every chat.
- **500 messages**: 5× the RAM with marginal UX gain; backfill latency
  is already acceptable.

## 3. Chat-list cache shape

**Decision**: separate `Map<sessionId, Map<chatId, ChatHeader>>` for chat
headers (name, lastTs, lastMessage preview, lastStatus, unread, isGroup).
NOT inside the messages LRU.

**Rationale**:
- Chat list rendering needs O(1) access by `sessionId` and full sorted
  iteration. LRU eviction by chat would silently drop a chat from the
  list while messages still exist in another structure — confusing.
- Chat headers are tiny (~200 bytes). 200 chats × 200 B = 40 KB. No
  eviction needed within a session.
- Session-level eviction happens on `destroy()` and on memory pressure
  via the session-LRU keyed by `sessionId`.

**Alternatives considered**:
- **Single LRU keyed by chat**: see above.
- **In WhatsAppSession instance field**: works for one node but harder
  to inspect/clear from outside the class.

## 4. Sender name resolution priority

**Decision**: for each rendered message, look up name in this order:
1. `contacts` table for `m.sender || m.chatId` (saved address-book name).
2. `m.pushName` (push notification name from WhatsApp).
3. JID local-part with `+` prefix (the phone number).

For group chats, `m.sender = m.key.participant` is the per-message
sender (separate from `m.key.remoteJid` = group JID). For personal chats
they collapse.

**Rationale**:
- Saved-book name is most authoritative and is what WhatsApp Web shows.
- `pushName` fills the gap before a chat exists or for unsaved senders.
- Phone-number fallback prevents empty labels.

**Alternatives considered**:
- **Use only `pushName`**: misses saved contacts where the user has
  renamed someone.
- **Reverse-resolve via group metadata**: extra Baileys round-trip per
  render. Defer.

## 5. Reconnect snapshot strategy

**Decision**: on socket `wa:subscribe`, server sends:
1. Connection status + QR (if pending).
2. Sync state snapshot (live or completed).
3. Chat headers map for the session.
4. NO message snapshot — client requests `useMessages` for active chat
   only, which the server answers from cache (or backfill on miss).

**Rationale**:
- Chat list is small (≤200 chats × ~200 B). Cheap to push.
- Full message corpus is large and most of it never gets viewed.
  Lazy-fetch per active chat is the right tradeoff.

**Alternatives considered**:
- **Push all cached messages**: 20 MB+ over a single websocket — bad.
- **Push nothing, client refetches**: extra round-trip and a visible
  empty state on reconnect.

## 6. Backfill: cache miss & "load earlier"

**Decision**: keep existing `POST /api/wa/sessions/:id/history/:chatId`
endpoint. Server calls `sessionManager.fetchMessageHistory` (Baileys
API). Baileys streams the response back through `messaging-history.set`,
which now writes to cache (not DB) and emits each message to the room.

**Rationale**:
- One canonical backfill path through Baileys keeps the cache and the
  WhatsApp account in sync.
- Frontend already knows how to spin a "Loading earlier…" affordance.

**Alternatives considered**:
- **Persist backfilled messages to DB**: defeats the purpose.
- **Have the client request directly via WhatsApp**: WhatsApp gives no
  client-side API; must go through Baileys.

## 7. Persistence retention: what stays in Postgres

**Decision**: keep in DB —
- `users`, `user_sessions`, `audit_log` (auth + compliance).
- `whatsapp_sessions` (pairing identity).
- `contacts` (lightweight name cache; survives restart).
- `presence`, `presence_log`, HR + activity tables (unrelated to relay).

Drop in DB —
- `chats` table.
- `messages` table.

**Rationale**:
- Auth + audit + HR are not in scope of "live relay" and must persist.
- Contacts are small (~200 B/row × thousands ≈ MBs) and provide cross-
  restart name resolution for the cache.
- Removing chats + messages eliminates the unbounded growth source.

## 8. Cache eviction observability

**Decision**: emit pino logs on cache evict + miss:
```
{requestId, sessionId, event: "cache.evict", chatId, count}
{requestId, sessionId, event: "cache.miss", chatId, requested}
```
Optional Prometheus counter wiring is deferred.

**Rationale**:
- Cache miss rate is the single most important health signal for relay
  mode. Without it we can't tell why backfills are happening.

## 9. Group participant resolution at emit time

**Decision**: server resolves the participant display name in the
emit-time normalizer and includes it on the wire as `participantName`,
falling back to `pushName`. Frontend renders `participantName` as the
italic header above each group message bubble.

**Rationale**:
- Resolution requires a contacts lookup that the frontend can't do (no
  contacts cache client-side).
- Pre-resolved on server keeps client logic simple and renders the same
  name in all browsers.

**Alternatives considered**:
- **Frontend resolves**: would need a `/contacts` endpoint + client
  cache; lots of code for a small UX win.

## 10. Cache restart behavior

**Decision**: cache is purely volatile. On backend restart, the cache
starts empty. On the next user interaction with a chat, the server's
`getMessages` cache miss triggers a single Baileys `fetchMessageHistory`
call for the last N messages, which streams back and populates the
cache. No special "warmup on boot" pass.

**Rationale**:
- Warmup-on-boot for every session ties Render free-tier wake-up time
  to the slowest WhatsApp account. Lazy warmup keeps boot fast.
- Operators rarely need every chat simultaneously — first-click is fine.
