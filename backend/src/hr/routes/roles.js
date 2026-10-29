import express from "express";
import { requireRole } from "../../middleware/requireRole.js";
import { requireCsrf } from "../../middleware/requireCsrf.js";
import { ipOf } from "../../auth/audit.js";
import { listRoles, createRole, updateRole, deleteRole, setRoleMembers } from "../roles.service.js";

// Custom employee roles. Mounted by routes/employees.js at /api/employees/roles
// (after its requireAuth), so roles live only inside the Employees module.
// Reads are open to any signed-in user, like /api/departments; every write is
// admin + CSRF, the same gate as creating or deleting an employee.
const router = express.Router();

function send(res, e) {
  const status = e?.status || 500;
  const body = { error: e?.message || "server error" };
  if (e?.field) body.field = e.field;
  if (status >= 500) console.error("employee roles route error", e);
  res.status(status).json(body);
}

function idParam(req, res) {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "bad id" });
    return null;
  }
  return id;
}

router.get("/", async (_req, res) => {
  try {
    res.json(await listRoles());
  } catch (e) {
    send(res, e);
  }
});

router.post("/", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    res.status(201).json(await createRole({ actor: req.user, sourceIp: ipOf(req), body: req.body || {} }));
  } catch (e) {
    send(res, e);
  }
});

router.patch("/:id", requireRole("admin"), requireCsrf(), async (req, res) => {
  const id = idParam(req, res);
  if (id == null) return;
  try {
    res.json(await updateRole({ id, actor: req.user, sourceIp: ipOf(req), body: req.body || {} }));
  } catch (e) {
    send(res, e);
  }
});

// The role's members (current, not terminated, employees) become exactly
// `employee_ids`; adding someone moves them out of their previous role.
router.put("/:id/members", requireRole("admin"), requireCsrf(), async (req, res) => {
  const id = idParam(req, res);
  if (id == null) return;
  try {
    res.json(await setRoleMembers({ id, actor: req.user, sourceIp: ipOf(req), body: req.body || {} }));
  } catch (e) {
    send(res, e);
  }
});

router.delete("/:id", requireRole("admin"), requireCsrf(), async (req, res) => {
  const id = idParam(req, res);
  if (id == null) return;
  try {
    res.json(await deleteRole({ id, actor: req.user, sourceIp: ipOf(req) }));
  } catch (e) {
    send(res, e);
  }
});

export default router;
