// REST surface for the Forex News module, mounted at /api/news.
//
//   GET    /api/news/released-today    today's released events for the console
//   GET    /api/news/groups            enabled groups for the picker
//   GET    /api/news/groups/available  admin: real WA groups not yet curated
//   POST   /api/news/groups            admin: add a group to the picker
//   DELETE /api/news/groups/:id        admin: remove a group
//   POST   /api/news/send              admin: dispatch events → groups
//
// The whole module is admin-only — every route stacks requireAuth → requireRole
// ("admin"); mutations additionally carry requireCsrf. Every query scopes by
// the company session id (C6). The router NEVER imports Baileys directly — all
// sending goes through service.js → sessionManager.sendText (C3).

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { asyncRoute } from "../util/httpError.js";
import { getCompanySession } from "../whatsapp/db.js";
import { getSenderProfile } from "../../db.js";

import {
  NEWS_IMPACTS,
  listReleasedToday,
  listGroups,
  listAvailableGroups,
  addGroup,
  removeGroup,
  updateGroupSchedule,
  filterEnabledGroupJids,
  getEventsByIds,
  getLastFetchedAt,
  getSessionStatus,
  hhmmToDayMin,
  NEWS_DAY_START,
} from "./db.js";
import {
  sendNewsToGroups,
  formatPasteLine,
  runNewsScrape,
  selectNewsMessageEvents,
  buildSessionTodayList,
  sendSessionManually,
  formatSessionMessage,
  hhmmTo12h,
  dayMinToHhmm,
  isNewsSession,
} from "./service.js";

const router = express.Router();

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// Resolve the single shared company session, or 409 if none is paired yet.
async function requireSession(res) {
  const session = await getCompanySession();
  if (!session?.id) {
    res.status(409).json({ error: "no company WhatsApp session" });
    return null;
  }
  return session;
}

// Group row → API shape, including the per-session schedule config.
function groupToJson(r) {
  return {
    id: r.id,
    groupJid: r.group_jid,
    displayName: r.display_name,
    enabled: r.enabled,
    london: {
      enabled: r.london_enabled === true,
      sendTime: r.london_send_time,
      scrapeBeforeMin: r.london_scrape_before_min,
    },
    us: {
      enabled: r.us_enabled === true,
      sendTime: r.us_send_time,
      scrapeBeforeMin: r.us_scrape_before_min,
    },
  };
}

// Validate one session block from the PATCH body. Returns undefined when the
// block is absent (so updateGroupSchedule leaves those columns untouched).
function parseSessionBlock(raw, label) {
  if (raw == null) return undefined;
  if (typeof raw !== "object") throw badRequest(`${label} must be an object`);
  const out = {};
  if (raw.enabled !== undefined) out.enabled = !!raw.enabled;
  if (raw.sendTime !== undefined) {
    const t = String(raw.sendTime).trim();
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t))
      throw badRequest(`${label} sendTime must be HH:MM (24-hour)`);
    out.sendTime = t;
  }
  if (raw.scrapeBeforeMin !== undefined) {
    const n = Number(raw.scrapeBeforeMin);
    if (!Number.isInteger(n) || n < 0 || n > 180)
      throw badRequest(`${label} scrapeBeforeMin must be an integer 0–180`);
    out.scrapeBeforeMin = n;
  }
  return Object.keys(out).length ? out : undefined;
}

function rowToEvent(r) {
  const t = r.event_time instanceof Date ? r.event_time : new Date(r.event_time);
  return {
    id: r.id,
    eventTime: t.toISOString(),
    eventTimeMs: t.getTime(),
    currency: r.currency,
    impact: r.impact,
    title: r.title,
    actual: r.actual,
    forecast: r.forecast,
    previous: r.previous,
    delivered: r.delivered === true,
    pasteLine: formatPasteLine(r),
  };
}

// --- reads -----------------------------------------------------------------

router.get(
  "/released-today",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    // D8: default high-only; ?impacts=high,medium widens it.
    const impacts =
      typeof req.query.impacts === "string"
        ? req.query.impacts
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter((s) => NEWS_IMPACTS.includes(s))
        : ["high"];
    const rows = await listReleasedToday(session.id, {
      impacts: impacts.length ? impacts : ["high"],
    });
    const asOf = await getLastFetchedAt(session.id);
    res.json({ events: rows.map(rowToEvent), asOf });
  })
);

router.get(
  "/groups",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const rows = await listGroups(session.id, { enabledOnly: true });
    res.json({ groups: rows.map(groupToJson) });
  })
);

// Real WhatsApp groups the admin can curate into the picker (read-only against
// the live chat list).
router.get(
  "/groups/available",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const rows = await listAvailableGroups(session.id);
    res.json({
      groups: rows.map((r) => ({
        groupJid: r.group_jid,
        displayName: r.display_name,
      })),
    });
  })
);

// --- group curation (admin) ------------------------------------------------

router.post(
  "/groups",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const groupJid = String(req.body?.groupJid || "").trim();
    const displayName = String(req.body?.displayName || "").trim();
    if (!/@g\.us$/.test(groupJid)) throw badRequest("groupJid must be a WhatsApp group JID");
    if (!displayName) throw badRequest("displayName is required");
    if (displayName.length > 120) throw badRequest("displayName must be ≤ 120 characters");
    const row = await addGroup(session.id, groupJid, displayName);
    res.status(201).json({ group: groupToJson(row) });
  })
);

router.delete(
  "/groups/:id",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw badRequest("invalid group id");
    const ok = await removeGroup(session.id, id);
    if (!ok) return res.status(404).json({ error: "group not found" });
    res.status(204).end();
  })
);

// Admin: configure a group's per-session auto-broadcast schedule.
router.patch(
  "/groups/:id/schedule",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) throw badRequest("invalid group id");
    const london = parseSessionBlock(req.body?.london, "london");
    const us = parseSessionBlock(req.body?.us, "us");
    if (!london && !us) throw badRequest("no schedule fields to update");
    const row = await updateGroupSchedule(session.id, id, { london, us });
    if (!row) return res.status(404).json({ error: "group not found" });
    res.json({ group: groupToJson(row) });
  })
);

// --- per-session surfaces (London / US) ------------------------------------

// The news + message preview + status for one session. Read-only. Each group's
// news day runs from its own send time to the same time next day, so the view is
// for ONE send time: `?at=HH:MM` (UAE), else the first opted-in group's time,
// else NEWS_DAY_START. `times` lists every opted-in group's time so the console
// can switch between them.
router.get(
  "/session/:key",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const key = req.params.key;
    if (!isNewsSession(key)) throw badRequest("invalid session");
    let atMin = null;
    if (req.query.at !== undefined) {
      atMin = hhmmToDayMin(req.query.at);
      if (atMin == null) throw badRequest("at must be HH:MM (24-hour)");
    }
    const groups = await listGroups(session.id, { enabledOnly: true });
    const enabledCol = key === "london" ? "london_enabled" : "us_enabled";
    const timeCol = key === "london" ? "london_send_time" : "us_send_time";
    const times = [
      ...new Set(
        groups
          .filter((g) => g[enabledCol] === true)
          .map((g) => hhmmToDayMin(g[timeCol]))
          .filter((m) => m != null)
      ),
    ]
      .sort((a, b) => a - b)
      .map(dayMinToHhmm);
    const dayStart = atMin != null ? dayMinToHhmm(atMin) : times[0] ?? NEWS_DAY_START;
    const todays = await buildSessionTodayList(session.id, key, {
      dayStartMin: hhmmToDayMin(dayStart),
    });
    const status = await getSessionStatus(session.id, key);
    const asOf = await getLastFetchedAt(session.id);
    // Preview mirrors the sent header: *Time* = the send time being viewed.
    const displayTime = hhmmTo12h(dayStart) ?? undefined;
    res.json({
      session: key,
      dayStart,
      times,
      events: todays.map(rowToEvent),
      message: todays.length ? formatSessionMessage(key, todays, displayTime) : null,
      status,
      asOf,
    });
  })
);

// Manual "Send London/US News" — dispatch the session message to the groups
// opted into this session (london_enabled / us_enabled), attributed to the
// operator, and stamp the cross-session flag.
router.post(
  "/session/:key/send",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;
    const key = req.params.key;
    if (!isNewsSession(key)) throw badRequest("invalid session");

    const all = await listGroups(session.id, { enabledOnly: true });
    const col = key === "london" ? "london_enabled" : "us_enabled";
    const targetJids = all.filter((g) => g[col] === true).map((g) => g.group_jid);
    if (!targetJids.length)
      throw badRequest(`no groups are selected for the ${key} session`);

    const senderProfile = await getSenderProfile(req.user).catch(() => null);
    const { results, selected, reason } = await sendSessionManually({
      sessionId: session.id,
      key,
      groupJids: targetJids,
      senderProfile,
    });
    if (reason === "no_eligible_news")
      throw badRequest("no eligible news to send for this session right now");

    res.json({
      results,
      count: selected.length,
      summary: {
        groups: results.length,
        sent: results.filter((r) => r.status === "sent" || r.status === "queued").length,
        skipped: results.filter((r) => r.status === "skipped-duplicate").length,
        failed: results.filter((r) => r.status === "failed").length,
      },
    });
  })
);

// --- on-demand refresh -----------------------------------------------------

// Trigger a scrape NOW so the console reflects the latest released figures
// without waiting for the Phase-4 interval (default 30 min). This calls the
// SAME runNewsScrape the scheduler uses — it never throws and self-guards
// against overlapping runs (returns { ok:false, reason:"overlap" } if a scrape
// is already in flight), so a button-mash can't fan out concurrent fetches at
// the source. Read-from-source + idempotent upsert only; sends nothing.
// Manual Refresh hits a THIRD-PARTY calendar feed, so it needs a cap of its
// own: admin+CSRF stops strangers, not an admin holding the button down. The
// service layer also enforces a persisted minimum interval, so this bucket is
// about request volume while that one is about politeness to the upstream.
// Reuses the shared middleware, so the 429 shape and Retry-After header are
// identical to every other limiter in the app.
const newsRefreshLimiter = rateLimit({
  capacity: Number(process.env.NEWS_REFRESH_RATE_CAPACITY) || 3,
  refillPerSec: Number(process.env.NEWS_REFRESH_RATE_REFILL_PER_SEC) || 1 / 60,
  scope: "news-refresh",
});

router.post(
  "/refresh",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  newsRefreshLimiter,
  asyncRoute(async (req, res) => {
    const result = await runNewsScrape("manual");
    res.json(result);
  })
);

// --- send (the only mutation that reaches WhatsApp) ------------------------

router.post(
  "/send",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const session = await requireSession(res);
    if (!session) return;

    const eventIds = Array.isArray(req.body?.eventIds)
      ? req.body.eventIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const groupJids = Array.isArray(req.body?.groupJids)
      ? req.body.groupJids.map((s) => String(s || "").trim()).filter(Boolean)
      : [];
    if (!eventIds.length) throw badRequest("eventIds must be a non-empty array");
    if (!groupJids.length) throw badRequest("groupJids must be a non-empty array");

    // Don't trust client JIDs — every target must be an enabled, curated group.
    const allowedJids = await filterEnabledGroupJids(session.id, groupJids);
    if (!allowedJids.length) throw badRequest("no valid target groups");

    // Resolve the events for this session (drops any stray/foreign ids).
    const events = await getEventsByIds(session.id, eventIds);
    if (!events.length) throw badRequest("no valid events for this session");

    // Apply the message spec here so the claim/format/mark pipeline and the
    // message body agree: all 🔴 high, fill with 🟠 medium, max 5, by UAE time.
    const selected = selectNewsMessageEvents(events);
    if (!selected.length) throw badRequest("no high/medium-impact events to send");

    // Resolve the operator's profile so the outgoing bubble is attributed to
    // them (Admin / Employee: Name) — the SAME mechanism a normal agent reply
    // uses. Without this, a bot-sent news message renders with no sender.
    const senderProfile = await getSenderProfile(req.user).catch(() => null);

    const results = await sendNewsToGroups({
      sessionId: session.id,
      events: selected,
      groupJids: allowedJids,
      operatorId: req.user?.id ?? null,
      senderProfile,
    });

    res.json({
      results,
      summary: {
        groups: results.length,
        sent: results.filter((r) => r.status === "sent" || r.status === "queued").length,
        skipped: results.filter((r) => r.status === "skipped-duplicate").length,
        failed: results.filter((r) => r.status === "failed").length,
      },
    });
  })
);

export default router;
