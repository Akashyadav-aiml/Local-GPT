// REST surface for Web Push subscription lifecycle.
//
// GET    /api/push/public-key          → VAPID public key (no auth, needed pre-subscribe)
// POST   /api/push/subscribe           → register a browser subscription
// DELETE /api/push/subscribe           → revoke one subscription (this device)
// GET    /api/push/subscriptions       → list this user's subscriptions (for the settings UI)
// POST   /api/push/test                → admin-only: fire a test push back to the admin
//
// All mutating routes are CSRF-protected like every other write endpoint in
// the portal. The public-key endpoint is intentionally open — every PWA
// must read it before it can subscribe, and it's not a secret.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";

import {
  getVapidPublicKey,
  subscribe,
  unsubscribe,
  listUserSubscriptions,
  sendTestPush,
  webPushEnabled,
} from "./push.js";

const router = express.Router();

router.get("/public-key", (_req, res) => {
  const key = getVapidPublicKey();
  if (!key) {
    return res
      .status(503)
      .json({ error: "push_not_configured", enabled: false });
  }
  res.json({ key, enabled: webPushEnabled() });
});

router.post(
  "/subscribe",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const sub = req.body?.subscription || req.body || {};
    const ua = req.body?.userAgent || req.get("user-agent") || null;
    const r = await subscribe(req.user.id, sub, ua);
    res.status(201).json({ ok: true, id: r.id });
  })
);

router.delete(
  "/subscribe",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const endpoint = req.body?.endpoint || req.query?.endpoint;
    const ok = await unsubscribe(req.user.id, String(endpoint || ""));
    res.json({ ok });
  })
);

router.get(
  "/subscriptions",
  requireAuth(),
  asyncRoute(async (req, res) => {
    const subs = await listUserSubscriptions(req.user.id);
    res.json({ subscriptions: subs, enabled: webPushEnabled() });
  })
);

router.post(
  "/test",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const r = await sendTestPush(req.user.id);
    res.json({ ok: true, ...r });
  })
);

// Admin-only: target any user's subscriptions with a test push (handy when
// rolling out the feature org-wide and verifying delivery on someone else's
// device).
router.post(
  "/test/:userId",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const userId = Number(req.params.userId);
    if (!Number.isFinite(userId)) {
      const e = new Error("userId required");
      e.status = 400;
      throw e;
    }
    const r = await sendTestPush(userId);
    res.json({ ok: true, ...r });
  })
);

export default router;
