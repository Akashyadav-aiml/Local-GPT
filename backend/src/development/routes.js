// REST surface for the Development task board. Mounted at /api/development.
//
//   GET    /api/development                  { tasks, projects } (any signed-in user)
//   POST   /api/development                  add { title, description?, status?, projectId?, assigneeUserId? }
//   PATCH  /api/development/:id              change any of those keys (moving a card = { status })
//   DELETE /api/development/:id              soft delete: whoever added it, or an admin
//   POST   /api/development/projects         new project { name } (409 project_exists)
//   PATCH  /api/development/projects/:pid    rename { name }
//   DELETE /api/development/projects/:pid    only while it holds no task (409 project_not_empty)
//
// Every route requires a session; mutations are CSRF-protected. Owns only its
// own tables; never imports WhatsApp / notification / presence code.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { asyncRoute } from "../util/httpError.js";

import {
  listTasks,
  listProjects,
  createTask,
  updateTask,
  deleteTask,
  createProject,
  renameProject,
  deleteProject,
} from "./db.js";

const router = express.Router();

function parseId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    const e = new Error("invalid id");
    e.status = 400;
    throw e;
  }
  return id;
}

const TASK_NOT_FOUND = { error: "Task not found", code: "not_found" };
const PROJECT_NOT_FOUND = { error: "Project not found", code: "not_found" };

router.use(requireAuth());

router.get(
  "/",
  asyncRoute(async (_req, res) => {
    const [tasks, projects] = await Promise.all([listTasks(), listProjects()]);
    res.json({ tasks, projects });
  })
);

router.post(
  "/",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const task = await createTask(req.user.id, req.body || {});
    res.status(201).json({ task });
  })
);

// Projects, before /:id.
router.post(
  "/projects",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const project = await createProject(req.user.id, req.body || {});
    res.status(201).json({ project });
  })
);

router.patch(
  "/projects/:pid",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const project = await renameProject(parseId(req.params.pid), req.body || {});
    if (!project) return res.status(404).json(PROJECT_NOT_FOUND);
    res.json({ project });
  })
);

router.delete(
  "/projects/:pid",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    if (!(await deleteProject(parseId(req.params.pid)))) return res.status(404).json(PROJECT_NOT_FOUND);
    res.status(204).end();
  })
);

router.patch(
  "/:id",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const task = await updateTask(parseId(req.params.id), req.body || {});
    if (!task) return res.status(404).json(TASK_NOT_FOUND);
    res.json({ task });
  })
);

router.delete(
  "/:id",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    if (!(await deleteTask(parseId(req.params.id), req.user))) return res.status(404).json(TASK_NOT_FOUND);
    res.status(204).end();
  })
);

export default router;
