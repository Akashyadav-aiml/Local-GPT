# Forex News Module — Architecture & Decisions

> **Status:** Phase 1 (operator-driven manual send). Automation is a documented Phase 2, additive only.
> **Owner:** _TBD_
> **Last updated:** 2026-06-23

This document captures **what we are building, why, and the boundaries that keep it from touching the chat workflow or Baileys.** Read this before the backend/frontend specs.

---

## 1. Problem statement

The portal needs a **Forex News** section (new sidebar item, below *Issues*) that:

1. **Scrapes** an external forex economic calendar on a schedule and parks the events in PostgreSQL.
2. **Displays** the day's high-impact released events in a console.
3. Lets an **operator manually select** which events to send and which WhatsApp group(s) to send them to, then dispatch.

This is a **human-in-the-loop** workflow for the testing phase. Scheduled / fully-automated broadcasting is explicitly **out of scope for Phase 1** and is sequenced as an additive Phase 2 (see §7).

---

## 2. Non-negotiable constraints

| # | Constraint | Why |
|---|-----------|-----|
| C1 | **Do not modify `sessionManager` or any Baileys lifecycle code.** | The chat workflow and WhatsApp socket are surgical-mode systems. The news module is a *caller*, never a modifier. |
| C2 | **Do not modify the inbound pipeline** (`messages.upsert` → `_persistIncomingMessage` → DLQ/notify). | The feature only *sends*; it receives nothing over WhatsApp. Zero new surface area on the most dangerous path. |
| C3 | **All outbound goes through `sessionManager.sendText` / `sendMedia`.** No second send path. No direct Baileys import in the news module. | This is what inherits the anti-ban rate cap (`SEND_RATE_CAPACITY/REFILL`), the durable outbox, and `(session_id, chat_id, id)` dedup. Bypassing it is the single move that could get the number banned. |
| C4 | **News owns only its own tables.** Never write to chat/messages/media tables. | Multi-tenancy + blast-radius containment. |
| C5 | **No new infrastructure** — no Redis, BullMQ, cron daemon, Docker change, or new process. | Preserves the single-VPS, single-instance PM2 model. Multiple writers corrupt Baileys creds. |
| C6 | **Every row scopes by `session_id`.** | Codebase-wide multi-tenancy invariant. |

If a change would violate C1–C6, stop and redesign. There is no "careful exception."

---

## 3. Why this is genuinely isolated (the structural argument)

The safety is **structural, not a matter of caution**:

- **`sessionManager` exposes a public send method.** The existing chat send already uses it. We add a *new caller*, not a new code path inside the engine. Anti-ban, outbox, and dedup live behind that method and apply to our sends automatically — we don't reimplement or even understand the internals.
- **The inbound pipeline never learns we exist.** We don't register WhatsApp listeners, don't add webhooks (there is no webhook provider), don't touch `messages.upsert`. We only send.
- **Everything is additive.** New `backend/src/news/` module, new tables via own `initNewsSchema()`, new Phase-4 tick, new `/api/news` router, new frontend page. Edits to *existing* files are append-only one-liners (nav item, router mount, schema-init call, job registration).

**Blast radius:** the three news tables and the news page. Nothing else.

---

## 4. Decisions

### D1 — Scrape Forex Factory JSON, not a paid API (for now)
At ~2 sends/day to ~10 groups, this is a **scheduled report**, not real-time monitoring. Forex Factory's structured JSON calendar feed (the one its own front-end consumes) is sufficient: trivial to normalize, no DOM brittleness, twice-daily reads are far below abusive.

**Caveats:** unofficial source, no SLA, shape can change, can rate-limit/block. Mitigations: pin the feed URL in a `news_sources` row (swap = DB update, not redeploy); fetch must degrade gracefully (§D4); paid API stays documented as the fallback (budget **$0–50/mo** only if FF blocks us — many paids have free tiers covering twice-daily reads). **Do not pay preemptively.**

### D2 — Self-contained domain module mirroring `issues/`
`backend/src/news/` with the three-file idiom: `db.js` (tables + `initNewsSchema()`), `service.js` (fetch/format/send-decision), `routes.js` (`/api/news`). Schema init in Phase 2; jobs in Phase 4. No DI, no controller classes — Express routers per module, same as the rest of the backend.

### D3 — Scheduler = wall-clock `setInterval`, the SLA-job idiom
Reuse the `computeAgentSlaDaily` pattern verbatim. A `setInterval` registered in `server.js` Phase 4, `.unref?.()`'d, structured log keys. **No cron/BullMQ/Redis** (violates C5). For Phase 1 the only tick is the **scraper**; there is no send tick (sends are operator-triggered).

### D4 — Fetch resilience: never throw
Same discipline as the DLQ/outbox: a down source must never crash the interval. Wrap fetch in try/catch, log `news_fetch_failed`, return cleanly. Short timeout + 1–2 backoff retries inside one attempt. Because events are cached in Postgres, a failed fetch just means the page shows the last good data with a freshness line.

### D5 — Idempotency everywhere
- **Scrape:** `news_events` natural-key unique constraint + `ON CONFLICT DO NOTHING`. Re-scraping the same window never duplicates rows. (Message-dedup idiom.)
- **Send:** `news_deliveries` keyed on `(event_id, group_jid)` + `ON CONFLICT DO NOTHING`. The same event can't be sent to the same group twice — double-click / retry safe.
- **Free belt-and-suspenders:** `sessionManager` already writes `PENDING` under `(session_id, chat_id, id)` and dedups against the WA echo, so even a gap in our ledger can't double-persist a WhatsApp message.

### D6 — `news_groups` table for the picker
The operator selects **friendly group names**, not raw JIDs. A `news_groups` table (jid, display name, `session_id`, enabled) populates the picker. Seed once with the ~10 groups.

### D7 — Only the send route is gated
Reads (`/released-today`, `/groups`) are open to any authed user. `POST /api/news/send` is the only mutation and the only real-world side effect, so it carries the full `requireAuth → requireCsrf → requireRole('operator'|'admin')` stack.

### D8 — Scope of the displayed list
Default: **high-impact, already-released, today (server-local).** Medium-impact may optionally be shown (operator simply doesn't tick them) — confirm with product owner. _Decision pending: HIGH-ONLY vs HIGH+MEDIUM._

---

## 5. Shared-resource caveats (where to stay alert)

These are real but involve **no chat-code changes**:

1. **Shared send budget.** News sends and live agent chats draw from the same rate-cap token bucket on the same number. Twice-daily to ~10 groups is trivial, but **space sends with a small delay** in the group loop so a burst never briefly starves agent replies.
2. **Single-instance invariant.** The scraper tick runs inside the existing single PM2 fork (already the single writer) — fine. News must never become the reason to scale to a second instance.
3. **Boot ordering.** `sessionManager` comes up in Phase 2; register the news tick in Phase 4. The send path must tolerate "session not ready" by relying on the outbox, not assuming a live socket — i.e. never throw, enqueue and move on.

---

## 6. Phase 1 component map

```
Scrape (Phase-4 tick)  ─→  news_events (PostgreSQL)
                                  │
                            GET /api/news/released-today
                            GET /api/news/groups  ←─ news_groups
                                  │
                          Forex News page (console)
                          [event checkboxes] + [group picker] + [Send]
                                  │
                            POST /api/news/send   (gated)
                                  │
                    service.js: format → sessionManager.sendText(jid, msg)  ──→  (outbox + rate cap + dedup)
                                  │
                            news_deliveries  (audit + dedup ledger)
```

The page is a **window onto `news_events`**; the same rows feed both the display and the eventual automated sender.

---

## 7. Phase 2 (automation) — sequencing note, NOT in scope now

When the data + format are validated over a few days of manual use, automation is **purely additive**:

- Add a scheduled broadcast tick (wall-clock idiom, §D3) that calls the **same send logic** with a preset event-filter + group set.
- Add a `news_broadcasts` ledger keyed `(broadcast_date, slot)` for once-per-slot-per-day idempotency across restarts.
- **The manual console built in Phase 1 stays as-is** for ad-hoc sends. **Nothing built in Phase 1 is rewritten.** Phase 1 is a strict subset of the final design.

This sequencing is deliberate: validate *what* and *where* by hand before letting a timer decide.

---

## 8. Explicit non-goals (Phase 1)

- ❌ Real-time alerts / `news:*` socket events.
- ❌ Minute-by-minute or high-frequency polling.
- ❌ Scheduled/automatic broadcasting.
- ❌ A second outbound send path or any direct Baileys usage.
- ❌ WhatsApp webhook endpoints (no webhook provider exists).
- ❌ New migration mechanism — use `initNewsSchema()` + `CREATE TABLE IF NOT EXISTS` in Phase 2.
- ❌ Redis / BullMQ / cron / Docker / second instance.
