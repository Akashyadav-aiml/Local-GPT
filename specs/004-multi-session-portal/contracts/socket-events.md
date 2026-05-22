# Socket.IO Contract

All WhatsApp events scoped to room `wa:<sessionId>`. Subscription requires
ownership check passed at `wa:subscribe` time.

## Client → Server

### `wa:subscribe`

Join the room for a session and receive an initial snapshot.

```ts
emit: ("wa:subscribe", { sessionId: string }, ack?)
ack:  { ok: boolean; error?: string }
```

Server validates `isSessionOwner(sessionId, user.id)`. On success the
socket joins `wa:<sessionId>` and the server emits, in order:
1. `status` { connected, sessionId }
2. `qr` { qr, sessionId } (if pending)
3. `sync:progress` or `sync:complete` (whichever matches current state)
4. `chats` (full chat-header snapshot from cache)

### `wa:unsubscribe`

Leave the room without disconnecting the socket.

```ts
emit: ("wa:unsubscribe", { sessionId: string }, ack?)
ack:  { ok: boolean }
```

## Server → Client (emitted to `wa:<sessionId>`)

### `qr`
```ts
{ qr: string /* data URL */, sessionId: string }
```
Emitted on each new pairing QR rotation. Frontend renders the data URL.

### `status`
```ts
{ connected: boolean, sessionId: string }
```
Connection state changes. Replayed on `wa:subscribe`.

### `ready`
```ts
{ sessionId: string }
```
One-shot when Baileys reaches `connection === "open"`. Frontend uses this
to flip from QR screen to chat list.

### `reset`
```ts
{ sessionId: string }
```
Phone-side unpair. Cache + auth dir already purged. Frontend re-fetches
session list.

### `chats`
```ts
ChatHeader[]   // full sorted list, sessionId implicit by room
```
Full chat-list rebroadcast. Debounced server-side at 300 ms.

### `chat:update`
```ts
ChatHeader     // single delta
```
Single chat header changed (new last-message, unread bump, name update).
Cheaper than a full `chats` rebroadcast.

### `message`
```ts
Message        // sanitized — no rawMessage
```
New message landed in cache (live or backfill chunk). Field
`participantName` populated for group messages.

### `message-update`
```ts
{ id: string, chatId: string, status: number }
```
Receipt status change (server-ack, delivery, read, played).

### `sync:start`
```ts
{ sessionId, active: true, chatsTotal: 0, messagesTotal: 0, startedAt }
```

### `sync:progress`
```ts
{ sessionId, active: true, chatsTotal, messagesTotal, contactsTotal, lastEventAt }
```
Emitted per `messaging-history.set` chunk. Used by `useSyncState`.

### `sync:complete`
```ts
{ sessionId, active: false, isLatest: true, completedAt }
```
Final history chunk or 60 s idle watchdog.

## Ordering guarantees

- `chats` precedes `message` for any chat introduced via history sync.
- `chat:update` may arrive before, during, or after the matching `message`
  for the live path — client must tolerate both orders.
- `sync:complete` arrives after the last `sync:progress`. No new
  `sync:progress` ever follows `sync:complete` for the same session run
  (a re-pair starts a new run with a fresh `sync:start`).

## Rate behavior

- `chats`: debounced 300 ms.
- `chat:update`: not debounced; one per touched chat per source event.
- `message`: not debounced for live messages; skipped per-message during
  history bulk above 200 messages/chunk (clients refetch via REST).
- `sync:progress`: one per `messaging-history.set` chunk.
