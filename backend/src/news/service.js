// Forex News — fetch/normalize the calendar, format messages, and orchestrate
// sends. The ONLY outbound path is sessionManager.sendText (constraint C3): no
// direct Baileys import lives here, so anti-ban rate-cap, the durable outbox,
// and (session_id, chat_id, id) dedup all apply for free. This module is a
// *caller* of the engine, never a modifier.

import crypto from "node:crypto";

import { logger } from "../util/logger.js";
import { getCompanySession } from "../whatsapp/db.js";
import { sessionManager } from "../whatsapp/sessionManager.js";
import {
  getEnabledSources,
  markSourceAttempt,
  markSourceFailure,
  markSourceSuccess,
  upsertEvent,
  getDeliveredEventIds,
  claimDeliveries,
  markDeliveries,
  listScheduledGroups,
  listGroups,
  hhmmToDayMin,
  NEWS_DAY_START,
  claimSessionSend,
  releaseSessionSend,
  listUpcomingTodayByCurrency,
  listTodayByCurrency,
  markSessionSentFlag,
} from "./db.js";

const FETCH_TIMEOUT_MS = Number(process.env.NEWS_FETCH_TIMEOUT_MS || 12_000);
// Outbound throttle against the calendar feed. The scheduler already ticks
// every NEWS_SCRAPE_INTERVAL_MS, but boot scrapes and the manual Refresh button
// bypass that, so the floor is enforced per-attempt and persisted.
const MIN_FETCH_INTERVAL_MS = Math.max(
  0,
  Number(process.env.NEWS_MIN_FETCH_INTERVAL_MS) || 5 * 60_000
);
// Exponential backoff after a rejection, used only when the server sends no
// Retry-After. Mirrors the outbox/reconnect ladder already used elsewhere.
const FETCH_BACKOFF_MS = Math.max(
  1_000,
  Number(process.env.NEWS_FETCH_BACKOFF_MS) || 60_000
);
const FETCH_MAX_BACKOFF_MS = Math.max(
  FETCH_BACKOFF_MS,
  Number(process.env.NEWS_FETCH_MAX_BACKOFF_MS) || 30 * 60_000
);
const SEND_SPACING_MS = Number(process.env.NEWS_SEND_SPACING_MS || 600);

// Guard against overlapping scrape ticks (a slow fetch + a fast interval).
let _scraping = false;

// --- impact normalization --------------------------------------------------

// Forex Factory uses High / Medium / Low / Holiday and the odd Non-Economic.
// Collapse to the DB CHECK set; anything unrecognized degrades to 'low' so a
// feed-shape surprise can never violate the constraint and crash the upsert.
function normalizeImpact(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "high") return "high";
  if (v === "medium") return "medium";
  if (v === "low") return "low";
  if (v === "holiday") return "holiday";
  return "low";
}

function blankToNull(v) {
  const s = v == null ? "" : String(v).trim();
  return s === "" ? null : s;
}

/**
 * Clean a numeric economic value (actual / forecast / previous). The Forex
 * Factory JSON already delivers these as plain strings ("53.8", "-0.4%",
 * "180K", "3.06|1.7"), but this is the hard guard against ever storing a
 * graph/chart/alert icon or stray markup if the source shape changes:
 *   1. strip any HTML tags,
 *   2. keep only value characters (digits, sign, decimal, %, magnitude
 *      letters, dual-value pipe, comparison) — everything else (emoji, arrows,
 *      icon glyphs) is dropped,
 *   3. require at least one digit, else it's not a real value → null.
 * Never substitutes one column for another — each field is cleaned in place.
 */
function sanitizeValue(v) {
  if (v == null) return null;
  let s = String(v)
    .replace(/<[^>]*>/g, "") // drop any markup
    .replace(/[^0-9.,+\-%KMBTkmbt|<>=~() ]/g, "") // value charset only
    .replace(/\s+/g, " ")
    .trim();
  if (!s || !/\d/.test(s)) return null; // must contain a digit to be a value
  return s;
}

// --- fetch (never throws to the caller of runNewsScrape) -------------------

async function fetchJson(url) {
  // Short timeout + one retry, both INSIDE this attempt (D4). The Node 20
  // built-in fetch is the runtime — no new dependency.
  let lastErr;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { accept: "application/json", "user-agent": "4xbo-portal-news/1.0" },
      });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.status = res.status;
        // Honour the server's own pacing instruction when it gives one.
        const ra = Number(res.headers.get("retry-after"));
        if (Number.isFinite(ra) && ra > 0) err.retryAfterMs = ra * 1000;
        throw err;
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
      // NEVER retry a rate-limit rejection inline. The old code slept 1.5s and
      // fired again, which doubled the request count against a server that had
      // just asked us to slow down. Throttling is the caller's job now.
      if (e?.status === 429 || e?.status === 503) break;
      if (attempt === 1) await new Promise((r) => setTimeout(r, 1500));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// --- normalization ---------------------------------------------------------

function normalizeItem(raw, sourceId, sessionId, fetchedAt) {
  // FF item shape: { title, country, date(ISO+offset), impact, forecast,
  // previous, actual? }. `date` carries a timezone offset, so Date parses it
  // to a correct UTC instant.
  const title = String(raw?.title || "").trim();
  const dateStr = raw?.date;
  if (!title || !dateStr) return null;
  const eventTime = new Date(dateStr);
  if (Number.isNaN(eventTime.getTime())) return null;

  const currency = blankToNull(raw?.country);
  const impact = normalizeImpact(raw?.impact);
  const externalId = blankToNull(raw?.id);
  // Identity hash over the stable fields — the dedup fallback when the feed
  // has no stable id (FF doesn't).
  const contentHash = crypto
    .createHash("sha1")
    .update(`${eventTime.toISOString()}|${currency || ""}|${title}`)
    .digest("hex");

  return {
    sourceId,
    sessionId,
    externalId,
    contentHash,
    dedupKey: externalId || contentHash,
    eventTime,
    currency,
    impact,
    title,
    actual: sanitizeValue(raw?.actual),
    forecast: sanitizeValue(raw?.forecast),
    previous: sanitizeValue(raw?.previous),
    fetchedAt,
  };
}

// --- scrape tick -----------------------------------------------------------

export async function runNewsScrape(trigger = "interval") {
  if (_scraping) {
    logger.debug({ trigger }, "news_fetch_skip_overlap");
    return { ok: false, reason: "overlap" };
  }
  _scraping = true;
  try {
    const session = await getCompanySession();
    if (!session?.id) {
      logger.info({ trigger }, "news_fetch_skip_no_session");
      return { ok: false, reason: "no_session" };
    }
    const sessionId = session.id;
    const sources = await getEnabledSources();
    if (!sources.length) {
      logger.info({ trigger }, "news_fetch_skip_no_source");
      return { ok: false, reason: "no_source" };
    }

    let total = 0;
    let inserted = 0;
    let updated = 0;
    let fetchedSources = 0;
    let failedSources = 0;
    let throttledSources = 0;
    for (const src of sources) {
      // ---- outbound throttle gate (persisted, so restarts inherit it) ----
      const now = Date.now();
      if (src.cooldown_until && now < Number(src.cooldown_until)) {
        throttledSources++;
        logger.info(
          {
            trigger,
            source: src.name,
            waitMs: Number(src.cooldown_until) - now,
            reason: "cooldown",
          },
          "news_fetch_throttled"
        );
        continue;
      }
      if (
        MIN_FETCH_INTERVAL_MS > 0 &&
        src.last_fetch_at &&
        now - Number(src.last_fetch_at) < MIN_FETCH_INTERVAL_MS
      ) {
        throttledSources++;
        logger.info(
          {
            trigger,
            source: src.name,
            sinceMs: now - Number(src.last_fetch_at),
            minMs: MIN_FETCH_INTERVAL_MS,
            reason: "min_interval",
          },
          "news_fetch_throttled"
        );
        continue;
      }
      // Stamp BEFORE the request, not after: a crash mid-fetch must still
      // consume the budget, otherwise a crash loop is an unthrottled loop.
      await markSourceAttempt(src.id, now).catch(() => {});

      logger.info({ trigger, source: src.name }, "news_fetch_start");
      let items;
      try {
        items = await fetchJson(src.url);
      } catch (e) {
        // D4: a down source must never crash the interval. Last good rows stay.
        failedSources++;
        const streak = Number(src.fail_streak || 0) + 1;
        // Server-supplied Retry-After wins; otherwise exponential backoff
        // capped at FETCH_MAX_BACKOFF_MS.
        const backoff =
          e?.retryAfterMs ||
          Math.min(
            FETCH_MAX_BACKOFF_MS,
            FETCH_BACKOFF_MS * Math.pow(2, Math.min(streak - 1, 8))
          );
        await markSourceFailure(src.id, streak, now + backoff).catch(() => {});
        logger.warn(
          {
            trigger,
            source: src.name,
            err: e?.message,
            status: e?.status || null,
            streak,
            cooldownMs: backoff,
          },
          "news_fetch_failed"
        );
        continue;
      }
      if (!Array.isArray(items)) {
        failedSources++;
        logger.warn({ trigger, source: src.name }, "news_fetch_failed");
        continue;
      }
      fetchedSources++;
      await markSourceSuccess(src.id).catch(() => {});
      const fetchedAt = Date.now();
      const evs = [];
      for (const raw of items) {
        const ev = normalizeItem(raw, src.id, sessionId, fetchedAt);
        if (ev) evs.push(ev);
      }
      total += evs.length;
      // Upsert with bounded concurrency. Strictly-sequential rows over a
      // remote DB (Neon, ~400ms RTT) made one 75-item scrape take ~30s+,
      // which blew past the Next dev-proxy timeout on the manual "Fetch
      // latest" route (socket hang up → non_json_response in the UI).
      // Chunks of 10 keep the same per-row upsert SQL, per-row error
      // isolation (news_event_upsert_failed, loop continues), and counters;
      // rows are independent single-statement ON CONFLICT upserts, so
      // concurrent execution is safe.
      const UPSERT_CHUNK = 10;
      for (let i = 0; i < evs.length; i += UPSERT_CHUNK) {
        await Promise.all(
          evs.slice(i, i + UPSERT_CHUNK).map(async (ev) => {
            try {
              const { inserted: isNew, changed } = await upsertEvent(ev);
              if (isNew) inserted++;
              else if (changed) updated++;
            } catch (e) {
              logger.warn(
                { source: src.name, title: ev.title, err: e?.message },
                "news_event_upsert_failed"
              );
            }
          })
        );
      }
      logger.info(
        { trigger, source: src.name, items: items.length },
        "news_fetch_ok"
      );
    }
    logger.info(
      { trigger, total, inserted, updated, fetchedSources, failedSources },
      "news_scrape_done"
    );
    // If every enabled source was unreachable (e.g. the feed is rate-limiting
    // with a 429), report an HONEST failure so the manual "Fetch latest" button
    // shows an error instead of a misleading success — the data is stale, not
    // refreshed. Background ticks ignore the return, so this only affects the UI.
    if (fetchedSources === 0 && failedSources > 0) {
      return { ok: false, reason: "fetch_failed", total: 0, inserted: 0, updated: 0, failedSources };
    }
    return { ok: true, total, inserted, updated, fetchedSources, failedSources };
  } catch (e) {
    // Belt-and-suspenders: nothing above should escape, but the Phase-4 tick
    // must never throw out of the interval.
    logger.error({ trigger, err: e?.message }, "news_fetch_failed");
    return { ok: false, reason: "error" };
  } finally {
    _scraping = false;
  }
}

// --- message formatting ----------------------------------------------------

// Group messages quote the release time in UAE time (Asia/Dubai, UTC+4).
const NEWS_TIMEZONE = process.env.NEWS_TIMEZONE || "Asia/Dubai";
// Fixed UTC offset used as an ICU-free fallback for the SCHEDULER clock. Asia/
// Dubai is UTC+4 with NO daylight saving, so a constant offset is exact all year.
// uaeHhmm() only uses this when Intl/ICU can't resolve NEWS_TIMEZONE at boot
// (see checkNewsTimezone) — that way a small-ICU or mis-built Node can never
// silently shift the whole send schedule. Override for a non-Dubai deployment.
const NEWS_UTC_OFFSET_MIN = (() => {
  const n = Number(process.env.NEWS_UTC_OFFSET_MIN);
  return Number.isFinite(n) ? Math.trunc(n) : 240; // UTC+4 (Dubai)
})();
// Max events per message. Default 20 (the hard ceiling) so a busy day's full
// high/medium set fits in one broadcast. Lower NEWS_MESSAGE_MAX for shorter
// messages. Selection priority (high→medium) decides what's kept if a day ever
// exceeds the cap.
const NEWS_MESSAGE_MAX = (() => {
  const n = Number(process.env.NEWS_MESSAGE_MAX);
  return Number.isFinite(n) ? Math.min(20, Math.max(1, Math.trunc(n))) : 20;
})();

// Hard cap on events per ONE session broadcast (auto or manual) — the "only 5 at
// a time" rule. The priority selector fills these slots high → medium → low (all
// highs first, then mediums, then low/normal), so a day with ≥5 highs sends 5
// high and a quiet day backfills with medium then normal. Tune via NEWS_SESSION_MAX.
const NEWS_SESSION_MAX = (() => {
  const n = Number(process.env.NEWS_SESSION_MAX);
  return Number.isFinite(n) ? Math.min(20, Math.max(1, Math.trunc(n))) : 5;
})();

function fmtTime(eventTime) {
  // UAE HH:mm — every operator-facing time renders in the advisory timezone
  // (Asia/Dubai), matching the console table and the broadcast 🕒 lines. A
  // server/browser in another zone (e.g. IST dev host) must not leak through.
  const d = eventTime instanceof Date ? eventTime : new Date(eventTime);
  return d.toLocaleTimeString("en-GB", {
    timeZone: NEWS_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
  });
}

// 12-hour clock in the advisory timezone (UAE), 2-digit hour — e.g. "04:30 PM" /
// "12:00 PM" — the 🕒 line in each event block.
function fmtTzTime(eventTime) {
  const d = eventTime instanceof Date ? eventTime : new Date(eventTime);
  return d.toLocaleTimeString("en-US", {
    timeZone: NEWS_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  });
}

/**
 * A single-line summary of one event. Returned by the API so the operator's
 * manual copy-paste doubles as format QA — this is the exact line the Phase-2
 * automator will send.
 */
export function formatPasteLine(ev) {
  const time = fmtTime(ev.event_time ?? ev.eventTime);
  const cur = ev.currency || "—";
  const impact = String(ev.impact || "").toUpperCase();
  // Forecast / Previous only — Actual is never surfaced in the Forex News UI.
  const parts = [];
  if (ev.forecast != null) parts.push(`forecast ${ev.forecast}`);
  if (ev.previous != null) parts.push(`prev ${ev.previous}`);
  const tail = parts.length ? ` — ${parts.join(" / ")}` : "";
  return `${time} · ${cur} · ${impact} · ${ev.title}${tail}`;
}

const NEWS_IMPACT_ICON = { high: "🔴", medium: "🟠", low: "🟡", holiday: "🎌" };
const NEWS_DIVIDER = "━━━━━━━━━━━━";

function eventMs(ev) {
  const t = ev.event_time ?? ev.eventTime;
  const d = t instanceof Date ? t : new Date(t);
  return d.getTime();
}

// Chronological, with id as a stable tiebreak for same-minute releases.
function byEventTime(a, b) {
  return eventMs(a) - eventMs(b) || (Number(a.id) || 0) - (Number(b.id) || 0);
}

// "Tue, 23 Jun 2026" in UAE time (en-GB → "Weekday, DD Mon YYYY").
function fmtTzDate(eventTime) {
  const d = eventTime instanceof Date ? eventTime : new Date(eventTime);
  return d.toLocaleDateString("en-GB", {
    timeZone: NEWS_TIMEZONE,
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

// Today's date in UAE, "DD Month YYYY" (e.g. "26 June 2026") for the header line.
function fmtHeaderDate(d = new Date()) {
  return d.toLocaleDateString("en-GB", {
    timeZone: NEWS_TIMEZONE,
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

// Fallback "as-of" time printed in the header when the caller doesn't supply
// the group's configured trigger time: NEWS_DISPLAY_TIME, else the fallback
// news-day anchor (NEWS_DAY_START, default 08:00 → "08:00 AM").
const NEWS_DISPLAY_TIME = process.env.NEWS_DISPLAY_TIME || hhmmTo12h(NEWS_DAY_START) || "08:00 AM";

// "HH:MM" (24h schedule string, e.g. london_send_time) → "hh:mm AM/PM" for the
// header's *Time* line: "11:00" → "11:00 AM", "14:30" → "02:30 PM",
// "00:15" → "12:15 AM". Returns null for anything unparseable so callers fall
// back to NEWS_DISPLAY_TIME instead of printing garbage.
export function hhmmTo12h(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, "0")}:${String(min).padStart(2, "0")} ${ampm}`;
}

// UAE calendar-date key "YYYY-MM-DD" (en-CA locale = ISO order) for same-day
// comparisons in UAE time — never compare raw Date days across timezones.
function dubaiDateKey(d) {
  return d.toLocaleDateString("en-CA", { timeZone: NEWS_TIMEZONE });
}

// Short "Wed, 05 Aug" (UAE) label for the 📅 day-group heading.
function fmtShortDate(d) {
  return d.toLocaleDateString("en-GB", {
    timeZone: NEWS_TIMEZONE,
    weekday: "short",
    day: "2-digit",
    month: "short",
  });
}

// "Forecast: X · Prev: Y" for one event, dropping whichever value is missing.
// Per the data-display spec: if forecast is unavailable show only "Prev: Y";
// if neither exists (e.g. a "Speaks" event) return "" so the caller omits the
// line — we never print a bare "—" placeholder, and we never show Actual.
function figureLine(ev) {
  const parts = [];
  const f = ev.forecast == null ? "" : String(ev.forecast).trim();
  const p = ev.previous == null ? "" : String(ev.previous).trim();
  if (f) parts.push(`Forecast: ${f}`);
  if (p) parts.push(`Prev: ${p}`);
  return parts.join(" · ");
}

// The lines for a single event in the broadcast layout:
//   🔴 *USD Non-Farm Payrolls*
//   • 🕒 *04:30 PM*
//   • *Forecast 125K* | *Previous 139K*
// Impact icon 🔴 high / 🟠 medium / 🎌 holiday; the heading bolds "<currency> <title>".
// A 🎌 holiday renders as "🎌 *<CUR> Market Holiday*" + "• *<name>*" + a "• 📅 *<date>*"
// line (the holiday's own UAE date, same "D Month YYYY" format as the header *Date*
// line; no time/figures — holidays are all-day). The date line is omitted only if the
// stored event_time is missing/invalid. Otherwise the 🕒 line shows the UAE release
// time (time only — events on a later UAE calendar day are grouped under a 📅
// date heading by formatMessage, so the block itself never repeats the date).
// BOTH Forecast and Previous are bold. A missing figure is dropped; an event
// with no figures (e.g. a "Speaks") shows just the heading + time. Bold uses WhatsApp's
// SINGLE-asterisk syntax (*x*).
function eventBlockLines(ev) {
  const cur = (ev.currency || "").trim();
  const title = String(ev.title || "").trim();
  if (ev.impact === "holiday") {
    const lines = [
      `${NEWS_IMPACT_ICON.holiday} *${[cur, "Market Holiday"].filter(Boolean).join(" ")}*`,
      `• *${title}*`,
    ];
    // Holidays carry no release time, so surface the holiday's DATE instead —
    // same UAE "D Month YYYY" format as the header *Date* line. Guarded so a
    // missing/invalid event_time simply omits the line (never "1 January 1970").
    const when = ev.event_time ?? ev.eventTime;
    const d = when == null ? null : new Date(when);
    if (d && !Number.isNaN(d.getTime())) {
      lines.push(`• 📅 *${fmtHeaderDate(d)}*`);
    }
    return lines;
  }
  const icon = NEWS_IMPACT_ICON[ev.impact] || NEWS_IMPACT_ICON.medium;
  const heading = `${icon} *${[cur, title].filter(Boolean).join(" ")}*`;
  const lines = [heading, `• 🕒 *${fmtTzTime(ev.event_time ?? ev.eventTime)}*`];
  const f = ev.forecast == null ? "" : String(ev.forecast).trim();
  const p = ev.previous == null ? "" : String(ev.previous).trim();
  const figs = [];
  if (f) figs.push(`*Forecast ${f}*`);
  if (p) figs.push(`*Previous ${p}*`);
  if (figs.length) lines.push(`• ${figs.join(" | ")}`);
  return lines;
}

/**
 * Collapse near-duplicate events the calendar feed occasionally emits with the
 * same identity but a slightly different release time — e.g. a bond auction
 * listed at 01:40 PM and again at 01:42 PM, or a business-climate print re-timed
 * from 04:38 PM to 05:00 PM. Two rows are the SAME event when their currency,
 * title, forecast, previous, AND UAE event date all match; only the EARLIEST
 * occurrence survives. This runs after fetch and before any render/send, so the
 * fix is purely "fewer rows" — it never edits a field, changes ordering of what
 * remains, touches the DB, or alters the delivery flow (a dropped duplicate is
 * simply an event_id that no longer reaches the claim/send pipeline).
 *
 * Pure + non-mutating: returns a fresh array. Logs one INFO line (news_dedupe)
 * with the fetched / removed / final counts whenever it actually drops a row.
 */
function dedupeNewsEvents(events) {
  const valid = (events || []).filter((e) => e && String(e.title || "").trim());
  if (valid.length < 2) return valid;
  const norm = (v) => (v == null ? "" : String(v).trim().toLowerCase());
  // Earliest-first so the first row kept for each identity IS the earliest.
  const byEarliest = [...valid].sort(byEventTime);
  const seen = new Set();
  const kept = [];
  for (const ev of byEarliest) {
    const key = [
      norm(ev.currency),
      norm(ev.title),
      norm(ev.forecast),
      norm(ev.previous),
      fmtTzDate(ev.event_time ?? ev.eventTime), // UAE calendar date of the event
    ].join("|");
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(ev);
  }
  const removed = valid.length - kept.length;
  if (removed > 0) {
    logger.info(
      { fetched: valid.length, duplicatesRemoved: removed, finalCount: kept.length },
      "news_dedupe"
    );
  }
  return kept;
}

/**
 * Event selection for the message: priority order 🔴 high → 🟠 medium → 🟡 low,
 * earliest first within each band, capped at `max`. Fills the cap with ALL highs
 * first, then mediums, then lows — so a 5-cap day with ≥5 highs sends 5 high,
 * while a quiet day backfills medium then low/normal. low/🟡 reaches here only
 * when the query allowed it (the session queries include low, scoped to
 * NEWS_CURRENCIES); holiday is never selected. Returns a fresh array sorted by
 * UAE time and never mutates the input.
 * The send route applies this so the delivery ledger only records what appears.
 *
 * Near-duplicate feed rows (same identity, drifted time) are collapsed up front
 * by dedupeNewsEvents — keeping the earliest — so a duplicate never reaches the
 * list, the message, or the delivery ledger.
 */
export function selectNewsMessageEvents(events, max = NEWS_MESSAGE_MAX) {
  const valid = dedupeNewsEvents(events);
  const highs = valid.filter((e) => e.impact === "high").sort(byEventTime);
  const mediums = valid.filter((e) => e.impact === "medium").sort(byEventTime);
  const lows = valid.filter((e) => e.impact === "low").sort(byEventTime);
  const chosen = highs.slice(0, max);
  if (chosen.length < max) chosen.push(...mediums.slice(0, max - chosen.length));
  if (chosen.length < max) chosen.push(...lows.slice(0, max - chosen.length));
  return chosen.sort(byEventTime);
}

/**
 * The full message body — the customer broadcast. One block per event (🔴/🟠
 * heading + a bullet figures line), bracketed by a bold title and a sign-off.
 * Exact layout:
 *
 *   📊 *Forex News Today*
 *
 *   🔴 *AUD CPI m/m*
 *   • 🕒 *5:30 AM*
 *   • *Forecast -0.4%* | Previous 0.4%
 *
 *   🔴 *AUD CPI y/y*
 *   • 🕒 *5:30 AM*
 *   • *Forecast 4.3%* | Previous 4.2%
 *   ━━━━━━━━━━━━
 *   📅 *Tomorrow — Wed 05 Aug*
 *
 *   🟡 *USD FOMC Member Schmid Speaks*
 *   • 🕒 *04:15 AM*
 *   ...
 *   Best regards,
 *   *4XBO Team*
 *
 * Events are sorted by UAE time and GROUPED by UAE calendar day: the send day's
 * events render first (no extra heading), then each later day — the group's
 * news day crosses midnight — gets a divider + 📅 date heading ("Tomorrow — …"
 * for exactly the next day) so post-midnight events never read as today's.
 * Bold uses WhatsApp's single-asterisk syntax.
 * Actual values are never shown (Forecast/Previous only).
 */
export function formatMessage(
  events,
  heading = "📊 *Forex News Today*",
  displayTime = NEWS_DISPLAY_TIME
) {
  const valid = (events || []).filter((e) => e && String(e.title || "").trim());
  // Timed events first (chronological by UAE time), then holidays LAST — a holiday
  // is all-day (often the next calendar day, pulled in by the send-time→send-time news-day
  // window), so it reads as a trailing note under the day's actual releases rather
  // than sitting above them.
  const sorted = valid.sort((a, b) => {
    const ha = a.impact === "holiday" ? 1 : 0;
    const hb = b.impact === "holiday" ? 1 : 0;
    return ha - hb || byEventTime(a, b);
  });
  const lines = [
    heading,
    `*Date*: ${fmtHeaderDate()}`,
    "",
    `*Time*: ${displayTime} UAE TIME`,
    "",
  ];
  // Group by UAE calendar day, ascending. The send day's group carries no
  // heading; every other day gets the divider + 📅 heading. Rows with a
  // missing/invalid event_time fold into the send-day group (never a bogus
  // "1 Jan 1970" section). Within a group the global sort is preserved:
  // chronological, that day's holidays last.
  const todayKey = dubaiDateKey(new Date());
  const tomorrowKey = dubaiDateKey(new Date(Date.now() + 86_400_000));
  const groups = new Map();
  for (const ev of sorted) {
    const when = ev.event_time ?? ev.eventTime;
    const d = when == null ? null : new Date(when);
    const ok = d && !Number.isNaN(d.getTime());
    const key = ok ? dubaiDateKey(d) : todayKey;
    if (!groups.has(key)) groups.set(key, { date: ok ? d : null, events: [] });
    groups.get(key).events.push(ev);
  }
  for (const key of [...groups.keys()].sort()) {
    const g = groups.get(key);
    if (key !== todayKey && g.date) {
      const label =
        key === tomorrowKey
          ? `Tomorrow — ${fmtShortDate(g.date)}`
          : fmtShortDate(g.date);
      lines.push(NEWS_DIVIDER, `📅 *${label}*`, "");
    }
    for (const ev of g.events) {
      lines.push(...eventBlockLines(ev), "");
    }
  }
  lines.push("Best regards,", "*4XBO Team*");
  return lines.join("\n");
}

// --- scheduled session broadcast (Phase 2) ---------------------------------

// Currency allow-list for the whole broadcast — applies to EVERY impact level
// (high/medium/low). Default majors USD/EUR/GBP/CAD; override with NEWS_CURRENCIES
// (comma-separated, e.g. "USD,EUR,GBP,JPY").
const NEWS_CURRENCIES = (process.env.NEWS_CURRENCIES || "USD,EUR,GBP,CAD")
  .split(",")
  .map((s) => s.trim().toUpperCase())
  .filter(Boolean);

// Session classification is by currency, and the two sessions are INDEPENDENT,
// NOT mutually exclusive. London owns the European-market currencies; US owns the
// American-market currencies. Each is defined POSITIVELY (its own currency list) —
// never as "everything the other session isn't" — so an event is placed purely by
// its OWN currency and a session always shows ALL of that day's events for its
// market. The default majors (EUR/GBP vs USD) happen not to overlap, but that's a
// property of the classification, not an exclusion rule: nothing is dropped from
// one session because it also exists in another dataset. Each list is intersected
// with the global allow-list NEWS_CURRENCIES so that list still gates the whole
// broadcast. Override via NEWS_LONDON_CURRENCIES / NEWS_US_CURRENCIES.
const LONDON_CURRENCIES = new Set(
  (process.env.NEWS_LONDON_CURRENCIES || "EUR,GBP,CHF")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
);
const US_CURRENCIES = new Set(
  (process.env.NEWS_US_CURRENCIES || "USD,CAD")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
);

const NEWS_SESSIONS = {
  london: {
    label: "Daily Forex News",
    currencies: [...NEWS_CURRENCIES],
  },
  us: {
    label: "US Session",
    currencies: NEWS_CURRENCIES.filter((c) => US_CURRENCIES.has(c)),
  },
};

export function isNewsSession(key) {
  return key === "london" || key === "us";
}

// An event's market session by its OWN currency: European → London, American →
// US, anything else → null (belongs to neither configured session). Positive
// classification — never defined by exclusion from the other session. Exported for
// reuse/verification so callers classify the SAME way the lists do.
export function assignSession(ev) {
  const cur = String(ev?.currency || "").trim().toUpperCase();
  if (LONDON_CURRENCIES.has(cur)) return "london";
  if (US_CURRENCIES.has(cur)) return "us";
  return null;
}

// Scheduled auto-sends are attributed to a synthetic "News Bot" so the bubble
// reads "News Bot" (role is truthy + not "admin" → portalSenderLabel uses the
// name). No userId — it's not a human operator.
const NEWS_BOT_PROFILE = { userId: null, role: "bot", displayName: "News Bot" };

// Session-named headings so a broadcast announces its session instead of the
// generic "Forex News Today" — recipients can tell a London brief from a US one.
const NEWS_SESSION_HEADING = {
  london: "🇬🇧 *London Session — Forex News*",
  us: "🇺🇸 *US Session — Forex News*",
};

/**
 * The scheduled/manual session message. Same body as the generic broadcast but
 * with a session-named heading (🇬🇧 London / 🇺🇸 US) so recipients can tell which
 * session the brief is for. Shared by the preview, the manual send, and the
 * auto-send so the wording never drifts.
 */
export function formatSessionMessage(sessionKey, events, displayTime) {
  // Single daily broadcast — always the generic "Forex News Today" format.
  // displayTime (e.g. "02:30 PM") puts the group's configured trigger time on
  // the header's *Time* line; omitted → NEWS_DISPLAY_TIME fallback.
  return formatMessage(events, undefined, displayTime);
}

/**
 * The eligible, capped selection for a session right now: upcoming-today events
 * for the session's own classified currencies, 🔴→🟠→🟡, max 5, by UAE time. Shared
 * by the panel preview and the manual/auto send so they can never disagree. No
 * cross-session exclusion — a session shows ALL of its own events regardless of
 * what the other session has sent.
 */
export async function buildSessionSelection(sessionId, key, { dayStartMin } = {}) {
  if (!isNewsSession(key)) return [];
  const currencies = NEWS_SESSIONS[key].currencies;
  // A session that owns no currencies owns no events. Return early so the empty
  // array never reaches listUpcomingTodayByCurrency's empty→"all currencies"
  // fallback.
  if (!currencies.length) return [];
  const rows = await listUpcomingTodayByCurrency(sessionId, currencies, { dayStartMin });
  return selectNewsMessageEvents(rows, NEWS_SESSION_MAX);
}

/**
 * The full-day view for the Forex News section and the daily send: the session
 * events (released + upcoming) of the current news day — the 24h window that
 * starts at `dayStartMin` (the group's send time, minutes past midnight UAE;
 * omitted → NEWS_DAY_START). Distinct from buildSessionSelection (upcoming-only)
 * so the scraped/sent news stays visible all day even after each event passes.
 */
export async function buildSessionTodayList(sessionId, key, { dayStartMin } = {}) {
  if (!isNewsSession(key)) return [];
  const currencies = NEWS_SESSIONS[key].currencies;
  if (!currencies.length) {
    logger.info(
      { session: key, totalFetched: 0, sessionEventCount: 0 },
      "news_session_assignment"
    );
    return []; // owns no currencies → owns no events (avoid the empty→all fallback)
  }
  // Show ALL of today's events classified to this session's market, by currency.
  // No cross-session exclusion: an event is never dropped because the other
  // session already sent/showed it. Dedup runs inside selectNewsMessageEvents and
  // logs the duplicates removed under "news_dedupe".
  const rows = await listTodayByCurrency(sessionId, currencies, { dayStartMin });
  const selected = dedupeNewsEvents(rows);
  // Session audit. `totalFetched` is today's events classified to THIS session;
  // `sessionEventCount` is what remains after dedup + priority/cap selection. The
  // London and US lines together give both per-session counts; sum the two
  // `totalFetched` for the day's grand total. Duplicates removed are logged
  // separately (news_dedupe) by the shared selector.
  logger.info(
    {
      session: key,
      currencies,
      totalFetched: rows.length,
      sessionEventCount: selected.length,
    },
    "news_session_assignment"
  );
  return selected;
}

/**
 * Manual ("Send Daily News" button) dispatch. Same pipeline as the scheduler,
 * per group: each group gets ITS OWN news day (its send time → the same time
 * next day) and its own time on the *Time* line, so groups are bucketed by send
 * time and each bucket is selected and sent separately. A group whose time is
 * missing/malformed uses the NEWS_DAY_START fallback. Then stamps the
 * cross-session flag. Returns { results, selected, reason } where `selected` is
 * the union of every bucket's events.
 */
export async function sendSessionManually({ sessionId, key, groupJids, senderProfile }) {
  if (!isNewsSession(key)) return { results: [], selected: [], reason: "bad_session" };
  // Manual send dispatches the group's CURRENT news day (what the operator sees
  // in the section for that time) — including events whose time has passed — so
  // a late-added group can be caught up. Per-event/group dedup means groups that
  // already received an item are skipped, so a manual send only fills the gaps.
  const groups = await listGroups(sessionId, { enabledOnly: true }).catch(() => []);
  const sendTimeByJid = new Map(groups.map((g) => [g.group_jid, g[`${key}_send_time`]]));
  const fallbackMin = hhmmToDayMin(NEWS_DAY_START);
  const buckets = new Map(); // dayStartMin → group JIDs (caller order kept)
  for (const jid of groupJids) {
    const min = hhmmToDayMin(sendTimeByJid.get(jid)) ?? fallbackMin;
    if (!buckets.has(min)) buckets.set(min, []);
    buckets.get(min).push(jid);
  }

  const results = [];
  const union = new Map();
  let first = true;
  for (const [dayStartMin, jids] of buckets) {
    const selected = await buildSessionTodayList(sessionId, key, { dayStartMin });
    if (!selected.length) continue;
    if (!first) await new Promise((r) => setTimeout(r, SEND_SPACING_MS));
    first = false;
    const displayTime = hhmmTo12h(dayMinToHhmm(dayStartMin)) ?? undefined;
    const bucketResults = await sendNewsToGroups({
      sessionId,
      events: selected,
      groupJids: jids,
      operatorId: senderProfile?.userId ?? null,
      senderProfile,
      formatFn: (evs) => formatSessionMessage(key, evs, displayTime),
    });
    results.push(...bucketResults);
    for (const e of selected) union.set(Number(e.id), e);
    if (bucketResults.some((r) => r.status === "sent" || r.status === "queued")) {
      await markSessionSentFlag(
        sessionId,
        selected.map((e) => Number(e.id)),
        key
      ).catch(() => {});
    }
  }
  if (!union.size) return { results: [], selected: [], reason: "no_eligible_news" };
  return { results, selected: [...union.values()] };
}

// Minutes past midnight → "HH:MM" (inverse of hhmmToDayMin).
export function dayMinToHhmm(min) {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

// --- send orchestration (the C3 hard line) ---------------------------------

// Per-group serialization for the claim→send→mark critical section. The auto
// scheduler tick and the manual "Send" button are two INDEPENDENT send paths;
// only the auto path holds the per-day claimSessionSend lock, so nothing stops
// the two from running sendNewsToGroups against the SAME group at the same time.
// When they did (operator adds/enables groups mid-window and clicks Send while
// the ~30s tick also fires), their per-event claimDeliveries INSERTs interleaved
// and `ON CONFLICT DO NOTHING` PARTITIONED the day's events across the two
// callers — so a freshly-added group with no prior delivery rows received TWO
// messages that split the day's news between them. (Groups already sent to
// earlier were immune: both callers saw their rows via getDeliveredEventIds and
// skipped.) Serializing per JID makes the second caller run AFTER the first
// commits its 'queued'/'sent' rows, so it reads them and cleanly skips. In-
// process is sufficient — the backend runs single-instance under PM2 (fork),
// and claimSessionSend still guards the auto path across processes. The chain
// self-cleans when idle so the map never outgrows the groups sending right now.
const _groupSendChains = new Map();

function runExclusivePerGroup(groupJid, fn) {
  const prev = _groupSendChains.get(groupJid) || Promise.resolve();
  // Run after the previous holder settles (success OR failure). fn self-handles
  // its errors (returns a result object), but chain on both settle paths anyway.
  const run = prev.then(fn, fn);
  const cleanup = () => {
    if (_groupSendChains.get(groupJid) === tail) _groupSendChains.delete(groupJid);
  };
  const tail = run.then(cleanup, cleanup);
  _groupSendChains.set(groupJid, tail);
  return run;
}

/**
 * Dispatch the selected events to the selected groups. Per-group:
 *   1. drop events already delivered to that group (true "send once" semantics)
 *   2. claim the fresh slots with a 'queued' row (concurrency guard)
 *   3. format one message from the fresh events
 *   4. sessionManager.sendText(...) — inherits outbox + rate cap + dedup
 *   5. mark the rows sent/queued/failed
 * Spaces sends so a burst never briefly starves live agent replies (shared
 * token bucket). Never throws for a single group's failure — reports per-group.
 */
export async function sendNewsToGroups({ sessionId, events, groupJids, operatorId, senderProfile = null, formatFn = formatMessage }) {
  const results = [];
  const eventIds = events.map((e) => Number(e.id));
  let first = true;

  for (const groupJid of groupJids) {
    if (!first) await new Promise((r) => setTimeout(r, SEND_SPACING_MS));
    first = false;

    // The whole claim→send→mark critical section is serialized per group JID so
    // a concurrent send path (manual Send vs. the auto tick) can't interleave its
    // claimDeliveries with this one and split the day's events across two
    // messages (see runExclusivePerGroup above).
    const result = await runExclusivePerGroup(groupJid, async () => {
      // Hoisted so the catch only ever touches rows THIS group claimed — never
      // an event that was already 'sent' to this group on an earlier dispatch.
      let claimedIds = [];
      try {
        const already = await getDeliveredEventIds(groupJid, eventIds);
        const freshEvents = events.filter((e) => !already.has(Number(e.id)));
        if (!freshEvents.length) {
          logger.info({ sessionId, groupJid }, "news_send_skip_dup");
          return { groupJid, status: "skipped-duplicate", count: 0 };
        }

        // Claim slots first; ON CONFLICT DO NOTHING means a racing double-click
        // only sends what it actually claimed.
        claimedIds = await claimDeliveries(
          sessionId,
          freshEvents.map((e) => Number(e.id)),
          groupJid,
          operatorId
        );
        if (!claimedIds.length) {
          logger.info({ sessionId, groupJid }, "news_send_skip_dup");
          return { groupJid, status: "skipped-duplicate", count: 0 };
        }
        const claimedSet = new Set(claimedIds);
        const toSend = freshEvents.filter((e) => claimedSet.has(Number(e.id)));
        // formatFn also receives the groupJid so callers can render per-group
        // headers (e.g. that group's configured trigger time on the *Time* line).
        const message = formatFn(toSend, groupJid);

        logger.info(
          { sessionId, groupJid, events: claimedIds.length },
          "news_send_attempt"
        );
        // C3: ONLY the public send method. No second send path, no direct Baileys.
        // senderProfile attributes the bubble to the operator (Admin / Employee).
        const sendResult = await sessionManager.sendText(sessionId, groupJid, message, senderProfile);
        const waMessageId = sendResult?.id || null;
        const status = sendResult?.queued ? "queued" : "sent";
        await markDeliveries(claimedIds, groupJid, status, waMessageId);

        logger.info(
          { sessionId, groupJid, events: claimedIds.length, status, waMessageId },
          "news_send_ok"
        );
        return {
          groupJid,
          status: status === "queued" ? "queued" : "sent",
          count: claimedIds.length,
        };
      } catch (e) {
        // Mark whatever we claimed for this group as failed (best effort) and
        // report per-group — never 500 the whole request for one group.
        logger.error({ sessionId, groupJid, err: e?.message }, "news_send_failed");
        try {
          await markDeliveries(claimedIds, groupJid, "failed", null);
        } catch {
          /* ledger update is best-effort */
        }
        return { groupJid, status: "failed", error: e?.message, count: 0 };
      }
    });
    results.push(result);
  }
  return results;
}

// --- session scheduler (Phase 2 auto-broadcast) ----------------------------

// Whether Intl/ICU actually applies NEWS_TIMEZONE on this host. `null` until the
// boot self-check runs; `false` → fall back to the fixed-offset clock so the
// scheduler keeps firing at the right UAE wall-clock even on a degraded Node.
let _icuTzOk = null;

// UAE "HH:MM" via ICU (handles any zone, including DST).
function uaeHhmmIcu(d) {
  const s = d.toLocaleTimeString("en-GB", {
    timeZone: NEWS_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return s.replace(/^24:/, "00:");
}

// UAE "HH:MM" via the fixed UTC offset (ICU-free; exact for a no-DST zone).
function uaeHhmmOffset(d) {
  return new Date(d.getTime() + NEWS_UTC_OFFSET_MIN * 60_000)
    .toISOString()
    .slice(11, 16);
}

// Current wall-clock "HH:MM" in the advisory timezone (UAE), 24-hour. Prefers
// ICU once the boot check trusts it; otherwise the fixed-offset clock. Both
// paths are guarded so a thrown Intl error can never crash a scheduler tick.
function uaeHhmm(d = new Date()) {
  if (_icuTzOk === false) return uaeHhmmOffset(d);
  try {
    return uaeHhmmIcu(d);
  } catch {
    return uaeHhmmOffset(d);
  }
}

// UAE calendar date "YYYY-MM-DD" — same ICU/offset strategy as uaeHhmm. Used to
// roll the once-per-day "window open" heartbeat over at UAE midnight.
function uaeDate(d = new Date()) {
  if (_icuTzOk !== false) {
    try {
      return d.toLocaleDateString("en-CA", { timeZone: NEWS_TIMEZONE });
    } catch {
      /* fall through to the offset clock */
    }
  }
  return new Date(d.getTime() + NEWS_UTC_OFFSET_MIN * 60_000)
    .toISOString()
    .slice(0, 10);
}

/**
 * Boot self-check for the scheduler clock — call once after initNewsSchema.
 * Confirms Intl/ICU genuinely applies NEWS_TIMEZONE (the zoned time must differ
 * from UTC for the +4 Dubai default); if it doesn't, logs LOUDLY and switches
 * uaeHhmm/uaeDate to the fixed-offset fallback so auto-broadcasts still fire on
 * time instead of silently never matching the window. Returns true when ICU is
 * trusted. Never throws.
 */
export function checkNewsTimezone() {
  // 07:00Z is 11:00 in Asia/Dubai (UTC+4, no DST) — a stable probe instant.
  const probe = new Date("2026-06-15T07:00:00Z");
  let zoned = null;
  let utc = null;
  try {
    zoned = uaeHhmmIcu(probe);
    utc = probe.toLocaleTimeString("en-GB", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    zoned = null;
  }
  // ICU is trusted only if it produced a zoned time that actually DIFFERS from
  // UTC — i.e. the timeZone option was honored, not silently ignored.
  _icuTzOk = zoned != null && utc != null && zoned !== utc;
  if (_icuTzOk) {
    logger.info(
      { tz: NEWS_TIMEZONE, sample: uaeHhmm(probe), clock: "icu" },
      "news_timezone_ok"
    );
  } else {
    logger.error(
      {
        tz: NEWS_TIMEZONE,
        icuSample: zoned,
        fallbackSample: uaeHhmmOffset(probe),
        offsetMin: NEWS_UTC_OFFSET_MIN,
        clock: "offset_fallback",
      },
      "news_timezone_unresolved"
    );
  }
  return _icuTzOk;
}

// "HH:MM" shifted back by `deltaMin` minutes, wrapping at midnight. Used to
// derive the scrape-minute from the send-minute.
function shiftHhmm(hhmm, deltaMin) {
  const [h, m] = String(hhmm).split(":").map((x) => parseInt(x, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  const total = (((h * 60 + m - (deltaMin || 0)) % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

// "HH:MM" → minutes-since-midnight (UAE). Returns NaN on a malformed value so a
// bad row never matches the send window.
function hhmmToMin(hhmm) {
  const [h, m] = String(hhmm).split(":").map((x) => parseInt(x, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) return NaN;
  return h * 60 + m;
}

// Catch-up window (minutes): an enabled (group, session) auto-sends on ANY tick
// from its configured send-minute up to this many minutes later — not just the
// exact minute. The atomic per-day claim (claimSessionSend) guarantees send-once
// no matter how wide this is, so the window is purely "how long are we still
// willing to catch up after a missed minute." Widened to 90 min by default so a
// PM2 restart / deploy / memory-restart / DB blip that straddles the send-minute
// no longer drops the whole day's broadcast — a later tick inside the window
// still fires it. Bounded (max 360) so a multi-hour outage never sends stale,
// hours-late news; past the window the operator uses the manual Send button.
const NEWS_SEND_WINDOW_MIN = (() => {
  const n = Number(process.env.NEWS_SEND_WINDOW_MIN);
  return Number.isFinite(n) && n >= 1 ? Math.min(360, Math.trunc(n)) : 90;
})();

let _sessionTickRunning = false;

// Once-per-UAE-day "window open" heartbeat dedup. Keyed by `${groupId}|${session}`
// and cleared when the UAE date rolls over. Its presence at each group's send time (UAE)
// confirms the scheduler clock is correct; its ABSENCE is the smoking gun that the
// timezone/window gate is misfiring.
let _announceDay = null;
const _announced = new Set();

/**
 * The 30s scheduler tick. For the company session it:
 *   1. Coalesces a single scrape when any enabled session's scrape-minute is now
 *      (10 min before send by default) so figures are fresh — runNewsScrape
 *      self-guards overlap + the upstream 429 rate limit.
 *   2. For each (group, session) within its send window (the configured minute up
 *      to NEWS_SEND_WINDOW_MIN later) that hasn't sent today: selects today's
 *      session events (all currencies, 🔴→🟠, max 5), formats the session
 *      message, and sends to that one group via the existing send pipeline (rate
 *      cap, outbox, per-event dedup), attributed to "News Bot".
 *
 * Send-once is guaranteed by the atomic per-day claim (claimSessionSend), so the
 * catch-up window only ever results in ONE send per (group, session) per day —
 * but a transient failure within the window releases the claim and retries on a
 * later tick. Never throws — the Phase-4 interval must keep ticking.
 */
export async function runSessionBroadcasts(trigger = "tick") {
  if (_sessionTickRunning) return { ok: false, reason: "overlap" };
  _sessionTickRunning = true;
  try {
    // Ensure the scheduler clock has been validated at least once. server.js
    // calls checkNewsTimezone() at boot; this lazy guard covers any path where
    // the first tick beats that call.
    if (_icuTzOk === null) checkNewsTimezone();

    const session = await getCompanySession();
    if (!session?.id) {
      logger.debug({ trigger, reason: "no_session" }, "news_session_tick");
      return { ok: false, reason: "no_session" };
    }
    const sessionId = session.id;
    const groups = await listScheduledGroups(sessionId);
    if (!groups.length) {
      logger.debug({ trigger, sessionId, groups: 0 }, "news_session_tick");
      return { ok: true, sent: 0 };
    }

    const nowHhmm = uaeHhmm();
    const nowMin = hhmmToMin(nowHhmm);

    // Roll the once-per-day heartbeat dedup over at UAE midnight.
    const today = uaeDate();
    if (_announceDay !== today) {
      _announceDay = today;
      _announced.clear();
    }

    // 1) Coalesced scrape — at most one fetch regardless of how many groups
    //    share the scrape minute.
    let needScrape = false;
    for (const g of groups) {
      for (const key of ["london"]) {
        if (!g[`${key}_enabled`]) continue;
        if (shiftHhmm(g[`${key}_send_time`], g[`${key}_scrape_before_min`]) === nowHhmm) {
          needScrape = true;
        }
      }
    }
    if (needScrape) {
      logger.info({ trigger, at: nowHhmm }, "news_session_scrape");
      await runNewsScrape("session").catch(() => {});
    }

    // 2) Sends.
    let sent = 0;
    let inWindow = 0;
    const candidates = [];
    for (const g of groups) {
      for (const key of ["london"]) {
        if (!g[`${key}_enabled`]) continue;
        // Fire on any tick within [send_time, send_time + window). The per-day
        // claim below makes this send-once; the window is what survives a blip at
        // the exact minute. (% 1440 keeps a near-midnight send time from wrapping
        // wrong; a tick BEFORE the send time yields diff ≈ 1440-ish → skipped.)
        const sendMin = hhmmToMin(g[`${key}_send_time`]);
        const diffMin = Number.isFinite(sendMin)
          ? (nowMin - sendMin + 1440) % 1440
          : NaN;
        const within = Number.isFinite(diffMin) && diffMin < NEWS_SEND_WINDOW_MIN;
        candidates.push({
          group: g.group_jid,
          session: key,
          sendTime: g[`${key}_send_time`],
          diffMin: Number.isFinite(diffMin) ? diffMin : null,
          within,
        });
        if (!within) continue;
        inWindow++;

        // Heartbeat: first in-window tick of the day per (group, session). Its
        // presence at the configured UAE minute confirms the clock is right; its
        // absence is the signal that the timezone/window gate is misfiring.
        const hbKey = `${g.id}|${key}`;
        if (!_announced.has(hbKey)) {
          _announced.add(hbKey);
          logger.info(
            {
              sessionId,
              group: g.group_jid,
              session: key,
              sendTime: g[`${key}_send_time`],
              uaeNow: nowHhmm,
              diffMin,
              clock: _icuTzOk ? "icu" : "offset",
            },
            "news_session_window_open"
          );
        }

        // Auto-send dispatches the SAME set the console box shows and the manual
        // send uses — ALL of today's high/medium events for the session (released
        // + upcoming), so nothing released earlier in the day is dropped. US still
        // excludes anything London already sent today (london_sent dedup), so a
        // news item never appears in both sessions. Per-event/group delivery dedup
        // + the atomic per-day session claim keep this from ever double-sending.
        // The group's own news day: its send time → the same time tomorrow.
        const selected = await buildSessionTodayList(sessionId, key, { dayStartMin: sendMin });
        if (!selected.length) {
          logger.info(
            { sessionId, groupJid: g.group_jid, session: key, uaeNow: nowHhmm },
            "news_session_skip_empty"
          );
          continue; // no news → no message, no claim (a later tick may catch new data)
        }

        const claimed = await claimSessionSend(sessionId, g.id, key, sendMin);
        if (!claimed) {
          // Already sent (or claimed) today — the normal steady state across the
          // rest of the window. Debug-level so "why didn't it send again?" has an
          // answer without flooding info on every tick.
          logger.debug(
            { sessionId, groupJid: g.group_jid, session: key },
            "news_session_skip_claimed"
          );
          continue;
        }

        try {
          const results = await sendNewsToGroups({
            sessionId,
            events: selected,
            groupJids: [g.group_jid],
            operatorId: null,
            senderProfile: NEWS_BOT_PROFILE,
            // *Time* line = this group's configured trigger time (08:00 →
            // "08:00 AM"); unparseable → NEWS_DISPLAY_TIME fallback.
            formatFn: (evs) =>
              formatMessage(evs, undefined, hhmmTo12h(g[`${key}_send_time`]) ?? undefined),
          });
          const r0 = results[0];
          if (r0 && r0.status === "failed") {
            await releaseSessionSend(sessionId, g.id, key); // allow a same-minute retry
            logger.error(
              { sessionId, groupJid: g.group_jid, session: key },
              "news_session_failed"
            );
          } else {
            if (r0 && (r0.status === "sent" || r0.status === "queued")) {
              sent++;
              // Stamp the cross-session flag so the other session skips these.
              await markSessionSentFlag(
                sessionId,
                selected.map((e) => Number(e.id)),
                key
              ).catch(() => {});
            }
            logger.info(
              {
                sessionId,
                groupJid: g.group_jid,
                session: key,
                status: r0?.status,
                count: r0?.count ?? 0,
                uaeNow: nowHhmm,
                lateMin: diffMin,
              },
              "news_session_sent"
            );
          }
        } catch (e) {
          await releaseSessionSend(sessionId, g.id, key).catch(() => {});
          logger.error(
            { sessionId, groupJid: g.group_jid, session: key, err: e?.message },
            "news_session_failed"
          );
        }
      }
    }

    // Per-tick visibility: current UAE clock + every enabled (group, session)'s
    // window status. Debug-level so prod can flip LOG_LEVEL=debug to see exactly
    // why nothing fired (wrong clock? nothing in window? all already claimed?).
    logger.debug(
      {
        trigger,
        uaeNow: nowHhmm,
        clock: _icuTzOk ? "icu" : "offset",
        pairs: candidates.length,
        inWindow,
        sent,
        candidates,
      },
      "news_session_tick"
    );

    return { ok: true, sent };
  } catch (e) {
    logger.error({ trigger, err: e?.message }, "news_session_failed");
    return { ok: false, reason: "error" };
  } finally {
    _sessionTickRunning = false;
  }
}
