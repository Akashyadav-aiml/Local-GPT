import { CSRF_COOKIE } from "../auth/config.js";
import { constantTimeEquals } from "../auth/csrf.js";
import { parseCookies } from "./requireAuth.js";
import { audit, ipOf } from "../auth/audit.js";

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const AUTH_DISABLED =
  process.env.DISABLE_AUTH === "1" && process.env.NODE_ENV !== "production";

export function requireCsrf() {
  return function (req, res, next) {
    if (AUTH_DISABLED) return next();
    if (!UNSAFE.has(req.method)) return next();
    const cookies = parseCookies(req);
    const cookieTok = cookies[CSRF_COOKIE];
    const headerTok = req.headers["x-csrf-token"];
    if (!cookieTok || !headerTok || !constantTimeEquals(cookieTok, String(headerTok))) {
      audit({
        eventType: "csrf.denied",
        actorUserId: req.user?.id || null,
        actorUsername: req.user?.username || null,
        sourceIp: ipOf(req),
        outcome: "failure",
        detail: { method: req.method, path: req.originalUrl },
      }).catch(() => {});
      return res.status(403).json({ error: "csrf token missing or invalid", code: "csrf" });
    }
    next();
  };
}
