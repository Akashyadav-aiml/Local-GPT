// Native push (Firebase Cloud Messaging) delivery for the Capacitor Android app.
//
// Sibling to push.js (Web Push). Both are additive enhancements fanned out from
// the SAME trigger point — `maybeEmitNotification` in service.js — so the gate
// (live-only, !fromMe, mute, quiet hours, per-chat mute, active-chat
// suppression) is decided ONCE upstream and reused for both channels. This
// module only knows how to (a) store device tokens and (b) deliver to them.
//
// Channel split:
//   Web Push (push.js)  → browsers + installed PWAs (Push API).
//   FCM     (this file) → the Capacitor Android app, where the Web Push API is
//                         unavailable in the System WebView. FCM is the only
//                         transport that wakes a backgrounded / closed app.
//
// Credentials (any ONE of these; all optional — missing = no-op, like dev VAPID):
//   FIREBASE_SERVICE_ACCOUNT_JSON  inline service-account JSON (one line)
//   FIREBASE_SERVICE_ACCOUNT       path to a service-account JSON file
//   GOOGLE_APPLICATION_CREDENTIALS path consumed by applicationDefault()
// Generate a service account in Firebase console → Project settings →
// Service accounts → "Generate new private key". See FCM_PUSH.md.
//
// Storage: `device_push_tokens` — one row per FCM registration token. The token
// is unique across (re)installs; the same device re-registering upserts the row.

import fs from "node:fs";

import admin from "firebase-admin";

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

const SKIP_DB = process.env.SKIP_DB === "1";

let _app = null; // dedicated named admin app so we never collide with a default
let _fcmConfigured = false;

function loadServiceAccount() {
  const inline = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch (e) {
      logger.error({ err: e?.message }, "fcm_service_account_json_parse_failed");
      return null;
    }
  }
  const filePath = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  if (filePath) {
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (e) {
      logger.error({ err: e?.message, path: filePath }, "fcm_service_account_file_failed");
      return null;
    }
  }
  return null;
}

/**
 * Best-effort FCM init. Missing credentials → no-op (sendFcmToUser returns
 * zeros) so dev and not-yet-configured prod keep booting, mirroring the
 * Web Push VAPID behaviour. Call once from server.js Phase 2.
 */
export function initFcm() {
  if (_fcmConfigured) return;
  try {
    const sa = loadServiceAccount();
    if (sa) {
      _app = admin.initializeApp({ credential: admin.credential.cert(sa) }, "fcm");
      _fcmConfigured = true;
    } else if ((process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim()) {
      _app = admin.initializeApp(
        { credential: admin.credential.applicationDefault() },
        "fcm"
      );
      _fcmConfigured = true;
    }
    if (_fcmConfigured) {
      logger.info(
        { projectId: _app?.options?.credential?.projectId || sa?.project_id || null },
        "fcm_configured"
      );
    }
  } catch (e) {
    logger.error({ err: e?.message }, "fcm_init_failed");
    _fcmConfigured = false;
  }
}

export function fcmEnabled() {
  return _fcmConfigured;
}

/**
 * NON-FATAL boot check (unlike validatePushBootEnv, which exits in prod for
 * VAPID). FCM is an optional channel layered on top of Web Push — a prod host
 * without Firebase keys must still boot and serve the web/PWA push path. We
 * only warn so the gap is visible in logs.
 */
export function validateFcmBootEnv() {
  if (_fcmConfigured) return;
  if (process.env.NODE_ENV === "production") {
    logger.warn(
      "fcm_not_configured — native Android push disabled (set FIREBASE_SERVICE_ACCOUNT[_JSON]). Web Push unaffected."
    );
  }
}

export async function initFcmSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS device_push_tokens (
      id           BIGSERIAL PRIMARY KEY,
      user_id      INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      token        TEXT    NOT NULL,
      platform     TEXT    NOT NULL DEFAULT 'android',
      user_agent   TEXT,
      created_at   BIGINT  NOT NULL,
      updated_at   BIGINT  NOT NULL,
      last_push_at BIGINT,
      fail_count   INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_device_push_token
      ON device_push_tokens (token);
    CREATE INDEX IF NOT EXISTS idx_device_push_user
      ON device_push_tokens (user_id);
  `);
}

/**
 * Upsert by token. A token is globally unique to one app install, so the same
 * device re-registering (token refresh, re-login) updates the existing row and
 * re-points it at the current user — last writer wins, which is correct when a
 * shared device is handed between employees.
 */
export async function registerToken(userId, token, platform, userAgent) {
  if (SKIP_DB) return { id: null };
  if (!userId || !token || typeof token !== "string") {
    const e = new Error("invalid_token");
    e.status = 400;
    throw e;
  }
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO device_push_tokens
       (user_id, token, platform, user_agent, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)
     ON CONFLICT (token) DO UPDATE SET
       user_id    = EXCLUDED.user_id,
       platform   = EXCLUDED.platform,
       user_agent = EXCLUDED.user_agent,
       updated_at = EXCLUDED.updated_at,
       fail_count = 0
     RETURNING id`,
    [
      userId,
      token,
      (platform || "android").slice(0, 20),
      (userAgent || "").slice(0, 500) || null,
      now,
    ]
  );
  logger.info({ userId, tokenId: rows[0]?.id, platform }, "fcm_token_registered");
  return { id: rows[0]?.id || null };
}

export async function unregisterToken(userId, token) {
  if (SKIP_DB) return false;
  if (!userId || !token) return false;
  const { rowCount } = await pool.query(
    `DELETE FROM device_push_tokens WHERE user_id = $1 AND token = $2`,
    [userId, token]
  );
  if (rowCount > 0) logger.info({ userId }, "fcm_token_unregistered");
  return rowCount > 0;
}

export async function listUserDevices(userId) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `SELECT id, platform, user_agent, created_at, updated_at, last_push_at, fail_count
       FROM device_push_tokens
      WHERE user_id = $1
      ORDER BY updated_at DESC`,
    [userId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    platform: r.platform || "android",
    userAgent: r.user_agent || null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    lastPushAt: r.last_push_at ? Number(r.last_push_at) : null,
    failCount: Number(r.fail_count) || 0,
  }));
}

// In-process throttle: at most 1 FCM per (userId, chatId) per 15s — mirrors
// push.js so a chatty customer can't wake the same phone 20× in 30s. Kept
// independent from the Web Push throttle (different transport, different rows).
const THROTTLE_WINDOW_MS = 15_000;
const _throttle = new Map();
function shouldThrottle(userId, chatId) {
  const k = `${userId}::${chatId}`;
  const now = Date.now();
  const last = _throttle.get(k);
  if (last && now - last < THROTTLE_WINDOW_MS) return true;
  _throttle.set(k, now);
  return false;
}
setInterval(() => {
  const cutoff = Date.now() - THROTTLE_WINDOW_MS * 4;
  for (const [k, t] of _throttle) if (t < cutoff) _throttle.delete(k);
}, 60_000).unref?.();

// FCM data values MUST be strings. Coerce + drop nullish.
function toDataStrings(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === null || v === undefined) continue;
    out[k] = String(v);
  }
  return out;
}

// Token errors that mean "this registration is dead, stop sending to it".
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
]);

/**
 * Deliver a notification to every FCM token owned by a user.
 *
 * payload: { title, body, chatId, messageId, contactId, sessionId, url, ts }
 * Returns { sent, purged, failed }. Never throws — push is best-effort and must
 * not crash the persistence pipeline.
 */
export async function sendFcmToUser(userId, payload, opts = {}) {
  const result = { sent: 0, purged: 0, failed: 0 };
  if (!_fcmConfigured || !userId) return result;

  const chatId = payload?.chatId || opts.chatId || null;
  if (chatId && shouldThrottle(userId, chatId)) {
    logger.debug({ userId, chatId }, "fcm_throttled");
    return result;
  }

  let tokens;
  try {
    const { rows } = await pool.query(
      `SELECT id, token FROM device_push_tokens WHERE user_id = $1`,
      [userId]
    );
    tokens = rows;
  } catch (e) {
    logger.error({ err: e?.message, userId }, "fcm_list_failed");
    return result;
  }
  if (!tokens.length) return result;

  const data = toDataStrings({
    chatId: payload?.chatId,
    messageId: payload?.messageId,
    contactId: payload?.contactId || payload?.chatId, // contact == chat JID
    sessionId: payload?.sessionId,
    url: payload?.url || (payload?.chatId ? `/whatsapp?chat=${payload.chatId}` : "/whatsapp"),
    ts: payload?.ts,
  });

  const messages = tokens.map((t) => ({
    token: t.token,
    notification: {
      title: payload?.title || "New Message",
      body: payload?.body || "New message",
    },
    data,
    android: {
      priority: "high",
      notification: {
        channelId: "4xbo_messages_v2",
        sound: "default",
        defaultSound: true,
        priority: "high",
      },
    },
  }));

  let resp;
  try {
    resp = await admin.messaging(_app).sendEach(messages);
  } catch (e) {
    logger.warn({ err: e?.message, userId }, "fcm_send_threw");
    return result;
  }

  await Promise.all(
    resp.responses.map(async (r, i) => {
      const row = tokens[i];
      if (r.success) {
        result.sent++;
        await pool
          .query(
            `UPDATE device_push_tokens SET last_push_at = $2, fail_count = 0 WHERE id = $1`,
            [row.id, Date.now()]
          )
          .catch(() => {});
        return;
      }
      const code = r.error?.code || "";
      if (DEAD_TOKEN_CODES.has(code)) {
        await pool
          .query(`DELETE FROM device_push_tokens WHERE id = $1`, [row.id])
          .catch(() => {});
        result.purged++;
        logger.info({ tokenId: row.id, code }, "[FCM_TOKEN_PURGED]");
      } else {
        result.failed++;
        try {
          const { rows: rr } = await pool.query(
            `UPDATE device_push_tokens SET fail_count = fail_count + 1
              WHERE id = $1 RETURNING fail_count`,
            [row.id]
          );
          if ((Number(rr[0]?.fail_count) || 0) >= 5) {
            await pool
              .query(`DELETE FROM device_push_tokens WHERE id = $1`, [row.id])
              .catch(() => {});
            result.purged++;
          }
        } catch {}
        logger.warn({ tokenId: row.id, code, err: r.error?.message }, "[FCM_SEND_FAILED]");
      }
    })
  );

  if (result.sent > 0) {
    logger.info(
      { userId, chatId, sent: result.sent, purged: result.purged, failed: result.failed },
      "[FCM_SENT]"
    );
  }
  return result;
}

/** Test push to a user's own devices (settings UI). Bypasses the throttle. */
export async function sendTestFcm(userId) {
  if (!_fcmConfigured) {
    const e = new Error("fcm_not_configured");
    e.status = 503;
    throw e;
  }
  return sendFcmToUser(userId, {
    title: "New Message",
    body: "4XBO Support — test notification. Native push is working.",
    chatId: `__test_${Date.now()}`,
    isTest: true,
    ts: Date.now(),
  });
}
