// Credentials vault: an authenticator-code sign-in in front of the whole
// Credentials section, on top of the portal login.
//
//   1. Every portal admin and operator has a vault login without anyone
//      creating it (portal admins as Credentials admins, operators as users);
//      an admin changes role and PDF permission on Access. No email or password.
//   2. The first time they open Credentials (or after an admin resets their
//      authenticator) they scan a QR code into an authenticator app and type
//      its code; after that they only type the 6-digit code.
//   3. A vault session (httpOnly cookie, bound to the portal session) unlocks
//      the section for CREDENTIALS_VAULT_TTL_MS (default 1 hour), then expires.
//
//   credential_vault_accounts   one per portal admin/operator, added the first
//                               time it's needed; AES-GCM encrypted TOTP
//                               secret, lockout state. `username` is only the
//                               label shown in the authenticator app.
//   credential_vault_sessions   sha256(token) → user, portal session, expiry
//
// Five wrong codes lock the account for 15 minutes; an admin can unlock it
// early. A TOTP step is accepted once (replay guard).

import crypto from "node:crypto";
import cookie from "cookie";
import QRCode from "qrcode";

import { pool } from "../../db.js";
import { COOKIE_SAMESITE, COOKIE_SECURE } from "../auth/config.js";
import { parseCookies } from "../middleware/requireAuth.js";
import { decryptValue, encryptValue } from "./crypto.js";
import { recordAudit } from "./db.js";
import { base32Decode, base32Encode, generateSecret, otpauthUrl, verifyTotp } from "./totp.js";

export const VAULT_COOKIE = "portal_vault";
const COOKIE_PATH = "/api/credentials";
const ISSUER = "4XBO Credentials";
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60_000;
const CHALLENGE_TTL_MS = 5 * 60_000;
export const VAULT_ROLES = ["admin", "user"];

export function vaultTtlMs() {
  return Math.max(60_000, Number(process.env.CREDENTIALS_VAULT_TTL_MS) || 60 * 60_000);
}

export async function initVaultSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_vault_accounts (
      user_id             INTEGER PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
      username            TEXT NOT NULL,
      password_hash       TEXT NOT NULL,
      totp_secret         BYTEA,
      totp_iv             BYTEA,
      totp_tag            BYTEA,
      totp_last_step      BIGINT NOT NULL DEFAULT -1,
      enrolled_at         BIGINT,
      failed_attempts     INTEGER NOT NULL DEFAULT 0,
      locked_until        BIGINT,
      disabled_at         BIGINT,
      last_unlock_at      BIGINT,
      created_by_user_id  INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at          BIGINT NOT NULL,
      updated_at          BIGINT NOT NULL
    );
  `);
  // Email logins are gone: `username` is now just the authenticator label
  // (the portal username for new logins), so it no longer has to be unique.
  await pool.query(`DROP INDEX IF EXISTS ux_credential_vault_username`);
  await pool.query(`ALTER TABLE credential_vault_accounts ALTER COLUMN password_hash DROP NOT NULL`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS credential_vault_sessions (
      token_hash  TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES credential_vault_accounts(user_id) ON DELETE CASCADE,
      portal_sid  TEXT NOT NULL,
      created_at  BIGINT NOT NULL,
      expires_at  BIGINT NOT NULL
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS ix_credential_vault_sessions_user ON credential_vault_sessions(user_id)`);
  // Admin-granted: may download credentials as a PDF.
  await pool.query(`ALTER TABLE credential_vault_accounts ADD COLUMN IF NOT EXISTS can_export BOOLEAN NOT NULL DEFAULT FALSE`);
  // Credentials role: `admin` manages logins, sees Activity, deletes and edits
  // projects; `user` works with credentials. Independent of the portal role.
  await pool.query(`ALTER TABLE credential_vault_accounts ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user'`);
  await pool.query(`
    ALTER TABLE credential_vault_accounts DROP CONSTRAINT IF EXISTS credential_vault_accounts_role_chk;
    ALTER TABLE credential_vault_accounts ADD CONSTRAINT credential_vault_accounts_role_chk CHECK (role IN ('admin','user'));
  `);
  // Legacy (email + password sign-in, removed): no longer read or written.
  await pool.query(
    `ALTER TABLE credential_vault_accounts ADD COLUMN IF NOT EXISTS needs_password BOOLEAN NOT NULL DEFAULT TRUE`
  );
}

function httpError(status, message, code, extra = {}) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  Object.assign(e, extra);
  return e;
}

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const totpAad = (userId) => Buffer.from(`vault-totp:${userId}`, "utf8");

// ---------- cookies ----------

export function vaultTokenOf(req) {
  return parseCookies(req)[VAULT_COOKIE] || null;
}

export function setVaultCookie(res, token, expiresAt) {
  res.append(
    "Set-Cookie",
    cookie.serialize(VAULT_COOKIE, token, {
      httpOnly: true,
      secure: COOKIE_SECURE,
      sameSite: COOKIE_SAMESITE,
      path: COOKIE_PATH,
      maxAge: Math.max(1, Math.floor((expiresAt - Date.now()) / 1000)),
    })
  );
}

export function clearVaultCookie(res) {
  res.append(
    "Set-Cookie",
    cookie.serialize(VAULT_COOKIE, "", {
      httpOnly: true,
      secure: COOKIE_SECURE,
      sameSite: COOKIE_SAMESITE,
      path: COOKIE_PATH,
      maxAge: 0,
    })
  );
}

// ---------- sessions ----------

/** A live session for this user + portal session (with the login's role), or null. */
export async function loadVaultSession(token, userId, portalSid) {
  if (!token) return null;
  const { rows } = await pool.query(
    `SELECT s.expires_at, a.role
       FROM credential_vault_sessions s
       JOIN credential_vault_accounts a ON a.user_id = s.user_id
      WHERE s.token_hash = $1 AND s.user_id = $2 AND s.portal_sid = $3
        AND s.expires_at > $4 AND a.disabled_at IS NULL AND a.enrolled_at IS NOT NULL`,
    [sha256(token), userId, portalSid, Date.now()]
  );
  return rows[0] ? { expiresAt: Number(rows[0].expires_at), role: rows[0].role } : null;
}

export async function endVaultSession(token) {
  if (!token) return;
  await pool.query(`DELETE FROM credential_vault_sessions WHERE token_hash = $1`, [sha256(token)]);
}

/** Every data route sits behind this. 401 `vault_locked` = sign in to the vault. */
export function requireVault() {
  return async function requireVaultMw(req, res, next) {
    try {
      const session = await loadVaultSession(vaultTokenOf(req), req.user.id, req.session?.sid);
      if (!session) {
        return res.status(401).json({ error: "Credentials are locked. Sign in to the vault.", code: "vault_locked" });
      }
      req.vault = session;
      next();
    } catch {
      res.status(500).json({ error: "vault check failed" });
    }
  };
}

const adminRequired = (res) =>
  res.status(403).json({ error: "Only Credentials admins can do this", code: "vault_admin_required" });

/** After requireVault(): the vault login's own role must be `admin`. */
export function requireVaultAdmin() {
  return function requireVaultAdminMw(req, res, next) {
    if (req.vault?.role === "admin") return next();
    return adminRequired(res);
  };
}

/**
 * Managing vault logins (Access page): portal admins always (even before
 * they've set up their own authenticator), otherwise a Credentials admin with
 * an unlocked vault.
 */
export function requireAccessAdmin() {
  return async function requireAccessAdminMw(req, res, next) {
    try {
      if (req.user.role === "admin") return next();
      const session = await loadVaultSession(vaultTokenOf(req), req.user.id, req.session?.sid);
      if (session?.role === "admin") return next();
      return adminRequired(res);
    } catch {
      res.status(500).json({ error: "vault check failed" });
    }
  };
}

// ---------- sign-in ----------

// Pending authenticator setups between showing the QR code and the first
// code. In memory: a backend restart only means scanning a new QR code.
const challenges = new Map();

function sweepChallenges() {
  const now = Date.now();
  for (const [id, c] of challenges) if (c.expiresAt <= now) challenges.delete(id);
}

/**
 * Adds the vault login of every portal admin/operator that lacks one (or of
 * just `userId`), so a new employee can open Credentials without an admin
 * creating anything. Portal admins start as Credentials admins.
 */
async function provisionVaultAccounts(userId = null) {
  const now = Date.now();
  await pool.query(
    `INSERT INTO credential_vault_accounts (user_id, username, role, created_at, updated_at)
     SELECT u.id, u.username, CASE WHEN u.role = 'admin' THEN 'admin' ELSE 'user' END, $2, $2
       FROM auth_users u
      WHERE u.role IN ('admin', 'operator') AND u.deleted_at IS NULL AND ($1::int IS NULL OR u.id = $1)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, now]
  );
}

async function accountOf(userId) {
  const select = () => pool.query(`SELECT * FROM credential_vault_accounts WHERE user_id = $1`, [userId]);
  let { rows } = await select();
  if (!rows[0]) {
    await provisionVaultAccounts(userId);
    ({ rows } = await select());
  }
  return rows[0] ?? null;
}

function lockedOutError(lockedUntil) {
  const retryAfter = Math.ceil((Number(lockedUntil) - Date.now()) / 1000);
  return httpError(
    423,
    `Too many failed attempts. Try again in ${Math.ceil(retryAfter / 60)} min or ask an admin to unlock you.`,
    "vault_locked_out",
    { retryAfter }
  );
}

async function recordFailure(account, ctx, stage) {
  const now = Date.now();
  const { rows } = await pool.query(
    `UPDATE credential_vault_accounts
        SET failed_attempts = failed_attempts + 1,
            locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN $3::bigint ELSE locked_until END,
            updated_at = $4
      WHERE user_id = $1
    RETURNING failed_attempts, locked_until`,
    [account.user_id, MAX_FAILS, now + LOCK_MS, now]
  );
  await recordAudit(pool, { ...ctx, action: "vault_failed", detail: { stage, attempts: rows[0]?.failed_attempts } });
  return rows[0];
}

export async function vaultStatus(req) {
  const account = await accountOf(req.user.id);
  const session = account ? await loadVaultSession(vaultTokenOf(req), req.user.id, req.session?.sid) : null;
  return {
    hasAccount: !!account,
    role: account?.role ?? null,
    // false = the first visit shows the QR code to set up the authenticator.
    enrolled: !!account?.enrolled_at,
    disabled: !!account?.disabled_at,
    lockedUntil: account?.locked_until && Number(account.locked_until) > Date.now() ? Number(account.locked_until) : null,
    unlocked: !!session,
    expiresAt: session?.expiresAt ?? null,
    ttlMs: vaultTtlMs(),
    canExport: !!account?.can_export,
    // Portal admins may always manage logins, even before they have one.
    canManageAccess: req.user.role === "admin" || session?.role === "admin",
  };
}

/**
 * Asks for a new authenticator code on top of an open vault session, for
 * actions as heavy as exporting everything or deleting a project. Same replay
 * guard and lockout as sign-in. `stage` names the action in the
 * `vault_failed` audit row.
 */
export async function confirmFreshCode(ctx, code, stage = "export_code") {
  const account = await accountOf(ctx.actor.id);
  if (!account || account.disabled_at || !account.enrolled_at) {
    throw httpError(403, "Your vault login is not active", "vault_disabled");
  }
  if (account.locked_until && Number(account.locked_until) > Date.now()) throw lockedOutError(account.locked_until);
  const step = verifyTotp(storedSecret(account), code, { lastStep: Number(account.totp_last_step) });
  if (step === null) {
    const after = await recordFailure(account, ctx, stage);
    if (after?.locked_until && Number(after.locked_until) > Date.now()) throw lockedOutError(after.locked_until);
    throw httpError(401, "That code didn't match. Use the current code from your authenticator app.", "invalid_code");
  }
  await pool.query(`UPDATE credential_vault_accounts SET totp_last_step = $2 WHERE user_id = $1`, [account.user_id, step]);
}

export async function canExport(userId) {
  const { rows } = await pool.query(`SELECT can_export FROM credential_vault_accounts WHERE user_id = $1`, [userId]);
  return !!rows[0]?.can_export;
}

/**
 * Authenticator setup, first step (first visit, or after an admin reset): a
 * fresh secret and its QR code. finishVaultEnroll() confirms it with a code.
 */
export async function startVaultEnroll(ctx, sid) {
  const account = await accountOf(ctx.actor.id);
  if (!account) throw httpError(403, "Only admins and operators can use Credentials.", "no_vault_account");
  if (account.disabled_at) throw httpError(403, "Your Credentials login is disabled. Ask an admin.", "vault_disabled");
  if (account.locked_until && Number(account.locked_until) > Date.now()) throw lockedOutError(account.locked_until);
  if (account.enrolled_at) {
    throw httpError(409, "Your authenticator is already set up. Enter its code.", "already_enrolled");
  }

  sweepChallenges();
  const challengeId = crypto.randomBytes(24).toString("base64url");
  const pendingSecret = generateSecret();
  challenges.set(challengeId, {
    userId: account.user_id,
    sid,
    pendingSecret,
    attempts: 0,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });
  const url = otpauthUrl({ secret: pendingSecret, account: account.username, issuer: ISSUER });
  return {
    challengeId,
    qr: await QRCode.toDataURL(url, { margin: 1, width: 220, errorCorrectionLevel: "M" }),
    secret: base32Encode(pendingSecret),
    issuer: ISSUER,
    account: account.username,
  };
}

/** First code from the new authenticator: stores it and opens a session. */
export async function finishVaultEnroll(ctx, sid, { challengeId, code }) {
  const ch = typeof challengeId === "string" ? challenges.get(challengeId) : undefined;
  if (!ch || ch.expiresAt <= Date.now() || ch.userId !== ctx.actor.id || ch.sid !== sid) {
    if (ch) challenges.delete(challengeId);
    throw httpError(401, "Setup expired. Scan the new QR code.", "challenge_expired");
  }
  const account = await accountOf(ctx.actor.id);
  if (!account || account.disabled_at) {
    challenges.delete(challengeId);
    throw httpError(403, "Your Credentials login is disabled. Ask an admin.", "vault_disabled");
  }
  if (account.locked_until && Number(account.locked_until) > Date.now()) {
    challenges.delete(challengeId);
    throw lockedOutError(account.locked_until);
  }
  if (account.enrolled_at) {
    challenges.delete(challengeId);
    throw httpError(409, "Your authenticator is already set up. Enter its code.", "already_enrolled");
  }

  const step = verifyTotp(ch.pendingSecret, code, { lastStep: Number(account.totp_last_step) });
  if (step === null) {
    ch.attempts += 1;
    if (ch.attempts >= MAX_FAILS) challenges.delete(challengeId);
    const after = await recordFailure(account, ctx, "code");
    if (after?.locked_until && Number(after.locked_until) > Date.now()) throw lockedOutError(after.locked_until);
    throw httpError(401, "That code didn't match. Check your authenticator app and try again.", "invalid_code");
  }
  challenges.delete(challengeId);
  return openSession(ctx, account, sid, step, { enrollSecret: ch.pendingSecret, method: "enroll" });
}

/** Code-only unlock once the authenticator is set up. */
export async function quickVaultUnlock(ctx, sid, { code }) {
  const account = await accountOf(ctx.actor.id);
  if (!account) throw httpError(403, "Only admins and operators can use Credentials.", "no_vault_account");
  if (account.disabled_at) throw httpError(403, "Your Credentials login is disabled. Ask an admin.", "vault_disabled");
  if (!account.enrolled_at) throw httpError(401, "Set up your authenticator first.", "enroll_required");
  if (account.locked_until && Number(account.locked_until) > Date.now()) throw lockedOutError(account.locked_until);
  const step = verifyTotp(storedSecret(account), code, { lastStep: Number(account.totp_last_step) });
  if (step === null) {
    const after = await recordFailure(account, ctx, "code");
    if (after?.locked_until && Number(after.locked_until) > Date.now()) throw lockedOutError(after.locked_until);
    throw httpError(401, "That code didn't match. Check your authenticator app and try again.", "invalid_code");
  }
  return openSession(ctx, account, sid, step, { enrollSecret: null, method: "code" });
}

// The secret is stored encrypted as base32 text (what the QR carried).
function storedSecret(account) {
  return base32Decode(
    decryptValue({ ciphertext: account.totp_secret, iv: account.totp_iv, tag: account.totp_tag }, totpAad(account.user_id))
  );
}

async function openSession(ctx, account, sid, step, { enrollSecret, method }) {
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  const expiresAt = now + vaultTtlMs();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (enrollSecret) {
      const box = encryptValue(base32Encode(enrollSecret), totpAad(account.user_id));
      // Guarded so two tabs setting up at once can't overwrite each other.
      const { rowCount } = await client.query(
        `UPDATE credential_vault_accounts
            SET totp_secret = $2, totp_iv = $3, totp_tag = $4, enrolled_at = $5
          WHERE user_id = $1 AND enrolled_at IS NULL`,
        [account.user_id, box.ciphertext, box.iv, box.tag, now]
      );
      if (rowCount === 0) {
        throw httpError(409, "Your authenticator is already set up. Enter its code.", "already_enrolled");
      }
      await recordAudit(client, { ...ctx, action: "vault_enroll" });
    }
    await client.query(
      `UPDATE credential_vault_accounts
          SET totp_last_step = $2, failed_attempts = 0, locked_until = NULL,
              last_unlock_at = $3, updated_at = $3
        WHERE user_id = $1`,
      [account.user_id, step, now]
    );
    await client.query(`DELETE FROM credential_vault_sessions WHERE user_id = $1 AND expires_at <= $2`, [
      account.user_id,
      now,
    ]);
    await client.query(
      `INSERT INTO credential_vault_sessions (token_hash, user_id, portal_sid, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [sha256(token), account.user_id, sid, now, expiresAt]
    );
    await recordAudit(client, { ...ctx, action: "vault_unlock", detail: { expiresAt, method } });
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  return { token, expiresAt };
}

// ---------- admin: Access page ----------

/** Every portal admin/operator with their vault login (added here if missing). */
export async function listVaultAccess() {
  await provisionVaultAccounts();
  const { rows } = await pool.query(
    `SELECT u.id, u.username AS portal_username, u.role, u.enabled,
            a.enrolled_at, a.disabled_at, a.locked_until, a.last_unlock_at, a.created_at,
            a.can_export, a.role AS vault_role
       FROM auth_users u
       JOIN credential_vault_accounts a ON a.user_id = u.id
      WHERE u.role IN ('admin', 'operator') AND u.deleted_at IS NULL
      ORDER BY lower(u.username)`
  );
  const now = Date.now();
  return rows.map((r) => ({
    userId: r.id,
    portalUsername: r.portal_username,
    role: r.role,
    portalEnabled: r.enabled,
    vault: {
      enrolled: !!r.enrolled_at,
      disabled: !!r.disabled_at,
      lockedUntil: r.locked_until && Number(r.locked_until) > now ? Number(r.locked_until) : null,
      lastUnlockAt: r.last_unlock_at ? Number(r.last_unlock_at) : null,
      createdAt: Number(r.created_at),
      canExport: r.can_export,
      role: r.vault_role,
    },
  }));
}

function parseVaultRole(raw) {
  if (!VAULT_ROLES.includes(raw)) throw httpError(400, "role must be admin or user", "invalid_input", { field: "role" });
  return raw;
}

/**
 * Admin changes. An authenticator reset means the user scans a new QR code
 * next time; a reset and disabling also end their open vault sessions.
 */
export async function updateVaultAccess(ctx, userId, body) {
  const sets = [];
  const params = [userId];
  const changes = [];
  const add = (sql, value, label) => {
    params.push(value);
    sets.push(`${sql} = $${params.length}`);
    changes.push(label);
  };
  if (body?.disabled !== undefined) {
    if (typeof body.disabled !== "boolean") throw httpError(400, "disabled must be true or false", "invalid_input");
    add("disabled_at", body.disabled ? Date.now() : null, body.disabled ? "disabled" : "enabled");
  }
  if (body?.role !== undefined) add("role", parseVaultRole(body.role), `role_${body.role}`);
  if (body?.canExport !== undefined) {
    if (typeof body.canExport !== "boolean") throw httpError(400, "canExport must be true or false", "invalid_input");
    add("can_export", body.canExport, body.canExport ? "export_granted" : "export_revoked");
  }
  if (body?.resetAuthenticator === true) {
    sets.push("totp_secret = NULL", "totp_iv = NULL", "totp_tag = NULL", "enrolled_at = NULL", "totp_last_step = -1");
    changes.push("authenticator_reset");
  }
  if (body?.unlock === true) {
    sets.push("failed_attempts = 0", "locked_until = NULL");
    changes.push("unlocked");
  }
  if (sets.length === 0) throw httpError(400, "Nothing to update", "invalid_input");
  const signInAgain = changes.includes("authenticator_reset");
  params.push(Date.now());
  sets.push(`updated_at = $${params.length}`);

  // An admin/operator who has never opened Credentials gets their login now.
  await provisionVaultAccounts(userId);
  const { rowCount: updated } = await pool.query(
    `UPDATE credential_vault_accounts SET ${sets.join(", ")} WHERE user_id = $1`,
    params
  );
  if (!updated) throw httpError(404, "Vault login not found", "not_found");
  if (signInAgain || changes.includes("disabled")) {
    await pool.query(`DELETE FROM credential_vault_sessions WHERE user_id = $1`, [userId]);
  }
  await recordAudit(pool, { ...ctx, action: "vault_account_update", detail: { userId, changes } });
}
