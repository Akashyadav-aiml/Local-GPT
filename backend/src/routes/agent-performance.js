// Admin agent-performance dashboard backend (Phase 2C).
//
//   GET  /api/admin/agent-performance?from=&to=  → SLA rows for the range
//   POST /api/admin/agent-performance/recompute?date=ms  → on-demand
//          re-run of the SLA aggregator for a specific day (idempotent).
//
// Heavy reads are bounded — the underlying agent_sla_daily table is
// pre-aggregated nightly so the dashboard query is a tiny range scan.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { asyncRoute } from "../util/httpError.js";

import { getAgentSla, computeAgentSlaDaily } from "../whatsapp/agent-sla.js";

const router = express.Router();

const DAY_MS = 24 * 60 * 60_000;

router.get(
  "/",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const now = Date.now();
    const from = Number(req.query.from) || now - 30 * DAY_MS;
    const to = Number(req.query.to) || now;
    if (to - from > 365 * DAY_MS) {
      return res.status(400).json({ error: "range too wide (max 365 days)" });
    }
    const rows = await getAgentSla(from, to);
    res.json({ from, to, rows });
  })
);

router.post(
  "/recompute",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const date = Number(req.query.date) || Date.now() - DAY_MS;
    const r = await computeAgentSlaDaily(date);
    res.json({ ok: true, ...r });
  })
);

export default router;
