// The daily unlock gate (DAILY_LOCK=password today; Face unlock is paused).
//
// A session is "locked" when the daily check applies to its user and the
// session hasn't passed today's check. In password mode it applies to every
// user; in face mode to users who set it up, or everyone when an admin
// requires it. Today's check counts as passed when, for the current day
// (05:00 Asia/Kolkata by default):
//   - it passed a password unlock today (face mode: also a face check or
//     setting up Face unlock),
//   - the session was created by a password sign-in today ("login"); in face
//     mode only for users without Face unlock: once set up, every new sign-in
//     (after a sign-out, on a new device) asks for the face too,
//   - or it carried over: it passed yesterday's check and was still in use
//     when the day turned ("carryover", valid while it keeps being used).
//
// requireAuth() asks checkFaceGate() on every request; locked sessions get
// 403 face_required (never 401: that would sign them out) except on the few
// routes the lock screen needs. The Socket.IO handshake and a once-a-minute
// sweep keep locked sessions off the realtime feed.

import { faceConfig } from "./config.js";
import { modelsPresent } from "./engine.js";
import { dayKey, dayStart, previousDayKey } from "./day.js";
import {
  enrollmentOf,
  requiredForAll,
  unlockOf,
  recordUnlock,
  noteActivity,
  userHasUnlockedSession,
} from "./store.js";
import { logger } from "../util/logger.js";

const DISABLED = Object.freeze({
  enabled: false,
  method: null,
  available: false,
  enrolled: false,
  requiredForAll: false,
  locked: false,
  reason: null,
  unlockMethod: null,
});

/**
 * Who the daily check applies to. Password mode: everyone, and there is no
 * face to scan (enrolled false), so a password sign-in today counts.
 */
async function scopeOf(userId, cfg) {
  if (cfg.method === "password") return { enrolled: false, forAll: true };
  const [{ enrolled }, forAll] = await Promise.all([enrollmentOf(userId), requiredForAll()]);
  return { enrolled, forAll };
}

// What a locked session may still call: the lock screen and sign-out.
const ALLOWED_WHILE_LOCKED = new Set([
  "GET /api/auth/me",
  "POST /api/auth/logout",
  "GET /api/face/status",
  "POST /api/face/challenge",
  "POST /api/face/frame",
  "POST /api/face/verify",
  "POST /api/face/enroll/confirm-password",
  "POST /api/face/enroll",
  "POST /api/face/unlock-password",
]);

export function allowedWhileLocked(method, originalUrl) {
  const path = String(originalUrl || "").split("?")[0].replace(/\/+$/, "");
  return ALLOWED_WHILE_LOCKED.has(`${method} ${path}`);
}

/**
 * Face unlock state of one session (`{ sid, user }` as loadSession returns).
 * May write: the first request of a session signed in today records "login"
 * (users without Face unlock only), and a session in use across the reset
 * hour records "carryover".
 */
export async function faceState(session, now = Date.now()) {
  const cfg = faceConfig();
  if (!cfg.enabled || !session?.sid || !session.user) return DISABLED;
  const userId = session.user.id;
  const { enrolled, forAll } = await scopeOf(userId, cfg);
  const base = {
    enabled: true,
    method: cfg.method,
    available: cfg.method === "face" && modelsPresent(),
    enrolled,
    requiredForAll: forAll,
    locked: false,
    reason: null,
    unlockMethod: null,
  };
  const day = dayKey(now, cfg);
  const unlockedAs = (method) => ({ ...base, unlockMethod: method });
  const lockedReason = cfg.method === "password" ? "password" : enrolled ? "verify" : "setup";
  const lockedState = () => ({ ...base, locked: true, reason: lockedReason });

  const row = await unlockOf(session.sid, day);
  if (row) {
    if (row.method !== "carryover") return unlockedAs(row.method);
    if (now - row.lastActiveAt <= cfg.idleGraceMs) return unlockedAs("carryover");
    return enrolled || forAll ? lockedState() : base;
  }
  if (!enrolled && !forAll) return base;

  // A fresh password sign-in stands in for today's check only when there is
  // no face to check: an enrolled user scans after every sign-in.
  const startedAt = session.user.sessionStartedAt;
  if (!enrolled && startedAt && startedAt >= dayStart(now, cfg)) {
    await recordUnlock({ sid: session.sid, userId, day, method: "login", now });
    return unlockedAs("login");
  }
  const prev = await unlockOf(session.sid, previousDayKey(now, cfg));
  if (prev && prev.method !== "carryover" && now - prev.lastActiveAt <= cfg.idleGraceMs) {
    await recordUnlock({ sid: session.sid, userId, day, method: "carryover", now });
    return unlockedAs("carryover");
  }
  return lockedState();
}

/**
 * Called by requireAuth() after the session loads. Sets req.faceLock and
 * returns true when the request must be refused with 403 face_required.
 */
export async function checkFaceGate(req, session) {
  const state = await faceState(session);
  req.faceLock = state;
  if (!state.locked) {
    if (state.enabled && state.unlockMethod) {
      noteActivity(session.sid, dayKey(Date.now(), faceConfig()));
    }
    return false;
  }
  return !allowedWhileLocked(req.method, req.originalUrl);
}

/** Records a successful face/password/enroll unlock for this session today. */
export async function unlockSession(session, method, now = Date.now()) {
  const day = dayKey(now, faceConfig());
  await recordUnlock({ sid: session.sid, userId: session.user.id, day, method, now });
  return faceState(session, now);
}

// ── Push ──────────────────────────────────────────────────────────────────

const pushCache = new Map(); // userId -> { hide, at }
const PUSH_CACHE_MS = 30_000;

/**
 * True when OS push for this user must not carry message text: Face unlock
 * applies to them and none of their sessions has passed today's check.
 */
export async function hidePushContentFor(userId, now = Date.now()) {
  const cfg = faceConfig();
  if (!cfg.enabled) return false;
  const hit = pushCache.get(userId);
  if (hit && now - hit.at < PUSH_CACHE_MS) return hit.hide;
  const { enrolled, forAll } = await scopeOf(userId, cfg);
  let hide = false;
  if (enrolled || forAll) {
    hide = !(await userHasUnlockedSession(userId, {
      day: dayKey(now, cfg),
      dayStartMs: dayStart(now, cfg),
      loginCounts: !enrolled,
      now,
      idleGraceMs: cfg.idleGraceMs,
    }));
  }
  if (pushCache.size > 5_000) pushCache.clear();
  pushCache.set(userId, { hide, at: now });
  return hide;
}

/** Drops the cached push decision after a user's state changes. */
export function forgetPushDecision(userId) {
  pushCache.delete(userId);
}

// ── Socket.IO ─────────────────────────────────────────────────────────────

/** For the handshake: true when this session may not open a socket. */
export async function socketLocked(session) {
  const state = await faceState(session);
  return state.locked;
}

let sweepTimer = null;

/**
 * Once a minute, tells sockets whose session became locked (day turned and
 * the session went idle) to show the lock screen, then disconnects them.
 * Sockets carry `data.faceSession = { sid, user }` from the handshake.
 */
export function startFaceSocketSweep(io, intervalMs = 60_000) {
  if (sweepTimer) return;
  sweepTimer = setInterval(async () => {
    if (!faceConfig().enabled) return;
    try {
      for (const socket of io.of("/").sockets.values()) {
        const session = socket.data?.faceSession;
        if (!session) continue;
        if (await socketLocked(session)) {
          socket.emit("face:required");
          socket.disconnect(true);
        }
      }
    } catch (e) {
      logger.warn({ err: e?.message }, "face_socket_sweep_failed");
    }
  }, intervalMs);
  sweepTimer.unref?.();
}
