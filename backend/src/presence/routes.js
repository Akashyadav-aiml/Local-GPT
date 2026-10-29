import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { logger } from "../util/logger.js";
import {
  isValidStatus,
  setStatus,
  getMyPresence,
  getAllPresence,
  getPresenceLog,
} from "./db.js";
import { idleTracker } from "./idle.js";

const router = express.Router();

function broadcastUpdate(req, row) {
  const io = req.app.get("io");
  if (!io || !row) return;
  // Broadcast to every authenticated socket. Coworkers see each other's
  // online/offline state, just like an IM client.
  io.emit("presence:update", {
    user_id: row.user_id,
    status: row.status,
    since: row.since,
    last_seen: row.last_seen,
    // Tag manual toggles so clients can tell a deliberate Online/Offline choice
    // apart from automatic socket-connect/disconnect broadcasts (which carry no
    // source). The notification gate + toggle buttons only react to "manual".
    source: "manual",
  });
}

router.get("/me", requireAuth(), async (req, res) => {
  try {
    const row = await getMyPresence(req.user.id);
    res.json(row);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post("/me", requireAuth(), requireCsrf(), async (req, res) => {
  const status = (req.body?.status || "").toString();
  if (!isValidStatus(status)) {
    return res.status(400).json({ error: "status must be online | away | offline" });
  }
  try {
    const row = await setStatus(req.user.id, status, "manual");
    // Toggle off keeps the user offline through reconnects and input; toggle
    // on counts as input (the idle timer restarts from now).
    idleTracker()?.toggled(req.user.id, status);
    // The Online/Offline button now gates notification delivery (FCM, Web
    // Push, in-app). Log the toggle so the gate is auditable in ops dashboards.
    logger.info(
      { userId: req.user.id, status },
      status === "offline" ? "[Presence] User offline" : "[Presence] User online"
    );
    broadcastUpdate(req, row);
    res.json(row);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/", requireAuth(), async (_req, res) => {
  try {
    const rows = await getAllPresence();
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get("/log", requireAuth(), requireRole("admin"), async (req, res) => {
  const userId = Number(req.query.user_id);
  if (!Number.isInteger(userId)) {
    return res.status(400).json({ error: "user_id required" });
  }
  const from = req.query.from ? Number(req.query.from) : undefined;
  const to = req.query.to ? Number(req.query.to) : undefined;
  const limit = req.query.limit ? Number(req.query.limit) : undefined;
  try {
    const rows = await getPresenceLog(userId, { from, to, limit });
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

export default router;
