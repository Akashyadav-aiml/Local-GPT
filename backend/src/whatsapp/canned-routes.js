// Canned replies (Phase 2B).
//
// Per-session + per-user OR shared. A row with user_id = NULL is visible
// to every agent in the same session (admin-curated org templates). A
// row with user_id = req.user.id is private.
//
//   GET    /api/wa/company/canned       — all canned replies visible to me
//   POST   /api/wa/company/canned       — create (user_id from session, or
//                                          NULL for shared if admin opts in)
//   PATCH  /api/wa/company/canned/:id   — owner OR admin
//   DELETE /api/wa/company/canned/:id   — owner OR admin
//
// Composer uses these via a /shortcut popover (matched on prefix).

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";

import { pool } from "../../db.js";
import { getCompanySession } from "./db.js";

const router = express.Router();

async function loadCompanySession(req, res, next) {
  try {
    const sess = await getCompanySession();
    if (!sess) return res.status(503).json({ error: "company WhatsApp not paired" });
    req.companySession = sess;
    next();
  } catch (e) {
    next(e);
  }
}

function rowToApi(r) {
  return {
    id: Number(r.id),
    shortcut: r.shortcut,
    body: r.body,
    mediaUrl: r.media_url || null,
    userId: r.user_id ?? null,
    shared: r.user_id == null,
    usageCount: Number(r.usage_count) || 0,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

router.get(
  "/",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT id, shortcut, body, media_url, user_id, usage_count, created_at, updated_at
         FROM canned_replies
        WHERE session_id = $1 AND (user_id IS NULL OR user_id = $2)
        ORDER BY shortcut ASC`,
      [req.companySession.id, req.user.id]
    );
    res.json(rows.map(rowToApi));
  })
);

router.post(
  "/",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const body = String(req.body?.body || "").trim();
    const shortcut = String(req.body?.shortcut || "").trim().replace(/^\/+/, "");
    const shared = !!req.body?.shared;
    if (!body || !shortcut) {
      const e = new Error("body and shortcut required");
      e.status = 400;
      throw e;
    }
    if (body.length > 4000 || shortcut.length > 60) {
      const e = new Error("too long");
      e.status = 413;
      throw e;
    }
    if (shared && req.user.role !== "admin") {
      const e = new Error("only admins can create shared canned replies");
      e.status = 403;
      throw e;
    }
    const now = Date.now();
    const { rows } = await pool.query(
      `INSERT INTO canned_replies
         (session_id, user_id, shortcut, body, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5)
       RETURNING id, shortcut, body, media_url, user_id, usage_count, created_at, updated_at`,
      [req.companySession.id, shared ? null : req.user.id, shortcut, body, now]
    );
    res.status(201).json(rowToApi(rows[0]));
  })
);

router.patch(
  "/:id",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const isAdmin = req.user.role === "admin";
    const patch = req.body || {};
    const sets = [];
    const params = [req.companySession.id, id];
    if (typeof patch.body === "string") {
      params.push(patch.body.slice(0, 4000));
      sets.push(`body = $${params.length}`);
    }
    if (typeof patch.shortcut === "string") {
      params.push(patch.shortcut.replace(/^\/+/, "").slice(0, 60));
      sets.push(`shortcut = $${params.length}`);
    }
    if (!sets.length) {
      return res.status(400).json({ error: "nothing to update" });
    }
    params.push(Date.now());
    sets.push(`updated_at = $${params.length}`);
    const ownerClause = isAdmin
      ? ""
      : ` AND (user_id = ${Number(req.user.id)})`;
    const r = await pool.query(
      `UPDATE canned_replies SET ${sets.join(", ")}
        WHERE session_id = $1 AND id = $2 ${ownerClause}
        RETURNING id, shortcut, body, media_url, user_id, usage_count, created_at, updated_at`,
      params
    );
    if (r.rowCount === 0) {
      return res.status(404).json({ error: "not_found_or_forbidden" });
    }
    res.json(rowToApi(r.rows[0]));
  })
);

router.delete(
  "/:id",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    const isAdmin = req.user.role === "admin";
    const r = isAdmin
      ? await pool.query(
          `DELETE FROM canned_replies WHERE session_id = $1 AND id = $2`,
          [req.companySession.id, id]
        )
      : await pool.query(
          `DELETE FROM canned_replies WHERE session_id = $1 AND id = $2 AND user_id = $3`,
          [req.companySession.id, id, req.user.id]
        );
    if (r.rowCount === 0) {
      return res.status(404).json({ error: "not_found_or_forbidden" });
    }
    res.json({ ok: true });
  })
);

// Bump usage_count on send-with-canned (frontend POSTs this after pasting a
// canned body). Best-effort — failure here doesn't roll the send back.
router.post(
  "/:id/use",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const id = Number(req.params.id);
    await pool.query(
      `UPDATE canned_replies
          SET usage_count = usage_count + 1, updated_at = $3
        WHERE session_id = $1 AND id = $2`,
      [req.companySession.id, id, Date.now()]
    ).catch(() => {});
    res.json({ ok: true });
  })
);

export default router;
