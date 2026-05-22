// REST surface for per-user notification preferences.
//
// GET   /api/notification-settings   → caller's settings (auto-created on first hit)
// PATCH /api/notification-settings   → partial update
//
// Auth: every route requires a valid session cookie. PATCH is CSRF-protected
// like every other mutating endpoint in the portal.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { asyncRoute } from "../util/httpError.js";

import { getOrCreateSettings, updateSettings } from "./db.js";

const router = express.Router();

router.get(
  "/",
  requireAuth(),
  asyncRoute(async (req, res) => {
    const settings = await getOrCreateSettings(req.user.id);
    res.json(settings);
  })
);

router.patch(
  "/",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const settings = await updateSettings(req.user.id, req.body || {});
    res.json(settings);
  })
);

export default router;
