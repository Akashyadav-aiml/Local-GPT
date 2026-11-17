# Ticketing — design and rollout plan

Status: written 2026-10-27 as a proposal; **superseded by what was built** (ARCHITECTURE.md §14.1, the source of truth). Built on 2026-10-30 (v1): Group tags (§3.1 steps 1–2, delete instead of archive) and tickets driven by **employees' portal replies**, not by client messages: a reply to a client message with an open phrase ("checking") opens a ticket owned by that employee, a close phrase ("done") closes it, an ask phrase or a trailing "?" does nothing. Built on 2026-11-03 (v2): statuses Open / Waiting on client / Waiting on finance / Done, priorities with SLA deadlines (minutes per priority in Ticketing → Settings, a minute job writes one `sla_breached` event), manual tickets by channel (phone, email, tagged group, internal) with client name and MT5 login, one ticket per client message ever, the same client's later messages linked to their open ticket, a "done" from someone else logged as `done_ignored`, reopen count, a table UI with stats, tabs (My open / All open / Waiting / Overdue / Done) and filters. Changed on 2026-11-05: a close phrase no longer closes anything; tickets close only by hand on the Tickets page (any employee). Changed on 2026-11-09: **no chat reply opens a ticket either**; tickets open only by hand (Open ticket in the chat menu, or New ticket), and the phrase lists and their Settings boxes are gone. Changed on 2026-11-10: the Waiting on finance status was removed (such tickets went back to Open). The reply-driven sections below are history. **No assigning:** the employee who opened a ticket owns it. Not built: assignment rules, tag members, round robin, activity reports. The data model and API below are the original proposal; where they differ, ARCHITECTURE.md wins.

## 1. What we are building

A **Ticketing** section in the portal that turns client conversations in WhatsApp groups into tracked units of work, and shows how each employee handles them.

- **Group tags.** One client usually has several WhatsApp groups (support, dealing, tech…). An admin creates a tag (for example `CentFX`) and adds those groups to it. The tag is how tickets, rules, members and reports are organised.
- **Manual tickets.** Any operator can create a ticket: linked to a tag and group, or an internal task with no group at all. They can assign it, change its status and close or reopen it.
- **Auto tickets.** When a client writes in a group whose tag has auto-ticketing on, the system opens a ticket by itself, or attaches the message to the ticket already open for that group.
- **Employee activity.** Per employee: tickets assigned, closed and reopened, first-response time, resolution time, missed SLAs, current backlog and online time.
- **Its own place in the UI.** One **Ticketing** item in the main sidebar opens a section with its own left-hand menu (sub-headings), the same pattern as Credentials.

### Hard boundary: Ticketing never sends anything

- It sends **no WhatsApp message**: no auto-reply, no "ticket created" message to the client, no group post.
- It sends **no Web Push, FCM or e-mail**. Employees see tickets in the portal only; the list refreshes in real time.
- It **only reads** chat data (`messages`, `chats`, `group_metadata`, `contacts`). It never writes to those tables.
- Employees reply to clients from the normal inbox. A ticket only links to the chat ("Open in chat"); it has no reply box.

This follows the News and AI modules' rule: `backend/src/ticketing/` imports nothing from `sessionManager`, Baileys, `notifications/`, `push.js` or `fcm.js`. A test enforces this (§12).

## 2. What already exists, and why Ticketing is a new module

| Existing piece | What it is | Relation to Ticketing |
|---|---|---|
| Inbox support-CRM (`support-routes.js`): claim, chat status `open/in_progress/resolved/closed`, chat tags | Triage of **one chat** in the inbox, which an agent owns | Kept as is. A chat has **one** status forever; Ticketing needs **many tickets per group over time**, and **tags that hold several groups**. Changing chat status or chat tags is untouched |
| Issues board (`/api/issues`) | Internal tracker for portal problems; admin-only status changes | Different audience and workflow; stays separate |
| `agent_activity`, `hr_activity_log`, `user_presence_log`, `agent_sla_daily` | Inbox audit trail, sends per employee, online time, daily SLA | **Read** by the Employee activity page, next to the ticket metrics |
| `messages.replied_by_user_id` | Which portal user sent an outgoing message | Gives the employee behind a ticket's first response |
| `group_metadata`, `chats` | Group names and participants | Group picker for tags; staff detection (Phase 3) |

Inbox tags and ticket **group tags** are different things with different tables. The UI calls the new ones "Group tags" so nobody confuses them.

None of the CLAUDE.md surgical-mode areas change: the persistence pipeline, the notification gate, socket event names, WhatsApp session handling and existing tables and APIs stay as they are. Ticketing only **adds** tables, routes, one background job and one new socket event.

## 3. How it works (the user's view)

### 3.1 Setting up a client

1. Admin: **Ticketing → Group tags → New tag** `CentFX`, colour, optional description.
2. **Add groups:** a picker lists the company number's WhatsApp groups (from `chats` where the id ends in `@g.us`, with names from `group_metadata`). A group can belong to **one** tag only.
3. **Members:** the employees who work this client. They are used for round-robin assignment and the "My tags" filter.
4. **Auto-ticketing:** off by default. When it is switched on, the admin picks the rules (§5), and can first press **Test on last 7 days** to see how many tickets the rules *would* have opened, without creating any.

### 3.2 A client writes in a group (auto ticket)

```
Client posts in "CentFX Support"            (inbox shows it as today, unchanged)
        │
        ▼  within ~15 s (engine tick)
Engine reads the new row from `messages`  ── a staff message? noise ("ok", 👍)? ──► ignore
        │
        ├─ group already has an open auto ticket ──► attach message, bump "last client message"
        ├─ ticket closed less than reopen-window ago ──► reopen it, attach message
        └─ otherwise ──► create T-1043, subject = first line of the message,
                        priority from keyword rules, assign per the tag's policy
        │
        ▼
Ticket list updates live for everyone in Ticketing (socket nudge, then a REST refetch)
```

### 3.3 Working a ticket

1. The assignee opens **T-1043**. It shows the linked messages (read-only, the inbox's bubble style), internal notes and a timeline of every change.
2. **Open in chat** jumps to that group in the inbox. The employee replies there, as today.
3. The engine sees the outgoing reply (`from_me`) in that group and records **first response** (time plus `replied_by_user_id`).
4. Statuses: **Open → In progress → Waiting on client → Closed**. Closing asks for a reason (`resolved`, `duplicate`, `no action needed`) and an optional note.
5. If the client writes again: within the tag's reopen window (default 24 h) the same ticket reopens; after that, a new ticket opens.

### 3.4 Manual tickets

**New ticket** fields: subject, description, priority, category, assignee, due date, and optionally a tag and group. From the ticket page an employee can link specific messages from the group (a read-only message picker) or unlink them. A ticket without a group is an internal task ("employee work"), and its lifecycle and metrics are the same.

## 4. Data model

All new tables are created on boot in a new `initTicketingSchema()` (`CREATE TABLE IF NOT EXISTS` + `ADD COLUMN IF NOT EXISTS`, as everywhere in this repo). Every row carries `session_id`, and every query scopes by it (the multi-tenancy rule). Times are BIGINT epoch milliseconds, the same as `messages.ts`.

```sql
ticket_tags (
  id SERIAL PK, session_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
  description TEXT,
  auto_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_mode TEXT NOT NULL DEFAULT 'every_message',     -- every_message | keywords_only
  keywords TEXT[] NOT NULL DEFAULT '{}',              -- match → priority/category (rules.js)
  keyword_priority TEXT,                              -- priority for a keyword hit
  min_chars INTEGER NOT NULL DEFAULT 3,               -- noise filter
  reopen_window_min INTEGER NOT NULL DEFAULT 1440,
  sla_first_response_min INTEGER,                     -- NULL = no SLA
  auto_close_waiting_h INTEGER,                       -- NULL = never auto-close
  assign_mode TEXT NOT NULL DEFAULT 'none',           -- none | fixed | round_robin
  default_assignee_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
  rr_cursor INTEGER NOT NULL DEFAULT 0,
  auto_enabled_at BIGINT,                             -- engine ignores older messages
  archived_at BIGINT, created_by_user_id INTEGER, created_at BIGINT, updated_at BIGINT
)  UNIQUE (session_id, lower(name))

ticket_tag_groups (tag_id → ticket_tags ON DELETE CASCADE, session_id, chat_id TEXT,
  added_by_user_id, added_at BIGINT,
  PK (tag_id, chat_id), UNIQUE (session_id, chat_id))   -- one tag per group

ticket_tag_members (tag_id, user_id → auth_users ON DELETE CASCADE, PK (tag_id, user_id))

tickets (
  id SERIAL PK, number INTEGER NOT NULL,              -- shown as T-<number>, per session sequence
  session_id TEXT NOT NULL, tag_id INTEGER → ticket_tags ON DELETE SET NULL, chat_id TEXT,
  subject TEXT NOT NULL, description TEXT,
  status TEXT NOT NULL DEFAULT 'open',                -- open | in_progress | waiting | closed
  close_reason TEXT,                                  -- resolved | duplicate | no_action | auto_closed
  priority TEXT NOT NULL DEFAULT 'normal',            -- low | normal | high | urgent
  category TEXT, source TEXT NOT NULL,                -- manual | auto
  assignee_user_id INTEGER → auth_users ON DELETE SET NULL,
  created_by_user_id INTEGER → auth_users ON DELETE SET NULL,   -- NULL for auto
  first_client_msg_at BIGINT, last_client_msg_at BIGINT,
  first_response_at BIGINT, first_response_by_user_id INTEGER,
  last_staff_msg_at BIGINT, due_at BIGINT, breached_at BIGINT,
  closed_at BIGINT, closed_by_user_id INTEGER, resolution_note TEXT,
  reopened_count INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
  CHECK constraints on status / priority / source / close_reason
)
  UNIQUE (session_id, number)
  INDEX (session_id, status, updated_at DESC), (session_id, assignee_user_id, status),
        (session_id, tag_id, status)
  UNIQUE (session_id, chat_id) WHERE source = 'auto' AND status <> 'closed'
        -- at most one open auto ticket per group, enforced by Postgres, not only by code

ticket_messages (ticket_id → tickets ON DELETE CASCADE, session_id, chat_id, message_id,
  ts BIGINT, from_me BOOLEAN, text_snapshot TEXT,     -- first 500 chars, survives purges
  linked_by_user_id INTEGER,                          -- NULL = engine
  UNIQUE (session_id, chat_id, message_id))           -- a message belongs to one ticket

ticket_notes (id SERIAL PK, ticket_id, author_user_id, body TEXT, created_at)   -- internal only

ticket_events (id BIGSERIAL PK, ticket_id, session_id, user_id NULL = system,
  user_name TEXT,                                     -- frozen, like messages.sender_name
  kind TEXT, payload JSONB, created_at BIGINT)
  INDEX (ticket_id, created_at), (session_id, user_id, created_at DESC)
  -- kinds: created, auto_created, assigned, status, priority, category, closed, reopened,
  --        message_linked, message_unlinked, note, first_response, sla_breached, merged

ticket_engine_state (session_id PK, cursor_ts BIGINT, updated_at BIGINT)

ticket_settings (session_id PK, categories TEXT[], number_seq INTEGER)
```

Notes:

- **No foreign key to `messages`.** Message rows can disappear (`/api/whatsapp/repair` → `destroy()`, media sweeps, revokes). A ticket keeps `text_snapshot` and shows "message no longer available" instead of breaking.
- **Tickets are never hard-deleted** (like Issues). Wrong tickets are closed as `duplicate` or `no_action`.
- `down.sql` drops only these tables. Nothing existing is altered, so rollback is clean.

## 5. The auto-ticket engine

### 5.1 Why it polls the database instead of hooking the message pipeline

- Hooking `_persistIncomingMessage` / `_persistInBackground` is surgical-mode territory and would put ticket logic on the hot path of every inbound message.
- The in-process `message` event is emitted **optimistically before the DB write** and fires again on replays (history sync, DLQ, manual sync). That makes it a poor trigger for creating rows.
- The repo's rule is "Postgres is the truth; the socket is only a nudge". The engine follows it.

### 5.2 The tick (`backend/src/ticketing/engine.js`, every 15 s, Phase 4 job)

1. `pg_try_advisory_lock` (single runner, even if PM2 ever runs two processes).
2. Load the enabled tags and their groups for the company session (`getCompanySession()`).
3. Read the new rows, bounded and indexed by the existing partial index `idx_messages_session_chat_incoming_ts`:
   ```sql
   SELECT … FROM messages
    WHERE session_id = $1 AND chat_id = ANY($2) AND ts > $cursor - 10 min   -- overlap for late rows
    ORDER BY ts LIMIT 500
   ```
   Outgoing rows (`from_me`) are read the same way, for first-response and "waiting" tracking.
4. For each row, use the **pure functions** in `rules.js` (unit-tested): skip if `ts` is before the tag's `auto_enabled_at` or before the group's `added_at` (so history backfill never floods), skip noise (shorter than `min_chars`, emoji or reaction only, a small "ok/thanks" list, system and revoked types), apply `keywords_only`, pick priority.
5. Attach to the open auto ticket for that group, reopen within the window, or create. All of this runs in one transaction; the partial unique index plus `ticket_messages` uniqueness make a re-run a no-op.
6. Outgoing reply in a ticket's group: set `first_response_at` / `first_response_by_user_id` once (`replied_by_user_id`; NULL means it was sent from the phone, shown as "Company phone") and update `last_staff_msg_at`.
7. Timers: set `breached_at` where `due_at` has passed without a first response; auto-close `waiting` tickets after `auto_close_waiting_h` if set.
8. Save `cursor_ts`, emit `ticket:changed { ids }` for changed tickets, log `ticket_engine_tick { scanned, created, attached, reopened }` (debug) and `ticket_auto_created` (info).

Errors are logged (`ticket_engine_tick_failed`) and the next tick retries from the saved cursor. This is a Phase 4 job, so it is never fatal for boot.

### 5.3 Assignment

`none` leaves it unassigned (shown in the "Unassigned" queue). `fixed` uses `default_assignee_user_id`. `round_robin` cycles through tag members whose portal account is enabled, preferring members currently online (read through `presence-bridge.js`), and stores `rr_cursor`.

### 5.4 Edge cases

| Case | Behaviour |
|---|---|
| Burst of 30 client messages | One ticket; every message attached |
| History sync / reconnect backfill (12 s after every connect) | Ignored: older than `auto_enabled_at` / `added_at`, or already linked |
| Same message delivered late with an older `ts` | Caught by the 10 min overlap; dedup by unique key |
| Message edited later (same id) | Ticket shows the live text; the snapshot keeps the original |
| Client message arrives while an employee is closing | Engine reopens it (reopen window) and the timeline shows both events |
| Group moved to another tag | Open tickets keep their tag; new ones use the new tag |
| Company number removed from the group | No new rows, so no tickets; the tag shows "not a member" from `group_metadata` |
| Employee posts from a personal number in the group | Phase 1–2: counted as a client. Phase 3: matched to `hr_employees.phone` → staff |
| Assignee's account deleted or disabled | `ON DELETE SET NULL`, back to Unassigned; round robin skips disabled users |
| Backend down for an hour | The next tick catches up from `cursor_ts` |

## 6. Employee activity

**Ticketing → Employee activity.** Admins see everyone; operators see only themselves. Pick a date range (default the last 7 days).

| Metric | Source |
|---|---|
| Open backlog now (by status) | `tickets` |
| Assigned / closed / reopened in range | `ticket_events` |
| Avg first response (auto tickets) | `first_response_at - first_client_msg_at`, by `first_response_by_user_id` |
| Avg resolution | `closed_at - created_at` for `close_reason = resolved` |
| SLA breaches | `breached_at` in range |
| Messages sent | `hr_activity_log` (existing) |
| Online time | `user_presence_log` (existing) |

- Per-employee row → **timeline**: their `ticket_events` newest first (who assigned, changed or closed what, and when).
- Phase 1–2 queries run live; volumes are small and the indexes above cover them. If they get slow, Phase 3 adds a nightly `ticket_agent_daily` aggregate, the same idea as `agent_sla_daily`.
- The old **Agent Performance** admin page (inbox SLA view) was removed on request on 2026-11-17, so Activity has nothing to link to there.

## 7. API (`/api/ticketing`)

The whole router requires `requireAuth()`. Every write has `requireCsrf()`. Roles are in §8. The router is not mounted at all unless `TICKETING_ENABLED=1`.

```
GET    /config                         { enabled, canAdmin, categories }
GET    /overview                       counts: by status, overdue, unassigned, per tag, today in/out
GET    /tags                           tags + group/member/open-ticket counts
POST   /tags                           admin
PATCH  /tags/:id                       admin: name, colour, rules, assignment, archive
GET    /groups/available               admin: company groups not yet in a tag
POST   /tags/:id/groups                admin { chatIds[] }        409 if a group is in another tag
DELETE /tags/:id/groups/:chatId        admin
PUT    /tags/:id/members               admin { userIds[] }
POST   /tags/:id/preview               admin: run the rules over the last N days, read-only (limited)
GET    /tickets                        ?status&tag&assignee=me|none|<id>&priority&source&q&before
POST   /tickets                        manual create
GET    /tickets/:id                    ticket + linked messages + notes + events
PATCH  /tickets/:id                    status, priority, category, assignee, subject, due
POST   /tickets/:id/close              { reason, note }
POST   /tickets/:id/reopen
POST   /tickets/:id/notes              internal note (never sent)
POST   /tickets/:id/messages           { chatId, messageIds[] }   link
DELETE /tickets/:id/messages/:msgId    unlink
GET    /activity                       ?from&to   per-employee metrics (operators: self only)
GET    /activity/:userId/timeline      ?before
```

- The message picker reuses the inbox's read-only `GET /api/wa/company/messages/:chatId` (plus `/chats/:chatId/messages/search`), so no new chat-reading route is needed.
- New limiters go in the shared `rateLimit` middleware: `ticket-write` (30, then 2/s), `ticket-preview` (3, then 1/min). Add them to `docs/PROJECT_AND_RATE_LIMITING.md`.
- Realtime: one new event, `ticket:changed { ids }`, emitted to the existing `wa:<sessionId>` room (every signed-in agent joins it). The page refetches through REST. Existing event names and rooms are not touched.

## 8. Roles

| Action | Admin | Operator | Viewer |
|---|---|---|---|
| See tickets, overview | ✔ all | ✔ all (filter "My tags") | ✔ read-only |
| Create / assign / change status / close / reopen / notes / link messages | ✔ | ✔ | — |
| Group tags, members, auto rules, settings, rules preview | ✔ | — | — |
| Employee activity | ✔ everyone | own only | — |

## 9. Frontend

### 9.1 Sidebar and section menu

The main sidebar (`components/shell/Sidebar.tsx`) gets one item, `Ticketing` (lucide `Ticket` icon), shown only when `/api/ticketing/config` says it is enabled. Inside, `app/ticketing/layout.tsx` copies the Credentials pattern (`app/credentials/layout.tsx`): a left rail at `lg+` and a segmented switch on narrow screens.

```
┌───────────┬──────────────────┬──────────────────────────────────────────────┐
│ Inbox     │ TICKETING        │  Tickets            [ + New ticket ]         │
│ Issues    │  Overview        │  [My tickets][Unassigned][Open][Overdue][All]│
│ Ticketing │ ▸Tickets         │  Tag ▾  Status ▾  Priority ▾  Assignee ▾  🔍  │
│ …         │  Group tags      │ ───────────────────────────────────────────── │
│           │  Employee        │  T-1043  Withdrawal pending   CentFX  ● High  │
│           │   activity       │          Open · Ravi · 12 min ago · AUTO      │
│           │  Settings        │  T-1042  MT5 login fails      Alpha   ● Norm  │
│           │                  │          Waiting · Neha · 2 h ago             │
└───────────┴──────────────────┴──────────────────────────────────────────────┘
```

Admin-only sub-headings (Group tags, Settings, everyone's activity) are hidden for operators.

### 9.2 Pages

| Route | Content |
|---|---|
| `/ticketing` | Overview: tiles (open, overdue, unassigned, closed today), per-tag table, oldest open tickets |
| `/ticketing/tickets` | Queue list with saved filters, live via `ticket:changed` |
| `/ticketing/tickets/[id]` | Header (number, subject, status, priority, assignee, tag, group, SLA timer), linked messages (read-only, **Open in chat**), notes, timeline, close/reopen |
| `/ticketing/tags` + `/ticketing/tags/[id]` | Tags; per tag: groups, members, auto rules, **Test on last 7 days** |
| `/ticketing/activity` | Employee table + timeline drawer |
| `/ticketing/settings` | Categories, defaults |

Code goes in `frontend/lib/ticketing.ts` (API client, types) and `frontend/components/ticketing/*`. Use design tokens only (no hex), and `useConfirm()` for close and archive. The message bubbles reuse the inbox's formatting helpers (`formatWhatsAppText`, `linkify`), read-only.

## 10. Backend layout and wiring

```
backend/src/ticketing/
  db.js          initTicketingSchema(), queries (no chat-table writes)
  routes.js      the router (§7)
  engine.js      startTicketEngine() tick (§5)
  rules.js       pure: isNoise, matchKeywords, priorityFor, pickAssignee, shouldReopen
  activity.js    metrics + timeline queries
  down.sql
backend/test/ticketing-{rules,api,engine}.test.js
```

`server.js` changes, all additive:

- Phase 2: `await initTicketingSchema()` after the Credentials schemas (it references `auth_users`).
- Mount `/api/ticketing` when `TICKETING_ENABLED=1`.
- Phase 4: `startTicketEngine({ io })`, `setInterval(…).unref()`, errors logged.
- New log keys in ARCHITECTURE.md §17: `boot_ticketing_schema_ready`, `ticket_engine_tick`, `ticket_auto_created`, `ticket_engine_tick_failed`.

## 11. Phases

| Phase | Scope | Size |
|---|---|---|
| **1. Manual ticketing** | Schema, group tags (groups, members), manual tickets (create/assign/status/close/reopen/notes/link messages), list + detail + section menu, events timeline, roles, flag | L |
| **2. Auto-ticketing** | Engine, rules (every-message / keywords, noise, reopen window), first response from replies, SLA due/breach, round robin, rules preview | L |
| **3. Activity + polish** | Employee activity page, overview dashboard, CSV export, staff detection by `hr_employees.phone`, optional daily aggregate | M |
| Later, optional | AI suggestion of category/summary (suggestion only, like AI Improve; paid API), a read-only "T-1043" chip in the inbox chat header | S each |

Each phase ships behind `TICKETING_ENABLED`, and auto-ticketing is also off per tag until an admin turns it on.

## 12. Testing

- `ticketing-rules.test.js`: the pure functions (noise list, keywords, reopen window, round robin skipping disabled users).
- `ticketing-api.test.js`: on a throwaway database like `credentials-api.test.js`. Covers roles (viewer 403 on writes, operator 403 on tags), one tag per group (409), manual lifecycle and timeline, CSRF, `session_id` scoping.
- `ticketing-engine.test.js`: insert `messages` rows directly, run one tick. Covers: creates once; a second tick creates nothing; a burst gives one ticket; rows older than `auto_enabled_at` are ignored; reopen inside the window, new ticket outside; `from_me` sets first response; breach timer; the partial unique index holds under two concurrent ticks.
- **Boundary test:** parse the imports under `src/ticketing/` and fail if any reaches `sessionManager`, Baileys, `notifications/`, `push`, `fcm` or `outbox`.
- Frontend `tsc -p frontend --noEmit`; then on the dev box, a test group in a tag, real messages from a second phone, and walking the whole flow.

## 13. Rollout and rollback

- **Deploy (VPS):** pull, `npm --prefix frontend run build && pm2 restart portal-frontend`, set `TICKETING_ENABLED=1` in `backend/.env`, `pm2 restart whatsapp-backend` (drops and auto-resumes the WA socket, so pick a quiet time), check `boot_ticketing_schema_ready` in `pm2 logs`.
- **Safe start:** create tags with auto off, use manual tickets for a few days, run **Test on last 7 days**, then enable auto on one tag.
- **Rollback:** unset `TICKETING_ENABLED` and restart; the router, jobs and sidebar items disappear and chat is unaffected. To go back to the v1 code after the v2 upgrade ran: stop the backend, `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f backend/src/ticketing/down.sql`, then deploy the old code (Waiting statuses become open; linked messages and SLA settings are dropped).

## 14. Risks

| Risk | Mitigation |
|---|---|
| Auto-ticketing opens too many tickets | Noise filter, `keywords_only` mode, reopen window, per-tag switch, rules preview before enabling |
| Engine load on `messages` | Existing partial index, bounded `LIMIT 500`, 15 s tick, advisory lock |
| Employees in groups counted as clients until Phase 3 | `from_me` covers portal and company-phone replies; Phase 3 adds HR phone matching |
| Two "tag" concepts confuse users | UI name "Group tags", separate page, separate tables |
| Someone later adds a send path | Boundary test (§12) and a CLAUDE.md convention line, like the News/AI rules |

## 15. Decisions to confirm

Each has a recommended default; the plan above assumes it.

1. **One tag per group?** Recommended: yes. Otherwise one message could open two tickets.
2. **Auto mode default:** every client message (with noise filter) or keywords only? Recommended: every message, chosen per tag.
3. **Dedup unit:** one open auto ticket per **group** or per **tag**? Recommended: per group.
4. **Who sees what:** operators see all tickets, or only their tags? Recommended: all, with a "My tags" filter.
5. **Who may close:** any operator, or only the assignee and admins? Recommended: any operator; the timeline records who did it.
6. **Auto-close "waiting" tickets?** Recommended: off by default, set per tag.
7. **In-app alert to an assignee** (toast in the portal only, never WhatsApp or push)? Recommended: not in Phase 1; revisit in Phase 3.
8. **Ticket number format:** `T-1043`, one sequence for the company? Recommended: yes.
