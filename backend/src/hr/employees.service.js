import { getPool } from "../auth/db.js";
import { hashPassword, validatePasswordPolicy } from "../auth/password.js";
import { revokeAllForUser } from "../auth/sessions.js";
import { audit } from "../auth/audit.js";
import { deleteTemplate } from "../face/store.js";

const ADMIN_FIELDS = new Set([
  "name",
  "email",
  "phone",
  "job_title",
  "department_id",
  "manager_id",
  "role_id",
  "employment_status",
  "joining_date",
  "bio",
]);

const SELF_FIELDS = new Set(["phone", "bio"]);

export function pickSelfFields(body) {
  const out = {};
  const rejected = [];
  for (const k of Object.keys(body || {})) {
    if (SELF_FIELDS.has(k)) out[k] = body[k];
    else rejected.push(k);
  }
  return { out, rejected };
}

export function pickAdminFields(body) {
  const out = {};
  const rejected = [];
  for (const k of Object.keys(body || {})) {
    if (ADMIN_FIELDS.has(k)) out[k] = body[k];
    else if (k === "photo_url") {
      out.photo_url = body[k];
    } else {
      rejected.push(k);
    }
  }
  return { out, rejected };
}

// `role` is the portal access role (auth_users.role); `role_id/role_name/
// role_color` are the custom Employees-page role (hr_roles).
const EMPLOYEE_COLUMNS = `
  e.id, e.user_id, e.name, e.email, e.phone, e.job_title,
  e.department_id, d.name AS department_name,
  e.manager_id, mgr.name AS manager_name,
  e.role_id, r.name AS role_name, r.color AS role_color,
  e.employment_status, e.joining_date, e.photo_url, e.bio,
  e.created_at, e.updated_at, e.terminated_at,
  u.role AS user_role, u.enabled AS user_enabled, u.username
`;

const BASE_JOIN = `
  FROM hr_employees e
  JOIN auth_users u ON u.id = e.user_id AND u.deleted_at IS NULL
  LEFT JOIN hr_departments d ON d.id = e.department_id
  LEFT JOIN hr_employees mgr ON mgr.id = e.manager_id
  LEFT JOIN hr_roles r ON r.id = e.role_id
`;

function mapRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    user_id: r.user_id,
    username: r.username,
    role: r.user_role,
    user_enabled: r.user_enabled,
    name: r.name,
    email: r.email,
    phone: r.phone,
    job_title: r.job_title,
    department_id: r.department_id,
    department_name: r.department_name,
    manager_id: r.manager_id,
    manager_name: r.manager_name,
    role_id: r.role_id,
    role_name: r.role_name,
    role_color: r.role_color,
    employment_status: r.employment_status,
    joining_date: r.joining_date ? Number(r.joining_date) : null,
    photo_url: r.photo_url,
    bio: r.bio,
    created_at: Number(r.created_at),
    updated_at: Number(r.updated_at),
    terminated_at: r.terminated_at ? Number(r.terminated_at) : null,
  };
}

export async function listEmployees({ canSeeTerminated, departmentId, roleId, managerId, status, q, page, pageSize }) {
  const params = [];
  const where = [];
  if (departmentId) {
    params.push(departmentId);
    where.push(`e.department_id = $${params.length}`);
  }
  if (roleId === "none") {
    where.push(`e.role_id IS NULL`);
  } else if (roleId) {
    params.push(roleId);
    where.push(`e.role_id = $${params.length}`);
  }
  if (managerId) {
    params.push(managerId);
    where.push(`e.manager_id = $${params.length}`);
  }
  let statuses = status?.split(",").map((s) => s.trim()).filter(Boolean);
  // Default view excludes terminated for EVERYONE — including admins. Terminated
  // employees only appear when explicitly requested via the `status` param
  // (e.g. the "Show terminated" toggle sends status=active,on_leave,terminated).
  // Previously admins with no status param fell through to `null` (no filter),
  // which leaked terminated rows into the default list. Soft-delete data is
  // preserved in the DB regardless; this only changes default visibility.
  if (!statuses || statuses.length === 0) statuses = ["active", "on_leave"];
  if (statuses) {
    // Non-admins can never request terminated even if they pass the param.
    if (!canSeeTerminated) statuses = statuses.filter((s) => s !== "terminated");
    if (statuses.length === 0) statuses = ["active", "on_leave"];
    params.push(statuses);
    where.push(`e.employment_status = ANY($${params.length})`);
  }
  if (q) {
    params.push(`%${q.toLowerCase()}%`);
    const n = params.length;
    // Only what the list shows: name, email, role. Job title is no longer
    // edited or shown, so an old title must not make someone match.
    where.push(
      `(LOWER(e.name) LIKE $${n} OR LOWER(e.email) LIKE $${n} OR LOWER(COALESCE(r.name,'')) LIKE $${n})`
    );
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const sizeNum = Math.min(Math.max(Number(pageSize) || 25, 1), 100);
  const pageNum = Math.max(Number(page) || 1, 1);
  const offset = (pageNum - 1) * sizeNum;

  const p = getPool();
  const [items, total] = await Promise.all([
    p.query(
      `SELECT ${EMPLOYEE_COLUMNS} ${BASE_JOIN} ${whereSql}
        ORDER BY e.name ASC LIMIT ${sizeNum} OFFSET ${offset}`,
      params
    ),
    p.query(
      `SELECT COUNT(*)::int AS n
         FROM hr_employees e JOIN auth_users u ON u.id = e.user_id AND u.deleted_at IS NULL
         LEFT JOIN hr_roles r ON r.id = e.role_id
       ${whereSql}`,
      params
    ),
  ]);
  return {
    items: items.rows.map(mapRow),
    page: pageNum,
    page_size: sizeNum,
    total: total.rows[0].n,
  };
}

export async function getEmployeeById(id, { canSeeTerminated }) {
  const { rows } = await getPool().query(
    `SELECT ${EMPLOYEE_COLUMNS} ${BASE_JOIN} WHERE e.id = $1`,
    [id]
  );
  const r = rows[0];
  if (!r) return null;
  if (!canSeeTerminated && r.employment_status === "terminated") return null;
  return mapRow(r);
}

export async function getEmployeeByUserId(userId) {
  const { rows } = await getPool().query(
    `SELECT ${EMPLOYEE_COLUMNS} ${BASE_JOIN} WHERE e.user_id = $1`,
    [userId]
  );
  return mapRow(rows[0]);
}

async function emailTaken(client, emailLc, excludeId = 0) {
  const { rows } = await client.query(
    `SELECT 1 FROM hr_employees
      WHERE email_lc = $1
        AND employment_status <> 'terminated'
        AND id <> $2
      LIMIT 1`,
    [emailLc, excludeId]
  );
  return rows.length > 0;
}

export async function createEmployeeWithUser({ actor, sourceIp, body }) {
  const {
    username,
    password,
    role,
    name,
    email,
    phone = null,
    job_title = null,
    department_id = null,
    manager_id = null,
    role_id = null,
    joining_date = null,
    bio = null,
  } = body || {};

  if (!username || !password || !role || !name || !email) {
    throw httpErr(400, "username, password, role, name, email required");
  }
  if (!["admin", "operator", "viewer"].includes(role)) {
    throw httpErr(400, "role must be admin/operator/viewer", "role");
  }
  const pol = validatePasswordPolicy(password);
  if (pol) throw httpErr(400, pol, "password");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw httpErr(400, "invalid email", "email");
  }
  if (manager_id && department_id == null) {
    // allowed — no constraint
  }
  // joining_date arrives as a millisecond epoch from the frontend (it
  // does `new Date(ymd).getTime()` after a YYYY-MM-DD regex check).
  // Defensive backend check: reject NaN + reject any year outside
  // [1900, 2099]. The previous YYYY=202666 paste bug landed because the
  // frontend cast it to a huge ms value with no upper bound.
  if (joining_date != null && joining_date !== "") {
    const ts = Number(joining_date);
    if (!Number.isFinite(ts)) {
      throw httpErr(400, "joining_date must be a numeric timestamp", "joining_date");
    }
    const year = new Date(ts).getUTCFullYear();
    if (year < 1900 || year > 2099) {
      throw httpErr(400, "joining_date year must be between 1900 and 2099", "joining_date");
    }
  }

  const p = getPool();
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    const usernameLc = String(username).toLowerCase();
    const emailLc = String(email).toLowerCase();

    if (await emailTaken(client, emailLc)) {
      throw httpErr(409, "email already in use by an active employee", "email");
    }
    if (department_id !== null) {
      const dep = await client.query(
        `SELECT id, archived FROM hr_departments WHERE id = $1`,
        [department_id]
      );
      if (!dep.rows[0]) throw httpErr(400, "department_id not found", "department_id");
      if (dep.rows[0].archived) throw httpErr(400, "department is archived", "department_id");
    }
    if (manager_id !== null) {
      const mgr = await client.query(`SELECT id FROM hr_employees WHERE id = $1`, [manager_id]);
      if (!mgr.rows[0]) throw httpErr(400, "manager_id not found", "manager_id");
    }
    if (role_id !== null) {
      if (!Number.isInteger(role_id)) throw httpErr(400, "role_id must be a role id or null", "role_id");
      const r = await client.query(`SELECT id FROM hr_roles WHERE id = $1`, [role_id]);
      if (!r.rows[0]) throw httpErr(400, "role not found", "role_id");
    }

    const hash = await hashPassword(password);
    const now = Date.now();
    const userIns = await client.query(
      `INSERT INTO auth_users
         (username, username_lc, password_hash, role, enabled, must_change_password, created_at)
       VALUES ($1,$2,$3,$4,TRUE,FALSE,$5)
       RETURNING id`,
      [username, usernameLc, hash, role, now]
    );
    const userId = userIns.rows[0].id;

    const empIns = await client.query(
      `INSERT INTO hr_employees
         (user_id, name, email, email_lc, phone, job_title, department_id, manager_id, role_id,
          employment_status, joining_date, bio, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',$10,$11,$12,$13)
       RETURNING id`,
      [userId, name, email, emailLc, phone, job_title, department_id, manager_id, role_id,
       joining_date || null, bio, now, now]
    );
    const employeeId = empIns.rows[0].id;
    await client.query("COMMIT");

    await audit({
      eventType: "employee.created",
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetUserId: userId,
      targetUsername: username,
      sourceIp,
      outcome: "success",
      detail: { employee_id: employeeId, role, department_id, manager_id, role_id },
    });
    return await getEmployeeById(employeeId, { canSeeTerminated: true });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    if (e?.code === "23505") {
      // unique violation on username_lc
      throw httpErr(409, "username already in use", "username");
    }
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Admin edit of an employee. Optional `password` resets the login's password
 * in the same transaction: same policy and hash as account creation, then
 * every session of that login is revoked. Blank/absent password = unchanged.
 * The plaintext is never logged, audited or returned. Returns
 * `{ employee, passwordChanged }`.
 */
export async function updateEmployeeAdmin({ id, actor, sourceIp, body }) {
  const { password, ...profile } = body || {};
  const { out, rejected } = pickAdminFields(profile);
  if (rejected.length) {
    throw httpErr(400, `unknown fields: ${rejected.join(", ")}`);
  }
  if (out.employment_status && !["active", "on_leave"].includes(out.employment_status)) {
    throw httpErr(400, "employment_status via PATCH must be active or on_leave; use /archive to terminate", "employment_status");
  }
  const newPassword = password === undefined || password === null || password === "" ? null : password;
  if (newPassword !== null) {
    const pol = validatePasswordPolicy(newPassword);
    if (pol) throw httpErr(400, pol, "password");
  }

  const p = getPool();
  const existing = await p.query(
    `SELECT e.id, e.user_id, e.employment_status, e.name, e.email, e.phone, e.job_title,
            e.department_id, e.manager_id, e.role_id, e.joining_date, e.bio, e.photo_url,
            u.username
       FROM hr_employees e JOIN auth_users u ON u.id = e.user_id AND u.deleted_at IS NULL
      WHERE e.id = $1`,
    [id]
  );
  const cur = existing.rows[0];
  if (!cur) throw httpErr(404, "not found");
  if (cur.employment_status === "terminated") {
    throw httpErr(409, "cannot edit a terminated employee");
  }

  if (out.name !== undefined && !String(out.name ?? "").trim()) {
    throw httpErr(400, "name required", "name");
  }
  if (out.email !== undefined) {
    if (typeof out.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) {
      throw httpErr(400, "invalid email", "email");
    }
    if (await emailTaken(p, out.email.toLowerCase(), id)) {
      throw httpErr(409, "This email already belongs to another employee.", "email");
    }
  }
  if (out.department_id !== undefined && out.department_id !== null) {
    const d = await p.query(`SELECT id, archived FROM hr_departments WHERE id = $1`, [out.department_id]);
    if (!d.rows[0]) throw httpErr(400, "department_id not found", "department_id");
    if (d.rows[0].archived && d.rows[0].id !== cur.department_id) {
      throw httpErr(400, "department is archived", "department_id");
    }
  }
  if (out.manager_id !== undefined && out.manager_id !== null) {
    if (out.manager_id === id) throw httpErr(409, "employee cannot be their own manager", "manager_id");
    const mgr = await p.query(`SELECT id FROM hr_employees WHERE id = $1`, [out.manager_id]);
    if (!mgr.rows[0]) throw httpErr(400, "manager_id not found", "manager_id");
    if (await wouldCycle(id, out.manager_id)) {
      throw httpErr(409, "manager assignment would create a cycle", "manager_id");
    }
  }
  if (out.role_id !== undefined && out.role_id !== null) {
    if (!Number.isInteger(out.role_id)) throw httpErr(400, "role_id must be a role id or null", "role_id");
    const r = await p.query(`SELECT id FROM hr_roles WHERE id = $1`, [out.role_id]);
    if (!r.rows[0]) throw httpErr(400, "role not found", "role_id");
  }

  // Only what actually differs is written and audited: the edit form sends
  // every field on each save.
  const same = (a, b) => (a ?? null) === null ? (b ?? null) === null : String(a) === String(b ?? "");
  const changed = Object.keys(out).filter((k) => !same(cur[k], out[k]));
  if (!changed.length && newPassword === null) {
    return { employee: await getEmployeeById(id, { canSeeTerminated: true }), passwordChanged: false };
  }

  const sets = [];
  const params = [id];
  for (const k of changed) {
    params.push(out[k]);
    sets.push(`${k} = $${params.length}`);
    if (k === "email") {
      params.push(out.email.toLowerCase());
      sets.push(`email_lc = $${params.length}`);
    }
  }
  params.push(Date.now());
  sets.push(`updated_at = $${params.length}`);
  const hash = newPassword !== null ? await hashPassword(newPassword) : null;

  const client = await p.connect();
  try {
    await client.query("BEGIN");
    await client.query(`UPDATE hr_employees SET ${sets.join(", ")} WHERE id = $1`, params);
    if (hash) {
      await client.query(
        `UPDATE auth_users SET password_hash = $2, must_change_password = FALSE WHERE id = $1`,
        [cur.user_id, hash]
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    // ux_hr_employees_email_active: another save took the email meanwhile.
    if (e?.code === "23505") throw httpErr(409, "This email already belongs to another employee.", "email");
    throw e;
  } finally {
    client.release();
  }

  if (hash) {
    await revokeAllForUser(cur.user_id);
    // A fresh password also clears a login lockout, as /api/users reset does.
    await p.query(`DELETE FROM auth_login_attempts WHERE username_lc = LOWER($1)`, [cur.username]);
  }
  if (changed.length) {
    await audit({
      eventType: "employee.updated",
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetUserId: cur.user_id,
      targetUsername: cur.username,
      sourceIp,
      outcome: "success",
      detail: { employee_id: id, changed },
    });
  }
  if (hash) {
    await audit({
      eventType: "user.password_reset",
      actorUserId: actor.id,
      actorUsername: actor.username,
      targetUserId: cur.user_id,
      targetUsername: cur.username,
      sourceIp,
      outcome: "success",
      detail: { via: "employee.edit", sessions_revoked: true },
    });
  }
  return { employee: await getEmployeeById(id, { canSeeTerminated: true }), passwordChanged: !!hash };
}

export async function updateOwnProfile({ actor, sourceIp, body }) {
  const { out, rejected } = pickSelfFields(body);
  if (rejected.length) {
    throw httpErr(403, `cannot self-edit: ${rejected.join(", ")}`, null, "role_denied");
  }
  const p = getPool();
  const { rows } = await p.query(
    `SELECT id FROM hr_employees WHERE user_id = $1`,
    [actor.id]
  );
  if (!rows[0]) throw httpErr(404, "no employee profile for current user");
  const id = rows[0].id;

  const sets = [];
  const params = [id];
  for (const [k, v] of Object.entries(out)) {
    params.push(v);
    sets.push(`${k} = $${params.length}`);
  }
  if (sets.length === 0) return await getEmployeeById(id, { canSeeTerminated: true });
  params.push(Date.now());
  sets.push(`updated_at = $${params.length}`);
  await p.query(`UPDATE hr_employees SET ${sets.join(", ")} WHERE id = $1`, params);

  await audit({
    eventType: "employee.self_updated",
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetUserId: actor.id,
    sourceIp,
    outcome: "success",
    detail: { changed: Object.keys(out) },
  });
  return await getEmployeeById(id, { canSeeTerminated: true });
}

export async function setOwnPhotoUrl({ actor, photoUrl }) {
  const p = getPool();
  const { rows } = await p.query(
    `UPDATE hr_employees SET photo_url = $2, updated_at = $3
       WHERE user_id = $1
       RETURNING id`,
    [actor.id, photoUrl, Date.now()]
  );
  if (!rows[0]) return null;
  return await getEmployeeById(rows[0].id, { canSeeTerminated: true });
}

export async function archiveEmployee({ id, actor, sourceIp }) {
  const p = getPool();
  const { rows } = await p.query(
    `SELECT e.id, e.user_id, e.employment_status, u.role, u.enabled, u.username
       FROM hr_employees e JOIN auth_users u ON u.id = e.user_id
      WHERE e.id = $1`,
    [id]
  );
  const e = rows[0];
  if (!e) throw httpErr(404, "not found");
  if (e.employment_status === "terminated") return await getEmployeeById(id, { canSeeTerminated: true });
  if (e.role === "admin" && e.enabled) {
    const { rows: c } = await p.query(
      `SELECT COUNT(*)::int AS n FROM auth_users WHERE role='admin' AND enabled=TRUE`
    );
    if (c[0].n <= 1) throw httpErr(409, "cannot archive the last enabled admin");
  }
  const now = Date.now();
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE hr_employees SET employment_status='terminated', terminated_at=$2, updated_at=$2 WHERE id=$1`,
      [id, now]
    );
    await client.query(
      `UPDATE auth_users SET enabled=FALSE, disabled_at=$2 WHERE id=$1`,
      [e.user_id, now]
    );
    await client.query("COMMIT");
  } catch (err) {
    try { await client.query("ROLLBACK"); } catch {}
    throw err;
  } finally {
    client.release();
  }
  await revokeAllForUser(e.user_id);
  await audit({
    eventType: "employee.archived",
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetUserId: e.user_id,
    targetUsername: e.username,
    sourceIp,
    outcome: "success",
  });
  await audit({
    eventType: "user.disabled",
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetUserId: e.user_id,
    targetUsername: e.username,
    sourceIp,
    outcome: "success",
    detail: { reason: "employee.archived cascade" },
  });
  return await getEmployeeById(id, { canSeeTerminated: true });
}

/**
 * Permanently deletes a terminated employee from the portal so the same
 * username (and email) can be used for a new employee. Nothing is
 * hard-deleted: a hard DELETE on auth_users would cascade away their issues,
 * comments and any WhatsApp session they own. Instead the login is renamed to
 * `<username>~deleted-<id>`, which frees the unique username, and stamped
 * `deleted_at`, which hides it from every list. Chats, notes and audit rows
 * keep pointing at the same user id.
 */
export async function deleteTerminatedEmployee({ id, actor, sourceIp }) {
  const p = getPool();
  const { rows } = await p.query(
    `SELECT e.id, e.user_id, e.employment_status, u.username, u.deleted_at
       FROM hr_employees e JOIN auth_users u ON u.id = e.user_id
      WHERE e.id = $1`,
    [id]
  );
  const e = rows[0];
  if (!e || e.deleted_at) throw httpErr(404, "not found");
  if (e.employment_status !== "terminated") throw httpErr(409, "terminate the employee first", null, "not_terminated");

  const tombstone = `${e.username}~deleted-${e.user_id}`;
  await p.query(
    `UPDATE auth_users SET username = $2, username_lc = $3, enabled = FALSE, deleted_at = $4 WHERE id = $1`,
    [e.user_id, tombstone, tombstone.toLowerCase(), Date.now()]
  );
  await revokeAllForUser(e.user_id);
  // Biometric data goes with the login: the face template is never kept for a deleted employee.
  await deleteTemplate(e.user_id);
  await audit({
    eventType: "employee.deleted",
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetUserId: e.user_id,
    targetUsername: e.username,
    sourceIp,
    outcome: "success",
    detail: { releasedUsername: e.username },
  });
}

export async function linkExistingUser({ actor, sourceIp, body }) {
  const { user_id, name, email, phone = null, job_title = null,
          department_id = null, manager_id = null, joining_date = null } = body || {};
  if (!user_id || !name || !email) throw httpErr(400, "user_id, name, email required");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw httpErr(400, "invalid email", "email");
  if (joining_date != null && joining_date !== "") {
    const ts = Number(joining_date);
    if (!Number.isFinite(ts)) {
      throw httpErr(400, "joining_date must be a numeric timestamp", "joining_date");
    }
    const year = new Date(ts).getUTCFullYear();
    if (year < 1900 || year > 2099) {
      throw httpErr(400, "joining_date year must be between 1900 and 2099", "joining_date");
    }
  }
  const p = getPool();
  const u = await p.query(`SELECT id, username FROM auth_users WHERE id = $1`, [user_id]);
  if (!u.rows[0]) throw httpErr(404, "user_id does not exist");
  const exists = await p.query(`SELECT id FROM hr_employees WHERE user_id = $1`, [user_id]);
  if (exists.rows[0]) throw httpErr(409, "user already has an employee row");
  const emailLc = email.toLowerCase();
  if (await emailTaken(p, emailLc)) throw httpErr(409, "email already in use", "email");
  const now = Date.now();
  const ins = await p.query(
    `INSERT INTO hr_employees
       (user_id, name, email, email_lc, phone, job_title, department_id, manager_id,
        employment_status, joining_date, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'active',$9,$10,$10)
     RETURNING id`,
    [user_id, name, email, emailLc, phone, job_title, department_id, manager_id, joining_date, now]
  );
  await audit({
    eventType: "employee.link_existing_user",
    actorUserId: actor.id,
    actorUsername: actor.username,
    targetUserId: user_id,
    targetUsername: u.rows[0].username,
    sourceIp,
    outcome: "success",
  });
  return await getEmployeeById(ins.rows[0].id, { canSeeTerminated: true });
}

export async function wouldCycle(employeeId, proposedManagerId) {
  if (!proposedManagerId) return false;
  if (proposedManagerId === employeeId) return true;
  let cur = proposedManagerId;
  const seen = new Set();
  for (let i = 0; i < 1024; i++) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    if (cur === employeeId) return true;
    const { rows } = await getPool().query(
      `SELECT manager_id FROM hr_employees WHERE id = $1`,
      [cur]
    );
    const next = rows[0]?.manager_id;
    if (!next) return false;
    cur = next;
  }
  return true;
}

function httpErr(status, message, field = null, code = null) {
  const err = new Error(message);
  err.status = status;
  err.field = field;
  err.code = code;
  return err;
}
