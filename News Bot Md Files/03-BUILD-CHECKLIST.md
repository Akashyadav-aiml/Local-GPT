# Forex News Module — Build Checklist

> Sequenced so each step is independently verifiable and the **chat workflow is never at risk**. Build backend → verify data on the page → wire the send last. Do not skip the verification gates.

---

## Gate 0 — Pre-flight (5 min, no code)

- [ ] Read `00-ARCHITECTURE.md` (constraints C1–C6).
- [ ] `ls frontend/app/news-bot` — does the stub exist?
- [ ] `grep -ri "news" frontend/components/shell/` — is a nav entry already wired?
- [ ] `grep -rn "initIssuesSchema\|issues/db" backend/src` — confirm the **Issues** module's exact init + mount call sites (this is the template; copy its placement).
- [ ] Confirm where Phase-4 jobs register (find `computeAgentSlaDaily` in `server.js`).
- [ ] Confirm the public send method name/signature on `sessionManager` (`sendText(jid, text)` per report) — **read-only, do not edit.**
- [ ] Decide D8: **high-only** vs **high+medium** for the list.

> **Output of Gate 0:** you know (a) replace-stub vs add-fresh, (b) exact Phase-2 init/mount site, (c) exact Phase-4 registration site, (d) the send signature.

---

## Step 1 — Schema (`news/db.js`)

- [ ] Create `backend/src/news/db.js` with `initNewsSchema()`: `news_sources`, `news_events`, `news_groups`, `news_deliveries` (see backend spec §2).
- [ ] Natural-key unique on `news_events` = `(source_id, session_id, COALESCE(external_id, content_hash))`.
- [ ] Unique on `news_deliveries` = `(event_id, group_jid)`.
- [ ] CHECK enums: `news_events.impact`, `news_deliveries.status`.
- [ ] `CREATE TABLE IF NOT EXISTS` + `ALTER … ADD COLUMN IF NOT EXISTS` only (no migration tool).
- [ ] Call `initNewsSchema()` in **Phase 2**, log `boot_news_schema_ready`.

**Verify:** boot the backend → log shows `boot_news_schema_ready` → `\dt news_*` in psql shows 4 tables. No effect on any other table. Existing boot phases still pass.

---

## Step 2 — Seed data (one-time)

- [ ] Insert one `news_sources` row (Forex Factory JSON feed URL).
- [ ] Insert the ~10 `news_groups` rows (jid + friendly name + `session_id`). Get JIDs from the existing chat data / WhatsApp session.

**Verify:** rows present, scoped to the correct `session_id`.

---

## Step 3 — Scraper (`news/service.js` + Phase-4 tick)

- [ ] Implement the fetch/normalize/upsert in `service.js` (backend spec §4). Node built-in `fetch`, short timeout, 1–2 retries, **never throw**, log `news_fetch_*`.
- [ ] `ON CONFLICT DO UPDATE` volatile fields only (`actual/forecast/previous/fetched_at`); never identity fields.
- [ ] Register one `setInterval` in **Phase 4** (`.unref?.()`), low cadence; optional one-shot ~15s post-boot.

**Verify (this is the key data gate):**
- [ ] Trigger one fetch (boot, or temporarily lower the interval) → `news_fetch_ok` with a count > 0.
- [ ] `SELECT … FROM news_events WHERE event_time::date = current_date` returns sane rows.
- [ ] Run the fetch **again** → row count does **not** grow for the same events (idempotency holds); `actual` populates for newly-released events.
- [ ] Point the source URL at a bad value → `news_fetch_failed` logged, **interval keeps running, process stays up** (resilience holds). Restore URL.

---

## Step 4 — Read endpoints (`news/routes.js`)

- [ ] `GET /api/news/released-today` (filter: today + released + impact per D8; order most-recent-first; include `paste_line` + `as_of`).
- [ ] `GET /api/news/groups` (enabled `news_groups`).
- [ ] Mount `/api/news` router in **Phase 2**, load-bearing order, after Issues-style modules.
- [ ] Both routes: `requireAuth`. Hand-rolled validation.

**Verify:** authed `curl`/Postman returns expected JSON; unauthed is rejected; `session_id` scoping correct (no cross-tenant leakage).

---

## Step 5 — Frontend page (read-only first)

- [ ] Add **Forex News** nav item below Issues (frontend spec §2) — one line.
- [ ] Build the page (frontend spec §3): header + freshness, event list with checkboxes, group multi-select. **Wire the lists; leave Send disabled/no-op for now.**
- [ ] Reuse `lib/api.ts`, existing components, tokens. No new dep, no socket subscription.

**Verify:** nav item appears with correct active-state; page shows today's releases matching the DB; group picker populated; visually consistent with Issues. **At this point you can read news off the screen and post manually — the original ask is met.**

> 🔒 **Manual-use checkpoint.** Run the feature in this read-only state for a few days. Confirm the scraped data matches Forex Factory and the `paste_line` format reads well in real groups (paste by hand). Only proceed to Step 6 once the data + format are trusted.

---

## Step 6 — Send path (last; the only step that touches the WhatsApp leg)

- [ ] `POST /api/news/send` (backend spec §3.2): validate non-empty arrays; verify every `groupJid` ∈ enabled `news_groups` for this `session_id`; verify every `eventId` exists for this `session_id`.
- [ ] For each group: record `queued` delivery (`ON CONFLICT DO NOTHING` → skip if dup) → `sessionManager.sendText(jid, msg)` → mark `sent`/`failed`. **Space sends with a small delay.**
- [ ] Gate: `requireAuth → requireCsrf → requireRole('operator'|'admin')`.
- [ ] Wire the **"Send selected"** button (frontend spec §3.4): CSRF via existing helper, per-group result toast, disable until ≥1 event + ≥1 group.

**Verify (carefully, low blast radius):**
- [ ] Send **one** event to **one test group** → message arrives once; `news_deliveries` row = `sent`.
- [ ] Click Send **twice** for the same event+group → second is **skipped** (`news_send_skip_dup`), no double message.
- [ ] Send while the WhatsApp socket is briefly down → delivery is `queued`, message **drains via the outbox** on reconnect (no second retry mechanism needed, no error surfaced to operator).
- [ ] During a multi-group send, confirm **live agent chats still flow** (shared rate-cap, spaced sends).
- [ ] Confirm **no change** to inbound message handling, chat tables, or `sessionManager` code.

---

## Final safety audit (before calling it done)

- [ ] `grep -rn "baileys\|@whiskeysockets" backend/src/news` → **zero hits** (C3: no direct Baileys import).
- [ ] `grep -rn "require(\"server" backend/src/news` → **zero hits** (no circular import).
- [ ] News module writes only to `news_*` tables (C4) — grep for any `messages`/`chats`/`media` write in `news/`.
- [ ] Every news query references `session_id` (C6).
- [ ] Still **single PM2 instance**, fork mode (C5) — no instance change introduced.
- [ ] All new pino keys added to `scripts/verify-*.ps1` if those scripts assert on keys.
- [ ] Edits to existing files are append-only one-liners (nav array, Phase-2 init + mount, Phase-4 registration).

---

## Rollback

Because the module is additive, rollback is clean:
- **Disable scraping:** set `news_sources.enabled = false` (no redeploy) or comment the Phase-4 registration.
- **Disable sending:** hide/disable the button + set the route behind a flag, or revoke `operator` from the relevant users.
- **Full removal:** drop the `/api/news` mount + Phase-2 init + Phase-4 tick + nav item; `DROP TABLE news_*`. Nothing else references the module, so chat/Baileys are unaffected.
