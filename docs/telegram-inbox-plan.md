# Telegram inbox: plan

Status: **built 2026-11-16** (phases 1–4; the "Later" items are not built). It switches on once the API ID/hash exist (§9). A **Telegram** item in the sidebar, directly below **Development**. Admins connect the company Telegram account by **scanning a QR code**, the same way WhatsApp is paired today. Then admins and operators read and answer the company's Telegram chats from the portal. Code map: ARCHITECTURE.md §14.3.

**As built: where the code differs from the plan below** (the code wins):
- **Socket room:** one room `tg:inbox` for admin/operator sockets, not `tg:<accountId>`; payloads don't carry the account id, because one account is current at a time. The pairing event is `tg:pairing` (plan: `tg:qr`) and goes to `role:admin` only.
- **Catch-up:** there is no `tg_state` table. Each connect compares every synced chat's newest message with the DB and fetches what's missing (≤ 50 per chat, the newest `TELEGRAM_SYNC_CHATS` chats). GramJS has no `catchUp()`.
- **Sends:** there is no pending row and no offline queue. The browser shows the optimistic bubble; `clientId` makes a retried send idempotent (the same message comes back); offline answers 503 `telegram_offline`.
- **Routes:** `POST /account/cancel` (plan: `/account/qr/cancel`). Files are served as `GET /chats/:peerId/messages/:msgId/media` (downloaded on first request) and `GET /chats/:peerId/photo` (plan: `/media/:accountId/:file`).
- **Media folder:** the default is `backend/media-telegram`, **outside** `MEDIA_DIR`. WhatsApp's weekend sweeper deletes large old files anywhere under `MEDIA_DIR`, and `/media/*` serves that tree to every signed-in user. `scripts/backup.sh` backs the folder up; it is git-ignored.
- **Supergroups** have `kind = "group"`. Telegram treats them as channels, but people see groups. Peerless delete updates (private chats, basic groups) match by marked id range (`peer_id > -1000000000000`), not by kind.
- **The app can be set on the page:** `TELEGRAM_API_ID` / `TELEGRAM_API_HASH` are optional. Without them, admins see a one-time **Set up Telegram** form; Telegram checks the values before they are stored (`tg_app`, hash encrypted), and then the QR appears. `.env` values win.
- **Not built:** the emoji picker in the composer; opening a deep link (`?chat=`) to a chat outside the 300 loaded ones shows "not in the saved list".

```
Chat
Credentials
Meetings
Employees
Tickets        (2)
Development
Telegram       (unread)   ← new
```

## Decisions

| Question | Decision |
|---|---|
| What it is | A customer inbox (read + reply), not broadcast and not the AVORA alert relay |
| Identity | The **company Telegram account** (a real user account, MTProto API via GramJS, npm `telegram`). A bot can't be paired by QR and only sees people who message it first |
| How it connects | **QR code** in the portal, scanned in the Telegram app: *Settings → Devices → Link Desktop Device*. If the account has a cloud password (2FA), the portal asks for it once after the scan. Phone number + login code is the fallback for when no second device is at hand |
| Who sees the item | Admin + operator. Viewers see neither the item nor the API |
| Who can connect / disconnect | Admin only |
| Relation to WhatsApp | **Fully separate.** Own page, tables, API, socket events, media folder and components. Telegram chats never appear in the WhatsApp inbox, chat list, notifications or tickets, and the reverse. The two modules don't import each other (a test enforces it). Shared only: portal sign-in, roles, rate limiter, encryption helpers, design tokens |

---

## 1. What the user sees

**Admin, not connected yet:** the Telegram page shows the pairing screen. It uses the WhatsApp pairing screen's layout so it feels familiar, but it is a new component:

```
┌───────────────────────────────────────────────────────────┐
│  Connect Telegram                                         │
│                                                           │
│  1. Open Telegram on your phone          ┌─────────────┐  │
│  2. Settings → Devices                   │  ▄▄▄ ▄ ▄▄▄  │  │
│  3. Link Desktop Device                  │  QR (live)  │  │
│  4. Point the phone at this code         │  ▀▀▀ ▀ ▀▀▀  │  │
│                                          └─────────────┘  │
│  The code refreshes by itself.   Log in by phone number   │
└───────────────────────────────────────────────────────────┘
```

- After the scan: a **"Cloud password"** field if the account has 2FA, then the inbox loads.
- **Operator, not connected:** "Telegram isn't connected yet. Ask an admin to connect it." No QR is shown.
- **Connected:** two panes on desktop (chat list | chat), one pane at a time on mobile. The header shows the account name, a connection dot and, for admins, a ⋮ menu with **Disconnect**.

---

## 2. QR pairing flow

```mermaid
sequenceDiagram
  participant A as Admin browser
  participant P as Portal backend
  participant T as Telegram
  participant Ph as Phone (Telegram app)
  A->>P: POST /api/telegram/account/qr/start
  P->>T: auth.exportLoginToken (GramJS signInUserWithQrCode)
  T-->>P: token (expires ≤30 s)
  P->>P: QR image of tg://login?token=<base64url>
  P-->>A: socket tg:qr {qr, expiresAt} (room role:admin) + GET /account/status fallback
  loop every expiry
    P->>T: new token
    P-->>A: tg:qr (new image)
  end
  Ph->>T: scans and accepts
  T-->>P: login accepted
  alt account has 2FA
    P-->>A: tg:status password_needed (hint)
    A->>P: POST /account/password {password}
    P->>T: checkPassword
  end
  P->>P: save session string encrypted, status connected
  P-->>A: tg:status connected → inbox loads, history sync starts
```

Rules:
- **One pairing at a time.** A second `qr/start` while one runs returns the running one. The pairing stops on its own after **3 minutes** without a scan (`tg:status idle`), so an open tab doesn't hold a login token forever. **Show new code** restarts it.
- **The QR goes only to admins:** room `role:admin` plus the admin-only status route. Whoever scans it gets the account into the portal, so it never reaches operators, logs or audit rows.
- **The 2FA password** is passed to Telegram and dropped: never stored, never logged. Wrong password → 403 `bad_password`, with the portal's login rate limit (5 a minute per IP).
- **Fallback, phone number:** `send-code` → `sign-in` → same 2FA step. Telegram sends the code inside the Telegram app on the phone.
- **Audit:** `telegram.pairing_started`, `telegram.connected` (account name + id only), `telegram.password_failure`, `telegram.disconnected`, `telegram.logged_out_remotely`.

---

## 3. Lessons from the WhatsApp disconnect of 2026-11-16

That disconnect wiped this PC's whole WhatsApp history:
- the admin "Disconnect" (`destroy()`) unlinked the phone **and** deleted every chat, message and contact row;
- nothing recorded who clicked it.

Telegram must not repeat that:
- **Disconnect never deletes data.** It logs the account out on Telegram and wipes the session. Chats and messages stay readable, and reconnecting the same account carries on from them.
- **Deleting stored Telegram data is a separate admin action:** "Delete all Telegram data" in the settings, where the admin types the account name to confirm. It is audited.
- **Every connect, disconnect and delete writes an audit row** with the admin's name.
- **Connecting a different account** than the stored one asks first: keep the old chats (read-only, under that account's id) or delete them.

---

## 4. Architecture

```mermaid
flowchart LR
  TG[Telegram servers] <-->|MTProto, one connection| C[telegram/client.js]
  C -->|updates| I[telegram/ingest.js<br/>persistTelegramMessage]
  I --> DB[(Postgres tg_*)]
  I --> M[telegram/media.js]
  I -->|tg:message / tg:message-update / tg:chats| IO[room tg:accountId]
  C -->|tg:qr / tg:status| ADM[room role:admin]
  R[telegram/routes.js /api/telegram/*] --> DB
  R --> C
```

New module **`backend/src/telegram/`**, built like `src/development/` and `src/news/`: schema in boot Phase 2, connection started in Phase 4, router mounted in `server.js`.

| File | Job |
|---|---|
| `config.js` | Reads env (§9); `telegramConfig()` |
| `pairing.js` | The QR and phone-code pairing state machine (`idle → qr → password_needed → connected`), the 3-minute timeout and QR image rendering (`qrcode`) |
| `client.js` | One GramJS `TelegramClient` per connected account. Connect/reconnect backoff, `FLOOD_WAIT_X` handling (wait the given seconds, never sooner), graceful shutdown, remote-logout detection |
| `ingest.js` | **`persistTelegramMessage()`, the single persistence pipeline.** Live updates, catch-up and history paging all go here. Idempotent upsert, then a socket emit |
| `peers.js` | Users, groups and channels with their **access hash** (needed to reach them), names and photos |
| `media.js` | `downloadAndPersistTelegramMedia()`, the single media pipeline, with traversal guard and month folders |
| `db.js` | `initTelegramSchema()` + queries |
| `routes.js` | REST (§6) |
| `down.sql` | Rollback: drop the `tg_*` tables |

**Boundary** (test-enforced, like ticketing's): `src/telegram/` imports nothing from `src/whatsapp/`, `sessionManager`, Baileys or `notifications/`, and nothing there imports it.

---

## 5. Database (`initTelegramSchema`, `CREATE TABLE IF NOT EXISTS`)

Every row is scoped by **`account_id`**, the counterpart of WhatsApp's `session_id`. No query may skip it.

```sql
tg_accounts (
  id serial PRIMARY KEY,
  tg_user_id bigint UNIQUE, display_name text, username text, phone text,
  session_encrypted bytea, session_iv bytea, session_tag bytea,  -- AES-256-GCM, TELEGRAM_ENC_KEY, AAD "tg:<id>"
  status text NOT NULL DEFAULT 'disconnected',                    -- disconnected|connected|logged_out
  connected_by_user_id int, connected_at bigint, updated_at bigint
)

tg_peers (
  account_id int, peer_id bigint, kind text,                      -- user|group|channel
  access_hash text, title text, username text, phone text,
  photo_path text, is_bot boolean, member_count int,
  last_message_id bigint, last_message_at bigint,
  unread_count int DEFAULT 0, read_inbox_max_id bigint, read_outbox_max_id bigint,
  archived boolean DEFAULT false, pinned boolean DEFAULT false, updated_at bigint,
  PRIMARY KEY (account_id, peer_id)
)

tg_messages (
  account_id int, peer_id bigint, msg_id bigint,
  from_id bigint, from_me boolean, ts bigint,
  text text, entities jsonb,                                      -- Telegram formatting is offset-based, not markdown
  type text,                                                      -- text|photo|video|document|voice|audio|sticker|service
  media_path text, media_mime text, media_size bigint, media_name text,
  reply_to_msg_id bigint, forwarded_from text,
  edited_at bigint, deleted_at bigint,
  status text,                                                    -- pending|sent|read|failed (outgoing)
  client_id uuid, sent_by_user_id int,
  PRIMARY KEY (account_id, peer_id, msg_id)
)
CREATE INDEX ON tg_messages (account_id, peer_id, ts DESC);
CREATE UNIQUE INDEX ON tg_messages (account_id, client_id) WHERE client_id IS NOT NULL;

tg_state (account_id int PRIMARY KEY, pts int, qts int, date int, seq int)   -- update cursor for catch-up
```

Texts are cleaned like `safeText` (NUL and lone surrogates only). The DB must be UTF8. Deletes from Telegram set `deleted_at` (the bubble keeps the text, shown in red like WhatsApp); they never remove the row.

---

## 6. REST API (`/api/telegram/*`)

All routes use `requireAuth`. Writers are admin + operator; viewers get 403. Mutations add `requireCsrf`.

| Method + path | Who | Does |
|---|---|---|
| `GET /config` | writer | `{ enabled, status, account: {name, username} }` for the sidebar and page |
| `POST /account/qr/start` | admin | Starts (or returns) the QR pairing |
| `GET /account/status` | admin | `{ state, qr?, expiresAt?, passwordHint? }`, the polling fallback for missed socket events |
| `POST /account/qr/cancel` | admin | Stops the pairing |
| `POST /account/password` `{ password }` | admin | 2FA step after the scan or code |
| `POST /account/send-code` `{ phone }` / `POST /account/sign-in` `{ code }` | admin | Phone fallback |
| `POST /account/disconnect` | admin | Logs out on Telegram, wipes the session, **keeps chats** (`useConfirm`) |
| `DELETE /account/data` `{ confirmName }` | admin | Deletes all stored Telegram chats/messages/media (§3) |
| `GET /chats?q=&cursor=` | writer | Chat list from `tg_peers` |
| `GET /chats/:peerId/messages?before=` | writer | Postgres first; only when exhausted, older from Telegram (`getMessages` with `offsetId`), through `persistTelegramMessage` |
| `POST /chats/:peerId/send` `{ text, replyTo?, clientId }` | writer | Optimistic `pending` row, then `sendMessage` |
| `POST /chats/:peerId/send-media` (multipart) | writer | Photo/video/document/voice + caption |
| `PATCH /chats/:peerId/messages/:msgId` | writer | Edit; only the portal user who sent it |
| `DELETE /chats/:peerId/messages/:msgId?for=all` | writer | Delete for everyone where Telegram allows |
| `POST /chats/:peerId/read` | writer | Mark read (`readHistory`) |
| `GET /media/:accountId/:file` | writer | Auth-gated file serve with traversal guard |
| `GET /unread` | writer | Total unread for the sidebar badge |

Rate limits: a per-user bucket `tg-send` for every outbound route (separate from WhatsApp's `send`), and `tg-pair` (a few per minute) on the pairing routes.

---

## 7. Realtime

| Event | Room | When |
|---|---|---|
| `tg:qr` `{ qr, expiresAt }` | `role:admin` | new QR image during pairing |
| `tg:status` `{ state, account? }` | `role:admin` + `tg:<accountId>` | pairing state, connected / disconnected / logged out remotely |
| `tg:message` | `tg:<accountId>` | new message persisted (incoming, or echo of an outgoing one) |
| `tg:message-update` | `tg:<accountId>` | edit, delete, ticks, media downloaded, send failed |
| `tg:chats` | `tg:<accountId>` | chat list changes (new chat, unread, title/photo) |

Admin/operator sockets join `tg:<accountId>` on connect while Telegram is enabled. WhatsApp's event names are frozen and are not reused. Postgres is the truth and the socket is a nudge: the page reloads from REST on open and on reconnect, deduping by `(peerId, msgId)` or `clientId`.

---

## 8. Connection lifecycle

1. **Boot Phase 4:** decrypt the session of the connected account and connect. Errors are logged, never fatal.
2. **Catch-up:** GramJS `catchUp()` from `tg_state`, then the newest N chats fetch messages newer than the DB's last id.
3. **First connect** after pairing: load the chat list and the last 50 messages of the newest 100 chats, in the background with a progress line on the page. Older history loads only when someone scrolls up.
4. **Live:** new, edited and deleted messages and read updates → `ingest.js`.
5. **Remote logout** (the owner ends the session under Telegram → Settings → Devices): status `logged_out`, `tg:status`, and admins see the QR screen again. **Data stays** (§3).
6. **Persistence failure:** append to `$DLQ_DIR/telegram.jsonl`, replay every 5 min, never swallow.
7. **One connection only:** never run two backends with the same session. Telegram ends a session used from two places at once (`AUTH_KEY_DUPLICATED`, `[verify against current Telegram docs]`). Under `docs/high-availability.md`, the client starts only on the leader, like WhatsApp.
8. Log keys: `tg_pairing_started`, `tg_qr_emitted`, `tg_connected`, `tg_disconnected`, `tg_flood_wait`, `tg_message_persisted`, `tg_persist_failed`.

---

## 9. Configuration (`backend/.env`, documented in `.env.example`)

| Variable | Meaning |
|---|---|
| `TELEGRAM_ENABLED=1` | Feature on. Default off: no sidebar item, no connection |
| `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` | Created once at my.telegram.org → *API development tools*, signed in with the company account. These identify the app; they are **not** the account login (the QR does that) |
| `TELEGRAM_ENC_KEY` | 32 random bytes, base64, **a different key** from the other encryption keys. Encrypts the session string. **Never change or lose it** (the account would have to be paired again) |
| `TELEGRAM_MEDIA_DIR` | Default `backend/media/telegram`; back it up like `MEDIA_DIR` |
| `TELEGRAM_UPLOAD_MAX_BYTES` | Default 50 MiB (buffered in RAM per send, like WhatsApp) |

New dependency: `telegram` (GramJS) in `backend/package.json`. `qrcode` is already there.

---

## 10. Frontend

**Sidebar** (`frontend/components/shell/Sidebar.tsx`, `TOP_NAV`, directly after Development):
```ts
// Company Telegram inbox (docs/telegram-inbox-plan.md). Admin + operator; only while TELEGRAM_ENABLED=1.
{ href: "/telegram", label: "Telegram", icon: Send, visible: canUseTelegram, requiresTelegram: true },
```
- `canUseTelegram(role)` lives in `lib/telegram.ts`. `requiresTelegram` follows the `requiresTicketing` pattern (`GET /api/telegram/config`, asked once).
- The unread badge works like `useTicketBadge` (timer + `tg:chats`).
- The Topbar gets a "Telegram" title.

**Pages:** `app/telegram/page.tsx` shows the pairing screen when not connected and the inbox when connected, with deep link `?chat=<peerId>`.

**Components** (`components/telegram/`, new; WhatsApp's `ChatPanel.tsx` and `QRLogin.tsx` stay untouched):

| Component | Notes |
|---|---|
| `TgConnect.tsx` | QR card (white tile, like WhatsApp), steps, live refresh from `tg:qr` + status polling fallback, 2FA field, "Log in by phone number" fallback, operator message |
| `TgChatList.tsx` | search, unread pill, user/group/channel icon |
| `TgChatPanel.tsx` | messages with skeletons while loading (never empty or stale), older pages from the DB first |
| `TgBubble.tsx` | renders Telegram **entities** (bold/italic/code/links/mentions by offset), reply quote, media, edited/deleted marks (deleted text red), time + ticks |
| `TgComposer.tsx` | text, emoji, attach, voice; drafts per user (`tg-drafts:v1:<userId>` in localStorage) |
| `TgAccountMenu.tsx` | admin ⋮: Disconnect (keeps data), Delete Telegram data (typed confirm) |

**Client:** `lib/telegram.ts` (types + API) and `lib/hooks/useTgMessages.ts` (merge, dedupe, optimistic sends).

**Existing UI rules that apply:** design tokens only, Tailwind class maps in component files (not `lib/`), `notify.*` toasts, `useConfirm` for disconnect and delete, inbox dialogs claim Escape, `MediaViewer.tsx` reused if its props fit.

---

## 11. Security

- **The session string is the account.** Store it only encrypted (`encryptValue` from `credentials/crypto.js`, AAD `tg:<accountId>`) and decrypt only in `client.js`. Never log it, return it, or put it in an error.
- QR tokens, login codes and the 2FA password are never stored or logged, and the QR goes only to admins.
- Media is served only to signed-in admin/operator users, with a path traversal guard.
- The daily unlock gate (`DAILY_LOCK`) already covers `/api/telegram/*` through `requireAuth()`; Socket.IO rooms need no change.
- **Backups:** `scripts/backup.sh` dumps the DB, so `tg_*` and the encrypted session are included. Add `TELEGRAM_MEDIA_DIR` to it, and keep `TELEGRAM_ENC_KEY` outside the server, like `CREDENTIALS_ENC_KEY`.

---

## 12. Phases and acceptance

| Phase | Work | Done when |
|---|---|---|
| 0. Prep | API ID/hash on my.telegram.org with the company account; `TELEGRAM_ENC_KEY` generated and saved outside the server | keys in `backend/.env` |
| 1. Pair | config, schema, `pairing.js`, `client.js`, `TgConnect`, sidebar item, audit rows | admin scans the QR and the page says Connected; 2FA works; restart → still connected, no new scan; operators see no QR; Disconnect keeps data |
| 2. Read | ingest, peers, first-connect sync, chat list, history, live updates, unread badge | the chat list matches the phone; a message from another phone appears within 2 s; scrolling up loads older history |
| 3. Reply | send with optimistic row, reply, edit/delete, read, ticks, media download + send, drafts | a portal reply arrives once on the customer's phone (no duplicate on the echo); a 10 MB video sends and plays |
| 4. Harden | DLQ + replay, `FLOOD_WAIT`, reconnect, remote-logout screen, catch-up after downtime, "Delete Telegram data" | backend stopped 10 min while messages arrive → all appear after restart, in order, once |
| Later (each a separate approval) | OS push/sound (touches the notification gate), claims, notes, tickets, canned replies, AI Improve | per feature |

**Tests** (`backend/test/telegram-*.test.js`, throwaway DB like the other suites; GramJS faked):
- the pairing state machine (QR refresh, 3-minute timeout, 2FA, one pairing at a time);
- the QR never reaches an operator;
- ingest is idempotent;
- edit/delete updates and `clientId` echo matching;
- RBAC (viewer 403, operator can't pair or disconnect);
- the session is never in any response;
- Disconnect keeps chats;
- the boundary test;
- the media traversal guard.

One manual run against a real test account before each release.

---

## 13. Rollout and rollback

- **Rollout:**
  1. Deploy with `TELEGRAM_ENABLED` empty; nothing changes.
  2. Set the keys and `TELEGRAM_ENABLED=1`, then restart.
  3. An admin opens **Telegram** and scans the QR.
  4. Operators see the item.
- **Rollback:** `TELEGRAM_ENABLED=` + restart. The item hides and the connection stops; data stays.
- **Full removal:** Disconnect (or end the session from Telegram → Settings → Devices), "Delete Telegram data", then `down.sql`.
