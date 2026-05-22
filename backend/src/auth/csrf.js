import crypto from "crypto";

export const CSRF_COOKIE = "portal_csrf";

export function constantTimeEquals(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

export function csrfCookieAttrs(secure) {
  return {
    httpOnly: false,
    secure,
    sameSite: "Strict",
    path: "/",
  };
}
