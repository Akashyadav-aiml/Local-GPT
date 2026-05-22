import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { sendError } from "../util/httpError.js";
import { logger } from "../util/logger.js";
import {
  listSessionsForUser,
  createSession,
  getSession,
  deleteSession,
  isSessionOwner,
} from "./db.js";
import { sessionManager } from "./sessionManager.js";

const router = express.Router();

/**
 * Ownership-gated session loader. Attaches the row to `req.session` on success.
 * Returns 403 (not 404) on cross-user access so an attacker can't probe the
 * existence of someone else's sessions.
 */
export function requireSessionOwner() {
  return async (req, res, next) => {
    const sessionId = req.params.sessionId || req.query.session_id || req.body?.session_id;
    if (!sessionId) return res.status(400).json({ error: "session_id required" });
    const row = await getSession(sessionId);
    if (!row) return res.status(404).json({ error: "session not found" });
    if (row.ownerUserId !== req.user.id) {
      return res.status(403).json({ error: "forbidden" });
    }
    req.session = row;
    next();
  };
}

router.get("/", requireAuth(), async (req, res) => {
  try {
    const rows = await listSessionsForUser(req.user.id);
    const live = new Map(sessionManager.list().map((s) => [s.id, s]));
    res.json(
      rows.map((r) => {
        const l = live.get(r.id);
        return {
          ...r,
          live: !!l,
          connected: !!l?.connected,
          hasQR: !!l?.hasQR,
        };
      })
    );
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/", requireAuth(), requireCsrf(), async (req, res) => {
  try {
    // Allow letters/digits/space/dash/underscore only — keeps audit + UI safe.
    const label =
      (req.body?.label || "")
        .toString()
        .replace(/[^\w\s\-]/g, "")
        .slice(0, 80)
        .trim() || null;
    const row = await createSession({ userId: req.user.id, label });
    try {
      await sessionManager.start(row.id);
    } catch (e) {
      logger.error({ err: e?.message, sessionId: row.id }, "wa_session_start_failed");
    }
    res.status(201).json(row);
  } catch (e) {
    sendError(req, res, e);
  }
});

router.get(
  "/:sessionId",
  requireAuth(),
  requireSessionOwner(),
  (req, res) => {
    const live = sessionManager.get(req.session.id);
    res.json({
      ...req.session,
      live: !!live,
      connected: !!live?.connected,
      hasQR: !!live?.currentQR,
    });
  }
);

router.get(
  "/:sessionId/qr",
  requireAuth(),
  requireSessionOwner(),
  async (req, res) => {
    let live = sessionManager.get(req.session.id);
    if (!live) {
      // Lazy-start so a stopped session can produce a QR without an extra round trip.
      try {
        live = await sessionManager.start(req.session.id);
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }
    res.json({
      connected: !!live.connected,
      qr: live.currentQR || null,
    });
  }
);

router.post(
  "/:sessionId/start",
  requireAuth(),
  requireSessionOwner(),
  requireCsrf(),
  async (req, res) => {
    try {
      await sessionManager.start(req.session.id);
      res.json({ ok: true });
    } catch (e) {
      sendError(req, res, e);
    }
  }
);

router.post(
  "/:sessionId/stop",
  requireAuth(),
  requireSessionOwner(),
  requireCsrf(),
  async (req, res) => {
    try {
      await sessionManager.stop(req.session.id);
      res.json({ ok: true });
    } catch (e) {
      sendError(req, res, e);
    }
  }
);

/**
 * Force a fresh QR. Stops the underlying Baileys client (preserves creds)
 * then restarts it — Baileys streams a brand-new QR over the next
 * `connection.update`. Used by the "Refresh QR" button on the pairing
 * screen for the case when the rendered QR has visibly aged out and the
 * user wants to skip the auto-rotation wait.
 */
router.post(
  "/:sessionId/refresh-qr",
  requireAuth(),
  requireSessionOwner(),
  requireCsrf(),
  async (req, res) => {
    try {
      await sessionManager.stop(req.session.id);
      await sessionManager.start(req.session.id);
      res.json({ ok: true });
    } catch (e) {
      sendError(req, res, e);
    }
  }
);

router.delete(
  "/:sessionId",
  requireAuth(),
  requireSessionOwner(),
  requireCsrf(),
  async (req, res) => {
    try {
      // Order matters: tear down Baileys + wipe the on-disk auth dir + chats
      // *before* removing the session row, so the FK-cascade can race-free
      // delete chats/messages rows that already match the live session id.
      await sessionManager.destroy(req.session.id);
      await deleteSession(req.session.id);
      res.json({ ok: true });
    } catch (e) {
      sendError(req, res, e);
    }
  }
);

export default router;
