// Face unlock API client (/api/face/*). Security feature, not attendance:
// a signed-in device session passes one face check a day (password always
// works too). Matching happens on the server only; this client just sends
// the guided frames. No endpoint ever returns images, embeddings or scores.
import { deleteJSON, getJSON, postJSON, putJSON } from "./api";

export type FaceLock = {
  /** Daily check on for this deployment (password or face). */
  enabled: boolean;
  /** How the daily check is passed: DAILY_LOCK on the backend. Face is paused for now. */
  method: "password" | "face" | null;
  /** Server models loaded; false → face setup/verify impossible, password only. */
  available: boolean;
  /** This user has a face template. */
  enrolled: boolean;
  /** Admin switch "Require Face unlock for everyone" (always true in password mode). */
  requiredForAll: boolean;
  /** This session must pass the daily check before using the app. */
  locked: boolean;
  reason: "verify" | "setup" | "password" | null;
  unlockMethod: "face" | "password" | "login" | "enroll" | "carryover" | null;
};

/** `faceLock` may be absent on old backends: absent means off. */
export const FACE_LOCK_OFF: FaceLock = {
  enabled: false,
  method: null,
  available: false,
  enrolled: false,
  requiredForAll: false,
  locked: false,
  reason: null,
  unlockMethod: null,
};

/** Face unlock itself is on (setup page, admin columns); false in password-only mode. */
export function faceUnlockOn(lock: FaceLock | null | undefined): boolean {
  return !!lock?.enabled && lock.method === "face";
}

export type FaceStep = "center" | "left" | "right" | "up" | "down" | "blink";
export type FacePurpose = "verify" | "enroll";
export type FaceFrame = { step: FaceStep; image: string };

export type FaceChallenge = {
  challengeId: string;
  purpose: FacePurpose;
  steps: FaceStep[];
  expiresAt: number;
};

export type FaceStatus = { faceLock: FaceLock; enrolledAt: number | null; attemptsLeft: number };

export type FaceAdminUser = {
  id: number;
  username: string;
  role: string;
  displayName: string;
  enabled: boolean;
  enrolled: boolean;
  enrolledAt: number | null;
};

export function getFaceStatus() {
  return getJSON<FaceStatus>("/api/face/status", { noStore: true });
}

export function createFaceChallenge(purpose: FacePurpose) {
  return postJSON<FaceChallenge>("/api/face/challenge", { purpose });
}

/** Sends one step's frame; the server checks it on the spot and keeps it if it passes. */
export function sendFaceFrame(challengeId: string, frame: FaceFrame) {
  return postJSON<{ ok: true; step: FaceStep; done: boolean }>("/api/face/frame", { challengeId, ...frame });
}

/** Finishes a verify challenge whose steps were all accepted. */
export function verifyFace(challengeId: string) {
  return postJSON<{ ok: true; faceLock: FaceLock }>("/api/face/verify", { challengeId });
}

/** Checks the password before setup opens the camera; valid for 10 minutes on this device. */
export function confirmFacePassword(password: string) {
  return postJSON<{ ok: true; expiresAt: number }>("/api/face/enroll/confirm-password", { password });
}

/** Finishes setup once every step was accepted (password confirmed first). */
export function enrollFace(challengeId: string) {
  return postJSON<{ ok: true; enrolledAt: number; faceLock: FaceLock }>("/api/face/enroll", { challengeId });
}

export function unlockWithPassword(password: string) {
  return postJSON<{ ok: true; faceLock: FaceLock }>("/api/face/unlock-password", { password });
}

export function removeMyFace(password: string) {
  return deleteJSON<{ ok: true; faceLock: FaceLock }>("/api/face/me", { password });
}

export function listFaceAdminUsers() {
  return getJSON<{ requiredForAll: boolean; users: FaceAdminUser[] }>("/api/face/admin/users", {
    noStore: true,
  });
}

export function resetUserFace(userId: number) {
  return postJSON<{ ok: true }>(`/api/face/admin/users/${userId}/reset`, {});
}

export function setFaceRequiredForAll(requiredForAll: boolean) {
  return putJSON<{ ok: true; requiredForAll: boolean }>("/api/face/admin/settings", { requiredForAll });
}

/** The `code` of an ApiError body from lib/api.ts, if any. */
export function faceErrorCode(e: unknown): string | null {
  const body = typeof e === "object" && e !== null && "body" in e ? e.body : null;
  const code = typeof body === "object" && body !== null && "code" in body ? body.code : null;
  return typeof code === "string" ? code : null;
}

export function faceErrorStatus(e: unknown): number | null {
  const s = typeof e === "object" && e !== null && "status" in e ? e.status : null;
  return typeof s === "number" ? s : null;
}

/** Short user-facing text for a failed face/password call. */
export function faceErrorText(e: unknown): string {
  switch (faceErrorCode(e)) {
    case "no_face":
      return "We couldn't see your face. Face the camera in good light.";
    case "multiple_faces":
      return "More than one face was in view. Make sure only you are in the picture.";
    case "face_too_small":
      return "Move a little closer to the camera.";
    case "pose_mismatch":
      return "One of the head movements wasn't clear. Try again and follow each step.";
    case "not_live":
      return "We couldn't confirm a live face. Use your real face, not a photo or screen.";
    case "face_mismatch":
      return "That face doesn't match this account.";
    case "inconsistent_faces":
      return "The pictures didn't all show the same person. Try again alone in view.";
    case "challenge_expired":
      return "That took too long. Let's try again.";
    case "bad_frames":
      return "The camera pictures didn't come through. Try again.";
    case "face_attempts_exceeded":
      return "Too many face tries. Use your password instead.";
    case "bad_password":
      return "Wrong password.";
    case "account_locked":
      return "Your account is locked for now. Try again later.";
    case "too_many_attempts":
      return "Too many attempts. Wait a moment and try again.";
    case "already_enrolled":
      return "Face unlock is already set up. Unlock first.";
    case "password_required":
      return "Confirm your password again.";
    case "not_enrolled":
      return "Face unlock isn't set up for you yet.";
    case "face_disabled":
      return "Face unlock is turned off.";
    case "face_unavailable":
      return "Face unlock isn't available right now. Use your password.";
  }
  return e instanceof Error && e.message ? e.message : "Something went wrong. Try again.";
}
