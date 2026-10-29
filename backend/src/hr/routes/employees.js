import express from "express";
import multer from "multer";
import path from "path";
import os from "os";
import { requireAuth } from "../../middleware/requireAuth.js";
import { requireRole } from "../../middleware/requireRole.js";
import { requireCsrf } from "../../middleware/requireCsrf.js";
import { ipOf, audit } from "../../auth/audit.js";
import {
  listEmployees,
  getEmployeeById,
  getEmployeeByUserId,
  createEmployeeWithUser,
  updateEmployeeAdmin,
  updateOwnProfile,
  archiveEmployee,
  deleteTerminatedEmployee,
  linkExistingUser,
  setOwnPhotoUrl,
} from "../employees.service.js";
import { processUpload, resolvePhotoForUser } from "../photo.service.js";
import {
  listForUser as listActivityForUser,
  aggregatesForUser,
  onlineMinutesToday,
} from "../activity.js";
import { getPool } from "../../auth/db.js";
import { getPresenceLog } from "../../presence/db.js";
import rolesRouter from "./roles.js";

const router = express.Router();
router.use(requireAuth());
// Custom roles live under the Employees module only. Mounted before the
// `/:id` routes, which would otherwise take "roles" as an employee id.
router.use("/roles", rolesRouter);

const upload = multer({ dest: path.join(os.tmpdir(), "hr-uploads"), limits: { fileSize: 4 * 1024 * 1024 } });

function send(res, e) {
  const status = e?.status || 500;
  const body = { error: e?.message || "server error" };
  if (e?.field) body.field = e.field;
  if (e?.code) body.code = e.code;
  if (status >= 500) console.error("employees route error", e);
  res.status(status).json(body);
}

router.get("/", async (req, res) => {
  try {
    const r = await listEmployees({
      canSeeTerminated: req.user.role === "admin",
      departmentId: req.query.department_id ? Number(req.query.department_id) : null,
      // A role id, or "none" for employees without a role.
      roleId: req.query.role_id === "none" ? "none" : req.query.role_id ? Number(req.query.role_id) : null,
      managerId: req.query.manager_id ? Number(req.query.manager_id) : null,
      status: req.query.status ? String(req.query.status) : null,
      q: req.query.q ? String(req.query.q) : null,
      page: req.query.page,
      pageSize: req.query.page_size,
    });
    res.json(r);
  } catch (e) {
    send(res, e);
  }
});

router.get("/me", async (req, res) => {
  try {
    const me = await getEmployeeByUserId(req.user.id);
    if (!me) return res.status(404).json({ error: "no employee profile" });
    res.json(me);
  } catch (e) {
    send(res, e);
  }
});

router.patch("/me", requireCsrf(), async (req, res) => {
  try {
    const r = await updateOwnProfile({ actor: req.user, sourceIp: ipOf(req), body: req.body || {} });
    res.json(r);
  } catch (e) {
    if (e.code === "role_denied") {
      audit({
        eventType: "role.denied",
        actorUserId: req.user.id,
        actorUsername: req.user.username,
        sourceIp: ipOf(req),
        outcome: "failure",
        detail: { method: req.method, path: req.originalUrl, reason: e.message },
      }).catch(() => {});
    }
    send(res, e);
  }
});

router.post("/me/photo", requireCsrf(), upload.single("photo"), async (req, res) => {
  try {
    const result = await processUpload({ userId: req.user.id, file: req.file });
    const updated = await setOwnPhotoUrl({ actor: req.user, photoUrl: result.relativePath });
    if (!updated) return res.status(404).json({ error: "no employee profile" });
    await audit({
      eventType: "employee.photo_uploaded",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      targetUserId: req.user.id,
      sourceIp: ipOf(req),
      outcome: "success",
    });
    res.json(updated);
  } catch (e) {
    send(res, e);
  }
});

router.get("/:userId/photo", async (req, res) => {
  const userId = Number(req.params.userId);
  if (!Number.isInteger(userId)) return res.status(400).json({ error: "bad id" });
  const f = await resolvePhotoForUser(userId);
  if (!f) return res.status(404).json({ error: "no photo" });
  res.setHeader("Content-Type", f.mime);
  res.setHeader("Cache-Control", "private, max-age=60");
  res.sendFile(f.diskPath);
});

router.get("/:id", async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
    const e = await getEmployeeById(id, { canSeeTerminated: req.user.role === "admin" });
    if (!e) return res.status(404).json({ error: "not found" });
    res.json(e);
  } catch (e) {
    send(res, e);
  }
});

router.get("/:id/activity", requireRole("admin"), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });

    const emp = await getEmployeeById(id, { canSeeTerminated: true });
    if (!emp) return res.status(404).json({ error: "not found" });
    const userId = emp.user_id;

    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const sinceMs = req.query.since ? Number(req.query.since) : null;
    const weekMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const windowStart = sinceMs && Number.isFinite(sinceMs) ? sinceMs : weekMs;

    const p = getPool();

    const [activityRows, presenceRows, auditRows, aggs, onlineMins, userRow] = await Promise.all([
      listActivityForUser(userId, { sinceMs: windowStart, limit }),
      getPresenceLog(userId, { from: windowStart, limit }),
      p.query(
        `SELECT id, ts, event_type, outcome, source_ip, detail_json,
                actor_user_id, actor_username, target_user_id, target_username
           FROM audit_log
          WHERE (actor_user_id = $1 OR target_user_id = $1)
            AND ts >= $2
          ORDER BY ts DESC
          LIMIT $3`,
        [userId, windowStart, limit]
      ),
      aggregatesForUser(userId),
      onlineMinutesToday(userId),
      p.query(
        `SELECT id, username, role, enabled, must_change_password,
                last_login_at, previous_login_at, last_login_ip
           FROM auth_users WHERE id = $1`,
        [userId]
      ),
    ]);

    const events = [];

    for (const r of activityRows) {
      events.push({
        ts: r.ts,
        kind: r.kind,
        source: "activity",
        detail: r.detail,
      });
    }

    for (const r of presenceRows) {
      events.push({
        ts: r.started_at,
        kind: `presence.${r.status}`,
        source: "presence",
        detail: {
          status: r.status,
          started_at: r.started_at,
          ended_at: r.ended_at,
          source: r.source,
        },
      });
    }

    for (const r of auditRows.rows) {
      events.push({
        ts: Number(r.ts),
        kind: r.event_type,
        source: "audit",
        outcome: r.outcome,
        detail: {
          actor_user_id: r.actor_user_id,
          actor_username: r.actor_username,
          target_user_id: r.target_user_id,
          target_username: r.target_username,
          source_ip: r.source_ip,
          ...(r.detail_json || {}),
        },
      });
    }

    events.sort((a, b) => b.ts - a.ts);
    const trimmed = events.slice(0, limit);

    const u = userRow.rows[0] || {};

    res.json({
      employee: {
        id: emp.id,
        user_id: emp.user_id,
        username: emp.username,
        name: emp.name,
        role: emp.role,
        department_name: emp.department_name,
        job_title: emp.job_title,
        employment_status: emp.employment_status,
        photo_url: emp.photo_url,
      },
      session: {
        last_login_at: u.last_login_at ? Number(u.last_login_at) : null,
        previous_login_at: u.previous_login_at ? Number(u.previous_login_at) : null,
        last_login_ip: u.last_login_ip || null,
        enabled: !!u.enabled,
        must_change_password: !!u.must_change_password,
      },
      aggregates: {
        ...aggs,
        onlineMinutesToday: onlineMins,
      },
      window: { since: windowStart, until: Date.now(), limit },
      events: trimmed,
    });
  } catch (e) {
    send(res, e);
  }
});

router.post("/", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const r = await createEmployeeWithUser({ actor: req.user, sourceIp: ipOf(req), body: req.body || {} });
    res.status(201).json(r);
  } catch (e) {
    send(res, e);
  }
});

router.patch("/:id", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
    const r = await updateEmployeeAdmin({ id, actor: req.user, sourceIp: ipOf(req), body: req.body || {} });
    // A new password revoked every session of that login (service); also
    // close their open sockets so a recovered socket can't outlive the
    // revoke, as /api/users does. Best-effort.
    if (r.passwordChanged) {
      try {
        req.app.get("io")?.in(`user:${r.employee.user_id}`).disconnectSockets(true);
      } catch (err) {
        console.error("employee password reset disconnectSockets fail:", err.message);
      }
    }
    res.json(r.employee);
  } catch (e) {
    send(res, e);
  }
});

router.post("/:id/archive", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
    const r = await archiveEmployee({ id, actor: req.user, sourceIp: ipOf(req) });
    res.json(r);
  } catch (e) {
    send(res, e);
  }
});

// Terminated employees only: frees their username/email for a new employee and
// hides them everywhere; history is kept (see deleteTerminatedEmployee).
router.delete("/:id", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
    await deleteTerminatedEmployee({ id, actor: req.user, sourceIp: ipOf(req) });
    res.status(204).end();
  } catch (e) {
    send(res, e);
  }
});

router.post("/link-existing-user", requireRole("admin"), requireCsrf(), async (req, res) => {
  try {
    const r = await linkExistingUser({ actor: req.user, sourceIp: ipOf(req), body: req.body || {} });
    res.status(201).json(r);
  } catch (e) {
    send(res, e);
  }
});

export default router;
