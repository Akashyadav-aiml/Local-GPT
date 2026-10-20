// Forex News — self-contained domain module (tables + raw SQL).
//
// Mirrors the issues/ module: this file OWNS its four tables and the only
// thing it reads from elsewhere is the `chats` table (read-only) to offer the
// admin a list of real WhatsApp groups when curating the picker. It NEVER
// writes to chat/messages/media tables, never imports Baileys, and scopes
// every row by `session_id` (multi-tenancy invariant, C6).
//
//   news_sources     the calendar feed(s) to scrape (pinned so a swap is a
//                    DB change, not a redeploy)
//   news_events      scraped/normalized calendar items, idempotent re-scrape
//   news_groups      curated subset of WhatsApp groups the operator may send to
//   news_deliveries  append-only audit + send-dedup ledger
//
// Schema auto-creates on boot (CREATE TABLE IF NOT EXISTS), per the repo's
// no-migration-tool convention. DB is UTF8 so text is stored verbatim.

import { pool } from "../../db.js";

const SKIP_DB = process.env.SKIP_DB === "1";

export const NEWS_IMPACTS = ["high", "medium", "low", "holiday"];
export const DELIVERY_STATUSES = ["queued", "sent", "failed"];

// Titles that are broadcast-eligible regardless of the feed's impact colour.
// Forex Factory tags most Fed-speaker items ("FOMC Member Bowman Speaks",
// "FOMC Member Williams Speaks") and the weekly energy prints (Crude Oil
// Inventories, Natural Gas Storage) low/normal, but they move USD — so any
// title matching one of these case-insensitive substrings passes the impact
// gate in the daily-broadcast queries. Still scoped by the currency allow-list
// and the news-day window like every other event. Comma-separated substrings
// via NEWS_TITLE_OVERRIDES; set it to an empty string to disable the override.
const NEWS_TITLE_OVERRIDES = String(
  process.env.NEWS_TITLE_OVERRIDES ??
    "FOMC,Crude Oil Inventories,Natural Gas Storage"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// The "news day" boundary. Each group's daily broadcast covers the 24h window
// that STARTS at its own send time ("8am to 8am Dubai" for an 08:00 group,
// "2pm to 2pm" for a 14:00 one) instead of the UAE calendar date — with a
// midnight boundary, events landing between midnight and the send time would
// NEVER broadcast: they'd sit in the next calendar day's list, and by that
// day's send they'd already be past. NEWS_DAY_START ("HH:MM" UAE, default
// "08:00") is only the fallback anchor for callers without a group time (the
// console when no group is opted in, the dormant US slot).
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** "HH:MM" (UAE) → minutes past midnight, or null when malformed. */
export function hhmmToDayMin(hhmm) {
  const m = HHMM_RE.exec(String(hhmm ?? "").trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

const NEWS_DAY_START_MIN = hhmmToDayMin(process.env.NEWS_DAY_START) ?? 480;

/** The fallback news-day anchor as zero-padded "HH:MM". */
export const NEWS_DAY_START = `${String(Math.floor(NEWS_DAY_START_MIN / 60)).padStart(2, "0")}:${String(NEWS_DAY_START_MIN % 60).padStart(2, "0")}`;

// A valid anchor (0–1439) or the fallback. Every window query and the per-day
// send claim go through this, so a bad row can never widen or shift a window.
function dayStartMinOrDefault(min) {
  return Number.isInteger(min) && min >= 0 && min < 1440 ? min : NEWS_DAY_START_MIN;
}

// SQL predicate: the event falls in the CURRENT news day — the 24h window
// anchored at `dayStartMin` that contains now(). Shifting both instants back by
// the anchor turns "same news day" into plain date equality. The anchor is a
// bound parameter (pushed onto `params`), never interpolated.
function newsDayClause(params, dayStartMin) {
  params.push(dayStartMinOrDefault(dayStartMin));
  const p = `$${params.length}::int * interval '1 minute'`;
  return `AND ((event_time AT TIME ZONE 'Asia/Dubai') - ${p})::date
            = ((now() AT TIME ZONE 'Asia/Dubai') - ${p})::date`;
}

// Shared impact predicate for the daily-broadcast queries: high/medium/holiday,
// plus the NEWS_TITLE_OVERRIDES title escape hatch. Pushes the ILIKE patterns
// onto `params` (mutates it) and returns the SQL fragment referencing them.
function impactGateClause(params) {
  if (!NEWS_TITLE_OVERRIDES.length) {
    return "AND impact IN ('high', 'medium', 'holiday')";
  }
  params.push(NEWS_TITLE_OVERRIDES.map((s) => `%${s}%`));
  return `AND (impact IN ('high', 'medium', 'holiday') OR title ILIKE ANY($${params.length}))`;
}


// Forex Factory's own front-end consumes this structured weekly JSON feed.
// Pinned in a news_sources row so swapping it is a DB UPDATE, not a redeploy.
const DEFAULT_SOURCE_NAME = "forexfactory_thisweek";
const DEFAULT_SOURCE_URL =
  "https://nfs.faireconomy.media/ff_calendar_thisweek.json";

export async function initNewsSchema() {
  if (SKIP_DB) return;

  // --- news_sources -------------------------------------------------------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS news_sources (
      id          SERIAL PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE,
      url         TEXT NOT NULL,
      enabled     BOOLEAN NOT NULL DEFAULT TRUE,
      created_at  BIGINT NOT NULL
    );
  `);
  // Seed the default Forex Factory feed once. ON CONFLICT keeps re-boots a
  // no-op and never clobbers an operator-edited URL.
  await pool.query(
    `INSERT INTO news_sources (name, url, enabled, created_at)
       VALUES ($1, $2, TRUE, $3)
     ON CONFLICT (name) DO NOTHING`,
    [DEFAULT_SOURCE_NAME, DEFAULT_SOURCE_URL, Date.now()]
  );

  // --- news_events --------------------------------------------------------
  // `dedup_key` = external_id (if the feed ever provides one) else a content
  // hash of the stable identity fields. Stored as a plain column so the
  // idempotency key is a simple UNIQUE (no expression-index ON CONFLICT
  // subtleties). Volatile fields (actual/forecast/previous/fetched_at) are
  // refreshed on re-scrape; identity fields never change.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS news_events (
      id          SERIAL PRIMARY KEY,
      source_id   INTEGER NOT NULL REFERENCES news_sources(id) ON DELETE CASCADE,
      session_id  TEXT NOT NULL,
      external_id TEXT,
      content_hash TEXT NOT NULL,
      dedup_key   TEXT NOT NULL,
      event_time  TIMESTAMPTZ NOT NULL,
      currency    TEXT,
      impact      TEXT NOT NULL,
      title       TEXT NOT NULL,
      actual      TEXT,
      forecast    TEXT,
      previous    TEXT,
      fetched_at  BIGINT NOT NULL,
      CONSTRAINT news_events_impact_chk CHECK (impact IN ('high','medium','low','holiday'))
    );
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_news_events_dedup
       ON news_events (source_id, session_id, dedup_key)`
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_news_events_session_time
       ON news_events (session_id, event_time DESC)`
  );
  // Cross-session "sent" flags (Phase 2). When the London session sends an
  // event it stamps london_sent; the US session then EXCLUDES london_sent rows
  // so the same news is never repeated across sessions. Per-event + per-day
  // (event rows are dated, so each day starts fresh). The upsert deliberately
  // never resets these — a re-scrape refreshes only actual/forecast/previous.
  for (const col of ["london_sent", "us_sent"]) {
    await pool.query(
      `ALTER TABLE news_events ADD COLUMN IF NOT EXISTS ${col} BOOLEAN NOT NULL DEFAULT FALSE`
    );
  }
  // First-delivery timestamp per session (london_sent_at / us_sent_at).
  for (const col of ["london_sent_at", "us_sent_at"]) {
    await pool.query(
      `ALTER TABLE news_events ADD COLUMN IF NOT EXISTS ${col} TIMESTAMPTZ`
    );
  }

  // --- news_groups --------------------------------------------------------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS news_groups (
      id           SERIAL PRIMARY KEY,
      session_id   TEXT NOT NULL,
      group_jid    TEXT NOT NULL,
      display_name TEXT NOT NULL,
      enabled      BOOLEAN NOT NULL DEFAULT TRUE,
      created_at   BIGINT NOT NULL
    );
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_news_groups_jid
       ON news_groups (session_id, group_jid)`
  );

  // Outbound-fetch throttle state, persisted on the SOURCE row.
  //
  // It has to live in the database, not in a module variable: the thing that
  // actually hammered the feed was PROCESS RESTARTS. Every boot fires a warm
  // scrape, so a `node --watch` session (or a crash loop, or a deploy) issues
  // one request per restart and an in-memory cooldown resets with it. Storing
  // the timestamps means a restart inherits the cooldown instead of clearing
  // it. Additive columns; existing rows behave as "never fetched".
  //   last_fetch_at  — last attempt, drives the minimum-interval gate
  //   cooldown_until — hard stop after a 429/5xx, from Retry-After when given
  //   fail_streak    — consecutive failures, drives exponential backoff
  for (const [col, ddl] of [
    ["last_fetch_at", "BIGINT"],
    ["cooldown_until", "BIGINT"],
    ["fail_streak", "INTEGER NOT NULL DEFAULT 0"],
  ]) {
    await pool.query(
      `ALTER TABLE news_sources ADD COLUMN IF NOT EXISTS ${col} ${ddl}`
    );
  }
  // Per-group scheduled-session config (Phase 2 auto-broadcast). Additive
  // columns only — existing rows default to BOTH sessions DISABLED, so nothing
  // auto-sends until an admin opts a group in. Send/scrape times are stored as
  // "HH:MM" strings interpreted in the advisory timezone (UAE). The *_last_sent_on
  // DATE (the news day: the UAE date of now() minus the send time) is the
  // once-per-day dedup guard for the scheduler.
  for (const [col, ddl] of [
    ["london_enabled", "BOOLEAN NOT NULL DEFAULT FALSE"],
    ["london_send_time", "TEXT NOT NULL DEFAULT '08:00'"],
    ["london_scrape_before_min", "INTEGER NOT NULL DEFAULT 20"],
    ["london_last_sent_on", "DATE"],
    ["us_enabled", "BOOLEAN NOT NULL DEFAULT FALSE"],
    ["us_send_time", "TEXT NOT NULL DEFAULT '17:00'"],
    ["us_scrape_before_min", "INTEGER NOT NULL DEFAULT 20"],
    ["us_last_sent_on", "DATE"],
  ]) {
    await pool.query(
      `ALTER TABLE news_groups ADD COLUMN IF NOT EXISTS ${col} ${ddl}`
    );
  }
  // Scrape lead time before each session send is 20 minutes (so figures are
  // fresh when the message goes out). For DBs created before this default
  // changed, move the existing column default forward too — new groups then
  // inherit 20 without the operator having to set it.
  await pool.query(
    `ALTER TABLE news_groups ALTER COLUMN london_scrape_before_min SET DEFAULT 20`
  );
  await pool.query(
    `ALTER TABLE news_groups ALTER COLUMN us_scrape_before_min SET DEFAULT 20`
  );
  // US session send time is 17:00 (5:00 PM Dubai); London stays 11:00 (11:00 AM).
  // Move the column default forward for DBs created before this change so new
  // groups inherit 17:00, and migrate existing groups still on the OLD default
  // ('17:30') to 17:00. The WHERE clause is the safety net: a group an admin
  // deliberately set to some other time is left untouched — only the stale old
  // default is flipped.
  await pool.query(
    `ALTER TABLE news_groups ALTER COLUMN us_send_time SET DEFAULT '17:00'`
  );
  await pool.query(
    `UPDATE news_groups SET us_send_time = '17:00' WHERE us_send_time = '17:30'`
  );
  // Single daily broadcast: the morning slot (london_*) carries the all-currency
  // daily. New groups default to 08:00 UAE; each group's time is set by the
  // admin (clock icon on the console). Existing rows keep their stored time, and
  // nothing rewrites a stored time on boot, so ANY minute (09:30 included) sticks.
  await pool.query(
    `ALTER TABLE news_groups ALTER COLUMN london_send_time SET DEFAULT '08:00'`
  );

  // --- news_deliveries ----------------------------------------------------
  await pool.query(`
    CREATE TABLE IF NOT EXISTS news_deliveries (
      id            SERIAL PRIMARY KEY,
      session_id    TEXT NOT NULL,
      event_id      INTEGER NOT NULL REFERENCES news_events(id) ON DELETE CASCADE,
      group_jid     TEXT NOT NULL,
      operator_id   INTEGER,
      wa_message_id TEXT,
      status        TEXT NOT NULL,
      sent_at       BIGINT NOT NULL,
      CONSTRAINT news_deliveries_status_chk CHECK (status IN ('queued','sent','failed'))
    );
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_news_deliveries_event_group
       ON news_deliveries (event_id, group_jid)`
  );
}

// --- sources ---------------------------------------------------------------

/**
 * Throttle bookkeeping for a source row. Split into three tiny writers so the
 * caller states its intent, and so a stamp can be taken BEFORE a request
 * without implying success.
 */
export async function markSourceAttempt(id, at) {
  await pool.query(`UPDATE news_sources SET last_fetch_at = $2 WHERE id = $1`, [
    id,
    at,
  ]);
}

export async function markSourceFailure(id, streak, cooldownUntil) {
  await pool.query(
    `UPDATE news_sources SET fail_streak = $2, cooldown_until = $3 WHERE id = $1`,
    [id, streak, cooldownUntil]
  );
}

export async function markSourceSuccess(id) {
  await pool.query(
    `UPDATE news_sources SET fail_streak = 0, cooldown_until = NULL WHERE id = $1`,
    [id]
  );
}

export async function getEnabledSources() {
  const { rows } = await pool.query(
    // The throttle columns MUST be selected — runNewsScrape gates on
    // src.cooldown_until / src.last_fetch_at, and an absent column reads as
    // undefined, which silently disables both gates.
    `SELECT id, name, url, last_fetch_at, cooldown_until, fail_streak
       FROM news_sources WHERE enabled = TRUE ORDER BY id ASC`
  );
  return rows;
}

// --- events ----------------------------------------------------------------

/**
 * Idempotent upsert of one normalized calendar item. Identity fields
 * (source_id/session_id/dedup_key/event_time/currency/impact/title) are
 * insert-only; the volatile released values + freshness are refreshed so the
 * "actual" populates once an event prints.
 *
 * Returns { inserted, changed }:
 *   - inserted: a brand-new row was added (xmax = 0 trick).
 *   - changed:  an EXISTING row's actual/forecast/previous moved on this scrape.
 * The `before` CTE captures the pre-update values so the caller can report
 * "N events refreshed with new figures" — the signal an operator cares about
 * after pressing "Fetch latest" (e.g. an actual just printed).
 */
export async function upsertEvent(ev) {
  const { rows } = await pool.query(
    `WITH before AS (
       SELECT actual, forecast, previous
         FROM news_events
        WHERE source_id = $1 AND session_id = $2 AND dedup_key = $5
     )
     INSERT INTO news_events
       (source_id, session_id, external_id, content_hash, dedup_key,
        event_time, currency, impact, title, actual, forecast, previous, fetched_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (source_id, session_id, dedup_key) DO UPDATE
       SET actual     = EXCLUDED.actual,
           forecast   = EXCLUDED.forecast,
           previous   = EXCLUDED.previous,
           fetched_at = EXCLUDED.fetched_at
     RETURNING
       (xmax = 0) AS inserted,
       (
         (SELECT actual   FROM before) IS DISTINCT FROM news_events.actual
         OR (SELECT forecast FROM before) IS DISTINCT FROM news_events.forecast
         OR (SELECT previous FROM before) IS DISTINCT FROM news_events.previous
       ) AS changed`,
    [
      ev.sourceId,
      ev.sessionId,
      ev.externalId,
      ev.contentHash,
      ev.dedupKey,
      ev.eventTime, // JS Date → timestamptz
      ev.currency,
      ev.impact,
      ev.title,
      ev.actual,
      ev.forecast,
      ev.previous,
      ev.fetchedAt,
    ]
  );
  return {
    inserted: rows[0]?.inserted === true,
    changed: rows[0]?.changed === true,
  };
}

/**
 * Today's events for the operator console. Filter: this session, event date =
 * today (server-local), already released (event_time < now), and the impact
 * set chosen by the caller (D8 — defaults to high-only). Newest first.
 */
export async function listReleasedToday(sessionId, { impacts } = {}) {
  const want =
    Array.isArray(impacts) && impacts.length
      ? impacts.filter((i) => NEWS_IMPACTS.includes(i))
      : ["high"];
  const { rows } = await pool.query(
    `SELECT e.id, e.event_time, e.currency, e.impact, e.title,
            e.actual, e.forecast, e.previous, e.fetched_at,
            EXISTS (
              SELECT 1 FROM news_deliveries d
               WHERE d.event_id = e.id AND d.status IN ('queued','sent')
            ) AS delivered
       FROM news_events e
      WHERE e.session_id = $1
        AND e.event_time::date = (now())::date
        AND e.event_time < now()
        AND e.impact = ANY($2)
      ORDER BY e.event_time DESC, e.id DESC`,
    [sessionId, want]
  );
  return rows;
}

/** Resolve a set of event ids scoped to this session (send-path validation). */
export async function getEventsByIds(sessionId, ids) {
  if (!ids.length) return [];
  const { rows } = await pool.query(
    `SELECT id, event_time, currency, impact, title, actual, forecast, previous
       FROM news_events
      WHERE session_id = $1 AND id = ANY($2)
      ORDER BY event_time ASC, id ASC`,
    [sessionId, ids]
  );
  return rows;
}

/** Max(fetched_at) for the page's freshness line. */
export async function getLastFetchedAt(sessionId) {
  const { rows } = await pool.query(
    `SELECT MAX(fetched_at) AS as_of FROM news_events WHERE session_id = $1`,
    [sessionId]
  );
  return rows[0]?.as_of == null ? null : Number(rows[0].as_of);
}

// --- groups ----------------------------------------------------------------

// Shared column list so the picker read and the admin/scheduler reads all
// surface the same per-group session config.
const GROUP_COLS = `id, group_jid, display_name, enabled,
  london_enabled, london_send_time, london_scrape_before_min, london_last_sent_on,
  us_enabled, us_send_time, us_scrape_before_min, us_last_sent_on`;

export async function listGroups(sessionId, { enabledOnly = true } = {}) {
  const { rows } = await pool.query(
    `SELECT ${GROUP_COLS}
       FROM news_groups
      WHERE session_id = $1 ${enabledOnly ? "AND enabled = TRUE" : ""}
      ORDER BY display_name ASC, id ASC`,
    [sessionId]
  );
  return rows;
}

/**
 * Groups the scheduler must consider: curated (enabled) AND opted into at least
 * one session. Returns the full config so the tick can match send/scrape times.
 */
export async function listScheduledGroups(sessionId) {
  const { rows } = await pool.query(
    `SELECT ${GROUP_COLS}
       FROM news_groups
      WHERE session_id = $1
        AND enabled = TRUE
        AND (london_enabled = TRUE OR us_enabled = TRUE)
      ORDER BY id ASC`,
    [sessionId]
  );
  return rows;
}

/**
 * Atomically claim the current news day's send for one (group, session) so the
 * 30s scheduler tick can never double-send: stamp *_last_sent_on = the news day
 * (UAE date of now() minus the group's send time `dayStartMin`) only if it isn't
 * already that day. Keyed on the news day rather than the calendar date so a
 * catch-up window that crosses midnight (e.g. a 23:30 send) still claims once.
 * Returns true if THIS call won the claim. `sessionKey` is "london" | "us" —
 * column names are interpolated from a fixed allow-list, never user input.
 */
export async function claimSessionSend(sessionId, id, sessionKey, dayStartMin) {
  const col = sessionKey === "london" ? "london_last_sent_on" : "us_last_sent_on";
  const newsDay = `((now() AT TIME ZONE 'Asia/Dubai') - $3::int * interval '1 minute')::date`;
  const { rowCount } = await pool.query(
    `UPDATE news_groups
        SET ${col} = ${newsDay}
      WHERE session_id = $1 AND id = $2
        AND ${col} IS DISTINCT FROM ${newsDay}`,
    [sessionId, id, dayStartMinOrDefault(dayStartMin)]
  );
  return rowCount > 0;
}

/** Release a claim (set *_last_sent_on back to NULL) — used if a send fails so a
 *  later tick within the same minute can retry. */
export async function releaseSessionSend(sessionId, id, sessionKey) {
  const col = sessionKey === "london" ? "london_last_sent_on" : "us_last_sent_on";
  await pool.query(
    `UPDATE news_groups SET ${col} = NULL WHERE session_id = $1 AND id = $2`,
    [sessionId, id]
  );
}

/** Admin update of a group's per-session schedule. Only the supplied session
 *  blocks are touched; validation lives in the route. */
export async function updateGroupSchedule(sessionId, id, { london, us }) {
  const sets = [];
  const vals = [sessionId, id];
  const add = (col, v) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (london) {
    if (london.enabled !== undefined) add("london_enabled", !!london.enabled);
    if (london.sendTime !== undefined) add("london_send_time", london.sendTime);
    if (london.scrapeBeforeMin !== undefined)
      add("london_scrape_before_min", london.scrapeBeforeMin);
  }
  if (us) {
    if (us.enabled !== undefined) add("us_enabled", !!us.enabled);
    if (us.sendTime !== undefined) add("us_send_time", us.sendTime);
    if (us.scrapeBeforeMin !== undefined)
      add("us_scrape_before_min", us.scrapeBeforeMin);
  }
  if (!sets.length) return null;
  const { rows } = await pool.query(
    `UPDATE news_groups SET ${sets.join(", ")}
      WHERE session_id = $1 AND id = $2
      RETURNING ${GROUP_COLS}`,
    vals
  );
  return rows[0] || null;
}

/**
 * Upcoming (not-yet-released) high/medium events for a set of currencies inside
 * the current news day (the 24h window anchored at `dayStartMin`, minutes past
 * midnight UAE; default NEWS_DAY_START). Read-only; the session scheduler feeds
 * the result through the same priority-cap selector the manual send uses.
 */
export async function listUpcomingTodayByCurrency(
  sessionId,
  currencies,
  { excludeLondonSent = false, dayStartMin } = {}
) {
  // The broadcast is scoped to the caller's currency allow-list (USD/EUR/GBP/CAD
  // by default — see NEWS_CURRENCIES in service.js). Impact is high/medium/holiday;
  // 🟡 low/normal is excluded UNLESS the title matches NEWS_TITLE_OVERRIDES
  // (default "FOMC" — Fed-speaker items the feed tags low). A null/empty
  // `currencies` would mean "all currencies" (fallback).
  const hasCurrencyFilter = Array.isArray(currencies) && currencies.length > 0;
  const params = [sessionId];
  let currencyClause = "";
  if (hasCurrencyFilter) {
    params.push(currencies);
    currencyClause = `AND currency = ANY($${params.length})`;
  }
  const impactClause = impactGateClause(params);
  const dayClause = newsDayClause(params, dayStartMin);
  const { rows } = await pool.query(
    `SELECT id, event_time, currency, impact, title, forecast, previous
       FROM news_events
      WHERE session_id = $1
        ${impactClause}
        ${currencyClause}
        AND event_time >= now()
        ${dayClause}
        ${excludeLondonSent ? "AND london_sent = FALSE" : ""}
      ORDER BY event_time ASC, id ASC`,
    params
  );
  return rows;
}

/**
 * Same as listUpcomingTodayByCurrency but WITHOUT the `event_time >= now()`
 * filter — returns ALL of the current news day's events (released + upcoming,
 * send time → same time next day, e.g. 08:00 → 08:00 UAE). Used by
 * the Forex News section so the scraped/sent news stays visible all day instead
 * of disappearing once each event's time passes, and by the daily send.
 */
export async function listTodayByCurrency(
  sessionId,
  currencies,
  { excludeLondonSent = false, dayStartMin } = {}
) {
  // Currency allow-list + impact high/medium/holiday (the single daily broadcast).
  // 🟡 low/normal is excluded UNLESS the title matches NEWS_TITLE_OVERRIDES
  // (default "FOMC"); 🎌 market holidays are included (rendered as a holiday
  // block). Actual is never surfaced (forecast/previous only).
  const hasCurrencyFilter = Array.isArray(currencies) && currencies.length > 0;
  const params = [sessionId];
  let currencyClause = "";
  if (hasCurrencyFilter) {
    params.push(currencies);
    currencyClause = `AND currency = ANY($${params.length})`;
  }
  const impactClause = impactGateClause(params);
  const dayClause = newsDayClause(params, dayStartMin);
  const { rows } = await pool.query(
    `SELECT id, event_time, currency, impact, title, forecast, previous
       FROM news_events
      WHERE session_id = $1
        ${impactClause}
        ${currencyClause}
        ${dayClause}
        ${excludeLondonSent ? "AND london_sent = FALSE" : ""}
      ORDER BY event_time ASC, id ASC`,
    params
  );
  return rows;
}

/**
 * Stamp the cross-session "sent" flag on the events a session just dispatched.
 * sessionKey "london" → london_sent, "us" → us_sent (column name from a fixed
 * allow-list, never user input). Idempotent — re-marking is a no-op.
 */
export async function markSessionSentFlag(sessionId, eventIds, sessionKey) {
  if (!eventIds.length) return;
  const flagCol = sessionKey === "london" ? "london_sent" : "us_sent";
  const atCol = sessionKey === "london" ? "london_sent_at" : "us_sent_at";
  // COALESCE keeps the FIRST send time if the event is re-marked.
  await pool.query(
    `UPDATE news_events
        SET ${flagCol} = TRUE, ${atCol} = COALESCE(${atCol}, now())
      WHERE session_id = $1 AND id = ANY($2)`,
    [sessionId, eventIds]
  );
}

/**
 * Per-session status for today (UAE): how many of today's events have been sent
 * by this session and when the latest went out. Drives the "Session status"
 * line in each panel.
 */
export async function getSessionStatus(sessionId, sessionKey) {
  const flagCol = sessionKey === "london" ? "london_sent" : "us_sent";
  const atCol = sessionKey === "london" ? "london_sent_at" : "us_sent_at";
  const { rows } = await pool.query(
    `SELECT COUNT(*) FILTER (WHERE ${flagCol} = TRUE)::int AS sent_count,
            MAX(${atCol}) AS last_sent_at
       FROM news_events
      WHERE session_id = $1
        AND (event_time AT TIME ZONE 'Asia/Dubai')::date
            = (now() AT TIME ZONE 'Asia/Dubai')::date`,
    [sessionId]
  );
  const at = rows[0]?.last_sent_at;
  return {
    sentCount: rows[0]?.sent_count ?? 0,
    lastSentAt: at ? new Date(at).getTime() : null,
  };
}

/** Which of the requested JIDs are enabled groups for this session. */
export async function filterEnabledGroupJids(sessionId, jids) {
  if (!jids.length) return [];
  const { rows } = await pool.query(
    `SELECT group_jid FROM news_groups
      WHERE session_id = $1 AND enabled = TRUE AND group_jid = ANY($2)`,
    [sessionId, jids]
  );
  return rows.map((r) => r.group_jid);
}

export async function addGroup(sessionId, groupJid, displayName) {
  const { rows } = await pool.query(
    `INSERT INTO news_groups (session_id, group_jid, display_name, enabled, created_at)
       VALUES ($1, $2, $3, TRUE, $4)
     ON CONFLICT (session_id, group_jid)
       DO UPDATE SET display_name = EXCLUDED.display_name, enabled = TRUE
     RETURNING ${GROUP_COLS}`,
    [sessionId, groupJid, displayName, Date.now()]
  );
  return rows[0];
}

export async function removeGroup(sessionId, id) {
  const { rowCount } = await pool.query(
    `DELETE FROM news_groups WHERE session_id = $1 AND id = $2`,
    [sessionId, id]
  );
  return rowCount > 0;
}

/**
 * Real WhatsApp groups from the live chat list that the admin can add to the
 * picker. READ-ONLY against the existing `chats` table (the shared inbox is
 * single company session, so chats are not session-scoped there). Excludes
 * groups already curated into news_groups.
 */
export async function listAvailableGroups(sessionId) {
  const { rows } = await pool.query(
    `SELECT c.id AS group_jid, COALESCE(c.name, c.id) AS display_name
       FROM chats c
      WHERE c.is_group = TRUE
        AND c.id NOT IN (
          SELECT group_jid FROM news_groups WHERE session_id = $1
        )
      ORDER BY c.last_ts DESC
      LIMIT 200`,
    [sessionId]
  );
  return rows;
}

// --- deliveries ------------------------------------------------------------

/** Event ids already delivered (queued/sent) to a given group. */
export async function getDeliveredEventIds(groupJid, eventIds) {
  if (!eventIds.length) return new Set();
  const { rows } = await pool.query(
    `SELECT event_id FROM news_deliveries
      WHERE group_jid = $1 AND event_id = ANY($2) AND status IN ('queued','sent')`,
    [groupJid, eventIds]
  );
  return new Set(rows.map((r) => Number(r.event_id)));
}

/**
 * Claim a (event, group) slot with a 'queued' row. ON CONFLICT is the
 * concurrency guard against a double-click racing itself: a slot already
 * 'queued'/'sent' is left alone, while a 'failed' slot is taken back (so a
 * failed send is retried by the next tick or a manual Send instead of being
 * blocked by its own failure row forever). Returns the subset of event ids this
 * call actually claimed (the ones that will be sent).
 */
export async function claimDeliveries(sessionId, eventIds, groupJid, operatorId) {
  const claimed = [];
  for (const eventId of eventIds) {
    const { rowCount } = await pool.query(
      `INSERT INTO news_deliveries
         (session_id, event_id, group_jid, operator_id, status, sent_at)
       VALUES ($1, $2, $3, $4, 'queued', $5)
       ON CONFLICT (event_id, group_jid) DO UPDATE
         SET status = 'queued', operator_id = EXCLUDED.operator_id,
             wa_message_id = NULL, sent_at = EXCLUDED.sent_at
         WHERE news_deliveries.status = 'failed'`,
      [sessionId, eventId, groupJid, operatorId, Date.now()]
    );
    if (rowCount > 0) claimed.push(eventId);
  }
  return claimed;
}

export async function markDeliveries(eventIds, groupJid, status, waMessageId) {
  if (!eventIds.length) return;
  await pool.query(
    `UPDATE news_deliveries
        SET status = $3, wa_message_id = $4, sent_at = $5
      WHERE group_jid = $1 AND event_id = ANY($2)`,
    [groupJid, eventIds, status, waMessageId || null, Date.now()]
  );
}
