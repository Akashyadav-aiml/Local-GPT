# HTTP Contract

All endpoints under `/api/wa/sessions/:sessionId/...` enforce
`requireAuth()` + `requireSessionOwner()`. CSRF token required on
POST/DELETE.

## Sessions CRUD (unchanged from prior feature)

| Method | Path | Returns |
|---|---|---|
| GET | `/api/wa/sessions` | `SessionRow[]` for owner |
| POST | `/api/wa/sessions` body `{label?}` | created `SessionRow` |
| GET | `/api/wa/sessions/:id` | one `SessionRow` |
| GET | `/api/wa/sessions/:id/qr` | `{ connected, qr }` |
| POST | `/api/wa/sessions/:id/start` | `{ ok: true }` |
| POST | `/api/wa/sessions/:id/stop` | `{ ok: true }` |
| DELETE | `/api/wa/sessions/:id` | `{ ok: true }` |

## Chat data (new contract — cache-backed)

### GET `/api/wa/sessions/:id/chats`

Read the in-memory chat-header snapshot. No DB hit.

Response: `ChatHeader[]` sorted by `lastTs DESC`.

Status: socket events keep this fresh; the REST endpoint exists for
initial paint + reconnect fallback.

### GET `/api/wa/sessions/:id/messages/:chatId`

Query params: `limit?` (1..500, default 200), `before?` (ms epoch).

- Without `before`: returns the cached message buffer for the chat
  (≤ `MSG_CACHE_PER_CHAT` items, ascending by `ts`).
- With `before` (cache miss for that window): server calls
  `sessionManager.fetchMessageHistory` for the requested window. The
  response remains the cached buffer trimmed to `< before`; the newly
  fetched older messages arrive over Socket.IO as they normalize.

Response: `Message[]` (sanitized — no `rawMessage`).

### POST `/api/wa/sessions/:id/read/:chatId`

Clears unread counter in chat header + tells Baileys to mark messages
read on the WhatsApp side. No DB write.

Response: `{ ok: true }`.

### POST `/api/wa/sessions/:id/history/:chatId`

Query: `count?` (1..200, default 50).

Triggers Baileys' `fetchMessageHistory` from the oldest cached message
for that chat. Newly fetched messages stream back over Socket.IO and
into the cache. Bounded by chat's actual server-side history.

Response: `{ ok: true, requested: count }`.

### POST `/api/wa/sessions/:id/send/text`

Body: `{ chatId, text }`. Rate-limited (token bucket).

- Calls Baileys `sendMessage`.
- Emits an `audit_log` row + `activity:update` to `role:admin`.
- The echoed `messages.upsert` from Baileys writes to cache and emits.

Response: `{ ok: true }`.

### POST `/api/wa/sessions/:id/send/media`

`multipart/form-data` — fields `chatId`, optional `caption`, file part
`file` (image or document).

Response: `{ ok: true }`.

### GET `/api/wa/sessions/:id/media/:chatId/:msgId`

Lazy media download. Query: `download=1` triggers
`Content-Disposition: attachment`.

- Looks up the message in cache. Miss → 404.
- If `mediaDownloaded` true: streams the cached file from
  `backend/media/<sessionId>-<msgId>.<ext>`.
- Otherwise: calls Baileys' `downloadMediaMessage` on the cached
  `rawMessage`, writes to disk, marks the cached record
  `mediaDownloaded: true`, drops `rawMessage`, streams the file.

Response: binary stream with `Content-Type` from cached `mimetype`.

## Error codes

| HTTP | When |
|---|---|
| 400 | missing `session_id`; bad query params |
| 401 | unauthenticated request (no session cookie) |
| 403 | session exists but owner != caller |
| 404 | session not found OR message not in cache (after backfill attempt) |
| 410 | message in cache but `rawMessage` already disposed and file gone |
| 415 | unsupported upload mime type |
| 503 | session not connected (cannot send) |
| 500 | unexpected; logged with `requestId` |

## Cache-only consequences

- DELETE session → cache purged, contacts cascaded, media files on disk
  kept until next disk sweep (TBD; not in scope this feature).
- Backend restart → all chat data evaporates from REST until lazy
  refetch. Frontend's chat-list endpoint returns `[]` on first call;
  the client should display the "Loading from phone…" overlay then
  let `sync:*` events repopulate.

## Out of scope (deferred)

- `GET /api/wa/sessions/:id/contacts` — exposing the contacts cache for
  autocomplete / new-chat. Implementation present in `db.js`
  (`listContacts`), endpoint not wired.
- Search across cached messages — too narrow a window to be useful.
- Webhook for outgoing messages — auto-reply is constitutionally banned.
