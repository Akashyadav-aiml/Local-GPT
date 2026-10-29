import { getPool } from "../auth/db.js";
import { audit } from "../auth/audit.js";

// Custom employee roles (hr_roles). A label for the Employees page only: it is
// not the portal access role (auth_users.role) and grants nothing.

// Same palette as chat tags (support-routes.js TAG_COLORS); the frontend maps
// each name to token classes, so no colour value is ever stored as hex.
export const ROLE_COLORS = new Set(["gray", "red", "orange", "yellow", "green", "blue", "purple", "pink"]);

const NAME_MAX = 60;
const DESCRIPTION_MAX = 200;

function httpErr(status, message, field = null) {
  const err = new Error(message);
  err.status = status;
  err.field = field;
  return err;
}

function cleanName(name) {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (!trimmed) throw httpErr(400, "name required", "name");
  if (trimmed.length > NAME_MAX) throw httpErr(400, `name must be at most ${NAME_MAX} characters`, "name");
  return trimmed;
}

function cleanDescription(description) {
  if (description == null) return null;
  if (typeof description !== "string") throw httpErr(400, "description must be text", "description");
  const trimmed = description.trim();
  if (trimmed.length > DESCRIPTION_MAX) {
    throw httpErr(400, `description must be at most ${DESCRIPTION_MAX} characters`, "description");
  }
  return trimmed || null;
}

function cleanColor(color) {
  if (color == null || color === "") return null;
  if (!ROLE_COLORS.has(color)) throw httpErr(400, "invalid color", "color");
  return color;
}

function mapRole(r) {
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    color: r.color,
    created_at: Number(r.created_at),
    created_by: r.created_by,
    employee_count: r.employee_count ?? 0,
  };
}

// employee_count = every employee row still in the portal (terminated
// included), i.e. exactly the rows a delete would unassign.
const ROLE_SELECT = `
  SELECT r.id, r.name, r.description, r.color, r.created_at, r.created_by,
         (SELECT COUNT(*)::int
            FROM hr_employees e JOIN auth_users u ON u.id = e.user_id AND u.deleted_at IS NULL
           WHERE e.role_id = r.id) AS employee_count
    FROM hr_roles r
`;

export async function listRoles() {
  const { rows } = await getPool().query(`${ROLE_SELECT} ORDER BY r.name_lc ASC`);
  return rows.map(mapRole);
}

export async function getRole(id) {
  const { rows } = await getPool().query(`${ROLE_SELECT} WHERE r.id = $1`, [id]);
  return rows[0] ? mapRole(rows[0]) : null;
}

function cleanEmployeeIds(ids) {
  if (ids == null) return [];
  if (!Array.isArray(ids) || ids.length > 500 || !ids.every((n) => Number.isInteger(n) && n > 0)) {
    throw httpErr(400, "employee_ids must be a list of employee ids", "employee_ids");
  }
  return [...new Set(ids)];
}

/**
 * Make `ids` exactly the role's members among current (not terminated)
 * employees, inside the caller's transaction. An employee has one role, so
 * adding someone moves them from their old role. Terminated employees keep
 * whatever role they had (the picker doesn't list them). Returns the ids
 * added and removed.
 */
async function setMembers(client, roleId, ids, now) {
  if (ids.length) {
    const { rows } = await client.query(
      `SELECT e.id FROM hr_employees e
         JOIN auth_users u ON u.id = e.user_id AND u.deleted_at IS NULL
        WHERE e.id = ANY($1) AND e.employment_status <> 'terminated'`,
      [ids]
    );
    if (rows.length !== ids.length) throw httpErr(400, "unknown or terminated employee in employee_ids", "employee_ids");
  }
  const removed = await client.query(
    `UPDATE hr_employees SET role_id = NULL, updated_at = $3
      WHERE role_id = $1 AND employment_status <> 'terminated' AND NOT (id = ANY($2))
      RETURNING id`,
    [roleId, ids, now]
  );
  const added = await client.query(
    `UPDATE hr_employees SET role_id = $1, updated_at = $3
      WHERE id = ANY($2) AND role_id IS DISTINCT FROM $1
      RETURNING id`,
    [roleId, ids, now]
  );
  return { added: added.rows.map((r) => r.id), removed: removed.rows.map((r) => r.id) };
}

export async function createRole({ actor, sourceIp, body }) {
  const name = cleanName(body?.name);
  const description = cleanDescription(body?.description);
  const color = cleanColor(body?.color);
  const employeeIds = cleanEmployeeIds(body?.employee_ids);
  const client = await getPool().connect();
  let id;
  let members = { added: [], removed: [] };
  try {
    await client.query("BEGIN");
    const now = Date.now();
    const { rows } = await client.query(
      `INSERT INTO hr_roles (name, name_lc, description, color, created_at, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [name, name.toLowerCase(), description, color, now, actor.id]
    );
    id = rows[0].id;
    if (employeeIds.length) members = await setMembers(client, id, employeeIds, now);
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    if (e.code === "23505") throw httpErr(409, "a role with that name already exists", "name");
    throw e;
  } finally {
    client.release();
  }
  await audit({
    eventType: "employee_role.created",
    actorUserId: actor.id,
    actorUsername: actor.username,
    sourceIp,
    outcome: "success",
    detail: { role_id: id, name, color, added: members.added },
  });
  return getRole(id);
}

/** PUT /roles/:id/members — the role's current members become exactly `employee_ids`. */
export async function setRoleMembers({ id, actor, sourceIp, body }) {
  if (!Array.isArray(body?.employee_ids)) throw httpErr(400, "employee_ids required", "employee_ids");
  const employeeIds = cleanEmployeeIds(body.employee_ids);
  const client = await getPool().connect();
  let members;
  try {
    await client.query("BEGIN");
    const cur = await client.query(`SELECT id FROM hr_roles WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rows[0]) throw httpErr(404, "not found");
    members = await setMembers(client, id, employeeIds, Date.now());
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    throw e;
  } finally {
    client.release();
  }
  if (members.added.length || members.removed.length) {
    await audit({
      eventType: "employee_role.members_set",
      actorUserId: actor.id,
      actorUsername: actor.username,
      sourceIp,
      outcome: "success",
      detail: { role_id: id, added: members.added, removed: members.removed },
    });
  }
  return { ...(await getRole(id)), added: members.added.length, removed: members.removed.length };
}

export async function updateRole({ id, actor, sourceIp, body }) {
  const p = getPool();
  const cur = await p.query(`SELECT id, name, description, color FROM hr_roles WHERE id = $1`, [id]);
  if (!cur.rows[0]) throw httpErr(404, "not found");
  const sets = [];
  const params = [id];
  const changed = [];
  let newName = cur.rows[0].name;
  if (body?.name !== undefined) {
    newName = cleanName(body.name);
    params.push(newName, newName.toLowerCase());
    sets.push(`name = $${params.length - 1}`, `name_lc = $${params.length}`);
    changed.push("name");
  }
  if (body?.description !== undefined) {
    params.push(cleanDescription(body.description));
    sets.push(`description = $${params.length}`);
    changed.push("description");
  }
  if (body?.color !== undefined) {
    params.push(cleanColor(body.color));
    sets.push(`color = $${params.length}`);
    changed.push("color");
  }
  if (!sets.length) return getRole(id);
  try {
    await p.query(`UPDATE hr_roles SET ${sets.join(", ")} WHERE id = $1`, params);
  } catch (e) {
    if (e.code === "23505") throw httpErr(409, "a role with that name already exists", "name");
    throw e;
  }
  await audit({
    eventType: "employee_role.updated",
    actorUserId: actor.id,
    actorUsername: actor.username,
    sourceIp,
    outcome: "success",
    detail: { role_id: id, changed, from: cur.rows[0].name, to: newName },
  });
  return getRole(id);
}

/**
 * Deletes a role and unassigns it from every employee (role_id → NULL) in one
 * transaction. Employees themselves are never deleted. Returns how many
 * employee rows were unassigned.
 */
export async function deleteRole({ id, actor, sourceIp }) {
  const client = await getPool().connect();
  let name;
  let unassigned;
  try {
    await client.query("BEGIN");
    const cur = await client.query(`SELECT name FROM hr_roles WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rows[0]) throw httpErr(404, "not found");
    name = cur.rows[0].name;
    const upd = await client.query(
      `UPDATE hr_employees SET role_id = NULL, updated_at = $2 WHERE role_id = $1`,
      [id, Date.now()]
    );
    unassigned = upd.rowCount;
    await client.query(`DELETE FROM hr_roles WHERE id = $1`, [id]);
    await client.query("COMMIT");
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    throw e;
  } finally {
    client.release();
  }
  await audit({
    eventType: "employee_role.deleted",
    actorUserId: actor.id,
    actorUsername: actor.username,
    sourceIp,
    outcome: "success",
    detail: { role_id: id, name, unassigned },
  });
  return { ok: true, unassigned };
}
