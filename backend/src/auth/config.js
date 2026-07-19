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
    if (bootstrapPass && (bootstrapPass.length < 12 || bootstrapPass.length > 24))
      errs.push("BOOTSTRAP_ADMIN_PASSWORD must be 12-24 chars and meet password policy");
  }
  return errs;
}

// Cookie security is env-driven so it can be decoupled from NODE_ENV.
//
// Cross-site deployment (frontend on vercel.app, backend on onrender.com)
// requires SameSite=None;Secure or browsers drop the cookie. A same-origin
// plain-HTTP deployment (frontend + backend behind one origin, e.g. an
// IP:port box with the Next proxy and no TLS) is the opposite: SameSite=None
// is rejected without Secure, and Secure cookies are dropped over HTTP — so
// login silently fails. There `COOKIE_SAMESITE=Lax` + `COOKIE_SECURE=false`
// makes the session cookie persist over same-origin HTTP.
//
// Defaults preserve the original behaviour (prod → None+Secure, dev →
// Strict+insecure), so existing TLS deployments are unaffected unless the
// env vars are explicitly set.
export const COOKIE_SAMESITE =
  process.env.COOKIE_SAMESITE || (isProd() ? "None" : "Strict");

export const COOKIE_SECURE =
  process.env.COOKIE_SECURE != null
    ? process.env.COOKIE_SECURE === "true"
    : isProd();

export const SESSION_COOKIE_BASE = {
  httpOnly: true,
  sameSite: COOKIE_SAMESITE,
  path: "/",
};
