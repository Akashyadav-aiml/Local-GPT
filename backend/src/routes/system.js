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
import { statfs } from "node:fs/promises";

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

/**
 * PostgreSQL size / connection / uptime snapshot.
 *
 * Mattered little while the DB was managed (Neon watched its own capacity);
 * since prod moved onto the local cluster (2026-09-18) nobody else is
 * watching, so surface it where an admin already looks. One round trip,
 * all catalog reads — cheap enough for the dashboard's 5s poll.
 *
 * `connections` vs `maxConnections` is the one worth eyeballing: the pool is
 * sized by PG_POOL_MAX, and exhausting max_connections locks out the portal.
 */
async function postgresStats() {
  if (!pool) return null;
  try {
    const { rows } = await pool.query(
      `SELECT pg_database_size(current_database())::bigint        AS db_bytes,
              (SELECT count(*) FROM pg_stat_activity
                WHERE datname = current_database())::int          AS conns,
              current_setting('max_connections')::int             AS max_conns,
              EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint AS uptime_s,
              current_setting('server_version')                   AS version`
    );
    const r = rows?.[0];
    if (!r) return null;
    return {
      sizeBytes: Number(r.db_bytes) || 0,
      connections: Number(r.conns) || 0,
      maxConnections: Number(r.max_conns) || 0,
      uptimeSeconds: Number(r.uptime_s) || 0,
      version: r.version || null,
    };
  } catch (e) {
    logger.debug({ err: e?.message }, "system_pg_stats_failed");
    return null;
  }
}

/**
 * Free space on the volume holding the persistent data. MEDIA_DIR is the
 * right probe point: it is the biggest consumer (cached inbound media) and
 * on every deployment it sits on whichever volume the operator mounted for
 * durable state. Falls back to cwd when the env is unset.
 *
 * Disk exhaustion is a silent killer here — it takes out the DLQ and outbox
 * appends (the only durability story for a down-window) before anything else
 * visibly breaks.
 */
async function diskStats() {
  const path = process.env.MEDIA_DIR || process.cwd();
  try {
    const st = await statfs(path);
    const blockSize = Number(st.bsize) || 0;
    const totalBytes = Number(st.blocks) * blockSize;
    const freeBytes = Number(st.bavail) * blockSize;
    if (!totalBytes) return null;
    const usedBytes = totalBytes - freeBytes;
    return {
      path,
      totalBytes,
      freeBytes,
      usedBytes,
      usedPct: Math.round((usedBytes / totalBytes) * 1000) / 10,
    };
  } catch (e) {
    logger.debug({ err: e?.message, path }, "system_disk_stats_failed");
    return null;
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
    const [postgres, disk] = await Promise.all([postgresStats(), diskStats()]);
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
      // null when the probe fails — the dashboard renders these cards only
      // when present, so a failing probe degrades instead of breaking.
      postgres,
      disk,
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
