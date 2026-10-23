// REST surface for AI writing help, mounted at /api/ai. Suggestion only:
// nothing here sends a WhatsApp message.
//
//   GET  /api/ai/config    { improve, styles: [{ id, label }] }
//   POST /api/ai/improve   { text, keep[], mode?: "fix"|"professional", style? }
//                          → { text, changed, mode, style }
//
// Every signed-in user (any role) may use it; the per-user limiter is the
// cost guard.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { asyncRoute } from "../util/httpError.js";
import { PRO_STYLES, improveText, isImproveEnabled } from "./improve.js";

const router = express.Router();

router.get("/config", requireAuth(), (req, res) => {
  res.json({
    improve: isImproveEnabled(),
    styles: PRO_STYLES.map(({ id, label }) => ({ id, label })),
  });
});

// Per user (mounted after requireAuth): 10 in a row, then 1 every 5 s.
const improveLimiter = rateLimit({ capacity: 10, refillPerSec: 0.2, scope: "ai-improve" });

router.post(
  "/improve",
  requireAuth(),
  requireCsrf(),
  improveLimiter,
  asyncRoute(async (req, res) => {
    res.json(await improveText(req.body || {}));
  })
);

export default router;
