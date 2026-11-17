import cookie from "cookie";
import { SESSION_COOKIE } from "../auth/config.js";
import { loadSession, touchSession } from "../auth/sessions.js";
import { getPool } from "../auth/db.js";
import { checkFaceGate } from "../face/gate.js";

export function parseCookies(req) {
  const raw = req.headers.cookie;
  return raw ? cookie.parse(raw) : {};
}

// Dev/demo bypass. Set DISABLE_AUTH=1 in backend/.env to skip cookie checks
// and impersonate the first admin row. Refuses to engage in production.
const AUTH_DISABLED =
  process.env.DISABLE_AUTH === "1" && process.env.NODE_ENV !== "production";

let _demoUserCache = null;
async function loadDemoUser() {
  if (_demoUserCache) return _demoUserCache;
  const { rows } = await getPool().query(
    `SELECT id, username, role, must_change_password
       FROM auth_users WHERE role = 'admin' AND enabled = TRUE
       ORDER BY id ASC LIMIT 1`
  );
  if (!rows[0]) return null;
  _demoUserCache = {
    id: rows[0].id,
    username: rows[0].username,
    role: rows[0].role,
    mustChangePassword: false,
  };
  return _demoUserCache;
}

export function requireAuth() {
  return async function requireAuthMw(req, res, next) {
    try {
      if (AUTH_DISABLED) {
        const u = await loadDemoUser();
        if (!u) {
          return res.status(500).json({ error: "DISABLE_AUTH set but no admin user exists" });
        }
        req.user = u;
        req.session = { sid: "demo", user: u };
        return next();
      }
      const cookies = parseCookies(req);
      const sid = cookies[SESSION_COOKIE];
      const sess = await loadSession(sid);
      if (!sess) return res.status(401).json({ error: "unauthenticated", code: "no_session" });
      req.session = sess;
      req.user = sess.user;
      // Daily Face unlock: a locked session reaches only the lock screen's
      // routes. 403, never 401, so the client shows the lock screen instead
      // of signing out.
      if (await checkFaceGate(req, sess)) {
        return res.status(403).json({ error: "Face check required", code: "face_required" });
      }
      touchSession(sid).catch(() => {});
      next();
    } catch (e) {
      res.status(500).json({ error: "auth error" });
    }
  };
}

export function requirePasswordChanged() {
  return function (req, res, next) {
    if (req.user?.mustChangePassword) {
      const allowed =
        req.path === "/auth/change-password" ||
        req.path === "/auth/logout" ||
        req.path === "/auth/me";
      if (!allowed) {
        return res.status(403).json({ error: "password change required", code: "must_change_password" });
      }
    }
    next();
  };
}
