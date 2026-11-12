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

// ---------- Authenticator (shared TOTP keys) ----------

export const AUTHENTICATOR_LIMITS = {
  name: 80,
  account: 120,
  issuer: 80,
  // Base32 characters. 16 (80 bits) is the shortest key Google Authenticator
  // accepts; 128 bytes is far beyond any real one.
  secretMinChars: 16,
  secretMaxChars: 205,
  sectionName: 60,
};
export const AUTHENTICATOR_ALGORITHMS = ["SHA1", "SHA256", "SHA512"];

function otpError(message, code, field) {
  const e = invalid(message, field);
  e.code = code;
  return e;
}

/** Base32 setup key as typed (spaces, dashes, lower case, `=` padding allowed) → canonical form. */
export function normalizeTotpSecret(raw) {
  const s = String(raw ?? "").toUpperCase().replace(/[\s=-]/g, "");
  if (!s) throw otpError("Setup key is required", "invalid_input", "secret");
  if (!/^[A-Z2-7]+$/.test(s)) throw otpError("Setup key may only hold letters A–Z and digits 2–7", "otp_invalid_secret", "secret");
  if (s.length < AUTHENTICATOR_LIMITS.secretMinChars) {
    throw otpError(`Setup key must be at least ${AUTHENTICATOR_LIMITS.secretMinChars} characters`, "otp_invalid_secret", "secret");
  }
  if (s.length > AUTHENTICATOR_LIMITS.secretMaxChars) throw otpError("Setup key is too long", "otp_invalid_secret", "secret");
  return s;
}

function parseAlgorithm(v) {
  const a = String(v ?? "SHA1").toUpperCase().replace("-", "");
  if (!AUTHENTICATOR_ALGORITHMS.includes(a)) throw otpError("algorithm must be SHA1, SHA256 or SHA512", "invalid_input", "algorithm");
  return a;
}

function parseIntIn(v, def, min, max, field) {
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw otpError(`${field} must be ${min}–${max}`, "invalid_input", field);
  return n;
}

/**
 * Reads an `otpauth://totp/Issuer:account?secret=…&issuer=…` link (what a
 * setup QR code holds). Counter-based (hotp) links and Google
 * Authenticator's "Transfer accounts" export are refused with their own codes.
 * @returns {{ secret: string, issuer: string, account: string, algorithm: string, digits: number, period: number }}
 */
export function parseOtpauthUri(raw) {
  const s = String(raw ?? "").trim();
  if (/^otpauth-migration:/i.test(s)) {
    throw otpError(
      "This is a Google Authenticator export code. Use the setup QR code or key from the website instead.",
      "otp_migration_unsupported",
      "uri"
    );
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    u = null;
  }
  if (!u || u.protocol !== "otpauth:") throw otpError("Not an authenticator link (otpauth://…)", "otp_invalid_uri", "uri");
  const type = (u.host || u.hostname).toLowerCase();
  if (type === "hotp") throw otpError("Counter-based (HOTP) keys are not supported", "otp_hotp_unsupported", "uri");
  if (type !== "totp") throw otpError("Not an authenticator link (otpauth://totp/…)", "otp_invalid_uri", "uri");

  let label = "";
  try {
    label = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
  } catch {
    label = u.pathname.replace(/^\/+/, "");
  }
  const colon = label.indexOf(":");
  const labelIssuer = colon >= 0 ? label.slice(0, colon).trim() : "";
  const account = (colon >= 0 ? label.slice(colon + 1) : label).trim();
  const p = u.searchParams;
  return {
    secret: normalizeTotpSecret(p.get("secret")),
    issuer: (p.get("issuer") || labelIssuer).trim().slice(0, AUTHENTICATOR_LIMITS.issuer),
    account: account.slice(0, AUTHENTICATOR_LIMITS.account),
    algorithm: parseAlgorithm(p.get("algorithm") ?? undefined),
    digits: parseIntIn(p.get("digits"), 6, 6, 8, "digits"),
    period: parseIntIn(p.get("period"), 30, 10, 120, "period"),
  };
}

function capped(v, max, label, field) {
  const s = text(v);
  if (s.length > max) throw invalid(`${label} must be at most ${max} characters`, field);
  return s;
}

/**
 * Create: `{ name?, account?, issuer?, secret, algorithm?, digits?, period? }` or
 * `{ name?, account?, uri }` (a pasted link or a decoded QR). The name falls
 * back to the link's issuer, then its account; the account to the link's.
 * Update (`partial`): any of `name`, `account`; a new `secret` or `uri`
 * replaces the key and its settings, never the name or account.
 * @returns {{ name?: string, account?: string, key?: { secret: string, issuer: string,
 *             algorithm: string, digits: number, period: number } }}
 */
export function parseAuthenticatorInput(body, { partial = false } = {}) {
  const out = {};
  const given = (v) => v !== undefined && v !== null && v !== "";
  let link = null;
  if (given(body?.uri)) {
    link = parseOtpauthUri(body.uri);
    const { account: _account, ...key } = link;
    out.key = key;
  } else if (!partial || given(body?.secret)) {
    out.key = {
      secret: normalizeTotpSecret(body?.secret),
      issuer: capped(body?.issuer, AUTHENTICATOR_LIMITS.issuer, "Issuer", "issuer"),
      algorithm: parseAlgorithm(body?.algorithm),
      digits: parseIntIn(body?.digits, 6, 6, 8, "digits"),
      period: parseIntIn(body?.period, 30, 10, 120, "period"),
    };
  }

  if (!partial || body?.account !== undefined) {
    out.account = capped(body?.account, AUTHENTICATOR_LIMITS.account, "Account", "account") || (!partial && link?.account) || "";
  }
  if (!partial || body?.name !== undefined) {
    const name = capped(body?.name, AUTHENTICATOR_LIMITS.name, "Name", "name") || (!partial && link ? link.issuer || link.account : "");
    if (!name) throw invalid("Name is required", "name");
    out.name = name.slice(0, AUTHENTICATOR_LIMITS.name);
  }
  // `sectionId`: a section id, or null for "No section". Omitted on create = none.
  if (body?.sectionId !== undefined) {
    out.sectionId = body.sectionId === null ? null : parseId(body.sectionId, "section id");
  } else if (!partial) {
    out.sectionId = null;
  }
  if (partial && Object.keys(out).length === 0) throw invalid("Nothing to update");
  return out;
}

export function parseAuthenticatorAudit(body) {
  if (body?.action !== "copy") throw invalid("action must be copy", "action");
  return { action: "otp_copy" };
}

export function parseSectionInput(body) {
  const name = capped(body?.name, AUTHENTICATOR_LIMITS.sectionName, "Section name", "name");
  if (!name) throw invalid("Section name is required", "name");
  return { name };
}
