// REST surface for the Authenticator page. Mounted at
// /api/credentials/authenticators by routes.js, after requireVault() and
// before `/:id` (which would read "authenticators" as a credential id), so
// the portal role, vault session and no-store header already apply.
//
//   GET    /                    live entries WITH current + next codes, plus every section (audited `otp_view`, throttled)
//   POST   /                    add { name?, account?, issuer?, secret | uri, algorithm?, digits?, period?, sectionId? }
//   PATCH  /:aid                rename / change account or section; secret or uri replaces the key
//   DELETE /:aid                any vault user: soft delete
//   GET    /deleted             Credentials admin: soft-deleted entries (no keys, no codes)
//   POST   /:aid/restore        Credentials admin: undo a delete
//   POST   /:aid/audit          browser-reported copy { action: "copy" }
//   POST   /sections            any vault user: new section { name }
//   PATCH  /sections/:sid       any vault user: rename { name }
//   DELETE /sections/:sid       any vault user: only while it holds no live account (409 section_not_empty)
//
// The setup key is never returned. Request bodies are never logged.

import express from "express";

import { requireCsrf } from "../middleware/requireCsrf.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { asyncRoute } from "../util/httpError.js";
import { clientIp } from "../util/clientIp.js";
import { parseAuthenticatorAudit, parseAuthenticatorInput, parseId, parseSectionInput } from "./validate.js";
import {
  authenticatorIsLive,
  createAuthenticator,
  createSection,
  deleteAuthenticator,
  deleteSection,
  getAuthenticatorCodes,
  listDeletedAuthenticators,
  renameSection,
  restoreAuthenticator,
  updateAuthenticator,
} from "./authenticators.js";
import { recordAudit } from "./db.js";
import { requireVaultAdmin } from "./vault.js";
import { pool } from "../../db.js";

const router = express.Router();
const adminOnly = requireVaultAdmin();

// The page refetches about once per code period (30 s) plus on tab focus.
const codesLimit = rateLimit({ capacity: 20, refillPerSec: 1 / 3, scope: "cred-otp" });
const auditLimit = rateLimit({ capacity: 60, refillPerSec: 1, scope: "cred-audit" });

const ctx = (req) => ({ actor: { id: req.user.id, username: req.user.username }, ip: clientIp(req) });

function notFound() {
  const e = new Error("Authenticator entry not found");
  e.status = 404;
  e.code = "not_found";
  return e;
}

router.get(
  "/",
  codesLimit,
  asyncRoute(async (req, res) => {
    const { actor, ip } = ctx(req);
    res.json(await getAuthenticatorCodes(actor, ip));
  })
);

router.post(
  "/",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const input = parseAuthenticatorInput(req.body);
    const { actor, ip } = ctx(req);
    res.status(201).json(await createAuthenticator(actor, ip, input));
  })
);

// Before /:aid routes, which would read "deleted" as an id.
router.get(
  "/deleted",
  adminOnly,
  asyncRoute(async (_req, res) => {
    res.json(await listDeletedAuthenticators());
  })
);

// Sections, also before /:aid.
function sectionNotFound() {
  const e = new Error("Section not found");
  e.status = 404;
  e.code = "not_found";
  return e;
}

router.post(
  "/sections",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const { actor, ip } = ctx(req);
    res.status(201).json(await createSection(actor, ip, parseSectionInput(req.body)));
  })
);

router.patch(
  "/sections/:sid",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.sid, "section id");
    const { actor, ip } = ctx(req);
    const out = await renameSection(actor, ip, id, parseSectionInput(req.body));
    if (!out) throw sectionNotFound();
    res.json(out);
  })
);

router.delete(
  "/sections/:sid",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.sid, "section id");
    const { actor, ip } = ctx(req);
    if (!(await deleteSection(actor, ip, id))) throw sectionNotFound();
    res.status(204).end();
  })
);

router.patch(
  "/:aid",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.aid, "authenticator id");
    const input = parseAuthenticatorInput(req.body, { partial: true });
    const { actor, ip } = ctx(req);
    const out = await updateAuthenticator(actor, ip, id, input);
    if (!out) throw notFound();
    res.json(out);
  })
);

router.delete(
  "/:aid",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.aid, "authenticator id");
    const { actor, ip } = ctx(req);
    if (!(await deleteAuthenticator(actor, ip, id))) throw notFound();
    res.status(204).end();
  })
);

router.post(
  "/:aid/restore",
  requireCsrf(),
  adminOnly,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.aid, "authenticator id");
    const { actor, ip } = ctx(req);
    const out = await restoreAuthenticator(actor, ip, id);
    if (!out) throw notFound();
    res.json(out);
  })
);

router.post(
  "/:aid/audit",
  requireCsrf(),
  auditLimit,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.aid, "authenticator id");
    const { action } = parseAuthenticatorAudit(req.body);
    if (!(await authenticatorIsLive(id))) throw notFound();
    const { actor, ip } = ctx(req);
    await recordAudit(pool, { actor, ip, action, authenticatorId: id });
    res.status(204).end();
  })
);

export default router;
