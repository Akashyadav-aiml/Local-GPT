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
// The compact message includes at most this many events (spec: 5). Env-tunable.
const NEWS_MESSAGE_MAX = (() => {
  const n = Number(process.env.NEWS_MESSAGE_MAX);
  return Number.isFinite(n) ? Math.min(20, Math.max(1, Math.trunc(n))) : 5;
})();

function fmtTime(eventTime) {
  // Server-local HH:mm — matches what the operator sees on the console.
  const d = eventTime instanceof Date ? eventTime : new Date(eventTime);
  return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

// 12-hour clock in the advisory timezone, e.g. "05:45 PM" — used in the message.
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

const NEWS_IMPACT_ICON = { high: "🔴", medium: "🟠" };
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

// The 1–2 lines for a single event: "🟠 05:45 PM USD Flash Manufacturing PMI"
// then the figures line (omitted when there are no figures). Shared by the
// manual send and the scheduled session messages so they never drift.
function eventBlockLines(ev) {
  const icon = NEWS_IMPACT_ICON[ev.impact] || NEWS_IMPACT_ICON.medium;
  const head = [
    icon,
    fmtTzTime(ev.event_time ?? ev.eventTime),
    (ev.currency || "").trim(),
    String(ev.title || "").trim(),
  ]
    .filter(Boolean)
    .join(" ");
  const fig = figureLine(ev);
  return fig ? [head, fig] : [head];
}

/**
 * Event selection for the message (spec): take all 🔴 high-impact events
 * (earliest first), then fill with 🟠 medium events until `max` (default 5).
 * low / holiday are excluded. Returns a fresh array sorted by UAE time and
 * never mutates the input. The send route applies this so the delivery ledger
 * only ever records the events that actually appear in the message body.
 */
export function selectNewsMessageEvents(events, max = NEWS_MESSAGE_MAX) {
  const valid = (events || []).filter((e) => e && String(e.title || "").trim());
  const highs = valid.filter((e) => e.impact === "high").sort(byEventTime);
  const mediums = valid.filter((e) => e.impact === "medium").sort(byEventTime);
  const chosen = highs.slice(0, max);
  if (chosen.length < max) chosen.push(...mediums.slice(0, max - chosen.length));
  return chosen.sort(byEventTime);
}

/**
 * The full message body — a compact, Telegram-style summary that REPLACES the
 * old multi-language client advisory entirely (no greeting, no disclaimer, no
 * Hindi, no signature block other than "4XBO", no time-grouped sections). Exact
 * layout:
 *
 *   📊 Forex News — Tue, 23 Jun 2026
 *
 *   🟠 12:45 PM EUR French Flash Services PMI
 *   Forecast: 45.9 · Prev: 42.9
 *   ...
 *   ━━━━━━━━━━━━
 *   4XBO
 *
 * Events are sorted by UAE time; the header date is the (UAE) date of the
 * earliest event. The footer is always exactly "4XBO".
 */
export function formatMessage(events) {
  const sorted = (events || [])
    .filter((e) => e && String(e.title || "").trim())
    .sort(byEventTime);

  const headerDate = fmtTzDate(
    sorted.length ? sorted[0].event_time ?? sorted[0].eventTime : new Date()
  );
  const lines = [`📊 Forex News — ${headerDate}`, ""];

  for (const ev of sorted) {
    lines.push(...eventBlockLines(ev), "");
  }

  lines.push(NEWS_DIVIDER, "4XBO");
  return lines.join("\n");
}

// --- scheduled session broadcast (Phase 2) ---------------------------------

// Each session: a human label, the currencies it covers, and the column prefix
// used by the schedule config. London = European open, US = New York open.
const NEWS_SESSIONS = {
  london: { label: "London Session", currencies: ["EUR", "GBP", "CHF"] },
  us: { label: "US Session", currencies: ["USD", "CAD"] },
};

export function isNewsSession(key) {
  return key === "london" || key === "us";
}

// Scheduled auto-sends are attributed to a synthetic "News Bot" so the bubble
// reads "News Bot" (role is truthy + not "admin" → portalSenderLabel uses the
// name). No userId — it's not a human operator.
const NEWS_BOT_PROFILE = { userId: null, role: "bot", displayName: "News Bot" };

/**
 * The scheduled session message — same event format as the manual send, but the
 * header names the session and carries no date (per the spec examples):
 *
 *   📊 Forex News (London Session)
 *
 *   🟠 11:15 AM EUR French Flash Services PMI
 *   Forecast: 45.9 · Prev: 42.9
 *   ━━━━━━━━━━━━
 *   4XBO
 */
export function formatSessionMessage(sessionKey, events) {
  const label = NEWS_SESSIONS[sessionKey]?.label || "Session";
  const sorted = (events || [])
    .filter((e) => e && String(e.title || "").trim())
    .sort(byEventTime);
  const lines = [`📊 Forex News (${label})`, ""];
  for (const ev of sorted) lines.push(...eventBlockLines(ev), "");
  lines.push(NEWS_DIVIDER, "4XBO");
  return lines.join("\n");
}

/**
 * The eligible, capped selection for a session right now: upcoming-today events
 * for the session's currencies (US also excludes anything London already sent),
 * 🔴→🟠, max 5, by UAE time. Shared by the panel preview and the manual/auto
 * send so they can never disagree.
 */
export async function buildSessionSelection(sessionId, key) {
  if (!isNewsSession(key)) return [];
  const rows = await listUpcomingTodayByCurrency(
    sessionId,
    NEWS_SESSIONS[key].currencies,
    { excludeLondonSent: key === "us" }
  );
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
  const rows = await listTodayByCurrency(
    sessionId,
    NEWS_SESSIONS[key].currencies,
    { excludeLondonSent: key === "us" }
  );
  return selectNewsMessageEvents(rows);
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

let _sessionTickRunning = false;

/**
 * The 30s scheduler tick. For the company session it:
 *   1. Coalesces a single scrape when any enabled session's scrape-minute is now
 *      (10 min before send by default) so figures are fresh — runNewsScrape
 *      self-guards overlap + the upstream 429 rate limit.
 *   2. For each (group, session) whose send-minute is exactly now and that hasn't
 *      sent today: selects upcoming-today events for the session currencies
 *      (🔴→🟠, max 5), formats the session message, and sends to that one group
 *      via the existing send pipeline (rate cap, outbox, per-event dedup),
 *      attributed to "News Bot".
 *
 * Strict "exact send minute" semantics (no late sends): a claimed day-stamp
 * (claimSessionSend) makes the second tick in the minute a no-op. Never throws —
 * the Phase-4 interval must keep ticking.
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
        if (g[`${key}_send_time`] !== nowHhmm) continue;
        // Cheap skip if already sent today (the atomic claim is the real guard).
        // (g[`${key}_last_sent_on`] is a Date or null; compare loosely below.)

        // US excludes anything London already sent today, so a news item never
        // appears in both sessions ("London news must NOT repeat in US").
        const selected = await buildSessionSelection(sessionId, key);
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
