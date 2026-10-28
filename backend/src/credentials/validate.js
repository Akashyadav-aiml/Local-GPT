// Request validation for the credentials API. The backend has no schema
// library, so this follows the hand-written style of the other routers.
// Error messages never contain a submitted value: they end up in logs.

export const LIMITS = {
  projectName: 120,
  summary: 200,
  fieldName: 100,
  fieldValue: 5000,
  fields: 50,
  tag: 40,
  tags: 10,
};

// Field names that hold secrets. The frontend mirrors this list.
export const SECRET_NAME_RE = /pass|pin|secret|key|token/i;

export const PROJECT_STATUSES = ["active", "inactive"];

function invalid(message, field) {
  const e = new Error(message);
  e.status = 400;
  e.code = "invalid_input";
  if (field) e.field = field;
  return e;
}

function text(v) {
  return typeof v === "string" ? v.trim() : "";
}

/**
 * @returns {{ summary: string, fields: { name: string, value: string, isSecret: boolean }[] }}
 */
export function parseCredentialInput(body) {
  const summary = text(body?.summary);
  if (!summary) throw invalid("Summary is required", "summary");
  if (summary.length > LIMITS.summary) {
    throw invalid(`Summary must be at most ${LIMITS.summary} characters`, "summary");
  }

  if (!Array.isArray(body?.fields)) throw invalid("fields must be an array", "fields");
  if (body.fields.length > LIMITS.fields) {
    throw invalid(`At most ${LIMITS.fields} fields per credential`, "fields");
  }

  const fields = [];
  const seen = new Set();
  body.fields.forEach((raw, i) => {
    const name = text(raw?.name);
    const value = text(raw?.value);
    // Wholly empty rows are ignored; half-filled ones are a mistake.
    if (!name && !value) return;
    const row = `Field ${i + 1}`;
    if (!name) throw invalid(`${row} needs a name`, `fields.${i}.name`);
    if (!value) throw invalid(`${row} needs a value`, `fields.${i}.value`);
    if (name.length > LIMITS.fieldName) {
      throw invalid(`${row} name must be at most ${LIMITS.fieldName} characters`, `fields.${i}.name`);
    }
    if (value.length > LIMITS.fieldValue) {
      throw invalid(`${row} value must be at most ${LIMITS.fieldValue} characters`, `fields.${i}.value`);
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw invalid(`${row}: duplicate field name`, `fields.${i}.name`);
    seen.add(key);
    const isSecret = typeof raw?.isSecret === "boolean" ? raw.isSecret : SECRET_NAME_RE.test(name);
    fields.push({ name, value, isSecret });
  });

  if (fields.length === 0) {
    throw invalid("Add at least one field with a name and a value", "fields");
  }
  return { summary, fields };
}

function parseTags(raw) {
  if (!Array.isArray(raw)) throw invalid("tags must be an array", "tags");
  const tags = [];
  const seen = new Set();
  for (const t of raw) {
    const tag = text(t);
    if (!tag) continue;
    if (tag.length > LIMITS.tag) throw invalid(`Tags must be at most ${LIMITS.tag} characters`, "tags");
    if (seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  if (tags.length > LIMITS.tags) throw invalid(`At most ${LIMITS.tags} tags per project`, "tags");
  return tags;
}

/**
 * Create needs a name; update takes any subset.
 * @returns {{ name?: string, status?: "active" | "inactive", tags?: string[] }}
 */
export function parseProjectInput(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body?.name !== undefined) {
    const name = text(body?.name);
    if (!name) throw invalid("Project name is required", "name");
    if (name.length > LIMITS.projectName) {
      throw invalid(`Project name must be at most ${LIMITS.projectName} characters`, "name");
    }
    out.name = name;
  }
  if (body?.status !== undefined) {
    if (!PROJECT_STATUSES.includes(body.status)) throw invalid("status must be active or inactive", "status");
    out.status = body.status;
  }
  if (body?.tags !== undefined) out.tags = parseTags(body.tags);
  if (partial && Object.keys(out).length === 0) throw invalid("Nothing to update");
  return out;
}

export function parseId(raw, what = "id") {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    const e = new Error(`invalid ${what}`);
    e.status = 400;
    e.code = "invalid_id";
    throw e;
  }
  return id;
}

// Events the browser reports itself (the server can't see a click on the eye
// or the clipboard).
export const CLIENT_AUDIT_ACTIONS = ["reveal", "copy"];

export function parseClientAudit(body) {
  const action = body?.action;
  if (!CLIENT_AUDIT_ACTIONS.includes(action)) throw invalid("action must be reveal or copy", "action");
  const fieldName = text(body?.fieldName);
  if (fieldName.length > LIMITS.fieldName) throw invalid("fieldName too long", "fieldName");
  // Set when the value came from an old version (History dialog).
  const versionId = body?.versionId == null ? null : parseId(body.versionId, "version id");
  return { action, fieldName: fieldName || null, versionId };
}

/** A fresh authenticator code for a step-up action (`{ code }`). */
export function parseFreshCode(body) {
  const code = typeof body?.code === "string" ? body.code.replace(/\s/g, "") : "";
  if (!/^\d{6}$/.test(code)) throw invalid("Enter the 6-digit code from your authenticator app", "code");
  return code;
}

/**
 * PDF export request. The PDF password is the user's own choice (it opens
 * the file); never trimmed, never logged.
 * @returns {{ projectId: number | null, includeInactive: boolean, code: string, pdfPassword: string }}
 */
export function parseExportInput(body) {
  const scope = body?.scope;
  if (scope !== "all" && scope !== "project") throw invalid("scope must be all or project", "scope");
  const projectId = scope === "project" ? parseId(body?.projectId, "project id") : null;
  const pdfPassword = body?.pdfPassword;
  if (typeof pdfPassword !== "string" || pdfPassword.trim().length < 8 || pdfPassword.length > 64) {
    throw invalid("PDF password must be 8–64 characters", "pdfPassword");
  }
  const code = parseFreshCode(body);
  return { projectId, includeInactive: body?.includeInactive === true, code, pdfPassword };
}
