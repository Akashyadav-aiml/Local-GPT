// REST surface for the internal Issues board.
//
//   GET   /api/issues                 list all issues (any authed user; ?status=)
//   POST  /api/issues                 create an issue (any authed user)
//   GET   /api/issues/:id             issue detail + comment thread
//   POST  /api/issues/:id/comments    add a comment (any authed user)
//   PATCH /api/issues/:id             admin only — change status / mark solved / reopen
//
// Every route requires a session; mutations are CSRF-protected. There is
// intentionally NO delete endpoint — nobody can delete issues (per spec).
// Router owns only its own tables; never imports WhatsApp / notification /
// presence code.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";

import {
  listIssues,
  getIssue,
  createIssue,
  addComment,
  adminSetStatus,
} from "./db.js";

const router = express.Router();

function parseId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    const e = new Error("invalid issue id");
    e.status = 400;
    throw e;
  }
  return id;
}

// Board list — visible to everyone in the company.
router.get(
  "/",
  requireAuth(),
  asyncRoute(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const issues = await listIssues({ status });
    res.json({ issues });
  })
);

// Create — admin OR employee.
router.post(
  "/",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const issue = await createIssue(req.user.id, req.body || {});
    res.status(201).json({ issue });
  })
);

// Detail + thread.
router.get(
  "/:id",
  requireAuth(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const issue = await getIssue(id);
    if (!issue) return res.status(404).json({ error: "issue not found" });
    res.json({ issue });
  })
);

// Comment — admin OR employee.
router.post(
  "/:id/comments",
  requireAuth(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const issue = await addComment(id, req.user.id, req.body || {});
    if (!issue) return res.status(404).json({ error: "issue not found" });
    res.status(201).json({ issue });
  })
);

// Status change (Mark Solved / Reopen / In Progress) — admin only.
router.patch(
  "/:id",
  requireAuth(),
  requireCsrf(),
  requireRole("admin"),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id);
    const issue = await adminSetStatus(id, req.user.id, req.body || {});
    if (!issue) return res.status(404).json({ error: "issue not found" });
    res.json({ issue });
  })
);

export default router;
