// Collaboration REST surface for the shared company WhatsApp inbox.
//
// Mounted at /api/wa/company/collab in server.js. Sibling to the existing
// /api/wa/company router (kept separate so the existing send/read/history
// endpoints stay unchanged for the frontend).
//
// Lock semantics:
//   - Any operator+admin can acquire a chat lock. Holding it signals to
//     other agents that this chat is being actively replied to.
//   - Lock auto-expires after LOCK_TTL_MS (see collab.js); the websocket
//     gateway in server.js refreshes it on `agent:typing` / `agent:viewing`
//     heartbeats so a stable session keeps the lock without REST traffic.
//   - The lock is advisory — sends still go through even without a held
//     lock, but the audit row records the override.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";
import { logger } from "../util/logger.js";

import { getCompanySession } from "./db.js";
import { pool } from "../../db.js";
import {
  acquireLock,
  refreshLock,
  releaseLock,
  listActiveLocks,
  recordActivity,
  addNote,
  listNotes,
  deleteNote,
  resolveMentionableUsers,
  getActiveChatAgents,
  LOCK_TTL_MS,
  LOCK_HEARTBEAT_MS,
} from "./collab.js";

const router = express.Router();

async function loadCompanySession(req, res, next) {
  try {
    const sess = await getCompanySession();
    if (!sess) {
      return res.status(503).json({ error: "company WhatsApp not paired" });
    }
    req.companySession = sess;
    next();
  } catch (e) {
    logger.error({ err: e?.message }, "collab_session_load_failed");
    next(e);
  }
}

// Build the public-facing lock payload. Excludes nothing sensitive but
// keeps shape stable for the frontend even as columns evolve.
function lockPayload(lock, sessionId) {
  if (!lock) return null;
  return {
    sessionId: lock.session_id || sessionId,
    chatId: lock.chat_id,
    userId: lock.user_id,
    userName: lock.user_name || lock.email || null,
    role: lock.role || null,
    acquiredAt: Number(lock.acquired_at),
    expiresAt: Number(lock.expires_at),
    refreshedAt: Number(lock.refreshed_at),
  };
}

// ---------- locks ----------

router.get(
  "/locks",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const rows = await listActiveLocks(req.companySession.id);
    res.json({
      ttlMs: LOCK_TTL_MS,
      heartbeatMs: LOCK_HEARTBEAT_MS,
      locks: rows.map((r) => lockPayload(r, req.companySession.id)),
    });
  })
);

router.post(
  "/locks/:chatId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { chatId } = req.params;
    const sess = req.companySession;
    const result = await acquireLock(sess.id, chatId, req.user.id);
    if (!result.acquired) {
      // Held by another user — return 409 with the current owner.
      return res.status(409).json({
        error: "locked_by_other",
        lock: lockPayload(result.lock, sess.id),
      });
    }
    await recordActivity(sess.id, chatId, req.user.id, "lock_acquired", null).catch(
      () => {}
    );
    const payload = lockPayload(result.lock, sess.id);
    // Fan out to every socket in the WA room. Same event the gateway emits
    // when the lock is acquired via socket; the REST path is for first-load
    // / non-socket callers.
    const io = req.app.get("io");
    if (io && result.holderChanged) {
      io.to(`wa:${sess.id}`).emit("LOCK_ACQUIRED", payload);
    }
    res.json({ ok: true, lock: payload, holderChanged: result.holderChanged });
  })
);

router.post(
  "/locks/:chatId/refresh",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { chatId } = req.params;
    const sess = req.companySession;
    const result = await refreshLock(sess.id, chatId, req.user.id);
    if (!result.ok) {
      return res.status(410).json({ error: "lock_expired" });
    }
    res.json({ ok: true, lock: lockPayload(result.lock, sess.id) });
  })
);

router.delete(
  "/locks/:chatId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { chatId } = req.params;
    const sess = req.companySession;
    const result = await releaseLock(sess.id, chatId, req.user.id);
    if (result.released) {
      await recordActivity(sess.id, chatId, req.user.id, "lock_released", null).catch(
        () => {}
      );
      const io = req.app.get("io");
      if (io) {
        io.to(`wa:${sess.id}`).emit("LOCK_RELEASED", {
          sessionId: sess.id,
          chatId,
          userId: req.user.id,
        });
      }
    }
    res.json({ ok: true, released: result.released });
  })
);

// ---------- chat members (mention scope) ----------
//
// Returns the portal teammates who have actually worked THIS conversation, so
// the @mention picker is scoped to the chat instead of the whole directory.
// Read-only; any authed agent may read (matches the notes GET + /api/presence).
router.get(
  "/chat-members/:chatId",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const rows = await getActiveChatAgents(req.companySession.id, req.params.chatId);
    res.json(
      rows.map((r) => ({
        userId: Number(r.id),
        displayName: r.name || r.username || `User ${r.id}`,
        username: r.username,
        role: r.role,
        photoUrl: r.photo_url || null,
        status: r.status || "offline",
      }))
    );
  })
);

// ---------- internal notes ----------

router.get(
  "/notes/:chatId",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const rows = await listNotes(req.companySession.id, req.params.chatId);
    res.json(
      rows.map((n) => ({
        id: Number(n.id),
        chatId: n.chat_id,
        userId: n.user_id,
        userName: n.user_name || n.email || null,
        body: n.body,
        mentions: Array.isArray(n.mentions) ? n.mentions : null,
        createdAt: Number(n.created_at),
        updatedAt: Number(n.updated_at),
      }))
    );
  })
);

router.post(
  "/notes/:chatId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const body = String(req.body?.body || "").trim();
    if (!body) return res.status(400).json({ error: "body required" });
    if (body.length > 4000) return res.status(413).json({ error: "body too long" });

    const sess = req.companySession;

    // Optional teammate @mentions (additive). The client sends candidate
    // { userId } objects; we re-validate every id against the enabled-user
    // audience and rebuild the displayName server-side, so a client can't
    // mention disabled / nonexistent / outside-workspace users or inject a
    // fake label. Absent / empty / all-invalid → mentions stays null and the
    // route behaves exactly as before.
    const rawMentions = Array.isArray(req.body?.mentions)
      ? req.body.mentions.slice(0, 50)
      : [];
    const candidateIds = rawMentions
      .map((m) => Number(m?.userId))
      .filter(Number.isInteger);
    const resolved =
      candidateIds.length > 0 ? await resolveMentionableUsers(candidateIds) : new Map();
    // Preserve the order the user inserted them, de-duped, only valid ids.
    const seen = new Set();
    const mentions = [];
    for (const id of candidateIds) {
      if (seen.has(id) || !resolved.has(id)) continue;
      seen.add(id);
      const r = resolved.get(id);
      mentions.push({ userId: r.userId, displayName: r.displayName });
    }
    const mentionsForStore = mentions.length ? mentions : null;

    const note = await addNote(
      sess.id,
      req.params.chatId,
      req.user.id,
      body,
      mentionsForStore
    );
    if (!note) return res.status(500).json({ error: "insert_failed" });
    await recordActivity(sess.id, req.params.chatId, req.user.id, "note_added", {
      noteId: Number(note.id),
      ...(mentions.length ? { mentionedUserIds: mentions.map((m) => m.userId) } : {}),
    }).catch(() => {});
    const payload = {
      id: Number(note.id),
      chatId: note.chat_id,
      userId: note.user_id,
      userName: req.user.name || req.user.email || null,
      body: note.body,
      mentions: mentionsForStore,
      createdAt: Number(note.created_at),
      updatedAt: Number(note.updated_at),
    };
    const io = req.app.get("io");
    if (io) {
      io.to(`wa:${sess.id}`).emit("NOTE_ADDED", payload);
      // Targeted mention alert — a NEW event delivered only to each mentioned
      // teammate's personal room. Independent of the existing new_notification
      // pipeline (service.js / push / fcm are untouched). Never notify self.
      for (const m of mentions) {
        if (m.userId === req.user.id) continue;
        io.to(`user:${m.userId}`).emit("note:mention", {
          sessionId: sess.id,
          chatId: note.chat_id,
          noteId: Number(note.id),
          fromUserId: req.user.id,
          fromUserName: payload.userName,
          preview: body.length > 140 ? `${body.slice(0, 140)}…` : body,
          ts: Number(note.created_at),
        });
      }
    }
    res.json(payload);
  })
);

router.delete(
  "/notes/:chatId/:noteId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const noteId = Number(req.params.noteId);
    if (!Number.isInteger(noteId) || noteId <= 0) {
      return res.status(400).json({ error: "bad_note_id" });
    }
    const sess = req.companySession;
    const isAdmin = req.user.role === "admin";
    const ok = await deleteNote(sess.id, req.params.chatId, noteId, req.user.id, isAdmin);
    if (!ok) return res.status(404).json({ error: "not_found_or_forbidden" });
    const io = req.app.get("io");
    if (io) {
      io.to(`wa:${sess.id}`).emit("NOTE_DELETED", {
        sessionId: sess.id,
        chatId: req.params.chatId,
        noteId,
      });
    }
    res.json({ ok: true });
  })
);

// ---------- message @mention notify (additive) ----------
//
// Fired by the composer AFTER a message has already been sent through the
// existing /api/wa/company/send/text path. This route does NOT send, persist,
// or modify any message — it only fans out a realtime "you were mentioned"
// alert to the personal room of each teammate the sender picked from the
// mention dropdown. Every id is re-validated server-side (enabled users only),
// so a tampered client can't notify arbitrary users.
router.post(
  "/mention-notify",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const chatId = String(req.body?.chatId || "").trim();
    if (!chatId) return res.status(400).json({ error: "chatId required" });
    const messageId = req.body?.messageId ? String(req.body.messageId) : null;

    const rawMentions = Array.isArray(req.body?.mentions)
      ? req.body.mentions.slice(0, 50)
      : [];
    const candidateIds = rawMentions
      .map((m) => Number(m?.userId))
      .filter(Number.isInteger);
    if (candidateIds.length === 0) return res.json({ notified: [] });

    const resolved = await resolveMentionableUsers(candidateIds);
    const previewRaw = String(req.body?.preview || "").trim();
    const preview =
      previewRaw.length > 140 ? `${previewRaw.slice(0, 140)}…` : previewRaw;
    const sess = req.companySession;
    const fromUserName = req.user.name || req.user.email || null;
    const io = req.app.get("io");
    const ts = Date.now();

    const notified = [];
    const seen = new Set();
    for (const id of candidateIds) {
      if (seen.has(id) || !resolved.has(id) || id === req.user.id) continue;
      seen.add(id);
      notified.push(id);
      if (io) {
        io.to(`user:${id}`).emit("chat:mention", {
          sessionId: sess.id,
          chatId,
          messageId,
          fromUserId: req.user.id,
          fromUserName,
          preview,
          ts,
        });
      }
    }
    if (notified.length) {
      await recordActivity(sess.id, chatId, req.user.id, "message_mention", {
        messageId,
        mentionedUserIds: notified,
      }).catch(() => {});
    }
    res.json({ notified });
  })
);

// ---------- activity feeds ----------
//
// Per-chat: powers the Activity tab in ContactInfoPanel.
// Global: powers the admin Activity page collab filter.
//
// Activity kinds in use today (kept open — JSONB payload + indexed kind):
//   lock_acquired / lock_released / lock_override_send
//   note_added / note_deleted
//   message.text.sent / message.media.sent  (mirrored from hr_activity_log
//     by the send routes for convenience, but the canonical source for those
//     two kinds remains hr_activity_log — see backend/src/hr/activity.js).

function activityRowToApi(r) {
  return {
    id: Number(r.id),
    sessionId: r.session_id,
    chatId: r.chat_id || null,
    userId: r.user_id,
    userName: r.user_name || null,
    role: r.role || null,
    kind: r.kind,
    payload: r.payload || null,
    createdAt: Number(r.created_at),
  };
}

router.get(
  "/activity/:chatId",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { chatId } = req.params;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const { rows } = await pool.query(
      `SELECT a.id, a.session_id, a.chat_id, a.user_id, a.kind, a.payload,
              a.created_at, u.role,
              COALESCE(e.name, u.username) AS user_name
         FROM agent_activity a
         LEFT JOIN auth_users   u ON u.id = a.user_id
         LEFT JOIN hr_employees e ON e.user_id = a.user_id
        WHERE a.session_id = $1 AND a.chat_id = $2
        ORDER BY a.created_at DESC
        LIMIT $3`,
      [req.companySession.id, chatId, limit]
    );
    res.json(rows.map(activityRowToApi));
  })
);

router.get(
  "/activity",
  requireAuth(),
  requireRole("admin"),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
    const since = req.query.since != null ? Number(req.query.since) : null;
    const kindsParam = String(req.query.kinds || "").trim();
    const kinds = kindsParam
      ? kindsParam.split(",").map((k) => k.trim()).filter(Boolean)
      : null;

    const where = ["a.session_id = $1"];
    const params = [req.companySession.id];
    let p = 2;
    if (Number.isFinite(since)) {
      where.push(`a.created_at >= $${p++}`);
      params.push(since);
    }
    if (kinds && kinds.length) {
      where.push(`a.kind = ANY($${p++}::text[])`);
      params.push(kinds);
    }
    params.push(limit);

    const { rows } = await pool.query(
      `SELECT a.id, a.session_id, a.chat_id, a.user_id, a.kind, a.payload,
              a.created_at, u.role,
              COALESCE(e.name, u.username) AS user_name
         FROM agent_activity a
         LEFT JOIN auth_users   u ON u.id = a.user_id
         LEFT JOIN hr_employees e ON e.user_id = a.user_id
        WHERE ${where.join(" AND ")}
        ORDER BY a.created_at DESC
        LIMIT $${p}`,
      params
    );
    res.json(rows.map(activityRowToApi));
  })
);

export default router;
