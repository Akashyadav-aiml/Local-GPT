import { getPool } from "./db.js";
import { hashPassword, validatePasswordPolicy } from "./password.js";
import { audit } from "./audit.js";

export async function bootstrapAdmin() {
  const p = getPool();
  const { rows } = await p.query(
    `SELECT COUNT(*)::int AS n FROM auth_users WHERE role = 'admin' AND enabled = TRUE`
  );
  if (rows[0].n > 0) return { created: false, reason: "admin exists" };

  const user = (process.env.BOOTSTRAP_ADMIN_USER || "").trim();
  const pass = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";
  if (!user || !pass) {
    return { created: false, reason: "BOOTSTRAP_ADMIN_USER / BOOTSTRAP_ADMIN_PASSWORD not set" };
  }
  const policy = validatePasswordPolicy(pass);
  if (policy) {
    return { created: false, reason: `bootstrap password rejected: ${policy}` };
  }
  const hash = await hashPassword(pass);
  const now = Date.now();
  const { rows: ins } = await p.query(
    `INSERT INTO auth_users
       (username, username_lc, password_hash, role, enabled, must_change_password, created_at)
     VALUES ($1,$2,$3,'admin',TRUE,FALSE,$4)
     ON CONFLICT (username_lc) DO NOTHING
     RETURNING id`,
    [user, user.toLowerCase(), hash, now]
  );
  if (!ins[0]) return { created: false, reason: "username already taken" };
  await audit({
    eventType: "bootstrap.admin.created",
    actorUserId: null,
    actorUsername: "system",
    targetUserId: ins[0].id,
    targetUsername: user,
    outcome: "success",
  });
  return { created: true, userId: ins[0].id };
}
