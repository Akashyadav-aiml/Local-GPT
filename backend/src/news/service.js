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
  upsertEvent,
  getDeliveredEventIds,
  claimDeliveries,
  markDeliveries,
  listScheduledGroups,
  claimSessionSend,
  releaseSessionSend,
  listUpcomingTodayByCurrency,
  listTodayByCurrency,
  markSessionSentFlag,
} from "./db.js";

const FETCH_TIMEOUT_MS = Number(process.env.NEWS_FETCH_TIMEOUT_MS || 12_000);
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
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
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
    for (const src of sources) {
      logger.info({ trigger, source: src.name }, "news_fetch_start");
      let items;
      try {
        items = await fetchJson(src.url);
      } catch (e) {
        // D4: a down source must never crash the interval. Last good rows stay.
        failedSources++;
        logger.warn(
          { trigger, source: src.name, err: e?.message },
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
      const fetchedAt = Date.now();
      for (const raw of items) {
        const ev = normalizeItem(raw, src.id, sessionId, fetchedAt);
        if (!ev) continue;
        total++;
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
// Max events per message. Default 20 (the hard ceiling) so a busy day's full
// high/medium set fits in one broadcast. Lower NEWS_MESSAGE_MAX for shorter
// messages. Selection priority (high→medium) decides what's kept if a day ever
// exceeds the cap.
const NEWS_MESSAGE_MAX = (() => {
  const n = Number(process.env.NEWS_MESSAGE_MAX);
  return Number.isFinite(n) ? Math.min(20, Math.max(1, Math.trunc(n))) : 20;
})();

function fmtTime(eventTime) {
  // Server-local HH:mm — matches what the operator sees on the console.
  const d = eventTime instanceof Date ? eventTime : new Date(eventTime);
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

// 12-hour clock in the advisory timezone (UAE), e.g. "5:45 PM" / "12:00 PM" —
// the 🕒 line in each event block. `hour: "numeric"` drops the leading zero so a
// single-digit hour reads "1:30 PM", not "01:30 PM".
function fmtTzTime(eventTime) {
  const d = eventTime instanceof Date ? eventTime : new Date(eventTime);
  return d.toLocaleTimeString("en-US", {
    timeZone: NEWS_TIMEZONE,
    hour: "numeric",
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

const NEWS_IMPACT_ICON = { high: "🔴", medium: "🟠", low: "🟡" };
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

// The 2–3 lines for a single event, in the broadcast layout:
//   🔴 *AUD CPI m/m*
//   • 🕒 *1:30 PM*
//   • *Forecast 54.6* | Previous 55.1
// Impact icon 🔴 high / 🟠 medium / 🟡 low; the heading bolds "<currency> <title>".
// The 🕒 line shows the release time in UAE (Asia/Dubai) 12-hour clock and always
// appears. Forecast is bold, Previous is plain; whichever figure is missing is
// dropped, and an event with no figures (e.g. a "Speaks") shows just the heading +
// time. Bold uses WhatsApp's SINGLE-asterisk syntax (*x*), not Markdown's **x**.
// Shared by the manual send and the scheduled session messages so they never drift.
function eventBlockLines(ev) {
  const icon = NEWS_IMPACT_ICON[ev.impact] || NEWS_IMPACT_ICON.medium;
  const cur = (ev.currency || "").trim();
  const title = String(ev.title || "").trim();
  const heading = `${icon} *${[cur, title].filter(Boolean).join(" ")}*`;
  const lines = [heading, `• 🕒 *${fmtTzTime(ev.event_time ?? ev.eventTime)}*`];
  const f = ev.forecast == null ? "" : String(ev.forecast).trim();
  const p = ev.previous == null ? "" : String(ev.previous).trim();
  const figs = [];
  if (f) figs.push(`*Forecast ${f}*`);
  if (p) figs.push(`Previous ${p}`);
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
 * earliest first within each band, capped at `max`. low/yellow events reach here
 * only when the query already allowed them (low requires a Forecast/Previous
 * figure, and the whole query is scoped to NEWS_CURRENCIES); holiday is never
 * selected. Returns a fresh array sorted by UAE time and never mutates the input.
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
 *   ...
 *   Best regards,
 *   *4XBO Team*
 *
 * Events are sorted by UAE time. Bold uses WhatsApp's single-asterisk syntax.
 * Actual values are never shown (Forecast/Previous only).
 */
export function formatMessage(events, heading = "📊 *Forex News Today*") {
  const sorted = (events || [])
    .filter((e) => e && String(e.title || "").trim())
    .sort(byEventTime);

  const lines = [heading, ""];
  for (const ev of sorted) {
    lines.push(...eventBlockLines(ev), "");
  }

  lines.push("Best regards,", "*4XBO Team*");
  return lines.join("\n");
}

// --- scheduled session broadcast (Phase 2) ---------------------------------

// Currency allow-list for the whole broadcast — applies to EVERY impact level
// (high/medium/low). Default majors USD/EUR/GBP; override with NEWS_CURRENCIES
// (comma-separated, e.g. "USD,EUR,GBP,JPY").
const NEWS_CURRENCIES = (process.env.NEWS_CURRENCIES || "USD,EUR,GBP")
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
    label: "London Session",
    currencies: NEWS_CURRENCIES.filter((c) => LONDON_CURRENCIES.has(c)),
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
export function formatSessionMessage(sessionKey, events) {
  return formatMessage(events, NEWS_SESSION_HEADING[sessionKey] || "📊 *Forex News Today*");
}

/**
 * The eligible, capped selection for a session right now: upcoming-today events
 * for the session's own classified currencies, 🔴→🟠, max 5, by UAE time. Shared
 * by the panel preview and the manual/auto send so they can never disagree. No
 * cross-session exclusion — a session shows ALL of its own events regardless of
 * what the other session has sent.
 */
export async function buildSessionSelection(sessionId, key) {
  if (!isNewsSession(key)) return [];
  const currencies = NEWS_SESSIONS[key].currencies;
  // A session that owns no currencies owns no events. Return early so the empty
  // array never reaches listUpcomingTodayByCurrency's empty→"all currencies"
  // fallback.
  if (!currencies.length) return [];
  const rows = await listUpcomingTodayByCurrency(sessionId, currencies);
  return selectNewsMessageEvents(rows);
}

/**
 * The full-day view for the Forex News section: today's session events (released
 * + upcoming), 🔴→🟠, max 5. Distinct from buildSessionSelection (upcoming-only,
 * used for sending) so the scraped/sent news stays visible all day even after
 * each event's time passes.
 */
export async function buildSessionTodayList(sessionId, key) {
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
  const rows = await listTodayByCurrency(sessionId, currencies);
  const selected = selectNewsMessageEvents(rows);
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
 * Manual ("Send London/US News" button) dispatch. Same pipeline as the
 * scheduler — selects, formats with the session header, sends to the supplied
 * groups (attributed to the operator), then stamps the cross-session flag so
 * the other session excludes these items. Returns { results, selected, reason }.
 */
export async function sendSessionManually({ sessionId, key, groupJids, senderProfile }) {
  if (!isNewsSession(key)) return { results: [], selected: [], reason: "bad_session" };
  // Manual send dispatches TODAY's session news (what the operator sees in the
  // section) — including events whose time has passed — so a late-added group
  // can be caught up. The scheduler still auto-sends upcoming-only at the
  // session time. Per-event/group dedup means groups that already received an
  // item are skipped, so a manual send only fills the gaps.
  const selected = await buildSessionTodayList(sessionId, key);
  if (!selected.length) return { results: [], selected: [], reason: "no_eligible_news" };

  const results = await sendNewsToGroups({
    sessionId,
    events: selected,
    groupJids,
    operatorId: senderProfile?.userId ?? null,
    senderProfile,
    formatFn: (evs) => formatSessionMessage(key, evs),
  });

  const anyOk = results.some((r) => r.status === "sent" || r.status === "queued");
  if (anyOk) {
    await markSessionSentFlag(
      sessionId,
      selected.map((e) => Number(e.id)),
      key
    ).catch(() => {});
  }
  return { results, selected };
}

// --- send orchestration (the C3 hard line) ---------------------------------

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

    // Hoisted so the catch only ever touches rows THIS group claimed — never
    // an event that was already 'sent' to this group on an earlier dispatch.
    let claimedIds = [];
    try {
      const already = await getDeliveredEventIds(groupJid, eventIds);
      const freshEvents = events.filter((e) => !already.has(Number(e.id)));
      if (!freshEvents.length) {
        logger.info({ sessionId, groupJid }, "news_send_skip_dup");
        results.push({ groupJid, status: "skipped-duplicate", count: 0 });
        continue;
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
        results.push({ groupJid, status: "skipped-duplicate", count: 0 });
        continue;
      }
      const claimedSet = new Set(claimedIds);
      const toSend = freshEvents.filter((e) => claimedSet.has(Number(e.id)));
      const message = formatFn(toSend);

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
      results.push({
        groupJid,
        status: status === "queued" ? "queued" : "sent",
        count: claimedIds.length,
      });
    } catch (e) {
      // Mark whatever we claimed for this group as failed (best effort) and
      // report per-group — never 500 the whole request for one group.
      logger.error({ sessionId, groupJid, err: e?.message }, "news_send_failed");
      try {
        await markDeliveries(claimedIds, groupJid, "failed", null);
      } catch {
        /* ledger update is best-effort */
      }
      results.push({ groupJid, status: "failed", error: e?.message, count: 0 });
    }
  }
  return results;
}

// --- session scheduler (Phase 2 auto-broadcast) ----------------------------

// Current wall-clock "HH:MM" in the advisory timezone (UAE), 24-hour. Some Node
// builds render midnight as "24:00" — normalize to "00:00".
function uaeHhmm(d = new Date()) {
  const s = d.toLocaleTimeString("en-GB", {
    timeZone: NEWS_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return s.replace(/^24:/, "00:");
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

// Catch-up window (minutes): an enabled (group, session) auto-sends on any tick
// from its configured send-minute up to this many minutes later, instead of only
// the exact minute. This makes the scheduler resilient to a transient DB/DNS blip
// or a brief restart at the send-minute — a failed tick releases its claim and a
// later tick within the window retries. The atomic per-day claim still guarantees
// send-once. Kept small so a long outage never fires a stale, hours-late send.
const NEWS_SEND_WINDOW_MIN = (() => {
  const n = Number(process.env.NEWS_SEND_WINDOW_MIN);
  return Number.isFinite(n) && n >= 1 ? Math.min(120, Math.trunc(n)) : 10;
})();

let _sessionTickRunning = false;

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
    const session = await getCompanySession();
    if (!session?.id) return { ok: false, reason: "no_session" };
    const sessionId = session.id;
    const groups = await listScheduledGroups(sessionId);
    if (!groups.length) return { ok: true, sent: 0 };

    const nowHhmm = uaeHhmm();

    // 1) Coalesced scrape — at most one fetch regardless of how many groups
    //    share the scrape minute.
    let needScrape = false;
    for (const g of groups) {
      for (const key of ["london", "us"]) {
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
    for (const g of groups) {
      for (const key of ["london", "us"]) {
        if (!g[`${key}_enabled`]) continue;
        // Fire on any tick within [send_time, send_time + window). The per-day
        // claim below makes this send-once; the window is what survives a blip at
        // the exact minute. (% 1440 keeps a near-midnight send time from wrapping
        // wrong; a tick BEFORE the send time yields diff ≈ 1440-ish → skipped.)
        const sendMin = hhmmToMin(g[`${key}_send_time`]);
        const diffMin = (hhmmToMin(nowHhmm) - sendMin + 1440) % 1440;
        if (!(Number.isFinite(sendMin) && diffMin < NEWS_SEND_WINDOW_MIN)) continue;
        // Cheap skip if already sent today (the atomic claim is the real guard).
        // (g[`${key}_last_sent_on`] is a Date or null; compare loosely below.)

        // Auto-send dispatches the SAME set the console box shows and the manual
        // send uses — ALL of today's high/medium events for the session (released
        // + upcoming), so nothing released earlier in the day is dropped. US still
        // excludes anything London already sent today (london_sent dedup), so a
        // news item never appears in both sessions. Per-event/group delivery dedup
        // + the atomic per-day session claim keep this from ever double-sending.
        const selected = await buildSessionTodayList(sessionId, key);
        if (!selected.length) {
          logger.info(
            { sessionId, groupJid: g.group_jid, session: key },
            "news_session_skip_empty"
          );
          continue; // no news → no message, no claim (a later tick may catch new data)
        }

        const claimed = await claimSessionSend(sessionId, g.id, key);
        if (!claimed) continue; // already sent today

        try {
          const results = await sendNewsToGroups({
            sessionId,
            events: selected,
            groupJids: [g.group_jid],
            operatorId: null,
            senderProfile: NEWS_BOT_PROFILE,
            formatFn: (evs) => formatSessionMessage(key, evs),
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
              { sessionId, groupJid: g.group_jid, session: key, status: r0?.status, count: r0?.count ?? 0 },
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
    return { ok: true, sent };
  } catch (e) {
    logger.error({ trigger, err: e?.message }, "news_session_failed");
    return { ok: false, reason: "error" };
  } finally {
    _sessionTickRunning = false;
  }
}
