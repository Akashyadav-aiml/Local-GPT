// Support-CRM surface for the shared inbox (Phase 2A).
//
// Mounted at /api/wa/company/support. Sibling to /api/wa/company so the
// existing chat/send/read endpoints stay unchanged.
//
// Concepts:
//   - claim   = persistent ownership ("I own this customer until I release or
//                resolve it"). Distinct from the transient `lock` (Phase 1C)
//                which marks "I'm actively typing right now".
//   - status  = open / in_progress / resolved / closed. CHECK-constrained in
//                the DB. Re-opening is allowed by design (no strict state
//                machine) so a customer that comes back doesn't require a
//                workaround.
//   - tags    = colored labels. Many-to-many via chat_tags.
//   - bulk    = multi-row claim / status / tag / mute. Wrapped in a single
//                transaction so a partial failure doesn't leave half the
//                chats in a new state.
//
// All mutations emit `chat:update` (deltas patched into the chat list in
// place) and record an `agent_activity` row for the audit timeline.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";
import { logger } from "../util/logger.js";

import { pool, getChatById } from "../../db.js";
import { getCompanySession } from "./db.js";
import { recordActivity as collabRecordActivity } from "./collab.js";

const router = express.Router();

const VALID_STATUSES = new Set(["open", "in_progress", "resolved", "closed"]);
const TAG_COLORS = new Set([
  "gray",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
]);

async function loadCompanySession(req, res, next) {
  try {
    const sess = await getCompanySession();
    if (!sess) {
      return res.status(503).json({ error: "company WhatsApp not paired" });
    }
    req.companySession = sess;
    next();
  } catch (e) {
    logger.error({ err: e?.message }, "support_session_load_failed");
    next(e);
  }
}

function emitChatDelta(req, sessionId, chatId) {
  const io = req.app.get("io");
  if (!io) return;
  // Pull the freshly-joined chat row and broadcast as a `chat:update`
  // delta. NotificationProvider + ChatList both ingest these as in-place
  // patches so the UI re-renders without a refetch.
  getChatById(sessionId, chatId)
    .then((c) => {
      if (c) io.to(`wa:${sessionId}`).emit("chat:update", c);
    })
    .catch(() => {});
}

// ---------------- CLAIM ----------------

router.post(
  "/chats/:chatId/claim",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId } = req.params;
    const now = Date.now();
    // Take ownership only if unclaimed OR claimed by us already (re-claim
    // is a no-op refresh). Returns the row so the caller knows the result.
    const { rows } = await pool.query(
      `UPDATE chats
          SET claimed_by_user_id = $3,
              claimed_at = COALESCE(claimed_at, $4)
        WHERE session_id = $1 AND id = $2
          AND (claimed_by_user_id IS NULL OR claimed_by_user_id = $3)
        RETURNING claimed_by_user_id, claimed_at`,
      [sess.id, chatId, req.user.id, now]
    );
    if (rows.length === 0) {
      // Held by another agent — return 409 with the current holder.
      const { rows: cur } = await pool.query(
        `SELECT c.claimed_by_user_id, COALESCE(he.name, au.username) AS holder_name
           FROM chats c
           LEFT JOIN auth_users au ON au.id = c.claimed_by_user_id
           LEFT JOIN hr_employees he ON he.user_id = c.claimed_by_user_id
          WHERE c.session_id = $1 AND c.id = $2`,
        [sess.id, chatId]
      );
      return res.status(409).json({
        error: "claimed_by_other",
        claimedByUserId: cur[0]?.claimed_by_user_id || null,
        claimedByName: cur[0]?.holder_name || null,
      });
    }
    await collabRecordActivity(sess.id, chatId, req.user.id, "chat_claimed", null).catch(() => {});
    emitChatDelta(req, sess.id, chatId);
    res.json({ ok: true, claimedByUserId: req.user.id, claimedAt: now });
  })
);

router.delete(
  "/chats/:chatId/claim",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId } = req.params;
    const isAdmin = req.user.role === "admin";
    // Admin can release any claim. Operator can only release their own.
    const where = isAdmin
      ? `session_id = $1 AND id = $2`
      : `session_id = $1 AND id = $2 AND claimed_by_user_id = $3`;
    const params = isAdmin ? [sess.id, chatId] : [sess.id, chatId, req.user.id];
    const { rowCount } = await pool.query(
      `UPDATE chats SET claimed_by_user_id = NULL, claimed_at = NULL WHERE ${where}`,
      params
    );
    if (rowCount > 0) {
      await collabRecordActivity(sess.id, chatId, req.user.id, "chat_released", null).catch(() => {});
      emitChatDelta(req, sess.id, chatId);
    }
    res.json({ ok: rowCount > 0 });
  })
);

router.post(
  "/chats/:chatId/assign",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId } = req.params;
    const targetUserId = Number(req.body?.userId);
    if (!Number.isFinite(targetUserId) || targetUserId <= 0) {
      const e = new Error("userId required");
      e.status = 400;
      throw e;
    }
    const { rowCount } = await pool.query(
      `UPDATE chats
          SET claimed_by_user_id = $3, claimed_at = $4
        WHERE session_id = $1 AND id = $2`,
      [sess.id, chatId, targetUserId, Date.now()]
    );
    if (rowCount === 0) {
      return res.status(404).json({ error: "chat not found" });
    }
    await collabRecordActivity(sess.id, chatId, req.user.id, "chat_assigned", {
      to: targetUserId,
    }).catch(() => {});
    emitChatDelta(req, sess.id, chatId);
    res.json({ ok: true });
  })
);

// ---------------- STATUS ----------------

router.patch(
  "/chats/:chatId/status",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId } = req.params;
    const status = String(req.body?.status || "").trim();
    if (!VALID_STATUSES.has(status)) {
      const e = new Error("status must be one of: " + [...VALID_STATUSES].join(","));
      e.status = 400;
      throw e;
    }
    const now = Date.now();
    const isResolution = status === "resolved" || status === "closed";
    const { rowCount } = await pool.query(
      `UPDATE chats
          SET status = $3,
              resolved_at = CASE WHEN $4 THEN $5 ELSE NULL END,
              resolved_by_user_id = CASE WHEN $4 THEN $6 ELSE NULL END
        WHERE session_id = $1 AND id = $2`,
      [sess.id, chatId, status, isResolution, now, req.user.id]
    );
    if (rowCount === 0) {
      return res.status(404).json({ error: "chat not found" });
    }
    await collabRecordActivity(sess.id, chatId, req.user.id, `status_${status}`, null).catch(
      () => {}
    );
    emitChatDelta(req, sess.id, chatId);
    res.json({ ok: true, status });
  })
);

// ---------------- TAGS ----------------

router.get(
  "/tags",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, name, color, created_by, created_at
         FROM tags WHERE session_id = $1 ORDER BY name ASC`,
      [req.companySession.id]
    );
    res.json(
      rows.map((r) => ({
        id: Number(r.id),
        name: r.name,
        color: r.color,
        createdBy: r.created_by ?? null,
        createdAt: Number(r.created_at),
      }))
    );
  })
);

router.post(
  "/tags",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const name = String(req.body?.name || "").trim().slice(0, 60);
    const color = String(req.body?.color || "gray").trim();
    if (!name) {
      const e = new Error("name required");
      e.status = 400;
      throw e;
    }
    if (!TAG_COLORS.has(color)) {
      const e = new Error("invalid color");
      e.status = 400;
      throw e;
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO tags (session_id, name, color, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, color, created_by, created_at`,
        [sess.id, name, color, req.user.id, Date.now()]
      );
      const r = rows[0];
      res.status(201).json({
        id: Number(r.id),
        name: r.name,
        color: r.color,
        createdBy: r.created_by ?? null,
        createdAt: Number(r.created_at),
      });
    } catch (e) {
      if (e?.code === "23505") {
        return res.status(409).json({ error: "tag_name_taken" });
      }
      throw e;
    }
  })
);

router.patch(
  "/tags/:id",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      const e = new Error("bad id");
      e.status = 400;
      throw e;
    }
    const patch = req.body || {};
    const sets = [];
    const params = [req.companySession.id, id];
    if (patch.name) {
      params.push(String(patch.name).trim().slice(0, 60));
      sets.push(`name = $${params.length}`);
    }
    if (patch.color) {
      if (!TAG_COLORS.has(patch.color)) {
        const e = new Error("invalid color");
        e.status = 400;
        throw e;
      }
      params.push(patch.color);
      sets.push(`color = $${params.length}`);
    }
    if (!sets.length) {
      return res.status(400).json({ error: "nothing to update" });
    }
    await pool.query(
      `UPDATE tags SET ${sets.join(", ")} WHERE session_id = $1 AND id = $2`,
      params
    );
    res.json({ ok: true });
  })
);

router.delete(
  "/tags/:id",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      const e = new Error("bad id");
      e.status = 400;
      throw e;
    }
    // chat_tags cascades via FK.
    await pool.query(`DELETE FROM tags WHERE session_id = $1 AND id = $2`, [
      req.companySession.id,
      id,
    ]);
    res.json({ ok: true });
  })
);

router.post(
  "/chats/:chatId/tags/:tagId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const tagId = Number(req.params.tagId);
    if (!Number.isFinite(tagId)) {
      const e = new Error("bad tag id");
      e.status = 400;
      throw e;
    }
    await pool.query(
      `INSERT INTO chat_tags (session_id, chat_id, tag_id, applied_by, applied_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id, chat_id, tag_id) DO NOTHING`,
      [sess.id, req.params.chatId, tagId, req.user.id, Date.now()]
    );
    emitChatDelta(req, sess.id, req.params.chatId);
    res.json({ ok: true });
  })
);

router.delete(
  "/chats/:chatId/tags/:tagId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const tagId = Number(req.params.tagId);
    await pool.query(
      `DELETE FROM chat_tags WHERE session_id = $1 AND chat_id = $2 AND tag_id = $3`,
      [sess.id, req.params.chatId, tagId]
    );
    emitChatDelta(req, sess.id, req.params.chatId);
    res.json({ ok: true });
  })
);

// ---------------- BULK ----------------
//
// Body: { chatIds: string[], op: "claim"|"release"|"status"|"tag"|"untag",
//         status?, tagId? }
// Wrapped in BEGIN/COMMIT so a single chat's failure rolls the whole batch.

router.post(
  "/chats/bulk",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatIds, op } = req.body || {};
    if (!Array.isArray(chatIds) || chatIds.length === 0 || chatIds.length > 200) {
      return res.status(400).json({ error: "chatIds (1..200) required" });
    }
    const cleanIds = chatIds
      .filter((s) => typeof s === "string")
      .map((s) => s.slice(0, 200));
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const now = Date.now();
      let touched = 0;
      if (op === "claim") {
        const r = await client.query(
          `UPDATE chats
              SET claimed_by_user_id = $2,
                  claimed_at = COALESCE(claimed_at, $3)
            WHERE session_id = $1 AND id = ANY($4::text[])
              AND (claimed_by_user_id IS NULL OR claimed_by_user_id = $2)`,
          [sess.id, req.user.id, now, cleanIds]
        );
        touched = r.rowCount;
      } else if (op === "release") {
        const isAdmin = req.user.role === "admin";
        const r = isAdmin
          ? await client.query(
              `UPDATE chats SET claimed_by_user_id = NULL, claimed_at = NULL
                WHERE session_id = $1 AND id = ANY($2::text[])`,
              [sess.id, cleanIds]
            )
          : await client.query(
              `UPDATE chats SET claimed_by_user_id = NULL, claimed_at = NULL
                WHERE session_id = $1 AND id = ANY($2::text[])
                  AND claimed_by_user_id = $3`,
              [sess.id, cleanIds, req.user.id]
            );
        touched = r.rowCount;
      } else if (op === "status") {
        const status = String(req.body?.status || "");
        if (!VALID_STATUSES.has(status)) {
          throw Object.assign(new Error("invalid status"), { status: 400 });
        }
        const isResolution = status === "resolved" || status === "closed";
        const r = await client.query(
          `UPDATE chats
              SET status = $2,
                  resolved_at = CASE WHEN $3 THEN $4 ELSE NULL END,
                  resolved_by_user_id = CASE WHEN $3 THEN $5 ELSE NULL END
            WHERE session_id = $1 AND id = ANY($6::text[])`,
          [sess.id, status, isResolution, now, req.user.id, cleanIds]
        );
        touched = r.rowCount;
      } else if (op === "tag" || op === "untag") {
        const tagId = Number(req.body?.tagId);
        if (!Number.isFinite(tagId)) {
          throw Object.assign(new Error("tagId required"), { status: 400 });
        }
        if (op === "tag") {
          for (const cid of cleanIds) {
            await client.query(
              `INSERT INTO chat_tags (session_id, chat_id, tag_id, applied_by, applied_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (session_id, chat_id, tag_id) DO NOTHING`,
              [sess.id, cid, tagId, req.user.id, now]
            );
          }
          touched = cleanIds.length;
        } else {
          const r = await client.query(
            `DELETE FROM chat_tags
              WHERE session_id = $1 AND tag_id = $2 AND chat_id = ANY($3::text[])`,
            [sess.id, tagId, cleanIds]
          );
          touched = r.rowCount;
        }
      } else {
        throw Object.assign(new Error("unknown op"), { status: 400 });
      }
      await client.query("COMMIT");
      // Fan out chat:update for each touched chat — outside the transaction
      // so an emit hiccup doesn't roll the data change back.
      for (const cid of cleanIds) emitChatDelta(req, sess.id, cid);
      await collabRecordActivity(sess.id, null, req.user.id, `bulk_${op}`, {
        count: touched,
      }).catch(() => {});
      res.json({ ok: true, touched });
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  })
);

export default router;
