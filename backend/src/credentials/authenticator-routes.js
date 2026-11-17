// REST surface for the Authenticator page. Mounted at
// /api/credentials/authenticators by routes.js, before requireVault() (no
// vault session needed, only the portal login) and before `/:id` (which would
// read "authenticators" as a credential id); the portal role and no-store
// header already apply.
//
//   GET    /                    live entries WITH current + next codes, plus every section (audited `otp_view`, throttled)
//   POST   /                    add { name?, account?, issuer?, secret | uri, algorithm?, digits?, period?, sectionId? }
//   PATCH  /:aid                rename / change account or section; secret or uri replaces the key
//   DELETE /:aid                any vault user: soft delete (audited `otp_delete`; there is no restore)
//   POST   /:aid/audit          browser-reported copy { action: "copy" }
//   POST   /:aid/share          the setup key as { uri, qr, secret } + the entry, for a phone app (audited `otp_share`)
//   POST   /sections            any vault user: new section { name }
//   PATCH  /sections/:sid       any vault user: rename { name }
//   DELETE /sections/:sid       any vault user: only while it holds no live account (409 section_not_empty)
//
// Only /:aid/share returns a setup key. Request bodies are never logged.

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
  renameSection,
  shareAuthenticator,
  updateAuthenticator,
} from "./authenticators.js";
import { recordAudit } from "./db.js";
import { pool } from "../../db.js";

const router = express.Router();

// The page refetches about once per code period (30 s) plus on tab focus.
const codesLimit = rateLimit({ capacity: 20, refillPerSec: 1 / 3, scope: "cred-otp" });
const auditLimit = rateLimit({ capacity: 60, refillPerSec: 1, scope: "cred-audit" });
// Setting up a phone takes a handful of shares; this stops one login from
// pulling every key in a burst.
const shareLimit = rateLimit({ capacity: 20, refillPerSec: 1 / 15, scope: "cred-otp-share" });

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

// Sections, before /:aid.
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

// POST, not GET: it writes an audit row and returns a key, so it needs the
// CSRF token and must never be prefetched or cached (the router is no-store).
router.post(
  "/:aid/share",
  requireCsrf(),
  shareLimit,
  asyncRoute(async (req, res) => {
    const id = parseId(req.params.aid, "authenticator id");
    const { actor, ip } = ctx(req);
    const out = await shareAuthenticator(actor, ip, id);
    if (!out) throw notFound();
    res.json(out);
  })
);

export default router;
