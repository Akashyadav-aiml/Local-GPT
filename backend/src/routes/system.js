// System health + observability surface.
//
// Three admin-only endpoints feeding the /admin/system-health dashboard
// and any external uptime probes:
//
//   GET /api/system/health    → flat status object, suitable for a 5s poll
//   GET /api/system/realtime  → socket-server snapshot (room counts, etc)
//   GET /api/system/stats     → extended counters + per-session breakdown
//
// All routes require auth + admin role. Read-only against the running
// process; no side effects. Safe to poll aggressively.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";
import { logger } from "../util/logger.js";

import { pool } from "../../db.js";
import { sessionManager } from "../whatsapp/sessionManager.js";
import { pendingMediaCount } from "../whatsapp/media.js";
import { detectAllSessionHealth } from "../whatsapp/health-detector.js";

const router = express.Router();

// ---- helpers ----

async function pingDb() {
  try {
    if (!pool) return { state: "disabled", error: null };
    await pool.query("SELECT 1");
    return { state: "connected", error: null };
  } catch (e) {
    return { state: "down", error: e?.message || String(e) };
  }
}

function startOfTodayMs() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

async function countMessagesToday() {
  if (!pool) return 0;
  try {
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM messages WHERE ts >= $1`,
      [startOfTodayMs()]
    );
    return rows?.[0]?.n || 0;
  } catch (e) {
    logger.debug({ err: e?.message }, "system_messages_today_failed");
    return 0;
  }
}

function socketSnapshot(io) {
  if (!io) {
    return { clientsCount: 0, rooms: 0, transports: null };
  }
  // engine.clientsCount is the canonical live-client count. `sockets.sockets`
  // is the in-memory connected-sockets Map; size matches engine count.
  const adapter = io.sockets?.adapter;
  return {
    clientsCount: io.engine?.clientsCount ?? io.sockets?.sockets?.size ?? 0,
    rooms: adapter?.rooms?.size ?? 0,
    sids: adapter?.sids?.size ?? 0,
  };
}

// ---- routes ----

/**
 * Flat shape designed for a 5s dashboard poll. Every field defaults to a
 * safe value so the dashboard can render even when subsystems are down.
 */
router.get(
  "/health",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const wa = sessionManager.health();
    const db = await pingDb();
    const sock = socketSnapshot(req.app.get("io"));
    const messagesToday = await countMessagesToday();
    // Per-session drift detector — surfaces the credsless / logged-out /
    // stale-event-loop states the admin banner cares about. Inexpensive
    // (one fs.existsSync per session + one DB read), safe under a 5s poll.
    const sessionHealth = await detectAllSessionHealth(
      wa.sessions.map((s) => s.id)
    );
    const drifted = Object.values(sessionHealth).filter(
      (h) => h.drift !== "ok"
    );

    res.json({
      ts: Date.now(),
      whatsapp: wa.connected ? "connected" : "disconnected",
      phoneNumber: wa.phoneNumber,
      sessions: wa.sessionCount,
      database: db.state,
      databaseError: db.error,
      socketClients: sock.clientsCount,
      lastMessage: wa.lastMessageAt,
      lastEvent: wa.lastEventAt,
      reconnectCount: wa.reconnectCount,
      pendingMedia: pendingMediaCount(),
      watchdog: wa.watchdogHealthy ? "healthy" : "stale",
      messagesToday,
      sessionHealth,
      drifted: drifted.length,
    });
  })
);

/**
 * Lower-level socket-server snapshot. Useful for "why is the dashboard
 * showing socketClients=0 when I'm clearly connected" debugging.
 */
router.get(
  "/realtime",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const io = req.app.get("io");
    const snap = socketSnapshot(io);
    res.json({
      ts: Date.now(),
      ...snap,
      pingInterval: io?.opts?.pingInterval ?? null,
      pingTimeout: io?.opts?.pingTimeout ?? null,
      connectionStateRecovery:
        io?.opts?.connectionStateRecovery?.maxDisconnectionDuration ?? null,
    });
  })
);

/**
 * Extended counters and per-session breakdown. Pricier than /health (it
 * also hits the messages table once). Use sparingly — designed for the
 * dashboard's "drilldown" section, not for high-frequency polling.
 */
router.get(
  "/stats",
  requireAuth(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const wa = sessionManager.health();
    const messagesToday = await countMessagesToday();
    res.json({
      ts: Date.now(),
      whatsapp: {
        connected: wa.connected,
        phoneNumber: wa.phoneNumber,
        sessionCount: wa.sessionCount,
        reconnectCount: wa.reconnectCount,
        messagesPersistedTotal: wa.messagesPersistedTotal,
        lastEventAt: wa.lastEventAt,
        lastMessageAt: wa.lastMessageAt,
        watchdogHealthy: wa.watchdogHealthy,
        sessions: wa.sessions,
      },
      pendingMedia: pendingMediaCount(),
      messagesToday,
      processUptimeSec: Math.round(process.uptime()),
      nodeVersion: process.version,
      memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    });
  })
);

export default router;
