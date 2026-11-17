// Credentials — client logins (RDP, MT5 manager, CRM…) grouped by project.
//
//   credential_projects     a client/project; active or inactive; soft-deleted via deleted_at
//                           (Credentials admin + fresh authenticator code), an admin restores it
//   credentials             one login set; soft-deleted via deleted_at
//   credential_fields       name + AES-256-GCM value (own IV + tag per value)
//   credential_audit_logs   who viewed / revealed / copied / changed what
//   credential_authenticators  shared TOTP setup keys (Authenticator page),
//                           AES-256-GCM encrypted; codes in authenticators.js
//
// Self-contained: reads auth_users only for names, touches no WhatsApp,
// notification or presence code. Schema auto-creates on boot, per the repo's
// no-migration-tool convention; down.sql in this folder reverses it.
//
// Values are decrypted in getCredential(), getCredentialVersion(), the PDF
// export's loadCredentialsForExport() and authenticators.js's
// getAuthenticatorCodes(), each behind its own audit row. Every list query
// selects counts and summaries, never value columns.

import { pool } from "../../db.js";
import { credentialAad, decryptValue, encryptValue } from "./crypto.js";

const SKIP_DB = process.env.SKIP_DB === "1";

export const AUDIT_ACTIONS = [
  "view",
  "reveal",
  "copy",
  "create",
  "update",
  "delete",
  "restore",
  "view_version",
  "project_create",
  "project_update",
  "project_delete",
  "project_restore",
  // Vault sign-in (vault.js)
  "vault_unlock",
  "vault_failed",
  "vault_enroll",
  "vault_lock",
  "vault_account_create",
  "vault_account_update",
  "vault_account_delete",
  // Download as PDF (routes.js /export)
  "export",
  // Authenticator (authenticators.js)
  "otp_create",
  "otp_update",
  "otp_delete",
  "otp_restore", // no longer written (restore was removed); kept so old rows stay valid
  "otp_view",
  "otp_copy",
  "otp_share", // the key left as a QR code + text (shareAuthenticator)
  "otp_section_create",
  "otp_section_update",
  "otp_section_delete",
];

export async function initCredentialsSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_projects (
      id                  SERIAL PRIMARY KEY,
      name                TEXT NOT NULL,
      status              TEXT NOT NULL DEFAULT 'active',
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL,
      CONSTRAINT credential_projects_status_chk CHECK (status IN ('active','inactive'))
    );
  `);
  // Project details shown on the Projects page.
  await pool.query(`
    ALTER TABLE credential_projects ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';
    ALTER TABLE credential_projects ADD COLUMN IF NOT EXISTS deleted_at BIGINT;
    ALTER TABLE credential_projects ADD COLUMN IF NOT EXISTS deleted_by_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL;
  `);
  // Names are unique among live projects only, so a deleted project's name can
  // be reused (restoring it then answers 409 until one is renamed).
  await pool.query(`
    DROP INDEX IF EXISTS ux_credential_projects_name;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_credential_projects_live_name
      ON credential_projects (lower(name)) WHERE deleted_at IS NULL;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS credentials (
      id                  SERIAL PRIMARY KEY,
      project_id          INTEGER NOT NULL REFERENCES credential_projects(id) ON DELETE CASCADE,
      summary             TEXT NOT NULL,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      updated_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL,
      deleted_at          BIGINT,
      deleted_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_credentials_project ON credentials(project_id) WHERE deleted_at IS NULL`
  );

  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_fields (
      id               SERIAL PRIMARY KEY,
      credential_id    INTEGER NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
      name             TEXT NOT NULL,
      value_encrypted  BYTEA NOT NULL,
      iv               BYTEA NOT NULL,
      auth_tag         BYTEA NOT NULL,
      is_secret        BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order       INTEGER NOT NULL
    );
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_credential_fields_credential ON credential_fields(credential_id, sort_order)`
  );

  // Previous versions: updateCredential snapshots the summary and fields it is
  // about to replace. Field ciphertexts are copied as they are (the AAD is the
  // credential id, which doesn't change), so nothing is decrypted to keep them.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_versions (
      id                   SERIAL PRIMARY KEY,
      credential_id        INTEGER NOT NULL REFERENCES credentials(id) ON DELETE CASCADE,
      summary              TEXT NOT NULL,
      saved_at             BIGINT NOT NULL,
      saved_by_user_id     INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      replaced_at          BIGINT NOT NULL,
      replaced_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS ix_credential_versions_credential
      ON credential_versions(credential_id, replaced_at DESC);
    CREATE TABLE IF NOT EXISTS credential_version_fields (
      id               SERIAL PRIMARY KEY,
      version_id       INTEGER NOT NULL REFERENCES credential_versions(id) ON DELETE CASCADE,
      name             TEXT NOT NULL,
      value_encrypted  BYTEA NOT NULL,
      iv               BYTEA NOT NULL,
      auth_tag         BYTEA NOT NULL,
      is_secret        BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ix_credential_version_fields_version
      ON credential_version_fields(version_id, sort_order);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_audit_logs (
      id             BIGSERIAL PRIMARY KEY,
      user_id        INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      username       TEXT,
      action         TEXT NOT NULL,
      credential_id  INTEGER REFERENCES credentials(id) ON DELETE SET NULL,
      project_id     INTEGER REFERENCES credential_projects(id) ON DELETE SET NULL,
      detail         JSONB,
      ip             TEXT,
      created_at     BIGINT NOT NULL
    );
  `);
  // Re-created on every boot so new actions apply to existing databases.
  await pool.query(`
    ALTER TABLE credential_audit_logs DROP CONSTRAINT IF EXISTS credential_audit_action_chk;
    ALTER TABLE credential_audit_logs ADD CONSTRAINT credential_audit_action_chk
      CHECK (action IN (${AUDIT_ACTIONS.map((a) => `'${a}'`).join(",")}));
  `);
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_credential_audit_credential ON credential_audit_logs(credential_id, created_at DESC)`
  );
  await pool.query(
    `CREATE INDEX IF NOT EXISTS ix_credential_audit_created ON credential_audit_logs(created_at DESC)`
  );
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_credential_audit_user ON credential_audit_logs(user_id, id DESC)`);

  // Shared authenticator keys. The secret is the base32 key, encrypted with
  // AAD `authenticator:<id>`; only getAuthenticatorCodes() (codes) and
  // shareAuthenticator() (the key, audited) in authenticators.js read it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_authenticators (
      id                  SERIAL PRIMARY KEY,
      name                TEXT NOT NULL,
      account             TEXT NOT NULL DEFAULT '',
      issuer              TEXT NOT NULL DEFAULT '',
      secret_encrypted    BYTEA NOT NULL,
      secret_iv           BYTEA NOT NULL,
      secret_tag          BYTEA NOT NULL,
      algorithm           TEXT NOT NULL DEFAULT 'SHA1',
      digits              SMALLINT NOT NULL DEFAULT 6,
      period              SMALLINT NOT NULL DEFAULT 30,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      updated_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL,
      deleted_at          BIGINT,
      deleted_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      CONSTRAINT credential_authenticators_algo_chk CHECK (algorithm IN ('SHA1','SHA256','SHA512')),
      CONSTRAINT credential_authenticators_digits_chk CHECK (digits BETWEEN 6 AND 8),
      CONSTRAINT credential_authenticators_period_chk CHECK (period BETWEEN 10 AND 120)
    );
    CREATE INDEX IF NOT EXISTS ix_credential_authenticators_live
      ON credential_authenticators (lower(name)) WHERE deleted_at IS NULL;
    ALTER TABLE credential_audit_logs ADD COLUMN IF NOT EXISTS authenticator_id INTEGER
      REFERENCES credential_authenticators(id) ON DELETE SET NULL;
  `);
  // Sections group the page (TFB, Centroid, Internal…). Accounts without one
  // show under "No section". A section can only be deleted while empty.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_authenticator_sections (
      id                  SERIAL PRIMARY KEY,
      name                TEXT NOT NULL,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_credential_authenticator_sections_name
      ON credential_authenticator_sections (lower(name));
    ALTER TABLE credential_authenticators ADD COLUMN IF NOT EXISTS section_id INTEGER
      REFERENCES credential_authenticator_sections(id) ON DELETE SET NULL;
  `);
}

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  return e;
}

async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * @param {import("pg").Pool | import("pg").PoolClient} db
 * @param {{ actor: { id: number, username: string }, ip: string | null, action: string,
 *           credentialId?: number | null, projectId?: number | null, authenticatorId?: number | null,
 *           detail?: object | null }} e
 */
export async function recordAudit(
  db,
  { actor, ip, action, credentialId = null, projectId = null, authenticatorId = null, detail = null }
) {
  await db.query(
    `INSERT INTO credential_audit_logs
       (user_id, username, action, credential_id, project_id, authenticator_id, detail, ip, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      actor.id,
      actor.username,
      action,
      credentialId,
      projectId,
      authenticatorId,
      detail ? JSON.stringify(detail) : null,
      ip,
      Date.now(),
    ]
  );
}

const PROJECT_COLS = `p.id, p.name, p.status, p.tags`;

function rowToProject(r) {
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    tags: r.tags ?? [],
  };
}

export async function listProjects() {
  const { rows } = await pool.query(
    `SELECT ${PROJECT_COLS},
            COUNT(c.id) FILTER (WHERE c.deleted_at IS NULL)::int AS credential_count
       FROM credential_projects p
       LEFT JOIN credentials c ON c.project_id = p.id
      WHERE p.deleted_at IS NULL
      GROUP BY p.id
      ORDER BY lower(p.name)`
  );
  return rows.map((r) => ({ ...rowToProject(r), credentialCount: r.credential_count }));
}

export async function getProject(id) {
  const { rows } = await pool.query(
    `SELECT ${PROJECT_COLS} FROM credential_projects p WHERE p.id = $1 AND p.deleted_at IS NULL`,
    [id]
  );
  return rows[0] ? rowToProject(rows[0]) : null;
}

export async function listDeletedProjects() {
  const { rows } = await pool.query(
    `SELECT ${PROJECT_COLS}, p.deleted_at, u.username AS deleted_by,
            (SELECT COUNT(*)::int FROM credentials c WHERE c.project_id = p.id AND c.deleted_at IS NULL)
              AS credential_count
       FROM credential_projects p
       LEFT JOIN auth_users u ON u.id = p.deleted_by_user_id
      WHERE p.deleted_at IS NOT NULL
      ORDER BY p.deleted_at DESC`
  );
  return rows.map((r) => ({
    ...rowToProject(r),
    credentialCount: r.credential_count,
    deletedAt: Number(r.deleted_at),
    deletedBy: r.deleted_by ?? null,
  }));
}

/**
 * Soft delete: the project and every credential in it disappear for everyone
 * (their own deleted_at is left alone), and an admin can restore it. The
 * route checks the Credentials admin role and a fresh authenticator code.
 */
export async function softDeleteProject(actor, ip, id) {
  return inTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE credential_projects p SET deleted_at = $2, deleted_by_user_id = $3
        WHERE p.id = $1 AND p.deleted_at IS NULL
      RETURNING p.name,
                (SELECT COUNT(*)::int FROM credentials c WHERE c.project_id = p.id AND c.deleted_at IS NULL)
                  AS credential_count`,
      [id, Date.now(), actor.id]
    );
    if (!rows[0]) return null;
    await recordAudit(db, {
      actor,
      ip,
      action: "project_delete",
      projectId: id,
      detail: { name: rows[0].name, credentialCount: rows[0].credential_count },
    });
    return { id };
  });
}

export async function restoreProject(actor, ip, id) {
  try {
    return await inTransaction(async (db) => {
      const { rows } = await db.query(
        `UPDATE credential_projects p SET deleted_at = NULL, deleted_by_user_id = NULL, updated_at = $2
          WHERE p.id = $1 AND p.deleted_at IS NOT NULL
        RETURNING ${PROJECT_COLS}`,
        [id, Date.now()]
      );
      if (!rows[0]) return null;
      await recordAudit(db, { actor, ip, action: "project_restore", projectId: id });
      return rowToProject(rows[0]);
    });
  } catch (e) {
    throw uniqueNameError(e);
  }
}

function uniqueNameError(e) {
  return e?.code === "23505"
    ? httpError(409, "A project with this name already exists", "project_exists")
    : e;
}

// API field → column, for the fields a PATCH may set.
const PROJECT_COLUMNS = {
  name: "name",
  status: "status",
  tags: "tags",
};

export async function createProject(actor, ip, input) {
  try {
    return await inTransaction(async (db) => {
      const now = Date.now();
      const { rows } = await db.query(
        `INSERT INTO credential_projects AS p
           (name, status, tags, created_by_user_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING ${PROJECT_COLS}`,
        [
          input.name,
          input.status ?? "active",
          input.tags ?? [],
          actor.id,
          now,
        ]
      );
      const project = rowToProject(rows[0]);
      await recordAudit(db, { actor, ip, action: "project_create", projectId: project.id, detail: { name: input.name } });
      return { ...project, credentialCount: 0 };
    });
  } catch (e) {
    throw uniqueNameError(e);
  }
}

export async function updateProject(actor, ip, id, patch) {
  const keys = Object.keys(patch).filter((k) => k in PROJECT_COLUMNS);
  const sets = keys.map((k, i) => `${PROJECT_COLUMNS[k]} = $${i + 2}`);
  try {
    return await inTransaction(async (db) => {
      const { rows } = await db.query(
        `UPDATE credential_projects p
            SET ${[...sets, `updated_at = $${keys.length + 2}`].join(", ")}
          WHERE p.id = $1 AND p.deleted_at IS NULL
        RETURNING ${PROJECT_COLS}`,
        [id, ...keys.map((k) => patch[k]), Date.now()]
      );
      if (!rows[0]) return null;
      await recordAudit(db, { actor, ip, action: "project_update", projectId: id, detail: patch });
      return rowToProject(rows[0]);
    });
  } catch (e) {
    throw uniqueNameError(e);
  }
}

/** Summaries only, newest change first. */
export async function listCredentials(projectId) {
  const { rows } = await pool.query(
    `SELECT c.id, c.summary, c.updated_at,
            (SELECT COUNT(*)::int FROM credential_fields f WHERE f.credential_id = c.id) AS field_count,
            (SELECT COUNT(*)::int FROM credential_versions v WHERE v.credential_id = c.id) AS version_count
       FROM credentials c
      WHERE c.project_id = $1 AND c.deleted_at IS NULL
      ORDER BY c.updated_at DESC, c.id DESC`,
    [projectId]
  );
  return rows.map((r) => ({
    id: r.id,
    summary: r.summary,
    fieldCount: r.field_count,
    versionCount: r.version_count,
    updatedAt: Number(r.updated_at),
  }));
}

export async function listDeletedCredentials(projectId) {
  const { rows } = await pool.query(
    `SELECT c.id, c.summary, c.deleted_at, u.username AS deleted_by,
            (SELECT COUNT(*)::int FROM credential_fields f WHERE f.credential_id = c.id) AS field_count
       FROM credentials c
       LEFT JOIN auth_users u ON u.id = c.deleted_by_user_id
      WHERE c.project_id = $1 AND c.deleted_at IS NOT NULL
      ORDER BY c.deleted_at DESC`,
    [projectId]
  );
  return rows.map((r) => ({
    id: r.id,
    summary: r.summary,
    fieldCount: r.field_count,
    deletedAt: Number(r.deleted_at),
    deletedBy: r.deleted_by ?? null,
  }));
}

/** The only function that decrypts. Logs a `view` before returning values. */
export async function getCredential(actor, ip, id) {
  const { rows } = await pool.query(
    `SELECT c.id, c.project_id, c.summary, c.updated_at
       FROM credentials c
       JOIN credential_projects p ON p.id = c.project_id AND p.deleted_at IS NULL
      WHERE c.id = $1 AND c.deleted_at IS NULL`,
    [id]
  );
  const c = rows[0];
  if (!c) return null;
  const { rows: fieldRows } = await pool.query(
    `SELECT id, name, value_encrypted, iv, auth_tag, is_secret
       FROM credential_fields WHERE credential_id = $1 ORDER BY sort_order, id`,
    [id]
  );
  const aad = credentialAad(c.id);
  const fields = fieldRows.map((f) => ({
    id: f.id,
    name: f.name,
    value: decryptValue({ ciphertext: f.value_encrypted, iv: f.iv, tag: f.auth_tag }, aad),
    isSecret: f.is_secret,
  }));
  // Fail closed: no audit row, no values.
  await recordAudit(pool, { actor, ip, action: "view", credentialId: c.id, projectId: c.project_id });
  return {
    id: c.id,
    projectId: c.project_id,
    summary: c.summary,
    fields,
    updatedAt: Number(c.updated_at),
  };
}

/** A live credential's previous versions, newest first. Names and counts only. */
export async function listCredentialVersions(id) {
  const { rows: live } = await pool.query(
    `SELECT c.id FROM credentials c
       JOIN credential_projects p ON p.id = c.project_id AND p.deleted_at IS NULL
      WHERE c.id = $1 AND c.deleted_at IS NULL`,
    [id]
  );
  if (!live[0]) return null;
  const { rows } = await pool.query(
    `SELECT v.id, v.summary, v.saved_at, v.replaced_at, s.username AS saved_by, r.username AS replaced_by,
            (SELECT COUNT(*)::int FROM credential_version_fields f WHERE f.version_id = v.id) AS field_count
       FROM credential_versions v
       LEFT JOIN auth_users s ON s.id = v.saved_by_user_id
       LEFT JOIN auth_users r ON r.id = v.replaced_by_user_id
      WHERE v.credential_id = $1
      ORDER BY v.id DESC`,
    [id]
  );
  return rows.map((r) => ({
    id: r.id,
    summary: r.summary,
    fieldCount: r.field_count,
    savedAt: Number(r.saved_at),
    savedBy: r.saved_by ?? null,
    replacedAt: Number(r.replaced_at),
    replacedBy: r.replaced_by ?? null,
  }));
}

/**
 * One previous version WITH decrypted values. Logs a `view_version` before
 * returning them; if that insert fails, nothing is returned (fail closed).
 */
export async function getCredentialVersion(actor, ip, id, versionId) {
  const { rows } = await pool.query(
    `SELECT v.id, v.summary, v.saved_at, v.replaced_at, c.id AS credential_id, c.project_id
       FROM credential_versions v
       JOIN credentials c ON c.id = v.credential_id AND c.deleted_at IS NULL
       JOIN credential_projects p ON p.id = c.project_id AND p.deleted_at IS NULL
      WHERE v.id = $1 AND v.credential_id = $2`,
    [versionId, id]
  );
  const v = rows[0];
  if (!v) return null;
  const { rows: fieldRows } = await pool.query(
    `SELECT id, name, value_encrypted, iv, auth_tag, is_secret
       FROM credential_version_fields WHERE version_id = $1 ORDER BY sort_order, id`,
    [versionId]
  );
  const aad = credentialAad(v.credential_id);
  const fields = fieldRows.map((f) => ({
    id: f.id,
    name: f.name,
    value: decryptValue({ ciphertext: f.value_encrypted, iv: f.iv, tag: f.auth_tag }, aad),
    isSecret: f.is_secret,
  }));
  await recordAudit(pool, {
    actor,
    ip,
    action: "view_version",
    credentialId: v.credential_id,
    projectId: v.project_id,
    detail: { versionId: v.id, replacedAt: Number(v.replaced_at) },
  });
  return {
    id: v.id,
    credentialId: v.credential_id,
    summary: v.summary,
    fields,
    savedAt: Number(v.saved_at),
    replacedAt: Number(v.replaced_at),
  };
}

async function insertFields(db, credentialId, fields) {
  const aad = credentialAad(credentialId);
  for (const [i, f] of fields.entries()) {
    const { ciphertext, iv, tag } = encryptValue(f.value, aad);
    await db.query(
      `INSERT INTO credential_fields (credential_id, name, value_encrypted, iv, auth_tag, is_secret, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [credentialId, f.name, ciphertext, iv, tag, f.isSecret, i]
    );
  }
}

function summaryOf(row, fieldCount) {
  return { id: row.id, summary: row.summary, fieldCount, updatedAt: Number(row.updated_at) };
}

export async function createCredential(actor, ip, projectId, input) {
  return inTransaction(async (db) => {
    const { rows: p } = await db.query(
      `SELECT id FROM credential_projects WHERE id = $1 AND deleted_at IS NULL FOR SHARE`,
      [projectId]
    );
    if (!p[0]) return null;
    const now = Date.now();
    const { rows } = await db.query(
      `INSERT INTO credentials (project_id, summary, created_by_user_id, updated_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, $3, $4, $4) RETURNING id, summary, updated_at`,
      [projectId, input.summary, actor.id, now]
    );
    await insertFields(db, rows[0].id, input.fields);
    await recordAudit(db, {
      actor,
      ip,
      action: "create",
      credentialId: rows[0].id,
      projectId,
      detail: { fieldCount: input.fields.length },
    });
    return summaryOf(rows[0], input.fields.length);
  });
}

/** How many previous versions each credential keeps; older ones are dropped. */
export const MAX_VERSIONS = 20;

/** Replaces summary and the whole field list, keeping the old ones as a version. */
export async function updateCredential(actor, ip, id, input) {
  return inTransaction(async (db) => {
    const { rows: cur } = await db.query(
      `SELECT c.id, c.project_id, c.summary, c.updated_at, c.updated_by_user_id
         FROM credentials c
         JOIN credential_projects p ON p.id = c.project_id AND p.deleted_at IS NULL
        WHERE c.id = $1 AND c.deleted_at IS NULL
        FOR UPDATE OF c`,
      [id]
    );
    if (!cur[0]) return null;
    const now = Date.now();
    // Snapshot what is about to be replaced: ciphertexts are copied, not decrypted.
    const { rows: ver } = await db.query(
      `INSERT INTO credential_versions (credential_id, summary, saved_at, saved_by_user_id, replaced_at, replaced_by_user_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [id, cur[0].summary, cur[0].updated_at, cur[0].updated_by_user_id, now, actor.id]
    );
    await db.query(
      `INSERT INTO credential_version_fields (version_id, name, value_encrypted, iv, auth_tag, is_secret, sort_order)
       SELECT $2, name, value_encrypted, iv, auth_tag, is_secret, sort_order
         FROM credential_fields WHERE credential_id = $1`,
      [id, ver[0].id]
    );
    await db.query(
      `DELETE FROM credential_versions
        WHERE credential_id = $1
          AND id NOT IN (SELECT id FROM credential_versions WHERE credential_id = $1
                          ORDER BY id DESC LIMIT $2)`,
      [id, MAX_VERSIONS]
    );
    await db.query(`DELETE FROM credential_fields WHERE credential_id = $1`, [id]);
    await insertFields(db, id, input.fields);
    const { rows } = await db.query(
      `UPDATE credentials SET summary = $2, updated_by_user_id = $3, updated_at = $4
        WHERE id = $1 RETURNING id, summary, updated_at`,
      [id, input.summary, actor.id, now]
    );
    await recordAudit(db, {
      actor,
      ip,
      action: "update",
      credentialId: id,
      projectId: cur[0].project_id,
      detail: { fieldCount: input.fields.length },
    });
    return summaryOf(rows[0], input.fields.length);
  });
}

// Credentials inside a deleted project can't be deleted or restored on their
// own; the project comes back first.
async function setDeleted(actor, ip, id, deleted) {
  return inTransaction(async (db) => {
    const { rows } = await db.query(
      deleted
        ? `UPDATE credentials c SET deleted_at = $2, deleted_by_user_id = $3
             FROM credential_projects p
            WHERE c.id = $1 AND c.deleted_at IS NULL AND p.id = c.project_id AND p.deleted_at IS NULL
          RETURNING c.id, c.project_id`
        : `UPDATE credentials c SET deleted_at = NULL, deleted_by_user_id = NULL, updated_at = $2, updated_by_user_id = $3
             FROM credential_projects p
            WHERE c.id = $1 AND c.deleted_at IS NOT NULL AND p.id = c.project_id AND p.deleted_at IS NULL
          RETURNING c.id, c.project_id`,
      [id, Date.now(), actor.id]
    );
    if (!rows[0]) return null;
    await recordAudit(db, {
      actor,
      ip,
      action: deleted ? "delete" : "restore",
      credentialId: id,
      projectId: rows[0].project_id,
    });
    return { id, projectId: rows[0].project_id };
  });
}

export const softDeleteCredential = (actor, ip, id) => setDeleted(actor, ip, id, true);
export const restoreCredential = (actor, ip, id) => setDeleted(actor, ip, id, false);

/**
 * The second and only other decrypting path: everything a PDF export needs.
 * The /export route checks the admin-granted permission and a fresh
 * authenticator code, and records the `export` audit row, before calling it.
 * `projectId` = one project (any status); otherwise active projects, plus
 * inactive ones with `includeInactive`. Projects with no credentials are left
 * out of a full export.
 */
export async function loadCredentialsForExport({ projectId = null, includeInactive = false }) {
  const { rows: projects } = await pool.query(
    `SELECT ${PROJECT_COLS} FROM credential_projects p
      WHERE p.deleted_at IS NULL AND ${projectId ? "p.id = $1" : includeInactive ? "TRUE" : "p.status = 'active'"}
      ORDER BY lower(p.name)`,
    projectId ? [projectId] : []
  );
  if (projects.length === 0) return [];
  const ids = projects.map((p) => p.id);
  const { rows: creds } = await pool.query(
    `SELECT id, project_id, summary FROM credentials
      WHERE project_id = ANY($1) AND deleted_at IS NULL
      ORDER BY lower(summary), id`,
    [ids]
  );
  const { rows: fields } = await pool.query(
    `SELECT credential_id, name, value_encrypted, iv, auth_tag, is_secret
       FROM credential_fields WHERE credential_id = ANY($1)
      ORDER BY credential_id, sort_order, id`,
    [creds.map((c) => c.id)]
  );
  const fieldsBy = new Map();
  for (const f of fields) {
    const list = fieldsBy.get(f.credential_id) ?? [];
    list.push({
      name: f.name,
      value: decryptValue({ ciphertext: f.value_encrypted, iv: f.iv, tag: f.auth_tag }, credentialAad(f.credential_id)),
      isSecret: f.is_secret,
    });
    fieldsBy.set(f.credential_id, list);
  }
  const credsBy = new Map();
  for (const c of creds) {
    const list = credsBy.get(c.project_id) ?? [];
    list.push({ id: c.id, summary: c.summary, fields: fieldsBy.get(c.id) ?? [] });
    credsBy.set(c.project_id, list);
  }
  return projects
    .map((p) => ({ project: rowToProject(p), credentials: credsBy.get(p.id) ?? [] }))
    .filter((g) => projectId || g.credentials.length > 0);
}

/** For browser-reported reveal/copy events: the credential must be live. */
export async function credentialProjectId(id) {
  const { rows } = await pool.query(
    `SELECT c.project_id
       FROM credentials c
       JOIN credential_projects p ON p.id = c.project_id AND p.deleted_at IS NULL
      WHERE c.id = $1 AND c.deleted_at IS NULL`,
    [id]
  );
  return rows[0]?.project_id ?? null;
}

/**
 * Activity feed, newest first, `limit` rows older than `before` (an audit id).
 * Names come from the live rows so a renamed project shows its current name.
 */
export async function listActivity({ before = null, limit = 50, action = null, userId = null, projectId = null }) {
  const where = [];
  const params = [];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (before) add("l.id < ?", before);
  if (action) add("l.action = ?", action);
  if (userId) add("l.user_id = ?", userId);
  if (projectId) add("l.project_id = ?", projectId);
  params.push(limit + 1);
  const { rows } = await pool.query(
    `SELECT l.id, l.user_id, l.username, l.action, l.detail, l.ip, l.created_at,
            l.project_id, p.name AS project_name, l.credential_id, c.summary AS credential_summary,
            l.authenticator_id, a.name AS authenticator_name
       FROM credential_audit_logs l
       LEFT JOIN credential_projects p ON p.id = l.project_id
       LEFT JOIN credentials c ON c.id = l.credential_id
       LEFT JOIN credential_authenticators a ON a.id = l.authenticator_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY l.id DESC
      LIMIT $${params.length}`,
    params
  );
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => ({
      id: Number(r.id),
      at: Number(r.created_at),
      user: r.user_id || r.username ? { id: r.user_id, username: r.username } : null,
      action: r.action,
      project: r.project_id ? { id: r.project_id, name: r.project_name } : null,
      credential: r.credential_id ? { id: r.credential_id, summary: r.credential_summary } : null,
      authenticator: r.authenticator_id ? { id: r.authenticator_id, name: r.authenticator_name } : null,
      detail: r.detail ?? null,
      ip: r.ip,
    })),
    nextBefore: rows.length > limit ? Number(page[page.length - 1].id) : null,
  };
}

/** Everyone who appears in the log, for the Activity page's user filter. */
export async function listActivityUsers() {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (user_id) user_id, username
       FROM credential_audit_logs WHERE user_id IS NOT NULL
      ORDER BY user_id, id DESC`
  );
  return rows.map((r) => ({ id: r.user_id, username: r.username })).sort((a, b) => a.username.localeCompare(b.username));
}
