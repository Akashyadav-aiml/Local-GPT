// Issues — internal shared issue board for the 4XBO Support team.
//
// Distinct from the Support Center (src/support): the Support Center is a
// private per-employee ticket queue; the Issues board is a SHARED internal
// board where everyone sees every issue, anyone can comment, and only admins
// can change status / mark solved. Self-contained surface — owns its own two
// tables and only READS auth_users + hr_employees to label authors. Touches
// none of the WhatsApp / chat / notification / presence / auth write paths.
//
//   issues           one row per issue (title/description/status/resolution)
//   issue_comments   threaded comments, any authed user
//
// Schema auto-creates on boot (CREATE TABLE IF NOT EXISTS), per the repo's
// no-migration-tool convention. DB is UTF8 so text is stored verbatim.

import { pool } from "../../db.js";

const SKIP_DB = process.env.SKIP_DB === "1";

export const ISSUE_STATUSES = ["open", "in_progress", "solved"];

const TITLE_MAX = 200;
const BODY_MAX = 5000;
const COMMENT_MAX = 5000;

export async function initIssuesSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS issues (
      id                  SERIAL PRIMARY KEY,
      title               TEXT NOT NULL,
      description         TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'open',
      created_by_user_id  INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL,
      resolution_message  TEXT,
      solved_by_user_id   INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      solved_at           BIGINT,
      CONSTRAINT issues_status_chk CHECK (status IN ('open','in_progress','solved'))
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_issues_status ON issues(status, updated_at DESC)`
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_issues_created ON issues(created_at DESC)`
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS issue_comments (
      id              SERIAL PRIMARY KEY,
      issue_id        INTEGER NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
      author_user_id  INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      body            TEXT NOT NULL,
      created_at      BIGINT NOT NULL
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_issue_comments_issue
       ON issue_comments(issue_id, created_at ASC)`
  );
}

function ref(id) {
  return `ISS-${String(id).padStart(4, "0")}`;
}

function badRequest(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

// COALESCE the HR full name over the login username for any *_user_id column.
// Centralized so list/detail/comments label people identically.
function rowToIssue(r) {
  if (!r) return null;
  return {
    id: r.id,
    ref: ref(r.id),
    title: r.title,
    description: r.description,
    status: r.status,
    createdByUserId: r.created_by_user_id,
    createdByName: r.created_by_name ?? r.created_by_username ?? "Unknown",
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    resolutionMessage: r.resolution_message ?? null,
    solvedByUserId: r.solved_by_user_id ?? null,
    solvedByName: r.solved_by_name ?? r.solved_by_username ?? null,
    solvedAt: r.solved_at == null ? null : Number(r.solved_at),
    commentCount: r.comment_count == null ? undefined : Number(r.comment_count),
  };
}

function rowToComment(r) {
  return {
    id: r.id,
    issueId: r.issue_id,
    body: r.body,
    authorUserId: r.author_user_id,
    authorName: r.author_name ?? r.author_username ?? "Unknown",
    authorRole: r.author_role ?? null,
    createdAt: Number(r.created_at),
  };
}

const ISSUE_SELECT = `
  SELECT i.*,
         cu.username AS created_by_username,
         ce.name     AS created_by_name,
         su.username AS solved_by_username,
         se.name     AS solved_by_name,
         (SELECT COUNT(*) FROM issue_comments c WHERE c.issue_id = i.id) AS comment_count
    FROM issues i
    JOIN auth_users cu ON cu.id = i.created_by_user_id
    LEFT JOIN hr_employees ce ON ce.user_id = i.created_by_user_id
    LEFT JOIN auth_users su ON su.id = i.solved_by_user_id
    LEFT JOIN hr_employees se ON se.user_id = i.solved_by_user_id
`;

/** Whole board — visible to everyone. Optional status filter. */
export async function listIssues({ status } = {}) {
  const params = [];
  let where = "";
  if (status && ISSUE_STATUSES.includes(status)) {
    params.push(status);
    where = `WHERE i.status = $1`;
  }
  const { rows } = await pool.query(
    `${ISSUE_SELECT} ${where} ORDER BY i.updated_at DESC, i.id DESC`,
    params
  );
  return rows.map(rowToIssue);
}

export async function getIssue(id) {
  const { rows } = await pool.query(`${ISSUE_SELECT} WHERE i.id = $1`, [id]);
  if (!rows[0]) return null;
  const issue = rowToIssue(rows[0]);
  const { rows: comments } = await pool.query(
    `SELECT c.*, au.username AS author_username, au.role AS author_role,
            ae.name AS author_name
       FROM issue_comments c
       JOIN auth_users au ON au.id = c.author_user_id
       LEFT JOIN hr_employees ae ON ae.user_id = c.author_user_id
      WHERE c.issue_id = $1
      ORDER BY c.created_at ASC, c.id ASC`,
    [id]
  );
  return { ...issue, comments: comments.map(rowToComment) };
}

export async function createIssue(userId, input) {
  const title = String(input?.title ?? "").trim();
  const description = String(input?.description ?? "").trim();
  if (!title) throw badRequest("title is required");
  if (title.length > TITLE_MAX) throw badRequest(`title must be ≤ ${TITLE_MAX} characters`);
  if (!description) throw badRequest("description is required");
  if (description.length > BODY_MAX) throw badRequest(`description must be ≤ ${BODY_MAX} characters`);

  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO issues (title, description, status, created_by_user_id, created_at, updated_at)
     VALUES ($1, $2, 'open', $3, $4, $4)
     RETURNING id`,
    [title, description, userId, now]
  );
  return getIssue(rows[0].id);
}

export async function addComment(issueId, userId, input) {
  const body = String(input?.body ?? "").trim();
  if (!body) throw badRequest("comment body is required");
  if (body.length > COMMENT_MAX) throw badRequest(`comment must be ≤ ${COMMENT_MAX} characters`);

  const now = Date.now();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: exists } = await client.query(
      `SELECT id FROM issues WHERE id = $1 FOR UPDATE`,
      [issueId]
    );
    if (!exists[0]) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `INSERT INTO issue_comments (issue_id, author_user_id, body, created_at)
       VALUES ($1, $2, $3, $4)`,
      [issueId, userId, body, now]
    );
    // A new comment bumps the issue so it rises in the board's recency sort.
    await client.query(`UPDATE issues SET updated_at = $2 WHERE id = $1`, [issueId, now]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return getIssue(issueId);
}

/**
 * Admin-only status change. `status` is required; `resolutionMessage` is the
 * optional note shown when solving. Solving stamps solved_by/solved_at;
 * moving away from solved clears them (and the resolution note) so a reopened
 * issue no longer shows a stale resolution.
 */
export async function adminSetStatus(issueId, actorUserId, input) {
  const status = input?.status;
  if (!ISSUE_STATUSES.includes(status)) throw badRequest("invalid status");
  const resolution =
    typeof input?.resolutionMessage === "string" ? input.resolutionMessage.trim() : null;
  if (resolution && resolution.length > BODY_MAX) {
    throw badRequest(`resolution must be ≤ ${BODY_MAX} characters`);
  }

  const now = Date.now();
  const { rowCount } = await pool.query(
    status === "solved"
      ? `UPDATE issues
            SET status = 'solved',
                resolution_message = $2,
                solved_by_user_id = $3,
                solved_at = $4,
                updated_at = $4
          WHERE id = $1`
      : `UPDATE issues
            SET status = $2,
                resolution_message = NULL,
                solved_by_user_id = NULL,
                solved_at = NULL,
                updated_at = $3
          WHERE id = $1`,
    status === "solved"
      ? [issueId, resolution || null, actorUserId, now]
      : [issueId, status, now]
  );
  if (rowCount === 0) return null;
  return getIssue(issueId);
}
