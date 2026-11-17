// /api/face: the daily unlock (lock screen, password unlock) and Face unlock
// (setup, face check, admin reset). DAILY_LOCK=password keeps only the
// password unlock; every face route then answers 503 face_disabled.
//
// Every route needs the portal session. requireAuth() lets a locked session
// reach only status, challenge, verify, enroll and unlock-password (see
// gate.js); everything else here needs an unlocked session. Responses never
// carry images, embeddings or match scores.

import express from "express";
import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { getPool } from "../auth/db.js";
import { verifyPassword } from "../auth/password.js";
import { isLockedOut, isRateLimited, recordAttempt } from "../auth/lockout.js";
import { audit, ipOf } from "../auth/audit.js";
import { faceConfig } from "./config.js";
import { engineReady, modelsPresent } from "./engine.js";
import { faceState, unlockSession, forgetPushDecision } from "./gate.js";
import {
  enrollmentOf,
  saveTemplate,
  loadTemplate,
  deleteTemplate,
  listEnrollments,
  setRequiredForAll,
} from "./store.js";
import {
  newChallenge,
  findChallenge,
  endChallenge,
  challengeComplete,
  parseImage,
  checkStep,
  bestMatch,
  matchTemplate,
  noteReject,
  fail,
  FaceCheckError,
} from "./checks.js";

const router = express.Router();
router.use(requireAuth(), requireCsrf());

const MAX_FAILURES = 3;
const FAILURE_WINDOW_MS = 10 * 60_000;
const failures = new Map(); // userId -> [ms]

const ENROLL_CONFIRM_MS = 10 * 60_000;
const enrollConfirmed = new Map(); // sid -> { userId, expiresAt }

/** True when this session confirmed its password for setup in the last 10 min. */
function enrollPasswordConfirmed(req) {
  const c = enrollConfirmed.get(req.session.sid);
  return !!c && c.userId === req.user.id && c.expiresAt > Date.now();
}

function recentFailures(userId, now = Date.now()) {
  const list = (failures.get(userId) || []).filter((t) => now - t < FAILURE_WINDOW_MS);
  if (list.length) failures.set(userId, list);
  else failures.delete(userId);
  return list;
}

function addFailure(userId) {
  failures.set(userId, [...recentFailures(userId), Date.now()]);
}

function attemptsLeft(userId) {
  return Math.max(0, MAX_FAILURES - recentFailures(userId).length);
}

function retryAfterMs(userId, now = Date.now()) {
  const list = recentFailures(userId, now);
  return list.length ? Math.max(0, list[0] + FAILURE_WINDOW_MS - now) : 0;
}

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** The daily check is on (password or face). */
function requireEnabled(req, res, next) {
  if (!faceConfig().enabled || !req.faceLock?.enabled) {
    return res.status(503).json({ error: "Face unlock is not available", code: "face_disabled" });
  }
  next();
}

/** Face unlock itself is on (DAILY_LOCK=face), not just the password check. */
function requireFace(req, res, next) {
  if (faceConfig().method !== "face" || req.faceLock?.method !== "face") {
    return res.status(503).json({ error: "Face unlock is not available", code: "face_disabled" });
  }
  next();
}

async function requireEngine(res) {
  if (!modelsPresent() || !(await engineReady())) {
    res.status(503).json({ error: "Face check is unavailable right now. Use your password.", code: "face_unavailable" });
    return false;
  }
  return true;
}

/** Password re-check with the login lockout rules. Sends the error itself. */
async function passwordOk(req, res, password) {
  const ip = ipOf(req);
  const { rows } = await getPool().query(
    `SELECT username_lc, password_hash, enabled FROM auth_users WHERE id = $1`,
    [req.user.id]
  );
  const u = rows[0];
  const usernameLc = u?.username_lc || req.user.username.toLowerCase();
  if (await isRateLimited({ usernameLc, sourceIp: ip })) {
    res.status(429).json({ error: "Too many attempts. Wait a moment and try again.", code: "too_many_attempts" });
    return false;
  }
  if (await isLockedOut(usernameLc)) {
    res.status(423).json({ error: "Account locked. Try again later.", code: "account_locked" });
    return false;
  }
  const ok = !!u && u.enabled && typeof password === "string" && password.length > 0
    && (await verifyPassword(password, u.password_hash));
  await recordAttempt({ usernameLc, sourceIp: ip, success: ok });
  if (!ok) {
    await audit({
      eventType: "face.password_failure",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      sourceIp: ip,
      outcome: "failure",
    });
    res.status(403).json({ error: "Wrong password.", code: "bad_password" });
    return false;
  }
  return true;
}

function sendCheckError(res, e, userId) {
  return res.status(422).json({
    error: e.message,
    code: e.code,
    ...(e.extra?.step ? { step: e.extra.step } : {}),
    attemptsLeft: attemptsLeft(userId),
  });
}

router.get("/status", wrap(async (req, res) => {
  const enrollment = faceConfig().method === "face" ? await enrollmentOf(req.user.id) : null;
  res.json({
    faceLock: req.faceLock || (await faceState(req.session)),
    enrolledAt: enrollment?.enrolledAt ?? null,
    attemptsLeft: attemptsLeft(req.user.id),
  });
}));

router.post("/challenge", requireFace, wrap(async (req, res) => {
  const purpose = req.body?.purpose;
  if (purpose !== "verify" && purpose !== "enroll") {
    return res.status(400).json({ error: "purpose must be verify or enroll", code: "bad_purpose" });
  }
  if (!(await requireEngine(res))) return;
  const state = req.faceLock;
  if (purpose === "verify") {
    if (!state.enrolled) return res.status(409).json({ error: "Face unlock isn't set up.", code: "not_enrolled" });
    if (attemptsLeft(req.user.id) === 0) {
      return res.status(429).json({
        error: "Too many tries. Use your password.",
        code: "face_attempts_exceeded",
        retryAfterMs: retryAfterMs(req.user.id),
      });
    }
  } else if (state.locked && state.enrolled) {
    return res.status(409).json({ error: "Unlock first, then re-scan from Settings.", code: "already_enrolled" });
  } else if (!enrollPasswordConfirmed(req)) {
    return res.status(403).json({ error: "Confirm your password first.", code: "password_required" });
  }
  res.json(newChallenge({ userId: req.user.id, sid: req.session.sid, purpose }));
}));

// One frame for the challenge's next step, checked on the spot. An accepted
// step is kept and never asked again; a refused one is retaken alone.
router.post("/frame", requireFace, wrap(async (req, res) => {
  const userId = req.user.id;
  const ip = ipOf(req);
  const c = findChallenge(req.body?.challengeId, { userId, sid: req.session.sid });
  if (!c) {
    return res.status(422).json({ error: "That took too long. Try again.", code: "challenge_expired", attemptsLeft: attemptsLeft(userId) });
  }
  if (c.purpose === "verify" && attemptsLeft(userId) === 0) {
    endChallenge(req.body?.challengeId);
    return res.status(429).json({
      error: "Too many tries. Use your password.",
      code: "face_attempts_exceeded",
      retryAfterMs: retryAfterMs(userId),
    });
  }
  if (c.purpose === "enroll") {
    if (req.faceLock.locked && req.faceLock.enrolled) {
      return res.status(409).json({ error: "Unlock first, then re-scan from Settings.", code: "already_enrolled" });
    }
    if (!enrollPasswordConfirmed(req)) {
      return res.status(403).json({ error: "Confirm your password first.", code: "password_required" });
    }
  }
  if (!(await requireEngine(res))) return;
  const cfg = faceConfig();
  const step = req.body?.step;
  try {
    const result = await checkStep(c, step, parseImage(req.body?.image), cfg);
    // Verify fails fast on a stranger: the centre frame must match right away.
    if (c.purpose === "verify" && step === "center") {
      const template = await loadTemplate(userId);
      if (!template) {
        endChallenge(req.body?.challengeId);
        return res.status(409).json({ error: "Face unlock isn't set up.", code: "not_enrolled" });
      }
      const score = bestMatch(result.embedding, template);
      if (score < cfg.matchThreshold) {
        endChallenge(req.body?.challengeId);
        throw fail("face_mismatch", { step, score });
      }
    }
  } catch (e) {
    if (!(e instanceof FaceCheckError)) throw e;
    const security = e.code === "not_live" || e.code === "inconsistent_faces" || e.code === "face_mismatch";
    if (c.purpose === "verify" && security) addFailure(userId);
    if (security) {
      await audit({
        eventType: c.purpose === "verify" ? "face.verify_failure" : "face.enroll_failure",
        actorUserId: userId,
        actorUsername: req.user.username,
        sourceIp: ip,
        outcome: "failure",
        detail: {
          code: e.code,
          step: e.extra?.step || null,
          ...(e.extra?.live != null ? { live: +e.extra.live.toFixed(3) } : {}),
          ...(e.extra?.score != null ? { score: +e.extra.score.toFixed(3) } : {}),
        },
      });
    }
    if (noteReject(c)) endChallenge(req.body?.challengeId);
    return sendCheckError(res, e, userId);
  }
  res.json({ ok: true, step, done: challengeComplete(c) });
}));

/** The finished challenge of this request (consumed), or sends the error and returns null. */
function takeFinished(req, res, purpose) {
  const c = findChallenge(req.body?.challengeId, { userId: req.user.id, sid: req.session.sid, purpose });
  if (!c) {
    res.status(422).json({ error: "That took too long. Try again.", code: "challenge_expired", attemptsLeft: attemptsLeft(req.user.id) });
    return null;
  }
  if (!challengeComplete(c)) {
    res.status(422).json({ error: "Finish every step first.", code: "bad_frames", attemptsLeft: attemptsLeft(req.user.id) });
    return null;
  }
  endChallenge(req.body?.challengeId);
  return c;
}

router.post("/verify", requireFace, wrap(async (req, res) => {
  const userId = req.user.id;
  const ip = ipOf(req);
  if (attemptsLeft(userId) === 0) {
    return res.status(429).json({
      error: "Too many tries. Use your password.",
      code: "face_attempts_exceeded",
      retryAfterMs: retryAfterMs(userId),
    });
  }
  const c = takeFinished(req, res, "verify");
  if (!c) return;
  const template = await loadTemplate(userId);
  if (!template) return res.status(409).json({ error: "Face unlock isn't set up.", code: "not_enrolled" });

  const match = matchTemplate(c.accepted, template, faceConfig().matchThreshold);
  const detail = {
    scores: match.scores.map((s) => ({ step: s.step, score: +s.score.toFixed(3) })),
    minLive: +Math.min(...c.accepted.map((r) => r.live)).toFixed(3),
  };
  if (!match.ok) {
    addFailure(userId);
    await audit({
      eventType: "face.verify_failure",
      actorUserId: userId,
      actorUsername: req.user.username,
      sourceIp: ip,
      outcome: "failure",
      detail: { code: "face_mismatch", ...detail },
    });
    return sendCheckError(res, fail("face_mismatch"), userId);
  }
  failures.delete(userId);
  const faceLock = await unlockSession(req.session, "face");
  forgetPushDecision(userId);
  await audit({
    eventType: "face.verify_success",
    actorUserId: userId,
    actorUsername: req.user.username,
    sourceIp: ip,
    outcome: "success",
    detail,
  });
  res.json({ ok: true, faceLock });
}));

// Setup asks for the password BEFORE the camera opens: a wrong password
// never reaches the capture. A correct one lets this session start (and
// retry) setup for ENROLL_CONFIRM_MS without asking again.
router.post("/enroll/confirm-password", requireFace, wrap(async (req, res) => {
  if (req.faceLock.locked && req.faceLock.enrolled) {
    return res.status(409).json({ error: "Unlock first, then re-scan from Settings.", code: "already_enrolled" });
  }
  if (!(await passwordOk(req, res, req.body?.password))) return;
  const now = Date.now();
  for (const [sid, c] of enrollConfirmed) if (c.expiresAt < now) enrollConfirmed.delete(sid);
  const expiresAt = now + ENROLL_CONFIRM_MS;
  enrollConfirmed.set(req.session.sid, { userId: req.user.id, expiresAt });
  res.json({ ok: true, expiresAt });
}));

router.post("/enroll", requireFace, wrap(async (req, res) => {
  const userId = req.user.id;
  const ip = ipOf(req);
  if (req.faceLock.locked && req.faceLock.enrolled) {
    return res.status(409).json({ error: "Unlock first, then re-scan from Settings.", code: "already_enrolled" });
  }
  if (!enrollPasswordConfirmed(req)) {
    return res.status(403).json({ error: "Confirm your password first.", code: "password_required" });
  }
  const c = takeFinished(req, res, "enroll");
  if (!c) return;
  const replaced = req.faceLock.enrolled;
  const enrolledAt = await saveTemplate(userId, c.accepted.map((r) => r.embedding));
  failures.delete(userId);
  enrollConfirmed.delete(req.session.sid);
  const faceLock = await unlockSession(req.session, "enroll");
  forgetPushDecision(userId);
  // Head-pose numbers only (no biometrics), to calibrate the up/down rule later.
  const center = c.accepted.find((r) => r.step === "center");
  const pose = Object.fromEntries(
    c.accepted
      .filter((r) => r !== center)
      .map((r) => [r.step, { dYaw: +(r.pose.yaw - center.pose.yaw).toFixed(3), dPitch: +(r.pose.pitch - center.pose.pitch).toFixed(3) }])
  );
  await audit({
    eventType: replaced ? "face.rescanned" : "face.enrolled",
    actorUserId: userId,
    actorUsername: req.user.username,
    targetUserId: userId,
    targetUsername: req.user.username,
    sourceIp: ip,
    outcome: "success",
    detail: { pose, minLive: +Math.min(...c.accepted.map((r) => r.live)).toFixed(3) },
  });
  res.json({ ok: true, enrolledAt, faceLock });
}));

router.post("/unlock-password", requireEnabled, wrap(async (req, res) => {
  if (!(await passwordOk(req, res, req.body?.password))) return;
  const faceLock = await unlockSession(req.session, "password");
  forgetPushDecision(req.user.id);
  await audit({
    eventType: "face.password_unlock",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    sourceIp: ipOf(req),
    outcome: "success",
  });
  res.json({ ok: true, faceLock });
}));

router.delete("/me", requireFace, wrap(async (req, res) => {
  if (!(await passwordOk(req, res, req.body?.password))) return;
  await deleteTemplate(req.user.id);
  forgetPushDecision(req.user.id);
  await audit({
    eventType: "face.removed",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetUserId: req.user.id,
    targetUsername: req.user.username,
    sourceIp: ipOf(req),
    outcome: "success",
  });
  res.json({ ok: true, faceLock: await faceState(req.session) });
}));

// ── Admin ─────────────────────────────────────────────────────────────────

router.get("/admin/users", requireFace, requireRole("admin"), wrap(async (req, res) => {
  res.json({ requiredForAll: req.faceLock.requiredForAll, users: await listEnrollments() });
}));

router.post("/admin/users/:id/reset", requireFace, requireRole("admin"), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const { rows } = Number.isInteger(id)
    ? await getPool().query(`SELECT id, username FROM auth_users WHERE id = $1 AND deleted_at IS NULL`, [id])
    : { rows: [] };
  const target = rows[0];
  if (!target) return res.status(404).json({ error: "User not found", code: "user_not_found" });
  const existed = await deleteTemplate(target.id);
  failures.delete(target.id);
  forgetPushDecision(target.id);
  await audit({
    eventType: "face.admin_reset",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    targetUserId: target.id,
    targetUsername: target.username,
    sourceIp: ipOf(req),
    outcome: "success",
    detail: { hadTemplate: existed },
  });
  res.json({ ok: true });
}));

router.put("/admin/settings", requireFace, requireRole("admin"), wrap(async (req, res) => {
  const value = req.body?.requiredForAll;
  if (typeof value !== "boolean") {
    return res.status(400).json({ error: "requiredForAll must be true or false", code: "bad_value" });
  }
  await setRequiredForAll(value, req.user.id);
  await audit({
    eventType: "face.required_for_all",
    actorUserId: req.user.id,
    actorUsername: req.user.username,
    sourceIp: ipOf(req),
    outcome: "success",
    detail: { requiredForAll: value },
  });
  res.json({ ok: true, requiredForAll: value });
}));

export default router;
