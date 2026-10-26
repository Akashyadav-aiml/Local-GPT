// Credentials vault: a second sign-in in front of the whole Credentials
// section, on top of the portal login.
//
//   1. An admin gives a portal user a vault username + password (Access page).
//   2. The user signs in with them. The first time, they scan a QR code into
//      an authenticator app; after that, they type its 6-digit code.
//   3. A vault session (httpOnly cookie, bound to the portal session) unlocks
//      the section for CREDENTIALS_VAULT_TTL_MS (default 1 hour), then expires.
//
//   credential_vault_accounts   one per portal user; bcrypt+pepper password,
//                               AES-GCM encrypted TOTP secret, lockout state
//   credential_vault_sessions   sha256(token) → user, portal session, expiry
//
// Five wrong passwords or codes lock the account for 15 minutes; an admin can
// unlock it early. A TOTP step is accepted once (replay guard).

import crypto from "node:crypto";
import cookie from "cookie";
import QRCode from "qrcode";

import { pool } from "../../db.js";
import { COOKIE_SAMESITE, COOKIE_SECURE } from "../auth/config.js";
import { hashPassword, validatePasswordPolicy, verifyPassword } from "../auth/password.js";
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
// Vault logins are email addresses (case-insensitive, stored lowercase).
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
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
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS ux_credential_vault_username ON credential_vault_accounts (lower(username))`
  );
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
  // TRUE until the user completes email + password + code once, and again
  // after an admin changes the email or password or resets the authenticator.
  // While FALSE, unlocking takes only the authenticator code.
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
        AND s.expires_at > $4 AND a.disabled_at IS NULL AND a.needs_password = FALSE`,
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
 * Managing vault logins (Access page): portal admins always (so the first
 * logins can be created before anyone has one), otherwise a Credentials admin
 * with an unlocked vault.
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

// Pending sign-ins between the password step and the code step. In memory:
// a backend restart only means typing the password again.
const challenges = new Map();

function sweepChallenges() {
  const now = Date.now();
  for (const [id, c] of challenges) if (c.expiresAt <= now) challenges.delete(id);
}

async function accountOf(userId) {
  const { rows } = await pool.query(`SELECT * FROM credential_vault_accounts WHERE user_id = $1`, [userId]);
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
    username: account?.username ?? null,
    role: account?.role ?? null,
    enrolled: !!account?.enrolled_at,
    // false = unlocking only needs the authenticator code.
    needsPassword: account ? account.needs_password || !account.enrolled_at : true,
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
 * actions as heavy as exporting everything. Same replay guard and lockout as
 * sign-in.
 */
export async function confirmFreshCode(ctx, code) {
  const account = await accountOf(ctx.actor.id);
  if (!account || account.disabled_at || !account.enrolled_at) {
    throw httpError(403, "Your vault login is not active", "vault_disabled");
  }
  if (account.locked_until && Number(account.locked_until) > Date.now()) throw lockedOutError(account.locked_until);
  const step = verifyTotp(storedSecret(account), code, { lastStep: Number(account.totp_last_step) });
  if (step === null) {
    const after = await recordFailure(account, ctx, "export_code");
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
 * Email + password step. Returns the next step: `totp` (enrolled) or
 * `enroll` with a fresh secret and its QR code (first sign-in, or after an
 * admin reset).
 */
export async function startVaultLogin(ctx, sid, { username, password }) {
  const account = await accountOf(ctx.actor.id);
  if (!account) {
    throw httpError(403, "You don't have a Credentials login yet. Ask an admin to create one.", "no_vault_account");
  }
  if (account.disabled_at) throw httpError(403, "Your Credentials login is disabled. Ask an admin.", "vault_disabled");
  if (account.locked_until && Number(account.locked_until) > Date.now()) throw lockedOutError(account.locked_until);

  const nameOk = typeof username === "string" && username.trim().toLowerCase() === account.username.toLowerCase();
  const passOk = typeof password === "string" && (await verifyPassword(password, account.password_hash));
  if (!nameOk || !passOk) {
    const after = await recordFailure(account, ctx, "password");
    if (after?.locked_until && Number(after.locked_until) > Date.now()) throw lockedOutError(after.locked_until);
    throw httpError(401, "Invalid email or password", "invalid_vault_login");
  }

  sweepChallenges();
  const challengeId = crypto.randomBytes(24).toString("base64url");
  const enrolled = !!account.enrolled_at;
  const pendingSecret = enrolled ? null : generateSecret();
  challenges.set(challengeId, {
    userId: account.user_id,
    sid,
    pendingSecret,
    attempts: 0,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });
  if (enrolled) return { step: "totp", challengeId };

  const url = otpauthUrl({ secret: pendingSecret, account: account.username, issuer: ISSUER });
  return {
    step: "enroll",
    challengeId,
    qr: await QRCode.toDataURL(url, { margin: 1, width: 220, errorCorrectionLevel: "M" }),
    secret: base32Encode(pendingSecret),
    issuer: ISSUER,
    account: account.username,
  };
}

/** Code step after email + password. Stores a new authenticator (enroll) and opens a session. */
export async function finishVaultLogin(ctx, sid, { challengeId, code }) {
  const ch = typeof challengeId === "string" ? challenges.get(challengeId) : undefined;
  if (!ch || ch.expiresAt <= Date.now() || ch.userId !== ctx.actor.id || ch.sid !== sid) {
    if (ch) challenges.delete(challengeId);
    throw httpError(401, "Sign-in expired. Enter your email and password again.", "challenge_expired");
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

  const secret = ch.pendingSecret ?? storedSecret(account);
  const step = verifyTotp(secret, code, { lastStep: Number(account.totp_last_step) });
  if (step === null) {
    ch.attempts += 1;
    if (ch.attempts >= MAX_FAILS) challenges.delete(challengeId);
    const after = await recordFailure(account, ctx, "code");
    if (after?.locked_until && Number(after.locked_until) > Date.now()) throw lockedOutError(after.locked_until);
    throw httpError(401, "That code didn't match. Check your authenticator app and try again.", "invalid_code");
  }
  challenges.delete(challengeId);
  return openSession(ctx, account, sid, step, { enrollSecret: ch.pendingSecret, method: "password" });
}

/**
 * Code-only unlock, for someone who has already signed in with email +
 * password (and set up the authenticator) and hasn't been reset since.
 */
export async function quickVaultUnlock(ctx, sid, { code }) {
  const account = await accountOf(ctx.actor.id);
  if (!account) {
    throw httpError(403, "You don't have a Credentials login yet. Ask an admin to create one.", "no_vault_account");
  }
  if (account.disabled_at) throw httpError(403, "Your Credentials login is disabled. Ask an admin.", "vault_disabled");
  if (account.needs_password || !account.enrolled_at) {
    throw httpError(401, "Sign in with your email and password.", "password_required");
  }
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
      await client.query(
        `UPDATE credential_vault_accounts
            SET totp_secret = $2, totp_iv = $3, totp_tag = $4, enrolled_at = $5
          WHERE user_id = $1`,
        [account.user_id, box.ciphertext, box.iv, box.tag, now]
      );
      await recordAudit(client, { ...ctx, action: "vault_enroll" });
    }
    await client.query(
      `UPDATE credential_vault_accounts
          SET totp_last_step = $2, failed_attempts = 0, locked_until = NULL, needs_password = FALSE,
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

export async function listVaultAccess() {
  const { rows } = await pool.query(
    `SELECT u.id, u.username AS portal_username, u.role, u.enabled,
            a.username, a.enrolled_at, a.disabled_at, a.locked_until, a.last_unlock_at, a.created_at, a.can_export,
            a.role AS vault_role, a.needs_password
       FROM auth_users u
       LEFT JOIN credential_vault_accounts a ON a.user_id = u.id
      WHERE u.role IN ('admin', 'operator')
      ORDER BY lower(u.username)`
  );
  const now = Date.now();
  return rows.map((r) => ({
    userId: r.id,
    portalUsername: r.portal_username,
    role: r.role,
    portalEnabled: r.enabled,
    vault: r.username
      ? {
          username: r.username,
          enrolled: !!r.enrolled_at,
          disabled: !!r.disabled_at,
          lockedUntil: r.locked_until && Number(r.locked_until) > now ? Number(r.locked_until) : null,
          lastUnlockAt: r.last_unlock_at ? Number(r.last_unlock_at) : null,
          createdAt: Number(r.created_at),
          canExport: r.can_export,
          role: r.vault_role,
          needsPassword: r.needs_password || !r.enrolled_at,
        }
      : null,
  }));
}

function parseVaultUsername(raw) {
  const u = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (u.length > 120 || !EMAIL_RE.test(u)) {
    throw httpError(400, "Enter a valid email address for the login", "invalid_input", { field: "username" });
  }
  return u;
}

function parseVaultRole(raw) {
  if (!VAULT_ROLES.includes(raw)) throw httpError(400, "role must be admin or user", "invalid_input", { field: "role" });
  return raw;
}

function parseVaultPassword(raw) {
  const problem = validatePasswordPolicy(raw);
  if (problem) throw httpError(400, problem.charAt(0).toUpperCase() + problem.slice(1), "invalid_input", { field: "password" });
  return raw;
}

function uniqueVaultError(e) {
  return e?.code === "23505" ? httpError(409, "That email is already used by another login", "vault_username_taken") : e;
}

export async function createVaultAccess(ctx, { userId, username, password, role = "user", canExport: exportAllowed = false }) {
  if (typeof exportAllowed !== "boolean") throw httpError(400, "canExport must be true or false", "invalid_input");
  const name = parseVaultUsername(username);
  const pass = parseVaultPassword(password);
  const vaultRole = parseVaultRole(role);
  const { rows: u } = await pool.query(`SELECT id, role FROM auth_users WHERE id = $1`, [userId]);
  if (!u[0]) throw httpError(404, "User not found", "not_found");
  if (!["admin", "operator"].includes(u[0].role)) {
    throw httpError(400, "Only admins and operators can use Credentials", "invalid_input");
  }
  const now = Date.now();
  try {
    const { rowCount } = await pool.query(
      `INSERT INTO credential_vault_accounts
         (user_id, username, password_hash, role, can_export, needs_password, created_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, $7) ON CONFLICT (user_id) DO NOTHING`,
      [userId, name, await hashPassword(pass), vaultRole, exportAllowed, ctx.actor.id, now]
    );
    if (rowCount === 0) throw httpError(409, "This user already has a vault login", "vault_account_exists");
  } catch (e) {
    throw uniqueVaultError(e);
  }
  await recordAudit(pool, {
    ...ctx,
    action: "vault_account_create",
    detail: { userId, username: name, role: vaultRole, canExport: exportAllowed },
  });
}

/**
 * Admin changes. A new email or password, or an authenticator reset, means
 * the user signs in again with email + password (and scans a new QR after a
 * reset); those and disabling also end their open vault sessions.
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
  if (body?.username !== undefined) add("username", parseVaultUsername(body.username), "username");
  if (body?.password !== undefined) add("password_hash", await hashPassword(parseVaultPassword(body.password)), "password");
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
  const signInAgain = changes.some((c) => ["username", "password", "authenticator_reset"].includes(c));
  if (signInAgain) sets.push("needs_password = TRUE");
  params.push(Date.now());
  sets.push(`updated_at = $${params.length}`);

  let updated;
  try {
    ({ rowCount: updated } = await pool.query(
      `UPDATE credential_vault_accounts SET ${sets.join(", ")} WHERE user_id = $1`,
      params
    ));
  } catch (e) {
    throw uniqueVaultError(e);
  }
  if (!updated) throw httpError(404, "Vault login not found", "not_found");
  if (signInAgain || changes.includes("disabled")) {
    await pool.query(`DELETE FROM credential_vault_sessions WHERE user_id = $1`, [userId]);
  }
  await recordAudit(pool, { ...ctx, action: "vault_account_update", detail: { userId, changes } });
}

export async function deleteVaultAccess(ctx, userId) {
  const { rowCount } = await pool.query(`DELETE FROM credential_vault_accounts WHERE user_id = $1`, [userId]);
  if (!rowCount) throw httpError(404, "Vault login not found", "not_found");
  await recordAudit(pool, { ...ctx, action: "vault_account_delete", detail: { userId } });
}
