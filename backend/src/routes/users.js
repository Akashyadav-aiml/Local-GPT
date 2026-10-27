import express from "express";
import { getPool } from "../auth/db.js";
import { audit, ipOf } from "../auth/audit.js";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireRole } from "../middleware/requireRole.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { revokeAllForUser } from "../auth/sessions.js";
import { generateTempPassword, hashPassword } from "../auth/password.js";

const router = express.Router();
router.use(requireAuth());
router.use(requireRole("admin"));

// Close every Socket.IO connection a target user has open so revoked
// sessions cannot keep receiving wa:<sessionId> broadcasts (a recovered
// socket would otherwise bypass cookie re-check until the next full
// handshake). Best-effort — failing to disconnect must not block the
// admin operation that triggered the revoke.
function disconnectUserSockets(req, userId) {
  try {
    const io = req.app.get("io");
    if (io) io.in(`user:${userId}`).disconnectSockets(true);
  } catch (e) {
    console.error("admin disconnectSockets fail:", e.message);
  }
}

router.get("/", async (_req, res) => {
  const { rows } = await getPool().query(
    `SELECT id, username, role, enabled, must_change_password,
            created_at, last_login_at, disabled_at
       FROM auth_users
      WHERE deleted_at IS NULL
      ORDER BY id ASC`
  );
  res.json(rows);
});

async function countEnabledAdmins() {
  const { rows } = await getPool().query(
    `SELECT COUNT(*)::int AS n FROM auth_users WHERE role = 'admin' AND enabled = TRUE`
  );
  return rows[0].n;
}

router.patch("/:id", requireCsrf(), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
  const ip = ipOf(req);
  const { role } = req.body || {};
  if (!["admin", "operator", "viewer"].includes(role)) {
    return res.status(400).json({ error: "role must be admin/operator/viewer" });
  }
  const p = getPool();
  const { rows } = await p.query(
    `SELECT id, username, role, enabled FROM auth_users WHERE id = $1`,
    [id]
  );
  const u = rows[0];
  if (!u) return res.status(404).json({ error: "not found" });
  if (u.role === "admin" && role !== "admin" && u.enabled) {
    const n = await countEnabledAdmins();
    if (n <= 1) return res.status(409).json({ error: "cannot demote the last enabled admin" });
  }
  await p.query(`UPDATE auth_users SET role = $2 WHERE id = $1`, [id, role]);
  await revokeAllForUser(id);
  disconnectUserSockets(req, id);
  await audit({
    eventType: "user.role_changed",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetUserId: id,
    targetUsername: u.username,
    sourceIp: ip,
    outcome: "success",
    detail: { from: u.role, to: role },
  });
  res.json({ ok: true });
});

router.post("/:id/disable", requireCsrf(), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
  const ip = ipOf(req);
  const p = getPool();
  const { rows } = await p.query(
    `SELECT id, username, role, enabled FROM auth_users WHERE id = $1`,
    [id]
  );
  const u = rows[0];
  if (!u) return res.status(404).json({ error: "not found" });
  if (!u.enabled) return res.json({ ok: true, already: true });
  if (u.role === "admin") {
    const n = await countEnabledAdmins();
    if (n <= 1) return res.status(409).json({ error: "cannot disable the last enabled admin" });
  }
  await p.query(
    `UPDATE auth_users SET enabled = FALSE, disabled_at = $2 WHERE id = $1`,
    [id, Date.now()]
  );
  await revokeAllForUser(id);
  disconnectUserSockets(req, id);
  await audit({
    eventType: "user.disabled",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetUserId: id,
    targetUsername: u.username,
    sourceIp: ip,
    outcome: "success",
  });
  res.json({ ok: true });
});

router.post("/:id/reset-password", requireCsrf(), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: "bad id" });
  const ip = ipOf(req);
  const p = getPool();
  const { rows } = await p.query(
    `SELECT id, username, enabled FROM auth_users WHERE id = $1`,
    [id]
  );
  const u = rows[0];
  if (!u) return res.status(404).json({ error: "not found" });
  if (!u.enabled) return res.status(409).json({ error: "user disabled" });

  const tempPassword = generateTempPassword();
  const hash = await hashPassword(tempPassword);
  await p.query(
    `UPDATE auth_users
        SET password_hash = $2,
            must_change_password = FALSE
      WHERE id = $1`,
    [id, hash]
  );
  await revokeAllForUser(id);
  disconnectUserSockets(req, id);
  await p.query(
    `DELETE FROM auth_login_attempts WHERE username_lc = LOWER($1)`,
    [u.username]
  );
  await audit({
    eventType: "user.password_reset",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetUserId: id,
    targetUsername: u.username,
    sourceIp: ip,
    outcome: "success",
  });

  res.json({
    ok: true,
    tempPassword,
    mustChange: false,
    username: u.username,
  });
});

router.get("/audit", async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const eventType = req.query.event_type ? String(req.query.event_type) : null;
  const params = [];
  const where = [];
  if (eventType) {
    params.push(eventType);
    where.push(`event_type = $${params.length}`);
  }
  const sql = `SELECT id, ts, event_type, actor_user_id, actor_username, target_user_id, target_username,
                      source_ip, outcome, detail_json
                 FROM audit_log
                ${where.length ? "WHERE " + where.join(" AND ") : ""}
                ORDER BY ts DESC
                LIMIT ${limit}`;
  const { rows } = await getPool().query(sql, params);
  await audit({
    eventType: "audit.viewed",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    sourceIp: ipOf(req),
    outcome: "success",
  });
  res.json(rows);
});

export default router;
