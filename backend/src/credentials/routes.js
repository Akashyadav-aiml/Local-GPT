// REST surface for Credentials. Mounted at /api/credentials.
//
//   GET    /projects                       projects + live credential counts
//   POST   /projects                       create a project (any role)
//   PATCH  /projects/:projectId            rename / set active|inactive / tags (any role)
//   DELETE /projects/:projectId            admin + fresh authenticator code ({ code }): soft delete, with its credentials
//   GET    /projects/deleted               admin: soft-deleted projects
//   POST   /projects/:projectId/restore    admin: undo a project delete
//   GET    /projects/:projectId            project + credential summaries (no values)
//   GET    /projects/:projectId/deleted    admin: soft-deleted credentials
//   POST   /projects/:projectId            create a credential
//   GET    /:id                            one credential WITH decrypted values (audited, rate-limited)
//   PUT    /:id                            replace summary + fields (the old ones are kept as a version)
//   GET    /:id/versions                   previous versions, newest first (no values)
//   GET    /:id/versions/:versionId        one previous version WITH decrypted values (audited `view_version`, rate-limited)
//   DELETE /:id                            admin: soft delete (only admins restore)
//   POST   /:id/restore                    admin: undo a soft delete
//   POST   /:id/audit                      browser-reported reveal / copy
//   GET    /activity                       admin: audit feed (?before, limit, action, userId, projectId)
//   GET    /activity/users                 admin: users who appear in the feed
//   POST   /export                         download as an encrypted PDF (admin-granted permission + fresh authenticator code)
//   /authenticators/*                       shared TOTP keys + live codes (authenticator-routes.js)
//   /vault/*                                vault sign-in + Access admin (vault-routes.js)
//
// Portal admins and operators only; viewers get 403 on everything. Everything
// except /vault and /authenticators needs an unlocked vault session (401
// `vault_locked`); the Authenticator needs only the portal login. "admin"
// above means the vault login's own role (Credentials admin), set on Access.
// Mutations need CSRF. Responses are no-store so values never land in a
// browser or proxy cache. Request bodies are never logged: they carry the
// plaintext values.

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { asyncRoute } from "../util/httpError.js";
import { clientIp } from "../util/clientIp.js";

import { credentialsKeyConfigured } from "./crypto.js";
import {
  parseClientAudit,
  parseCredentialInput,
  parseExportInput,
  parseFreshCode,
  parseId,
  parseProjectInput,
} from "./validate.js";
import {
  AUDIT_ACTIONS,
  createCredential,
  createProject,
  credentialProjectId,
  getCredential,
  getCredentialVersion,
  listCredentialVersions,
  getProject,
  listActivity,
  listActivityUsers,
  listCredentials,
  listDeletedCredentials,
  listDeletedProjects,
  listProjects,
  loadCredentialsForExport,
  recordAudit,
  restoreCredential,
  restoreProject,
  softDeleteCredential,
  softDeleteProject,
  updateCredential,
  updateProject,
} from "./db.js";
import { buildCredentialsPdf } from "./export-pdf.js";
import { canExport, confirmFreshCode, requireVault, requireVaultAdmin } from "./vault.js";
import vaultRouter from "./vault-routes.js";
import authenticatorRouter from "./authenticator-routes.js";
import { pool } from "../../db.js";
import { createDownloadTicket, wantsDownloadTicket } from "../util/download-tickets.js";

const router = express.Router();

router.use(requireAuth(), requireRole("admin", "operator"), (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (!credentialsKeyConfigured()) {
    return res
      .status(503)
      .json({ error: "Credentials are not configured on the server", code: "credentials_not_configured" });
  }
  next();
});

router.use("/vault", vaultRouter);
// No vault session: the Authenticator needs only the portal login (and role).
// Before every `/:id` route below, which would read "authenticators" as an id.
router.use("/authenticators", authenticatorRouter);
router.use(requireVault());

// Credentials admin = the vault login's role, not the portal role.
const adminOnly = requireVaultAdmin();
// Every GET /:id returns plaintext secrets: cap how fast one user can walk them.
const revealLimit = rateLimit({ capacity: 30, refillPerSec: 0.5, scope: "cred-reveal" });
const auditLimit = rateLimit({ capacity: 60, refillPerSec: 1, scope: "cred-audit" });
// A full export is every password at once: a few tries (typos in the code
// count), then 1 per minute.
const exportLimit = rateLimit({ capacity: 5, refillPerSec: 1 / 60, scope: "cred-export" });
// Deleting a project hides all its credentials: a few tries, then 1 per minute.
const projectDeleteLimit = rateLimit({ capacity: 5, refillPerSec: 1 / 60, scope: "cred-project-delete" });

function notFound(what) {
  const e = new Error(`${what} not found`);
  e.status = 404;
  e.code = "not_found";
  return e;
}

const ctx = (req) => ({ actor: { id: req.user.id, username: req.user.username }, ip: clientIp(req) });

router.get(
  "/activity",
  adminOnly,
  asyncRoute(async (req, res) => {
    const q = req.query;
    const action = typeof q.action === "string" && AUDIT_ACTIONS.includes(q.action) ? q.action : null;
    const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
    const idOrNull = (v, what) => (v === undefined || v === "" ? null : parseId(v, what));
    res.json(
      await listActivity({
        before: idOrNull(q.before, "cursor"),
        limit,
        action,
        userId: idOrNull(q.userId, "user id"),
        projectId: idOrNull(q.projectId, "project id"),
      })
    );
  })
);

router.get(
  "/activity/users",
  adminOnly,
  asyncRoute(async (_req, res) => {
    res.json(await listActivityUsers());
  })
);

router.get(
  "/projects",
  asyncRoute(async (_req, res) => {
    res.json(await listProjects());
  })
);

router.post(
  "/projects",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const { actor, ip } = ctx(req);
    res.status(201).json(await createProject(actor, ip, parseProjectInput(req.body)));
  })
);

router.patch(
  "/projects/:projectId",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.projectId, "project id");
    const { actor, ip } = ctx(req);
    const project = await updateProject(actor, ip, id, parseProjectInput(req.body, { partial: true }));
    if (!project) throw notFound("Project");
    res.json(project);
  })
);

router.delete(
  "/projects/:projectId",
  requireCsrf(),
  adminOnly,
  projectDeleteLimit,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.projectId, "project id");
    const code = parseFreshCode(req.body);
    // A missing project shouldn't use up the code.
    if (!(await getProject(id))) throw notFound("Project");
    const { actor, ip } = ctx(req);
    await confirmFreshCode({ actor, ip }, code, "delete_code");
    if (!(await softDeleteProject(actor, ip, id))) throw notFound("Project");
    res.status(204).end();
  })
);

// Before /projects/:projectId, which would read "deleted" as an id.
router.get(
  "/projects/deleted",
  adminOnly,
  asyncRoute(async (_req, res) => {
    res.json(await listDeletedProjects());
  })
);

router.post(
  "/projects/:projectId/restore",
  requireCsrf(),
  adminOnly,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.projectId, "project id");
    const { actor, ip } = ctx(req);
    const project = await restoreProject(actor, ip, id);
    if (!project) throw notFound("Deleted project");
    res.json(project);
  })
);

router.get(
  "/projects/:projectId",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.projectId, "project id");
    const project = await getProject(id);
    if (!project) throw notFound("Project");
    res.json({ project, credentials: await listCredentials(id) });
  })
);

router.get(
  "/projects/:projectId/deleted",
  adminOnly,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.projectId, "project id");
    if (!(await getProject(id))) throw notFound("Project");
    res.json(await listDeletedCredentials(id));
  })
);

router.post(
  "/projects/:projectId",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const projectId = parseId(req.params.projectId, "project id");
    const input = parseCredentialInput(req.body);
    const { actor, ip } = ctx(req);
    const created = await createCredential(actor, ip, projectId, input);
    if (!created) throw notFound("Project");
    res.status(201).json(created);
  })
);

router.get(
  "/:id",
  revealLimit,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const { actor, ip } = ctx(req);
    const credential = await getCredential(actor, ip, id);
    if (!credential) throw notFound("Credential");
    res.json(credential);
  })
);

router.get(
  "/:id/versions",
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const versions = await listCredentialVersions(id);
    if (!versions) throw notFound("Credential");
    res.json(versions);
  })
);

// Same budget as GET /:id: an old version is plaintext secrets too.
router.get(
  "/:id/versions/:versionId",
  revealLimit,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const versionId = parseId(req.params.versionId, "version id");
    const { actor, ip } = ctx(req);
    const version = await getCredentialVersion(actor, ip, id, versionId);
    if (!version) throw notFound("Version");
    res.json(version);
  })
);

router.put(
  "/:id",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const input = parseCredentialInput(req.body);
    const { actor, ip } = ctx(req);
    const updated = await updateCredential(actor, ip, id, input);
    if (!updated) throw notFound("Credential");
    res.json(updated);
  })
);

router.delete(
  "/:id",
  requireCsrf(),
  adminOnly,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const { actor, ip } = ctx(req);
    if (!(await softDeleteCredential(actor, ip, id))) throw notFound("Credential");
    res.status(204).end();
  })
);

router.post(
  "/:id/restore",
  requireCsrf(),
  adminOnly,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const { actor, ip } = ctx(req);
    const restored = await restoreCredential(actor, ip, id);
    if (!restored) throw notFound("Deleted credential");
    res.json(restored);
  })
);

router.post(
  "/:id/audit",
  requireCsrf(),
  auditLimit,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.id, "credential id");
    const { action, fieldName, versionId } = parseClientAudit(req.body);
    const projectId = await credentialProjectId(id);
    if (projectId == null) throw notFound("Credential");
    if (versionId != null) {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM credential_versions WHERE id = $1 AND credential_id = $2`,
        [versionId, id]
      );
      if (!rowCount) throw notFound("Version");
    }
    const { actor, ip } = ctx(req);
    await recordAudit(pool, {
      actor,
      ip,
      action,
      credentialId: id,
      projectId,
      detail: { ...(fieldName ? { fieldName } : { allFields: true }), ...(versionId != null ? { versionId } : {}) },
    });
    res.status(204).end();
  })
);

/**
 * Download credentials as a PDF, AES-256 encrypted with a password the user
 * picks. Needs the admin-granted export permission and a fresh authenticator
 * code on top of the vault session; the `export` audit row is written before
 * a single byte leaves (fail closed).
 */
router.post(
  "/export",
  requireCsrf(),
  exportLimit,
  asyncRoute(async (req, res) => {
    if (!(await canExport(req.user.id))) {
      const e = new Error("You don't have permission to download credentials. Ask an admin.");
      e.status = 403;
      e.code = "export_not_allowed";
      throw e;
    }
    const input = parseExportInput(req.body);
    const { actor, ip } = ctx(req);
    await confirmFreshCode({ actor, ip }, input.code);

    const groups = await loadCredentialsForExport(input);
    if (input.projectId && groups.length === 0) throw notFound("Project");
    const credentialCount = groups.reduce((n, g) => n + g.credentials.length, 0);
    await recordAudit(pool, {
      actor,
      ip,
      action: "export",
      projectId: input.projectId,
      detail: {
        scope: input.projectId ? "project" : "all",
        includeInactive: input.includeInactive,
        projectCount: groups.length,
        credentialCount,
      },
    });

    const scopeLabel = input.projectId
      ? `Project: ${groups[0].project.name}`
      : input.includeInactive
        ? "All projects (active and inactive)"
        : "All active projects";
    const pdf = await buildCredentialsPdf({
      groups,
      scopeLabel,
      exportedBy: actor.username,
      password: input.pdfPassword,
    });
    const slug = input.projectId
      ? groups[0].project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project"
      : "all";
    const filename = `credentials-${slug}-${new Date().toISOString().slice(0, 10)}.pdf`;
    // The Android app can't save a file the page builds: hand it a short-lived
    // GET link for this user instead (util/download-tickets.js).
    if (wantsDownloadTicket(req)) {
      const url = createDownloadTicket({ userId: req.user.id, body: pdf, contentType: "application/pdf", filename });
      res.json({ url, filename });
      return;
    }
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", `attachment; filename="${filename}"`);
    res.set("Content-Length", String(pdf.length));
    res.end(pdf);
  })
);

export default router;
