// Vault sign-in and the admin Access page. Mounted at /api/credentials/vault,
// behind the router's requireAuth + admin/operator check, but NOT behind
// requireVault: this is how you get a vault session in the first place.
//
//   GET    /status                  this user's vault state (account, role, enrolled, unlocked, expiresAt)
//   POST   /enroll                  first visit / after a reset → { challengeId, qr, secret, issuer, account }
//   POST   /verify                  { challengeId, code } → stores the authenticator, sets the vault cookie, { expiresAt }
//   POST   /unlock                  { code } → code-only unlock once the authenticator is set up
//   POST   /lock                    end this vault session
//   GET    /accounts                Access admin: every admin/operator and their vault login
//   PATCH  /accounts/:userId        Access admin: { role?, disabled?, canExport?, resetAuthenticator?, unlock? }
//
// Nobody creates or removes vault logins: every portal admin and operator has
// one automatically (vault.js). "Access admin" = portal admin (always) or a
// Credentials admin with an unlocked vault.

import express from "express";

import { requireCsrf } from "../middleware/requireCsrf.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { asyncRoute } from "../util/httpError.js";
import { clientIp } from "../util/clientIp.js";

import { recordAudit } from "./db.js";
import { parseId } from "./validate.js";
import {
  clearVaultCookie,
  endVaultSession,
  finishVaultEnroll,
  listVaultAccess,
  quickVaultUnlock,
  requireAccessAdmin,
  setVaultCookie,
  startVaultEnroll,
  updateVaultAccess,
  vaultStatus,
  vaultTokenOf,
} from "./vault.js";
import { pool } from "../../db.js";

const router = express.Router();
const adminOnly = requireAccessAdmin();
// Per portal user. The account lockout (5 failures) is the real brake; this
// stops scripted hammering between lockouts.
const loginLimit = rateLimit({ capacity: 10, refillPerSec: 0.1, scope: "cred-vault-login" });

const ctx = (req) => ({ actor: { id: req.user.id, username: req.user.username }, ip: clientIp(req) });

router.get(
  "/status",
  asyncRoute(async (req, res) => {
    res.json(await vaultStatus(req));
  })
);

router.post(
  "/enroll",
  requireCsrf(),
  loginLimit,
  asyncRoute(async (req, res) => {
    res.json(await startVaultEnroll(ctx(req), req.session?.sid));
  })
);

router.post(
  "/unlock",
  requireCsrf(),
  loginLimit,
  asyncRoute(async (req, res) => {
    const { token, expiresAt } = await quickVaultUnlock(ctx(req), req.session?.sid, req.body ?? {});
    setVaultCookie(res, token, expiresAt);
    res.json({ unlocked: true, expiresAt });
  })
);

router.post(
  "/verify",
  requireCsrf(),
  loginLimit,
  asyncRoute(async (req, res) => {
    const { token, expiresAt } = await finishVaultEnroll(ctx(req), req.session?.sid, req.body ?? {});
    setVaultCookie(res, token, expiresAt);
    res.json({ unlocked: true, expiresAt });
  })
);

router.post(
  "/lock",
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const token = vaultTokenOf(req);
    if (token) {
      await endVaultSession(token);
      await recordAudit(pool, { ...ctx(req), action: "vault_lock" });
    }
    clearVaultCookie(res);
    res.status(204).end();
  })
);

router.get(
  "/accounts",
  adminOnly,
  asyncRoute(async (_req, res) => {
    res.json(await listVaultAccess());
  })
);

router.patch(
  "/accounts/:userId",
  requireCsrf(),
  adminOnly,
  asyncRoute(async (req, res) => {
    await updateVaultAccess(ctx(req), parseId(req.params.userId, "user id"), req.body ?? {});
    res.json({ ok: true });
  })
);

export default router;
