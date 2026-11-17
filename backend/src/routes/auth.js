import express from "express";
import cookie from "cookie";
import { getPool } from "../auth/db.js";
import { hashPassword, verifyPassword, validatePasswordPolicy } from "../auth/password.js";
import { createSession, revokeSession, revokeAllForUser } from "../auth/sessions.js";
import { isLockedOut, isRateLimited, recordAttempt } from "../auth/lockout.js";
import { audit, ipOf } from "../auth/audit.js";
import { SESSION_COOKIE, CSRF_COOKIE, SESSION_COOKIE_BASE, COOKIE_SAMESITE, COOKIE_SECURE, getRecoverySecret, isRecoveryEnabled } from "../auth/config.js";
import { requireAuth, parseCookies } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { setStatus as setPresenceStatus } from "../presence/db.js";
import { constantTimeEquals } from "../auth/csrf.js";
import { getEmployeeByUserId } from "../hr/employees.service.js";
import { asyncRoute } from "../util/httpError.js";

// UI-facing capability flags. Server is still the source of truth (route-level
// middleware enforces these); this map lets the frontend hide entry points it
// can't act on. Keep in sync with backend/src/middleware/requireRole.js.
const ROLE_PERMISSIONS = {
  admin: [
    "employees.read", "employees.write", "employees.archive",
    "users.manage", "users.role", "users.reset_password",
    "departments.manage",
    "audit.read", "audit.export",
    "sessions.read_all", "sessions.revoke_any",
    "broadcast.send",
    "whatsapp.disconnect",
    "chats.read_all", "chats.send", "chats.reassign",
    "presence.read_all",
    "profile.self",
  ],
  hr: [
    "employees.read", "employees.write", "employees.archive",
    "users.reset_password",
    "departments.manage",
    "audit.read_hr",
    "profile.self",
  ],
  manager: [
    "employees.read_reports",
    "chats.read_team", "chats.send", "chats.reassign_team",
    "reports.activity",
    "profile.self",
  ],
  operator: [
    "chats.read_mine", "chats.send",
    "profile.self",
  ],
};

function permissionsFor(role) {
  return ROLE_PERMISSIONS[role] || ["profile.self"];
}

const router = express.Router();

// Cookie Max-Age (seconds, per RFC 6265 / cookie pkg). Default raised to
// 400 days — Chrome's hard ceiling for any cookie Max-Age regardless of the
// value sent, so going higher buys nothing. Firefox / Safari follow similar
// caps. With this default + IDLE_MS/ABS_MS at ~10y backend-side, the only
// practical sign-out path is the explicit /api/auth/logout call.
// Override with SESSION_COOKIE_MAX_AGE_SECONDS for stricter envelopes.
const COOKIE_MAX_AGE_SECONDS = Math.max(
  60,
  Number(process.env.SESSION_COOKIE_MAX_AGE_SECONDS) || 400 * 24 * 60 * 60
);

function setSessionCookies(res, sid, csrf) {
  const secure = COOKIE_SECURE;
  res.append(
    "Set-Cookie",
    cookie.serialize(SESSION_COOKIE, sid, {
      ...SESSION_COOKIE_BASE,
      secure,
      maxAge: COOKIE_MAX_AGE_SECONDS,
    })
  );
  res.append(
    "Set-Cookie",
    cookie.serialize(CSRF_COOKIE, csrf, {
      httpOnly: false,
      secure,
      sameSite: COOKIE_SAMESITE,
      path: "/",
      maxAge: COOKIE_MAX_AGE_SECONDS,
    })
  );
}

function clearSessionCookies(res) {
  const secure = COOKIE_SECURE;
  res.append(
    "Set-Cookie",
    cookie.serialize(SESSION_COOKIE, "", {
      ...SESSION_COOKIE_BASE,
      secure,
      maxAge: 0,
    })
  );
  res.append(
    "Set-Cookie",
    cookie.serialize(CSRF_COOKIE, "", {
      httpOnly: false,
      secure,
      sameSite: COOKIE_SAMESITE,
      path: "/",
      maxAge: 0,
    })
  );
}

router.post("/login", asyncRoute(async (req, res) => {
  const ip = ipOf(req);
  const ua = req.headers["user-agent"] || null;
  const rawUser = (req.body?.username || "").toString().trim();
  const rawPass = (req.body?.password || "").toString();
  const usernameLc = rawUser.toLowerCase();
  const rawMode = (req.body?.mode || "").toString().toLowerCase();
  const mode = rawMode === "admin" || rawMode === "employee" ? rawMode : null;

  if (!rawUser || !rawPass) {
    return res.status(400).json({ error: "username and password required" });
  }

  const { rows } = await getPool().query(
    `SELECT id, username, password_hash, role, enabled, must_change_password
       FROM auth_users WHERE username_lc = $1`,
    [usernameLc]
  );
  const u = rows[0];
  // Throttle/lockout applies to every account, including admins. Admins recover
  // via AUTH_RECOVERY_SECRET (/forgot-password). Anything that exempts a
  // role-by-name is a brute-force vector — keep it uniform.

  if (await isRateLimited({ usernameLc, sourceIp: ip })) {
    await audit({
      eventType: "login.failure",
      actorUsername: rawUser,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "rate_limited" },
    });
    return res.status(429).json({ error: "too many attempts" });
  }

  if (await isLockedOut(usernameLc)) {
    await recordAttempt({ usernameLc, sourceIp: ip, success: false });
    await audit({
      eventType: "login.locked",
      actorUsername: rawUser,
      sourceIp: ip,
      outcome: "failure",
    });
    return res.status(423).json({ error: "account locked, try again later" });
  }

  const ok = u && u.enabled && (await verifyPassword(rawPass, u.password_hash));
  await recordAttempt({ usernameLc, sourceIp: ip, success: !!ok });

  if (!ok) {
    await audit({
      eventType: "login.failure",
      actorUserId: u?.id || null,
      actorUsername: rawUser,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: u ? (u.enabled ? "bad_password" : "disabled") : "unknown_user" },
    });
    if (u && (await isLockedOut(usernameLc))) {
      await audit({
        eventType: "account.locked",
        actorUsername: "system",
        targetUserId: u.id,
        targetUsername: u.username,
        sourceIp: ip,
        outcome: "success",
      });
    }
    return res.status(401).json({ error: "invalid credentials" });
  }

  // Mode gate: the /admin sign-in page sends mode "admin" and accepts only
  // admins; /login sends no mode and takes every account. ("employee", which
  // rejects admins, is no longer sent by the portal.) A mismatch returns the
  // generic invalid-credentials so the role can't be enumerated.
  if (mode === "admin" && u.role !== "admin") {
    await audit({
      eventType: "login.failure",
      actorUserId: u.id,
      actorUsername: u.username,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "mode_mismatch", expected: "admin", actual: u.role },
    });
    return res.status(401).json({ error: "invalid credentials" });
  }
  if (mode === "employee" && u.role === "admin") {
    await audit({
      eventType: "login.failure",
      actorUserId: u.id,
      actorUsername: u.username,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "mode_mismatch", expected: "employee", actual: u.role },
    });
    return res.status(401).json({ error: "invalid credentials" });
  }

  const { sid, csrf } = await createSession({ userId: u.id, sourceIp: ip, userAgent: ua });
  setSessionCookies(res, sid, csrf);
  await getPool().query(
    `UPDATE auth_users
        SET previous_login_at = last_login_at,
            previous_login_ip = last_login_ip,
            last_login_at     = $2,
            last_login_ip     = $3
      WHERE id = $1`,
    [u.id, Date.now(), ip || null]
  );
  await audit({
    eventType: "login.success",
    actorUserId: u.id,
    actorUsername: u.username,
    sourceIp: ip,
    outcome: "success",
  });
  // Flip presence to online and broadcast immediately. Mirrors the logout
  // path. Without this, presence stayed offline until the client's socket
  // finished its handshake — which is racy (slow load, backgrounded tab,
  // recovered socket after server restart) and surfaces as the admin
  // dashboard showing an actively-logged-in employee as Offline.
  try {
    const row = await setPresenceStatus(u.id, "online", "login");
    const io = req.app.get("io");
    if (io) {
      io.emit("presence:update", {
        user_id: row.user_id,
        status: row.status,
        since: row.since,
        last_seen: row.last_seen,
      });
    }
  } catch (e) {
    console.error("presence online on login fail:", e.message);
  }
  res.json({
    ok: true,
    user: {
      id: u.id,
      username: u.username,
      role: u.role,
      mustChangePassword: u.must_change_password,
    },
  });
}));

router.post("/logout", requireAuth(), requireCsrf(), asyncRoute(async (req, res) => {
  const ip = ipOf(req);
  const sid = parseCookies(req)[SESSION_COOKIE];
  try {
    const row = await setPresenceStatus(req.user.id, "offline", "logout");
    const io = req.app.get("io");
    if (io) {
      io.emit("presence:update", {
        user_id: row.user_id,
        status: row.status,
        since: row.since,
        last_seen: row.last_seen,
      });
    }
  } catch (e) {
    console.error("presence offline on logout fail:", e.message);
  }
  await revokeSession(sid);
  // Forcibly close any open Socket.IO connections for this user so other
  // tabs stop receiving wa:<sessionId> room broadcasts immediately. Without
  // this, connectionStateRecovery would let the existing socket survive
  // the cookie clear (and even re-attach after a brief network blip) until
  // the next full handshake — leaking inbox events to a logged-out user.
  try {
    const io = req.app.get("io");
    if (io) io.in(`user:${req.user.id}`).disconnectSockets(true);
  } catch (e) {
    console.error("logout disconnectSockets fail:", e.message);
  }
  await audit({
    eventType: "logout",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    sourceIp: ip,
    outcome: "success",
  });
  clearSessionCookies(res);
  res.json({ ok: true });
}));

router.get("/me", requireAuth(), asyncRoute(async (req, res) => {
  // Enrich the session user with optional HR profile fields + permission flags
  // so the frontend has one canonical "who am I" payload and never has to
  // probe /api/employees/me just to discover whether a profile exists.
  let profile = null;
  try {
    profile = await getEmployeeByUserId(req.user.id);
  } catch (_) {
    profile = null;
  }
  const displayName = profile?.full_name || req.user.username;
  const photoUrl = profile?.photo_url || null;
  res.json({
    user: {
      ...req.user,
      displayName,
      photoUrl,
      hasEmployeeProfile: !!profile,
      employeeId: profile?.id || null,
      permissions: permissionsFor(req.user.role),
      // Daily Face unlock state of this session (set by requireAuth).
      faceLock: req.faceLock ?? null,
    },
  });
}));

router.get("/recover-info", (_req, res) => {
  res.json({ enabled: isRecoveryEnabled() });
});

// Admin self-recovery. Requires server-side AUTH_RECOVERY_SECRET to be set.
// Rate-limited + locked out via existing auth_login_attempts (5/min/IP,
// 10 fails → 15 min cool-off). Recovery is restricted to enabled admins only;
// non-admin / unknown / disabled all return the same generic error to avoid
// role / existence enumeration.
router.post("/recover-password", asyncRoute(async (req, res) => {
  const ip = ipOf(req);
  const rawUser = (req.body?.username || "").toString().trim();
  const rawSecret = (req.body?.recoverySecret || "").toString();
  const rawNew = (req.body?.newPassword || "").toString();
  const usernameLc = rawUser.toLowerCase();

  if (!rawUser || !rawSecret || !rawNew) {
    return res.status(400).json({ error: "username, recoverySecret, newPassword required" });
  }

  const expected = getRecoverySecret();
  if (!expected) {
    return res.status(503).json({ error: "password recovery is not enabled" });
  }

  if (await isRateLimited({ usernameLc, sourceIp: ip })) {
    await audit({
      eventType: "auth.recovery.failure",
      actorUsername: rawUser,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "rate_limited" },
    });
    return res.status(429).json({ error: "too many attempts" });
  }
  if (await isLockedOut(usernameLc)) {
    await recordAttempt({ usernameLc, sourceIp: ip, success: false });
    await audit({
      eventType: "auth.recovery.failure",
      actorUsername: rawUser,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "locked" },
    });
    return res.status(423).json({ error: "account locked, try again later" });
  }

  const secretOk = constantTimeEquals(expected, rawSecret);

  const { rows } = await getPool().query(
    `SELECT id, username, role, enabled FROM auth_users WHERE username_lc = $1`,
    [usernameLc]
  );
  const u = rows[0];

  const allowed = secretOk && u && u.enabled && u.role === "admin";

  if (!allowed) {
    await recordAttempt({ usernameLc, sourceIp: ip, success: false });
    await audit({
      eventType: "auth.recovery.failure",
      actorUserId: u?.id || null,
      actorUsername: rawUser,
      sourceIp: ip,
      outcome: "failure",
      detail: {
        reason: !secretOk
          ? "bad_secret"
          : !u
            ? "unknown_user"
            : !u.enabled
              ? "disabled"
              : "non_admin",
      },
    });
    return res.status(401).json({ error: "invalid recovery credentials" });
  }

  const policy = validatePasswordPolicy(rawNew);
  if (policy) {
    await recordAttempt({ usernameLc, sourceIp: ip, success: false });
    await audit({
      eventType: "auth.recovery.failure",
      actorUserId: u.id,
      actorUsername: u.username,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "policy", message: policy },
    });
    return res.status(400).json({ error: policy, field: "newPassword" });
  }

  const hash = await hashPassword(rawNew);
  await getPool().query(
    `UPDATE auth_users
        SET password_hash        = $2,
            must_change_password = FALSE
      WHERE id = $1`,
    [u.id, hash]
  );
  await revokeAllForUser(u.id);
  // Recovery-secret password reset — disconnect any open sockets the
  // recovered admin had so an attacker who somehow held a recovered
  // socket cannot keep reading after the rotation.
  try {
    const io = req.app.get("io");
    if (io) io.in(`user:${u.id}`).disconnectSockets(true);
  } catch (e) {
    console.error("recover-password disconnectSockets fail:", e.message);
  }
  await getPool().query(
    `DELETE FROM auth_login_attempts WHERE username_lc = $1`,
    [usernameLc]
  );
  await recordAttempt({ usernameLc, sourceIp: ip, success: true });
  await audit({
    eventType: "auth.recovery.success",
    actorUserId: u.id,
    actorUsername: u.username,
    targetUserId: u.id,
    targetUsername: u.username,
    sourceIp: ip,
    outcome: "success",
  });

  res.json({ ok: true });
}));

router.post("/change-password", requireAuth(), requireCsrf(), asyncRoute(async (req, res) => {
  const ip = ipOf(req);
  const current = (req.body?.currentPassword || "").toString();
  const next = (req.body?.newPassword || "").toString();
  if (!current || !next) return res.status(400).json({ error: "currentPassword and newPassword required" });
  const policy = validatePasswordPolicy(next);
  if (policy) return res.status(400).json({ error: policy, field: "newPassword" });

  const { rows } = await getPool().query(
    `SELECT id, password_hash FROM auth_users WHERE id = $1`,
    [req.user.id]
  );
  const u = rows[0];
  if (!u || !(await verifyPassword(current, u.password_hash))) {
    await audit({
      eventType: "user.password_changed",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      sourceIp: ip,
      outcome: "failure",
      detail: { reason: "bad_current" },
    });
    return res.status(401).json({ error: "current password incorrect" });
  }
  const hash = await hashPassword(next);
  await getPool().query(
    `UPDATE auth_users SET password_hash = $2, must_change_password = FALSE WHERE id = $1`,
    [req.user.id, hash]
  );
  await revokeAllForUser(req.user.id);
  // Same rationale as /logout — kill any open sockets so other tabs reauth.
  try {
    const io = req.app.get("io");
    if (io) io.in(`user:${req.user.id}`).disconnectSockets(true);
  } catch (e) {
    console.error("change-password disconnectSockets fail:", e.message);
  }
  await audit({
    eventType: "user.password_changed",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    sourceIp: ip,
    outcome: "success",
  });
  clearSessionCookies(res);
  res.json({ ok: true, reauth_required: true });
}));

export default router;
