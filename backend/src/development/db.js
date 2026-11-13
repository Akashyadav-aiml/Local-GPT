// Development board (sidebar "Development") — the task board for the mobile app's work.
//
// Self-contained like issues/: owns two tables and only READS auth_users +
// hr_employees to label people. Touches none of the WhatsApp / chat /
// notification / presence / auth write paths.
//
//   mobile_dev_projects  the board's own groupings, made by its users (the
//                        filter chips); a project deletes only while empty
//   mobile_dev_tasks     one card per task (title, description, status
//                        column, project, assignee); soft delete
//
// Everyone signed in sees, adds, edits and moves cards and manages projects;
// only the person who added a card or an admin deletes it. Schema
// auto-creates on boot (CREATE TABLE IF NOT EXISTS), per the repo's
// no-migration-tool convention.

import { pool } from "../../db.js";

const SKIP_DB = process.env.SKIP_DB === "1";

// Board columns, in order. Duplicated in frontend/lib/development.ts.
export const TASK_STATUSES = ["todo", "in_progress", "testing", "done"];

const TITLE_MAX = 200;
const BODY_MAX = 5000;
const PROJECT_NAME_MAX = 40;

export async function initDevelopmentSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mobile_dev_projects (
      id                  SERIAL PRIMARY KEY,
      name                TEXT NOT NULL,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL
    );
  `);
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_mobile_dev_projects_name ON mobile_dev_projects (lower(name))`
  );
  await pool.query(`
    CREATE TABLE IF NOT EXISTS mobile_dev_tasks (
      id                  SERIAL PRIMARY KEY,
      title               TEXT NOT NULL,
      description         TEXT NOT NULL DEFAULT '',
      status              TEXT NOT NULL DEFAULT 'todo',
      project_id          INTEGER REFERENCES mobile_dev_projects(id) ON DELETE SET NULL,
      assignee_user_id    INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL,
      deleted_at          BIGINT,
      deleted_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      CONSTRAINT mobile_dev_tasks_status_chk CHECK (status IN ('todo','in_progress','testing','done'))
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_mobile_dev_tasks_live
       ON mobile_dev_tasks(status, updated_at DESC) WHERE deleted_at IS NULL`
  );
}

function ref(id) {
  return `MOB-${String(id).padStart(4, "0")}`;
}

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

function rowToTask(r) {
  if (!r) return null;
  return {
    id: r.id,
    ref: ref(r.id),
    title: r.title,
    description: r.description,
    status: r.status,
    projectId: r.project_id ?? null,
    projectName: r.project_name ?? null,
    assigneeUserId: r.assignee_user_id ?? null,
    assigneeName: r.assignee_user_id == null ? null : r.assignee_name ?? r.assignee_username ?? "Unknown",
    createdByUserId: r.created_by_user_id ?? null,
    createdByName: r.created_by_name ?? r.created_by_username ?? "Unknown",
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

// HR full name over the login username, like issues/.
const TASK_SELECT = `
  SELECT t.*,
         p.name      AS project_name,
         au.username AS assignee_username,
         ae.name     AS assignee_name,
         cu.username AS created_by_username,
         ce.name     AS created_by_name
    FROM mobile_dev_tasks t
    LEFT JOIN mobile_dev_projects p ON p.id = t.project_id
    LEFT JOIN auth_users   au ON au.id = t.assignee_user_id
    LEFT JOIN hr_employees ae ON ae.user_id = t.assignee_user_id
    LEFT JOIN auth_users   cu ON cu.id = t.created_by_user_id
    LEFT JOIN hr_employees ce ON ce.user_id = t.created_by_user_id
`;

export async function listTasks() {
  const { rows } = await pool.query(
    `${TASK_SELECT} WHERE t.deleted_at IS NULL ORDER BY t.updated_at DESC, t.id DESC`
  );
  return rows.map(rowToTask);
}

export async function getTask(id) {
  const { rows } = await pool.query(`${TASK_SELECT} WHERE t.id = $1 AND t.deleted_at IS NULL`, [id]);
  return rowToTask(rows[0]);
}

// Every project, by name. The board counts tasks from its own task list.
export async function listProjects() {
  const { rows } = await pool.query(`SELECT id, name FROM mobile_dev_projects ORDER BY lower(name)`);
  return rows;
}

function cleanTitle(raw) {
  const title = typeof raw === "string" ? raw.trim() : "";
  if (!title) throw httpError(400, "Write a title.");
  if (title.length > TITLE_MAX) throw httpError(400, `A title must be ≤ ${TITLE_MAX} characters.`);
  return title;
}

function cleanDescription(raw) {
  if (raw == null) return "";
  if (typeof raw !== "string") throw httpError(400, "Description must be text.");
  const d = raw.trim();
  if (d.length > BODY_MAX) throw httpError(400, `A description must be ≤ ${BODY_MAX} characters.`);
  return d;
}

function cleanStatus(raw) {
  if (!TASK_STATUSES.includes(raw)) throw httpError(400, "Unknown status.");
  return raw;
}

function cleanProjectName(raw) {
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!name) throw httpError(400, "Write a project name.");
  if (name.length > PROJECT_NAME_MAX) throw httpError(400, `A project name must be ≤ ${PROJECT_NAME_MAX} characters.`);
  return name;
}

// null = no project; otherwise an existing project.
async function cleanProjectId(raw) {
  if (raw === null) return null;
  const id = Number(raw);
  if (Number.isInteger(id) && id > 0) {
    const { rows } = await pool.query(`SELECT 1 FROM mobile_dev_projects WHERE id = $1`, [id]);
    if (rows[0]) return id;
  }
  throw httpError(400, "That project no longer exists.", "project_not_found");
}

// null clears the assignee; otherwise an enabled, not-deleted portal login.
async function cleanAssignee(raw) {
  if (raw === null) return null;
  const id = Number(raw);
  if (Number.isInteger(id) && id > 0) {
    const { rows } = await pool.query(
      `SELECT 1 FROM auth_users WHERE id = $1 AND enabled = TRUE AND deleted_at IS NULL`,
      [id]
    );
    if (rows[0]) return id;
  }
  throw httpError(400, "Unknown assignee.");
}

export async function createTask(userId, body) {
  const title = cleanTitle(body.title);
  const description = cleanDescription(body.description);
  const status = body.status === undefined ? "todo" : cleanStatus(body.status);
  const project = body.projectId === undefined ? null : await cleanProjectId(body.projectId);
  const assignee = body.assigneeUserId === undefined ? null : await cleanAssignee(body.assigneeUserId);
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO mobile_dev_tasks
       (title, description, status, project_id, assignee_user_id, created_by_user_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     RETURNING id`,
    [title, description, status, project, assignee, userId, now]
  );
  return getTask(rows[0].id);
}

// Sets only the keys sent. null when the task doesn't exist (or is deleted).
export async function updateTask(id, body) {
  const sets = [];
  const vals = [id];
  const put = (col, v) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (body.title !== undefined) put("title", cleanTitle(body.title));
  if (body.description !== undefined) put("description", cleanDescription(body.description));
  if (body.status !== undefined) put("status", cleanStatus(body.status));
  if (body.projectId !== undefined) put("project_id", await cleanProjectId(body.projectId));
  if (body.assigneeUserId !== undefined) put("assignee_user_id", await cleanAssignee(body.assigneeUserId));
  if (!sets.length) throw httpError(400, "Nothing to change.");
  put("updated_at", Date.now());
  const { rowCount } = await pool.query(
    `UPDATE mobile_dev_tasks SET ${sets.join(", ")} WHERE id = $1 AND deleted_at IS NULL`,
    vals
  );
  return rowCount ? getTask(id) : null;
}

// Soft delete, by whoever added the card or an admin. Returns false when the
// task doesn't exist; throws 403 for anyone else.
export async function deleteTask(id, user) {
  const { rows } = await pool.query(
    `SELECT created_by_user_id FROM mobile_dev_tasks WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  if (!rows[0]) return false;
  if (user.role !== "admin" && rows[0].created_by_user_id !== user.id) {
    throw httpError(403, "Only the person who added this task or an admin can delete it.");
  }
  await pool.query(
    `UPDATE mobile_dev_tasks SET deleted_at = $2, deleted_by_user_id = $3 WHERE id = $1 AND deleted_at IS NULL`,
    [id, Date.now(), user.id]
  );
  return true;
}

const PROJECT_TAKEN = "A project with that name already exists.";

export async function createProject(userId, body) {
  const name = cleanProjectName(body.name);
  const now = Date.now();
  try {
    const { rows } = await pool.query(
      `INSERT INTO mobile_dev_projects (name, created_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, $3) RETURNING id, name`,
      [name, userId, now]
    );
    return rows[0];
  } catch (e) {
    if (e?.code === "23505") throw httpError(409, PROJECT_TAKEN, "project_exists");
    throw e;
  }
}

// null when the project doesn't exist.
export async function renameProject(id, body) {
  const name = cleanProjectName(body.name);
  try {
    const { rows } = await pool.query(
      `UPDATE mobile_dev_projects SET name = $2, updated_at = $3 WHERE id = $1 RETURNING id, name`,
      [id, name, Date.now()]
    );
    return rows[0] ?? null;
  } catch (e) {
    if (e?.code === "23505") throw httpError(409, PROJECT_TAKEN, "project_exists");
    throw e;
  }
}

// Only while no live task is in it (deleted tasks just lose the link).
// false when the project doesn't exist.
export async function deleteProject(id) {
  const { rows } = await pool.query(
    `DELETE FROM mobile_dev_projects p
      WHERE p.id = $1
        AND NOT EXISTS (SELECT 1 FROM mobile_dev_tasks t WHERE t.project_id = p.id AND t.deleted_at IS NULL)
      RETURNING id`,
    [id]
  );
  if (rows[0]) return true;
  const { rows: exists } = await pool.query(`SELECT 1 FROM mobile_dev_projects WHERE id = $1`, [id]);
  if (!exists[0]) return false;
  throw httpError(409, "Move or delete the tasks in this project first.", "project_not_empty");
}
