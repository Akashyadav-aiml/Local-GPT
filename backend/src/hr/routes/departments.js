import express from "express";
import { requireAuth } from "../../middleware/requireAuth.js";
import { requireRole } from "../../middleware/requireRole.js";
import { requireCsrf } from "../../middleware/requireCsrf.js";
import { ipOf } from "../../auth/audit.js";
import {
  listDepartments,
  createDepartment,
  renameDepartment,
  archiveDepartment,
} from "../departments.service.js";

const router = express.Router();
router.use(requireAuth());

function send(res, e) {
  const status = e?.status || 500;
  const body = { error: e?.message || "server error" };
  if (e?.field) body.field = e.field;
  if (status >= 500) console.error("departments route error", e);
  res.status(status).json(body);
}

router.get("/", async (req, res) => {
  try {
    const list = await listDepartments({
      includeArchived: req.query.include_archived === "true" || req.query.include_archived === "1",
    });
    res.json(list);
  } catch (e) {
    send(res, e);
  }
});

router.post("/", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const r = await createDepartment({ actor: req.user, sourceIp: ipOf(req), name: req.body?.name });
    res.status(201).json(r);
  } catch (e) {
    send(res, e);
  }
});

router.patch("/:id", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
    const r = await renameDepartment({ id, actor: req.user, sourceIp: ipOf(req), name: req.body?.name });
    res.json(r);
  } catch (e) {
    send(res, e);
  }
});

router.post("/:id/archive", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
    const r = await archiveDepartment({ id, actor: req.user, sourceIp: ipOf(req) });
    res.json(r);
  } catch (e) {
    send(res, e);
  }
});

export default router;
