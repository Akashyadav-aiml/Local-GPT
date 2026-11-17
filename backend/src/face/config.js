// Daily unlock settings, read from the environment on every call (cheap) so
// tests and the boot order never see a stale value.
//
//   DAILY_LOCK=password        daily check on for every user, unlocked by the
//                              password only (a password sign-in today counts)
//   DAILY_LOCK=face            daily Face unlock (needs FACE_ENC_KEY); paused
//                              for now, kept for later
//   (empty)                    off (default)
//   FACE_ENC_KEY               32 bytes, base64 or 64 hex chars. Encrypts face
//                              templates. Never change it once templates exist
//                              (everyone would have to set up again).
//   FACE_DAY_RESET_HOUR=5      hour (0-23) at which the daily check comes back
//   FACE_TIME_ZONE=Asia/Kolkata
//   FACE_MATCH_THRESHOLD=0.40  SFace cosine similarity needed to match
//   FACE_LIVE_THRESHOLD=0.60   anti-spoof "live" probability needed per frame
//   FACE_IDLE_GRACE_MS=1800000 a session working across the reset hour keeps
//                              working until it is idle this long

import { parseKey } from "../credentials/crypto.js";
import { logger } from "../util/logger.js";

let warnedKey = false;
let cachedKey = { raw: null, key: null };

function num(name, fallback, { min = -Infinity, max = Infinity } = {}) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min && v <= max && process.env[name] !== "" ? v : fallback;
}

/** The template key, or null when unset/invalid (feature then stays off). */
export function faceKey() {
  const raw = process.env.FACE_ENC_KEY || "";
  if (cachedKey.raw === raw) return cachedKey.key;
  let key = null;
  try {
    key = raw ? parseKey(raw) : null;
  } catch {
    key = null;
  }
  if (!key && process.env.DAILY_LOCK === "face" && !warnedKey) {
    warnedKey = true;
    logger.warn({}, "face_lock_key_invalid");
  }
  cachedKey = { raw, key };
  return key;
}

/** "password" | "face" | null: how the daily check is passed (null = off). */
function lockMethod() {
  const v = process.env.DAILY_LOCK;
  if (v === "password") return "password";
  if (v === "face" && faceKey()) return "face";
  return null;
}

export function faceConfig() {
  const method = lockMethod();
  return {
    enabled: method !== null,
    method,
    resetHour: Math.trunc(num("FACE_DAY_RESET_HOUR", 5, { min: 0, max: 23 })),
    timeZone: process.env.FACE_TIME_ZONE || "Asia/Kolkata",
    matchThreshold: num("FACE_MATCH_THRESHOLD", 0.4, { min: 0, max: 1 }),
    liveThreshold: num("FACE_LIVE_THRESHOLD", 0.6, { min: 0, max: 1 }),
    idleGraceMs: num("FACE_IDLE_GRACE_MS", 30 * 60_000, { min: 60_000 }),
  };
}
