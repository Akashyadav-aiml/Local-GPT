// Shared WhatsApp maintenance controls.
//
// Two operations, both open to ANY authenticated portal user (not gated
// by admin/operator). The legacy admin-gated equivalents live under
// /api/wa/company/{sync,recover-missing} and stay in place for tooling
// scripts; these /api/whatsapp/* aliases are the surface the UI toolbar
// hits so a viewer-role employee can also recover missing messages from
// their own browser without escalating.
//
//   POST /api/whatsapp/resync
//     → walk the top-N chats by recency, fetch the next page back
//       from Baileys for each. Idempotent (409 if already running).
//
//   POST /api/whatsapp/recover
//     → wider sweep, ~7 days back, more chats. Same engine.
//
// Both emit `history_updated` to wa:<sessionId> on success so connected
// clients refetch chats + messages without a manual reload.
//
// Rate limited per-user. Without this cap, a click-spam from any one
// employee could fan out a flood of fetchMessageHistory calls to WhatsApp
// and risk the paired number being flagged.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { asyncRoute } from "../util/httpError.js";
import { logger } from "../util/logger.js";

import { sessionManager } from "./sessionManager.js";
import {
  getOrCreateCompanySession,
  updateSessionStatus,
} from "./db.js";
import { backfillSessionAvatars } from "./avatars.js";
import { detectSessionHealth } from "./health-detector.js";
import { recordConnectionEvent } from "./events.js";

const router = express.Router();

// 1 burst, refill 1 token every WA_MAINT_COOLDOWN_S (default 900s = 15min).
//
// Raised from 120s on 2026-08-17 after a resync caused a multi-hour outage.
// One click fans out fetchMessageHistory across every chat AND (with
// refreshAvatars/forceAvatarCheck) re-probes every profile picture — a single
// press replayed ~2,800 messages and fired 285 media requests at
// mmg.whatsapp.net in two minutes, after which WhatsApp refused the account's
// handshake (405) for 134 minutes. The cost of one press is measured in
// hundreds of upstream requests, so the cooldown must be measured in minutes,
// not seconds. This is an anti-ban control, not spam protection.
const MAINT_COOLDOWN_S = Number(process.env.WA_MAINT_COOLDOWN_S) || 900;
// Exported: company-routes.js /sync and /recover-missing run the same engine
// and spend the same token.
export const maintLimiter = rateLimit({
  capacity: 1,
  refillPerSec: 1 / MAINT_COOLDOWN_S,
  scope: "wa-maint",
});

async function loadCompanySession(req, _res, next) {
  try {
    const adminId = req.user?.role === "admin" ? req.user.id : null;
    req.companySession = await getOrCreateCompanySession(adminId);
    next();
  } catch (e) {
    next(e);
  }
}

function emitHistoryUpdated(req, sessionId, extras = {}) {
  const io = req.app.get("io");
  if (!io || !sessionId) return;
  io.to(`wa:${sessionId}`).emit("history_updated", {
    sessionId,
    ts: Date.now(),
    ...extras,
  });
}

// ---------------- POST /api/whatsapp/resync ----------------

router.post(
  "/resync",
  requireAuth(),
  // Admin-only since 2026-08-17. Was any-authed-user "so any employee can
  // repair their own view", but the blast radius is account-wide: a single
  // click can get the whole company inbox rate-limited off WhatsApp for hours.
  // That is not a self-service action.
  requireRole("admin"),
  maintLimiter,
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) {
      return res.status(503).json({ error: "company WhatsApp not paired" });
    }
    // Optional flags from request body. Defaults preserve legacy
    // behavior (avatars NOT refreshed) so existing clients that
    // POST an empty body see no change.
    const refreshAvatars = !!req.body?.refreshAvatars;
    const forceAvatarCheck = !!req.body?.forceAvatarCheck;

    try {
      const result = await sessionManager.runManualSync(sess.id, {
        chats: 20,
        perChat: 50,
        cutoffDays: 0,
      });
      logger.info(
        {
          userId: req.user.id,
          sessionId: sess.id,
          scheduledChats: result?.scheduledChats || 0,
          refreshAvatars,
          forceAvatarCheck,
        },
        "wa_maint_resync"
      );
      emitHistoryUpdated(req, sess.id, {
        reason: "resync",
        scheduledChats: result?.scheduledChats || 0,
      });

      // Optional avatar pass. Fire-and-forget: backfill schedules per-JID
      // fetches that run through the per-session gate (3 parallel) and
      // emit avatar:updated on actual change. Returns counts immediately
      // (scheduled count, not yet-complete count).
      let avatarsChecked = 0;
      let avatarsScheduled = 0;
      if (refreshAvatars) {
        const live = sessionManager.get(sess.id);
        if (live?.sock && live?.connected) {
          const { checked, scheduled } = await backfillSessionAvatars({
            sock: live.sock,
            sessionId: sess.id,
            io: req.app.get("io"),
            force: forceAvatarCheck,
          });
          avatarsChecked = checked;
          avatarsScheduled = scheduled;
        }
      }

      res.json({
        ok: true,
        chatsSynced: result?.scheduledChats || 0,
        scheduledChats: result?.scheduledChats || 0,
        avatarsChecked,
        avatarsScheduled,
      });
    } catch (e) {
      if (e?.status === 409) {
        return res.status(409).json({ error: "sync already running" });
      }
      if (e?.status === 503) {
        return res.status(503).json({ error: "session not connected" });
      }
      logger.error(
        { err: e?.message, userId: req.user?.id },
        "wa_maint_resync_failed"
      );
      throw e;
    }
  })
);

// ---------------- POST /api/whatsapp/recover ----------------

router.post(
  "/recover",
  requireAuth(),
  // Admin-only — see /resync above. `recover` is the WIDER sweep (~7 days,
  // more chats), so it is strictly the more expensive of the two.
  requireRole("admin"),
  maintLimiter,
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) {
      return res.status(503).json({ error: "company WhatsApp not paired" });
    }
    try {
      // Wider sweep than /resync — walks 50 chats up to 7 days back so
      // a gap caused by a long backend outage gets filled in one pass.
      // Dedupe is enforced by the (session_id, chat_id, id) PK on
      // `messages`, so re-running the recovery is a no-op aside from
      // the Baileys round-trip.
      const result = await sessionManager.runManualSync(sess.id, {
        chats: 50,
        perChat: 100,
        cutoffDays: 7,
      });
      logger.info(
        {
          userId: req.user.id,
          sessionId: sess.id,
          scheduledChats: result?.scheduledChats || 0,
          pagesIssued: result?.pagesIssued || 0,
        },
        "wa_maint_recover"
      );
      emitHistoryUpdated(req, sess.id, {
        reason: "recover",
        scheduledChats: result?.scheduledChats || 0,
      });
      res.json({
        ok: true,
        scheduledChats: result?.scheduledChats || 0,
      });
    } catch (e) {
      if (e?.status === 409) {
        return res.status(409).json({ error: "recovery already running" });
      }
      if (e?.status === 503) {
        return res.status(503).json({ error: "session not connected" });
      }
      logger.error(
        { err: e?.message, userId: req.user?.id },
        "wa_maint_recover_failed"
      );
      throw e;
    }
  })
);

// ---------------- POST /api/whatsapp/repair ----------------
//
// Admin-only one-click recovery for a WhatsApp session that has drifted into
// an unrecoverable state during downtime (logged out from the phone, creds
// missing on disk, half-open socket). Reads the live detector; if drift is
// detected, wipes Baileys creds, resets the DB row to pending, and forces
// a fresh QR scan flow. Idempotent — calling on a healthy session is a no-op
// that returns the snapshot for the UI to render.

router.post(
  "/repair",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) {
      return res.status(503).json({ error: "company WhatsApp not paired" });
    }
    const health = await detectSessionHealth(sess.id);
    if (!health) {
      return res.status(404).json({ error: "session not found" });
    }
    if (health.drift === "ok") {
      return res.json({ ok: true, drift: "ok", action: "noop", health });
    }

    // Action depends on drift type.
    if (
      health.drift === "credsless_connected" ||
      health.drift === "logged_out_pending_repair"
    ) {
      // destroy() stops the live socket AND wipes auth dir + DB rows
      // (chats/messages/contacts). Mirrors the existing loggedOut path in
      // sessionManager.js so a manual repair lands at the same fresh-pair
      // starting state. Idempotent; safe to call when not running.
      try {
        await sessionManager.destroy(sess.id);
      } catch (e) {
        logger.warn(
          { err: e?.message, sessionId: sess.id },
          "repair_destroy_failed"
        );
      }
      await updateSessionStatus(sess.id, "pending").catch(() => {});
      await recordConnectionEvent(sess.id, "manual_repair", {
        reason: health.drift,
        metadata: { actor: req.user.id, action: "wipe_and_repair" },
      }).catch(() => {});
      req.app.get("io")?.to("role:admin").emit("wa_alert", {
        type: "manual_repair_kickoff",
        sessionId: sess.id,
        reason: health.drift,
        ts: Date.now(),
      });
      logger.info(
        { userId: req.user.id, sessionId: sess.id, drift: health.drift },
        "wa_manual_repair_kickoff"
      );
      return res.json({
        ok: true,
        drift: health.drift,
        action: "wipe_and_repair",
        message: "Session wiped — admin should pair again from the QR pane.",
      });
    }

    if (health.drift === "stale_event_loop") {
      // Soft repair — force the existing watchdog reconnect path immediately
      // instead of waiting up to WA_WATCHDOG_INTERVAL_MS for the next tick.
      try {
        const live = sessionManager.get(sess.id);
        if (live?.sock?.end) {
          live.sock.end(new Error("manual_repair_force_reconnect"));
        }
      } catch (e) {
        logger.warn({ err: e?.message }, "repair_force_reconnect_failed");
      }
      await recordConnectionEvent(sess.id, "manual_repair", {
        reason: health.drift,
        metadata: { actor: req.user.id, action: "force_reconnect" },
      }).catch(() => {});
      return res.json({
        ok: true,
        drift: health.drift,
        action: "force_reconnect",
        message: "Forced reconnect — session should be back online in seconds.",
      });
    }

    return res.json({ ok: true, drift: health.drift, action: "noop", health });
  })
);

export default router;
