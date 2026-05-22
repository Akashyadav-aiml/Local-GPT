# Data Model: Live Relay Mode

Phase 1 output. Defines what persists in Postgres, what lives in the
in-memory cache, and the relationships between them.

## Persistent (Postgres)

### whatsapp_sessions (unchanged)

```sql
whatsapp_sessions (
  id                TEXT PRIMARY KEY,
  owner_user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label             TEXT,
  status            TEXT NOT NULL DEFAULT 'pending',
  phone_number      TEXT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  last_connected_at BIGINT
)
```

- `id` — 22-char base64url, namespace for the cache + auth dir.
- `owner_user_id` — RBAC root; `requireSessionOwner()` checks this.
- `status` transitions: `pending → connecting → connected → disconnected`,
  with `logged_out` on phone-side unpair.

### contacts (kept — lightweight name cache)

```sql
contacts (
  session_id    TEXT NOT NULL REFERENCES whatsapp_sessions(id) ON DELETE CASCADE,
  jid           TEXT NOT NULL,
  name          TEXT,
  push_name     TEXT,
  verified_name TEXT,
  notify        TEXT,
  updated_at    BIGINT NOT NULL,
  PRIMARY KEY (session_id, jid)
)
```

Resolution priority for display: `name` > `verified_name` > `push_name` >
`notify` > JID local-part.

### Dropped tables (this feature)

- `chats` — moved to in-memory chat-header cache.
- `messages` — moved to in-memory LRU.

Migration in `backend/db.js` initSchema:
```sql
DROP TABLE IF EXISTS messages;
DROP TABLE IF EXISTS chats;
```
Runs after the contacts table CREATE so foreign-key drop ordering is safe.

### Untouched

`users`, `user_sessions`, `audit_log`, `presence`, `presence_log`, `employees`,
`departments`, `activity_log` — unchanged.

## In-memory cache

### Shape

```ts
// per session, two structures:
class SessionCache {
  chats:    Map<chatId, ChatHeader>;          // bounded: capped at MSG_CACHE_CHATS_PER_SESSION
  messages: LRU<chatId, MessageBuffer>;       // LRU eviction
}

const all: Map<sessionId, SessionCache>;
```

### ChatHeader

```ts
type ChatHeader = {
  id: string;            // WhatsApp JID
  name: string;          // resolved from contacts or pushName fallback
  isGroup: boolean;
  unread: number;
  lastTs: number;        // ms epoch
  lastMessage: string;   // preview text (no media payload)
  lastFromMe: boolean;
  lastStatus?: number;
  lastMsgId?: string;
};
```

### MessageBuffer

```ts
type MessageBuffer = {
  items: Message[];      // sorted ascending by ts; capped at MSG_CACHE_PER_CHAT
  oldestTs: number;      // index for "load earlier" affordance
};

type Message = {
  id: string;
  chatId: string;
  fromMe: boolean;
  sender?: string;          // m.sender — group participant JID or chatId
  pushName?: string;        // m.pushName fallback
  participantName?: string; // resolved at emit time for group rendering
  ts: number;
  type: "text"|"image"|"video"|"document"|"audio"|"sticker";
  text?: string;
  mediaUrl?: string|null;   // set after lazy-download lands on disk
  mediaDownloaded: boolean;
  mimetype?: string|null;
  filename?: string|null;
  preview: string;
  status?: number;
  rawMessage?: any;         // Baileys payload; dropped after media download
};
```

### Invariants

1. **Session ownership**: every cache write goes through a code path that
   already verified `session.ownerUserId === user.id`. The cache itself
   does not re-check.
2. **Tenant boundary**: lookup must always pair `(sessionId, chatId)`.
   Drop a session → drop the entire `SessionCache` for it; no scrubbing.
3. **Bounded growth**: `messages` LRU enforces both per-chat (`max: N`)
   and per-session (`maxSize: chatCount`) caps.
4. **Idempotent insert**: `mergeIncoming(buffer, m)` is a no-op if
   `buffer.items` already contains `m.id`. Baileys re-emits during
   reconnect — duplicates must not render twice.
5. **Cache drop on `session.destroy`**: synchronous; precedes the FK
   cascade on contacts.

### Eviction triggers

- `messageCache.put(sessionId, chatId, msg)` — LRU touches the chat's
  age slot; oldest eligible chat dropped if cap exceeded.
- `sessionManager.destroy(sessionId)` — full purge for that session.
- Backend restart — everything (cold start; lazy-rebuild on first
  message or `getMessages` REST call).

## State transitions

### Per-session lifecycle (unchanged contract, new persistence)

```
pending → connecting → connected → disconnected
                           ↑              ↓
                           └────reconnect─┘
                       (any state) → destroyed (cache purge + DB cascade)
```

### Per-message lifecycle (cache view)

```
[Baileys emit] → normalize → resolve participantName → mergeIncoming
                                                          ↓
                                                       cache put
                                                          ↓
                                       Socket.IO emit to wa:<sessionId>
                                                          ↓
[N+1 evict] ← LRU promote on access ← cache get on user scroll/refetch
```

No DB write in steady state. The only persistent side-effect is
`contacts` upsert (when a new name is observed) and `whatsapp_sessions`
status updates (rare; per connect/disconnect).

## Relationships

```
users (1) ───── (N) whatsapp_sessions ───── (N) contacts
                              │
                              ↓ (volatile, in-process)
                         SessionCache
                              │
                              ├── chats:    Map<chatId, ChatHeader>
                              └── messages: LRU<chatId, MessageBuffer>
```

`audit_log` references `users.id`. `presence` references `users.id`.
Neither knows about WhatsApp data.

## Validation rules

| Field | Rule |
|---|---|
| `whatsapp_sessions.label` | optional; ≤80 chars; user-supplied, trimmed |
| `contacts.jid` | matches `^[0-9]+@s\.whatsapp\.net$` or `^[0-9-]+@g\.us$` |
| `Message.ts` | ms epoch, positive; reject `< 0` |
| `Message.type` | one of the enum; unknown types normalize to `"text"` with `"[unsupported]"` |
| `ChatHeader.unread` | non-negative int |
| `participantName` | computed; never stored persistently |

## Configuration

| Env | Default | Purpose |
|---|---|---|
| `MSG_CACHE_PER_CHAT` | `100` | LRU per-chat message cap |
| `MSG_CACHE_CHATS_PER_SESSION` | `200` | per-session chat cap (LRU outer) |
| `MSG_CACHE_TTL_MS` | unset (no TTL) | optional: evict idle chats after duration |
| `CHAT_LIST_DEBOUNCE_MS` | `300` | unchanged — chat list rebroadcast debounce |
| `SYNC_IDLE_MS` | `60000` | unchanged — history-sync watchdog |
