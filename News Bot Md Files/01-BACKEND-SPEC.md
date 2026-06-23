# Forex News Module — Backend Implementation Spec

> Read `00-ARCHITECTURE.md` first. This spec assumes constraints **C1–C6** and decisions **D1–D8**.
> No code here — signatures, schema, and wiring only.

---

## 1. Module layout

Mirror `backend/src/issues/` (self-contained, three-file idiom):

```
backend/src/news/
├── db.js          # tables + initNewsSchema() + all raw parameterized SQL
├── service.js     # fetch + normalize + format + send orchestration
└── routes.js      # /api/news Express router (thin; stacks auth/CSRF/role)
```

**No DI. No controller classes.** Repository (`db.js`) owns its tables and SQL; service holds logic; router is thin. Plain ESM JS, matching the backend.

---

## 2. Schema (`news/db.js` → `initNewsSchema()`)

Created in **Phase 2** via `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` (no migration tool, per house style). Gate the init with a structured log key `boot_news_schema_ready`.

### 2.1 `news_sources`
Pins the feed so swapping it is a DB change, not a redeploy (D1).

| Column | Type | Notes |
|---|---|---|
| `id` | serial PK | |
| `name` | text | e.g. `forexfactory_thisweek` |
| `url` | text | the JSON calendar feed URL |
| `enabled` | boolean default true | |
| `created_at` | timestamptz default now() | |

Seed one row (the Forex Factory JSON feed).

### 2.2 `news_events`
Scraped/normalized calendar items. **Idempotent re-scrape via natural key** (D5).

| Column | Type | Notes |
|---|---|---|
| `source_id` | int FK → news_sources | |
| `session_id` | text | multi-tenancy invariant (C6) |
| `external_id` | text | stable id from feed if present; else NULL |
| `content_hash` | text | hash of stable fields (date+time+currency+title) — fallback dedup key when `external_id` is absent |
| `event_time` | timestamptz | scheduled time, normalized to UTC; render in server-local |
| `currency` | text | e.g. USD, EUR |
| `impact` | text | CHECK in (`high`,`medium`,`low`,`holiday`) — enforce enum at DB |
| `title` | text | event name |
| `actual` | text | nullable (present once released) |
| `forecast` | text | nullable |
| `previous` | text | nullable |
| `fetched_at` | timestamptz default now() | freshness |

**Unique constraint (the idempotency key):**
`UNIQUE (source_id, session_id, COALESCE(external_id, content_hash))`
→ upsert with **`ON CONFLICT DO NOTHING`** (or `DO UPDATE` on `actual/forecast/previous/fetched_at` so a re-scrape fills in the actual value once an event releases — preferred, since the page wants the actual).

> **Recommendation:** `ON CONFLICT DO UPDATE` the volatile fields (`actual`, `forecast`, `previous`, `fetched_at`) but never the identity fields. This keeps rows idempotent *and* lets the "actual" populate when the event releases.

### 2.3 `news_groups`
Populates the operator's group picker (D6). Friendly names, not raw JIDs.

| Column | Type | Notes |
|---|---|---|
| `id` | serial PK | |
| `session_id` | text | C6 |
| `group_jid` | text | WhatsApp group JID |
| `display_name` | text | shown in the picker |
| `enabled` | boolean default true | |
| `created_at` | timestamptz default now() | |

`UNIQUE (session_id, group_jid)`. Seed once with the ~10 groups.

### 2.4 `news_deliveries`
Append-only audit + **send-dedup ledger** (D5).

| Column | Type | Notes |
|---|---|---|
| `id` | serial PK | |
| `session_id` | text | C6 |
| `event_id` | int | references the sent event row |
| `group_jid` | text | where it went |
| `operator_id` | text | who triggered the send (from session) |
| `wa_message_id` | text | the id passed to sessionManager (for cross-ref) |
| `status` | text | CHECK in (`queued`,`sent`,`failed`) |
| `sent_at` | timestamptz default now() | |

**Dedup key:** `UNIQUE (event_id, group_jid)` + `ON CONFLICT DO NOTHING`.
→ The same event cannot be sent to the same group twice (double-click / retry safe).

---

## 3. Routes (`news/routes.js` → mounted at `/api/news`)

Mount in **Phase 2** alongside the other domain routers (issues/notifications/etc.), in the established load-bearing order. Thin router; stack the canonical middleware.

| Method | Path | Auth stack | Purpose |
|---|---|---|---|
| `GET` | `/api/news/released-today` | `requireAuth` | Today's events for the console list (see §3.1) |
| `GET` | `/api/news/groups` | `requireAuth` | Enabled `news_groups` for the picker |
| `POST` | `/api/news/send` | `requireAuth → requireSessionOwner? → requireCsrf → requireRole('operator'\|'admin')` | The only mutation; dispatches selected events to selected groups (§3.2) |

> Optional later: `GET /api/news/deliveries` (audit view) and admin CRUD for `news_groups` / `news_sources`. **Not required for Phase 1.**

### 3.1 `GET /api/news/released-today`
- **Filter:** `session_id = <current>` AND `event_time::date = current_date` (server-local) AND `event_time < now()` AND `impact = 'high'` *(or `impact IN ('high','medium')` — pending D8)*.
- **Order:** `event_time DESC` (most recent first).
- **Returns:** array of events with all display fields **plus a pre-formatted `paste_line`** string (time · currency · impact · title · actual vs forecast) so the operator's manual copy-paste doubles as format QA (this is the exact string the Phase-2 automator will send).
- Include a top-level `as_of` = max(`fetched_at`) for the freshness line.

### 3.2 `POST /api/news/send`
- **Body:** `{ eventIds: number[], groupJids: string[] }`.
- **Validation:** hand-rolled per route (no Zod/Joi, house style). Reject empty arrays; verify every `groupJid` belongs to an enabled `news_groups` row for this `session_id` (don't trust client-supplied JIDs); verify every `eventId` exists for this `session_id`.
- **Behaviour:** for each `(event-set, group)` pair → format one message from the selected events → record a `queued` delivery (dedup via `ON CONFLICT DO NOTHING`; if it already exists, skip that pair) → call `sessionManager.sendText(groupJid, message)` → update delivery to `sent` (or `failed`). **Space sends with a small delay between groups** (§5, C3).
- **Response:** per-group result summary (`sent` / `skipped-duplicate` / `failed`). Never 500 the whole request because one group failed — report per-group.

---

## 4. Scraper (`news/service.js` + Phase-4 registration)

### 4.1 The tick
- Register **one** `setInterval` in `server.js` **Phase 4**, alongside `computeAgentSlaDaily` and friends. `.unref?.()` it. Structured log keys: `news_fetch_start`, `news_fetch_ok` (with count), `news_fetch_failed`.
- **Cadence:** low frequency — a few times a day is ample (events sit in the table awaiting operator action). A wall-clock check or a plain interval both work; no precise timing needed. **Do not high-frequency poll** (non-goal).
- Optionally run one fetch ~15s post-boot so the table is warm after a deploy (mirrors DLQ replay-on-boot).

### 4.2 The fetch (`service.js`)
1. Load enabled `news_sources` row(s).
2. `fetch()` the JSON feed (Node 20 built-in — already the runtime; no new dep). Short timeout; 1–2 retries with backoff **inside** the attempt.
3. Normalize each item → `{ event_time(UTC), currency, impact, title, actual, forecast, previous, external_id?, content_hash }`.
4. Upsert into `news_events` (`ON CONFLICT DO UPDATE` volatile fields only, §2.2).
5. **Never throw** (C3 discipline / D4): wrap everything; on failure log `news_fetch_failed` and return. A down source leaves the last good rows in place.

> If FF blocks us (D1 caveat), the only change is the `news_sources.url` / parser — the rest of the pipeline is source-agnostic.

---

## 5. Send orchestration rules (the C3 hard line)

- **Only** `sessionManager.sendText` / `sendMedia`. **No** direct `@whiskeysockets/baileys` import in `backend/src/news/`. **No** second send path.
- Inherits for free: anti-ban rate cap (`SEND_RATE_CAPACITY/REFILL`), durable **outbox** (enqueues if socket mid-reconnect, drains on `connection:open`), and `(session_id, chat_id, id)` dedup. **Do not build a second retry mechanism** for the WhatsApp leg.
- **Space the group loop** with a small deliberate delay so a multi-group send never briefly starves live agent replies on the shared budget (§5 caveat in architecture doc).
- The send call is **fire-and-durable**: it must tolerate "session not ready" (relies on outbox), and the route must not throw if a single group fails.

---

## 6. Logging & conventions

- **pino** structured logs only; reuse the documented log-key contract. New keys: `boot_news_schema_ready`, `news_fetch_start`, `news_fetch_ok`, `news_fetch_failed`, `news_send_attempt`, `news_send_ok`, `news_send_skip_dup`, `news_send_failed`. **Don't rename keys** without updating `scripts/verify-*.ps1` consumers.
- **Idempotency:** PK/unique conflicts + `ON CONFLICT DO NOTHING`/`DO UPDATE`; WHERE-guarded edits.
- **Validation:** hand-rolled per route. **Enums at the DB** via CHECK (`impact`, delivery `status`).
- **Multi-tenancy:** every query filters/writes `session_id` (C6).
- **No `require("server.js")`** from the module — if it ever needs `io`/presence, go through `src/realtime/presence-bridge.js` (it won't, for Phase 1).

---

## 7. Files touched

**New:** `backend/src/news/db.js`, `backend/src/news/service.js`, `backend/src/news/routes.js`.

**Edited (append-only one-liners):**
- Phase-2 bootstrap (`src/index.js` or equivalent): call `initNewsSchema()`; mount `/api/news` router in load-bearing order.
- `server.js` Phase 4: register the scraper `setInterval` (`.unref?.()`).

**Not touched:** `sessionManager.js`, anything under the WhatsApp inbound pipeline, chat/messages/media tables, auth, Socket.IO core.
