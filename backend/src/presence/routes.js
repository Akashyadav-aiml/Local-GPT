import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import {
  isValidStatus,
  setStatus,
  getMyPresence,
  getAllPresence,
  getPresenceLog,
} from "./db.js";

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
