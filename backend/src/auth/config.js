export const SESSION_COOKIE = process.env.AUTH_COOKIE_NAME || "portal_session";
export const CSRF_COOKIE = "portal_csrf";

export function getRecoverySecret() {
  const s = process.env.AUTH_RECOVERY_SECRET || "";
  return s.length >= 32 ? s : null;
}

export function isRecoveryEnabled() {
  return getRecoverySecret() !== null;
}

export function isProd() {
  return process.env.NODE_ENV === "production";
}

/**
 * Validate that every secret/env the app needs to boot safely is present
 * before the HTTP listener binds. Returns an array of human-readable error
 * strings — empty array means the env is clean.
 */
export function validateBootEnv() {
  const errs = [];
  const pepper = process.env.AUTH_PEPPER || "";
  if (pepper.length < 32) errs.push("AUTH_PEPPER must be set and ≥ 32 chars");

  if (isProd()) {
    if (!process.env.DATABASE_URL) errs.push("DATABASE_URL required in production");
    if (!process.env.FRONTEND_ORIGIN)
      errs.push("FRONTEND_ORIGIN required in production (CORS allowlist)");
    if (process.env.SKIP_DB === "1")
      errs.push("SKIP_DB=1 is not safe in production (in-memory chat store only)");
    const recovery = process.env.AUTH_RECOVERY_SECRET || "";
    if (recovery && recovery.length < 32)
      errs.push("AUTH_RECOVERY_SECRET, if set, must be ≥ 32 chars");
    const bootstrapPass = process.env.BOOTSTRAP_ADMIN_PASSWORD || "";
    if (bootstrapPass && bootstrapPass.length < 12)
      errs.push("BOOTSTRAP_ADMIN_PASSWORD must be ≥ 12 chars and meet password policy");
  }
  return errs;
}

// Cross-site deployment (frontend on vercel.app, backend on onrender.com)
// requires SameSite=None;Secure or browsers drop the cookie. In dev (same-host
// localhost) Strict is fine and gives slightly stronger CSRF posture.
export const COOKIE_SAMESITE = isProd() ? "None" : "Strict";

export const SESSION_COOKIE_BASE = {
  httpOnly: true,
  sameSite: COOKIE_SAMESITE,
  path: "/",
};
