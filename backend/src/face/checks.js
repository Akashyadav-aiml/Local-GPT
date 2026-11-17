// Challenges and the per-frame checks behind verify and enroll.
//
// The client walks the steps of a server-issued challenge and sends each
// frame as soon as it is taken (POST /api/face/frame). The server checks that
// one frame on the spot: one real-sized face, the anti-spoof "live" score,
// the head pose the step asked for (relative to the challenge's own centre
// frame) and that it is the same person as the centre frame. An accepted step
// is kept on the challenge and never asked again; a rejected one is retaken
// alone. Verify/enroll then finish from the accepted steps.

import crypto from "node:crypto";
import { analyzeFrame, cosine } from "./engine.js";

export const STEPS = new Set(["center", "left", "right", "up", "down", "blink"]);
export const ENROLL_STEPS = ["center", "left", "right", "up", "down", "blink"];

const CHALLENGE_TTL_MS = 2 * 60_000;
// Enrollment has six steps and retakes; give it more time than verify.
const ENROLL_TTL_MS = 4 * 60_000;
// A challenge dies after this many refused frames (stops endless probing).
const MAX_REJECTS = 12;
const MAX_FRAME_BYTES = 200 * 1024;
const MIN_FACE_PX = 90;
// Pose rules from the shared contract (docs/face-unlock.md).
const CENTER_MAX_YAW = 0.12;
const BLINK_MAX_YAW = 0.15;
const TURN_MIN_DYAW = 0.12;
// Frames of one challenge must all show the same person, whatever the angle.
const SAME_PERSON_MIN = 0.3;

const challenges = new Map(); // id -> { userId, sid, purpose, steps, expiresAt, accepted, rejects }

export function newChallenge({ userId, sid, purpose, now = Date.now() }) {
  for (const [id, c] of challenges) if (c.expiresAt < now) challenges.delete(id);
  const steps =
    purpose === "enroll"
      ? [...ENROLL_STEPS]
      : ["center", crypto.randomInt(2) === 0 ? "left" : "right", "blink"];
  const id = crypto.randomBytes(16).toString("hex");
  const expiresAt = now + (purpose === "enroll" ? ENROLL_TTL_MS : CHALLENGE_TTL_MS);
  challenges.set(id, { userId, sid, purpose, steps, expiresAt, accepted: [], rejects: 0 });
  return { challengeId: id, purpose, steps, expiresAt };
}

/** A live challenge of this session (not consumed), or null. */
export function findChallenge(id, { userId, sid, purpose, now = Date.now() }) {
  const c = challenges.get(String(id || ""));
  if (!c) return null;
  if (c.userId !== userId || c.sid !== sid || (purpose && c.purpose !== purpose) || c.expiresAt < now) return null;
  return c;
}

/** Drops a challenge (finished, or too many refused frames). */
export function endChallenge(id) {
  challenges.delete(String(id || ""));
}

/** True when every step of the challenge has an accepted frame. */
export function challengeComplete(c) {
  return c.accepted.length === c.steps.length;
}

export class FaceCheckError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

const MESSAGES = {
  bad_frames: "The camera image didn't arrive. Try again.",
  no_face: "No face found. Look at the camera in good light.",
  multiple_faces: "More than one face in view. Make sure you are alone.",
  face_too_small: "Move closer to the camera.",
  not_live: "That didn't look like a live face. Try again in better light.",
  pose_mismatch: "Follow the head movement on screen.",
  face_mismatch: "Face not recognised.",
  inconsistent_faces: "That wasn't the same face as before. Stay alone in view.",
};

export function fail(code, extra) {
  return new FaceCheckError(code, MESSAGES[code] || "Face check failed.", extra);
}

/** Decodes one `data:image/jpeg;base64,…` frame. */
export function parseImage(image) {
  if (typeof image !== "string") throw fail("bad_frames");
  const m = /^data:image\/(?:jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(image);
  if (!m) throw fail("bad_frames");
  const buf = Buffer.from(m[1], "base64");
  if (!buf.length || buf.length > MAX_FRAME_BYTES) throw fail("bad_frames");
  return buf;
}

/**
 * Checks one frame for the challenge's next step and, when it passes, keeps
 * it on the challenge. Throws FaceCheckError (with `step`) when it doesn't.
 *
 * Up/down (enrollment only) aren't enforced: the 5-landmark pitch estimate
 * is too coarse to judge a real chin tilt, so a clear frame must never be
 * refused over it. Those frames still need one live face of the same person,
 * and they only widen the template. Liveness rests on the anti-spoof model
 * and the left/right turn, which every verify asks for.
 */
export async function checkStep(c, step, buf, { liveThreshold }) {
  const expected = c.steps[c.accepted.length];
  if (!expected || step !== expected) throw fail("bad_frames", { step: expected || step });
  let a;
  try {
    a = await analyzeFrame(buf);
  } catch {
    throw fail("bad_frames", { step });
  }
  if (a.faces === 0) throw fail("no_face", { step });
  if (a.faces > 1) throw fail("multiple_faces", { step });
  if (a.faceWidth < MIN_FACE_PX) throw fail("face_too_small", { step });
  if (a.live < liveThreshold) throw fail("not_live", { step, live: a.live });

  const center = c.accepted.find((r) => r.step === "center");
  const dYaw = center ? a.pose.yaw - center.pose.yaw : 0;
  const ok =
    step === "center" ? Math.abs(a.pose.yaw) <= CENTER_MAX_YAW
    : step === "blink" ? Math.abs(a.pose.yaw) <= BLINK_MAX_YAW
    : step === "left" ? dYaw >= TURN_MIN_DYAW
    : step === "right" ? dYaw <= -TURN_MIN_DYAW
    : step === "up" || step === "down";
  if (!ok) throw fail("pose_mismatch", { step });
  if (center && cosine(a.embedding, center.embedding) < SAME_PERSON_MIN) {
    throw fail("inconsistent_faces", { step });
  }
  const result = { step, embedding: a.embedding, live: a.live, pose: a.pose };
  c.accepted.push(result);
  return result;
}

/** Best similarity of one embedding against a template. */
export function bestMatch(embedding, template) {
  let best = -1;
  for (const t of template) best = Math.max(best, cosine(embedding, t));
  return best;
}

/**
 * Identity rule for verify: the centre frame and at least one other frame
 * must reach the threshold. Returns the scores for the audit row.
 */
export function matchTemplate(results, template, threshold) {
  const scores = results.map((r) => ({ step: r.step, score: bestMatch(r.embedding, template) }));
  const center = scores.find((s) => s.step === "center");
  const others = scores.filter((s) => s.step !== "center" && s.score >= threshold);
  return { ok: !!center && center.score >= threshold && others.length >= 1, scores };
}

/** Counts a refused frame; true when the challenge has had too many. */
export function noteReject(c) {
  c.rejects += 1;
  return c.rejects >= MAX_REJECTS;
}
