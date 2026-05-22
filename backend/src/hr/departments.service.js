import { getPool } from "../auth/db.js";
import { audit } from "../auth/audit.js";

function httpErr(status, message, field = null) {
  const err = new Error(message);
  err.status = status;
  err.field = field;
  return err;
}

export async function listDepartments({ includeArchived }) {
  const sql = `
    SELECT d.id, d.name, d.archived, d.created_at, d.archived_at,
           (SELECT COUNT(*)::int FROM hr_employees e
             WHERE e.department_id = d.id AND e.employment_status <> 'terminated') AS active_employee_count
      FROM hr_departments d
      ${includeArchived ? "" : "WHERE d.archived = FALSE"}
      ORDER BY d.name ASC
  `;
  const { rows } = await getPool().query(sql);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    archived: !!r.archived,
    created_at: Number(r.created_at),
    archived_at: r.archived_at ? Number(r.archived_at) : null,
    active_employee_count: r.active_employee_count,
  }));
}

export async function createDepartment({ actor, sourceIp, name }) {
  const trimmed = (name || "").trim();
  if (!trimmed) throw httpErr(400, "name required", "name");
  if (trimmed.length > 80) throw httpErr(400, "name too long", "name");
  const lc = trimmed.toLowerCase();
  const p = getPool();
  try {
    const { rows } = await p.query(
      `INSERT INTO hr_departments (name, name_lc, created_at)
       VALUES ($1, $2, $3) RETURNING id, name, archived, created_at, archived_at`,
      [trimmed, lc, Date.now()]
    );
    await audit({
      eventType: "department.created",
      actorUserId: actor.id,
      actorUsername: actor.username,
      sourceIp,
      outcome: "success",
      detail: { name: trimmed },
    });
    return {
      ...rows[0],
      archived: !!rows[0].archived,
      created_at: Number(rows[0].created_at),
      archived_at: null,
      active_employee_count: 0,
    };
  } catch (e) {
    if (e.code === "23505") throw httpErr(409, "department name already exists", "name");
    throw e;
  }
}

export async function renameDepartment({ id, actor, sourceIp, name }) {
  const trimmed = (name || "").trim();
  if (!trimmed) throw httpErr(400, "name required", "name");
  if (trimmed.length > 80) throw httpErr(400, "name too long", "name");
  const lc = trimmed.toLowerCase();
  const p = getPool();
  const cur = await p.query(`SELECT id, name FROM hr_departments WHERE id = $1`, [id]);
  if (!cur.rows[0]) throw httpErr(404, "not found");
  try {
    await p.query(
      `UPDATE hr_departments SET name = $2, name_lc = $3 WHERE id = $1`,
      [id, trimmed, lc]
    );
    await audit({
      eventType: "department.renamed",
      actorUserId: actor.id,
      actorUsername: actor.username,
      sourceIp,
      outcome: "success",
      detail: { from: cur.rows[0].name, to: trimmed },
    });
    return (await listDepartments({ includeArchived: true })).find((d) => d.id === id);
  } catch (e) {
    if (e.code === "23505") throw httpErr(409, "department name already exists", "name");
    throw e;
  }
}

export async function archiveDepartment({ id, actor, sourceIp }) {
  const p = getPool();
  const cur = await p.query(`SELECT id, name, archived FROM hr_departments WHERE id = $1`, [id]);
  if (!cur.rows[0]) throw httpErr(404, "not found");
  if (cur.rows[0].archived) {
    return (await listDepartments({ includeArchived: true })).find((d) => d.id === id);
  }
  const { rows: c } = await p.query(
    `SELECT COUNT(*)::int AS n FROM hr_employees
      WHERE department_id = $1 AND employment_status <> 'terminated'`,
    [id]
  );
  if (c[0].n > 0) throw httpErr(409, "department has active employees — reassign first");
  await p.query(
    `UPDATE hr_departments SET archived = TRUE, archived_at = $2 WHERE id = $1`,
    [id, Date.now()]
  );
  await audit({
    eventType: "department.archived",
    actorUserId: actor.id,
    actorUsername: actor.username,
    sourceIp,
    outcome: "success",
    detail: { name: cur.rows[0].name },
  });
  return (await listDepartments({ includeArchived: true })).find((d) => d.id === id);
}
