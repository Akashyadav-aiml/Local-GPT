// Web Push (PWA) delivery for the shared inbox.
//
// Pairs with the existing in-app socket notification (`new_notification`) so
// agents get a chime when their tab is open AND a lock-screen push when it
// is closed. Both fan out from the same trigger point — `maybeEmitNotification`
// in service.js — so the gate logic (mute, quiet hours, !fromMe, live-only)
// can never drift between web and mobile.
//
// VAPID keys:
//   npx web-push generate-vapid-keys
// Set VAPID_PUBLIC + VAPID_PRIVATE in backend/.env. VAPID_SUBJECT must be a
// mailto: or https:// URL the push services can reach in case they need to
// rate-limit the app — convention is mailto:ops@your-domain.
//
// Subscription lifecycle:
//   1. Frontend gets the public key via GET /api/push/public-key.
//   2. Browser PushManager.subscribe → POST /api/push/subscribe (auth+csrf).
//   3. maybeEmitNotification fans out via sendPushToUser.
//   4. Push service responds 410/404 when a subscription expires → row purged.
//   5. User can revoke any device via DELETE /api/push/subscribe (auth+csrf).
//
// Storage: `push_subscriptions` table — one row per (endpoint). Endpoint is
// unique across browsers + devices, so the same user gets one row per
// install. user_agent is captured at subscribe time so the settings UI can
// label devices ("Chrome on Pixel 7").

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

import webpush from "web-push";

const SKIP_DB = process.env.SKIP_DB === "1";

const VAPID_PUBLIC = (process.env.VAPID_PUBLIC || "").trim();
const VAPID_PRIVATE = (process.env.VAPID_PRIVATE || "").trim();
const VAPID_SUBJECT = (process.env.VAPID_SUBJECT || "").trim();

let _vapidConfigured = false;

/**
 * Best-effort VAPID config at module load. If env vars are missing the
 * push surface degrades to no-op (sendPushToUser returns 0) and the rest
 * of the app keeps running — useful for dev environments that haven't
 * generated keys yet. Production refusal lives in validatePushBootEnv.
 */
try {
  if (VAPID_PUBLIC && VAPID_PRIVATE && VAPID_SUBJECT) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
    _vapidConfigured = true;
  }
} catch (e) {
  logger.error({ err: e?.message }, "push_vapid_setup_failed");
}

/**
 * Returns true iff Web Push is fully configured (VAPID present + valid).
 * Callers (service.js) skip push fan-out when this is false rather than
 * throw — push is an enhancement, never load-bearing.
 */
export function webPushEnabled() {
  return _vapidConfigured;
}

/**
 * Refuses to boot in production if VAPID is missing. Mirrors the auth boot
 * gate. Call from server.js Phase 2 before mounting push routes.
 */
export function validatePushBootEnv() {
  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) return; // dev/test may run without push
  if (_vapidConfigured) return;
  const missing = [];
  if (!VAPID_PUBLIC) missing.push("VAPID_PUBLIC");
  if (!VAPID_PRIVATE) missing.push("VAPID_PRIVATE");
  if (!VAPID_SUBJECT) missing.push("VAPID_SUBJECT");
  logger.fatal(
    { missing },
    "push_vapid_missing — set VAPID_PUBLIC / VAPID_PRIVATE / VAPID_SUBJECT in prod"
  );
  process.exit(1);
}

export function getVapidPublicKey() {
  return VAPID_PUBLIC || null;
}

export async function initPushSchema() {
  if (SKIP_DB) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id            BIGSERIAL PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      endpoint      TEXT    NOT NULL,
      p256dh        TEXT    NOT NULL,
      auth          TEXT    NOT NULL,
      user_agent    TEXT,
      created_at    BIGINT  NOT NULL,
      last_seen_at  BIGINT  NOT NULL,
      last_push_at  BIGINT,
      fail_count    INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_push_sub_endpoint
      ON push_subscriptions (endpoint);
    CREATE INDEX IF NOT EXISTS idx_push_sub_user
      ON push_subscriptions (user_id);
  `);
}

/**
 * Upsert a subscription. The same browser re-subscribing returns the same
 * endpoint, so a unique-by-endpoint upsert is idempotent across pings,
 * tab refreshes, and key-rotation re-subscribes.
 */
export async function subscribe(userId, sub, userAgent) {
  if (SKIP_DB) return { id: null };
  if (!userId || !sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) {
    const e = new Error("invalid_subscription");
    e.status = 400;
    throw e;
  }
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO push_subscriptions
       (user_id, endpoint, p256dh, auth, user_agent, created_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $6)
     ON CONFLICT (endpoint) DO UPDATE SET
       user_id      = EXCLUDED.user_id,
       p256dh       = EXCLUDED.p256dh,
       auth         = EXCLUDED.auth,
       user_agent   = EXCLUDED.user_agent,
       last_seen_at = EXCLUDED.last_seen_at,
       fail_count   = 0
     RETURNING id`,
    [
      userId,
      sub.endpoint,
      sub.keys.p256dh,
      sub.keys.auth,
      (userAgent || "").slice(0, 500) || null,
      now,
    ]
  );
  logger.info(
    { userId, subId: rows[0]?.id, endpointHost: hostOf(sub.endpoint) },
    "push_subscribed"
  );
  return { id: rows[0]?.id || null };
}

export async function unsubscribe(userId, endpoint) {
  if (SKIP_DB) return false;
  if (!userId || !endpoint) return false;
  const { rowCount } = await pool.query(
    `DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2`,
    [userId, endpoint]
  );
  if (rowCount > 0) {
    logger.info(
      { userId, endpointHost: hostOf(endpoint) },
      "push_unsubscribed"
    );
  }
  return rowCount > 0;
}

export async function listUserSubscriptions(userId) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `SELECT id, endpoint, user_agent, created_at, last_seen_at, last_push_at,
            fail_count
       FROM push_subscriptions
      WHERE user_id = $1
      ORDER BY last_seen_at DESC`,
    [userId]
  );
  return rows.map((r) => ({
    id: Number(r.id),
    endpointHost: hostOf(r.endpoint),
    userAgent: r.user_agent || null,
    createdAt: Number(r.created_at),
    lastSeenAt: Number(r.last_seen_at),
    lastPushAt: r.last_push_at ? Number(r.last_push_at) : null,
    failCount: Number(r.fail_count) || 0,
  }));
}

// In-process throttle: at most 1 push per (userId, chatId) per 15s. Stops
// a chatty customer from waking the agent's phone 20 times in 30 seconds.
// Map<`${userId}:${chatId}`, lastSentMs>. Cleared on TTL eviction below.
const THROTTLE_WINDOW_MS = 15_000;
const _throttle = new Map();
function throttleKey(userId, chatId) {
  return `${userId}::${chatId}`;
}
function shouldThrottle(userId, chatId) {
  const k = throttleKey(userId, chatId);
  const last = _throttle.get(k);
  const now = Date.now();
  if (last && now - last < THROTTLE_WINDOW_MS) return true;
  _throttle.set(k, now);
  return false;
}
// Bounded by occasional sweep — prevent unbounded growth over months.
setInterval(() => {
  const cutoff = Date.now() - THROTTLE_WINDOW_MS * 4;
  for (const [k, t] of _throttle) {
    if (t < cutoff) _throttle.delete(k);
  }
}, 60_000).unref?.();

/**
 * Send a push payload to every subscription owned by a user.
 *
 * Returns `{ sent, purged, failed }`.
 *
 * Per-subscription behaviour:
 *   - 2xx          → ok; stamp last_push_at, reset fail_count.
 *   - 404 / 410    → endpoint gone; DELETE the row (browser revoked the sub).
 *   - other 4xx/5xx → increment fail_count; when ≥5 also DELETE
 *                     so a permanently-broken endpoint can't burn budget.
 *
 * Throws never. Push delivery is best-effort and must never crash the caller
 * (persistence pipeline). Errors are logged with low cardinality so an
 * ops dashboard can count `push_send_failed` without exploding.
 */
export async function sendPushToUser(userId, payload, opts = {}) {
  const result = { sent: 0, purged: 0, failed: 0 };
  if (!webPushEnabled()) return result;
  if (!userId) return result;

  const chatId = payload?.chatId || opts.chatId || null;
  if (chatId && shouldThrottle(userId, chatId)) {
    logger.debug({ userId, chatId }, "push_throttled");
    return result;
  }

  let subs;
  try {
    const { rows } = await pool.query(
      `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1`,
      [userId]
    );
    subs = rows;
  } catch (e) {
    logger.error({ err: e?.message, userId }, "push_list_failed");
    return result;
  }
  if (!subs.length) return result;

  const body = JSON.stringify(safePayload(payload));

  // Fan out in parallel — each push is independent. 1 round-trip per sub.
  await Promise.all(
    subs.map(async (s) => {
      const sub = {
        endpoint: s.endpoint,
        keys: { p256dh: s.p256dh, auth: s.auth },
      };
      try {
        await webpush.sendNotification(sub, body, {
          TTL: 60 * 60 * 24, // 24h — give offline phones a day to catch up
          urgency: "high",
        });
        result.sent++;
        await pool.query(
          `UPDATE push_subscriptions
              SET last_push_at = $2, fail_count = 0
            WHERE id = $1`,
          [s.id, Date.now()]
        ).catch(() => {});
      } catch (e) {
        const status = e?.statusCode || 0;
        if (status === 404 || status === 410) {
          // Subscription revoked or expired — drop the row.
          await pool.query(
            `DELETE FROM push_subscriptions WHERE id = $1`,
            [s.id]
          ).catch(() => {});
          result.purged++;
          logger.info(
            { subId: s.id, status, endpointHost: hostOf(s.endpoint) },
            "[PUSH_SUB_PURGED]"
          );
        } else {
          result.failed++;
          let purgeNow = false;
          try {
            const { rows: r } = await pool.query(
              `UPDATE push_subscriptions
                  SET fail_count = fail_count + 1
                WHERE id = $1
                RETURNING fail_count`,
              [s.id]
            );
            const fc = Number(r[0]?.fail_count) || 0;
            if (fc >= 5) {
              purgeNow = true;
              await pool.query(
                `DELETE FROM push_subscriptions WHERE id = $1`,
                [s.id]
              ).catch(() => {});
              result.purged++;
            }
          } catch {}
          logger.warn(
            {
              subId: s.id,
              status,
              err: e?.message,
              endpointHost: hostOf(s.endpoint),
              purged: purgeNow,
            },
            "[PUSH_SEND_FAILED]"
          );
        }
      }
    })
  );

  if (result.sent > 0) {
    logger.info(
      { userId, chatId, sent: result.sent, purged: result.purged, failed: result.failed },
      "[PUSH_SENT]"
    );
  }
  return result;
}

// Send a test push to a specific user — used by /api/push/test in the
// settings UI. Bypasses the throttle since it's an admin-triggered probe.
export async function sendTestPush(userId) {
  if (!webPushEnabled()) {
    const e = new Error("push_not_configured");
    e.status = 503;
    throw e;
  }
  // Bypass throttle by using a unique chatId per call.
  return sendPushToUser(userId, {
    title: "4XBO Portal — test push",
    body: "If you see this on your lock screen, mobile push is working.",
    chatId: `__test_${Date.now()}`,
    isTest: true,
    ts: Date.now(),
  });
}

// Cap payload to ~3KB so it fits the 4096-byte push gateway limit even
// after JSON overhead + crypto framing. Preview gets truncated; other
// fields are bounded by the persistence pipeline upstream.
function safePayload(p) {
  if (!p || typeof p !== "object") return { body: "New message" };
  const out = { ...p };
  if (typeof out.preview === "string" && out.preview.length > 200) {
    out.preview = out.preview.slice(0, 200) + "…";
  }
  if (typeof out.body === "string" && out.body.length > 240) {
    out.body = out.body.slice(0, 240) + "…";
  }
  return out;
}

function hostOf(endpoint) {
  try {
    return new URL(endpoint).host;
  } catch {
    return null;
  }
}
