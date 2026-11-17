// Notification trigger + payload builder for the shared company inbox.
//
// Single decision point for "does this inbound WhatsApp message deserve a
// realtime notification, and what does the client need to render it?". The
// persistence pipeline (`_persistIncomingMessage`) calls `maybeEmitNotification`
// once per normalized message; everything notification-shaped lives here so the
// trigger rules and payload shape can't drift across call sites.
//
// Two parallel fan-outs share the same trigger:
//   1. Socket emit  → in-app sound + popup (every connected client decides
//                     locally via NotificationProvider whether to play the
//                     sound based on its mute/quiet-hours/active-chat state).
//   2. Web Push     → mobile/desktop OS lock-screen push for users who
//                     subscribed via service worker. Server-side gating
//                     respects per-user mute, quiet hours, per-chat mute,
//                     and active-chat suppression (a user actively viewing
//                     chat X on web gets the socket emit but NOT a push).
//
// Both run from the same `maybeEmitNotification` call so a regression in
// one fan-out can't silently keep the other firing.
//
// TRIGGER RULES — ALL must hold. These intentionally exclude every
// non-live provenance so the chime/popup NEVER fires for:
//   * chat history sync          (source === "history")
//   * recover / resync sweeps    (source === "history")
//   * reconnect / DLQ replay     (dedup'd upstream; type !== "notify")
//   * imported / append messages (type === "append", not "notify")
//   * outbound echoes            (fromMe === true)
//
//   source === "live"   — came from messages.upsert, not messaging-history.set
//   type   === "notify" — Baileys' genuinely-new marker (vs "append")
//   !fromMe             — never notify on our own outbound rows
//
// The payload is intentionally tiny (no media bytes, no history) so the emit
// stays inside the <500ms perceived-latency budget. `avatar` is best-effort
// from in-memory normalize state only — never a DB or network hit on the hot
// path. When it's null the client resolves a better avatar from its own chat
// list, so a missing avatar never blocks or delays the notification.

/**
 * Pure predicate for the trigger rules above. Exported for unit testing and
 * so any future ingest path can reuse the exact same gate.
 *
 * @param {Object} o
 * @param {"live"|"history"} o.source
 * @param {string} o.type    Baileys upsert type ("notify" | "append" | …)
 * @param {boolean} o.fromMe
 * @returns {boolean}
 */
export function shouldNotify({ source, type, fromMe }) {
  return source === "live" && type === "notify" && !fromMe;
}

/**
 * Build the `new_notification` socket payload from a normalized message.
 * Keeps both `ts` (used by the existing frontend) and `timestamp` (spec
 * alias) so either name resolves on the client.
 *
 * @param {string} sessionId
 * @param {Object} norm  output of WhatsAppSession#_normalize
 * @returns {Object}
 */
export function buildNotificationPayload(sessionId, norm) {
  return {
    sessionId,
    chatId: norm.chatId,
    messageId: norm.id,
    customerName: norm.senderName || norm.pushName || null,
    preview: norm.preview || "",
    // Best-effort, in-memory only. Group rows carry a per-participant avatar;
    // 1:1 rows usually carry null and the client falls back to the chat-list
    // avatar it already holds. Never fetched here — that would add a DB/HTTP
    // roundtrip to the latency-critical emit.
    avatar: norm.senderAvatarUrl || null,
    ts: norm.ts,
    timestamp: norm.ts,
    incoming: true,
  };
}

/**
 * Evaluate the trigger rules and, when they pass, emit `new_notification` via
 * the session. `WhatsAppSession#emit` is overridden to broadcast directly to
 * the session's `wa:<id>` Socket.IO room, so this reaches every connected
 * client immediately. Returns whether a notification was emitted.
 *
 * Logging contract (greppable in ops dashboards):
 *   [NOTIFICATION_SENT]    INFO  — payload fanned out to the room
 *   [NOTIFICATION_SKIPPED] DEBUG — trigger rules rejected the message
 *
 * @param {import("../whatsapp/sessionManager.js").WhatsAppSession} session
 * @param {Object} norm
 * @param {Object} opts
 * @param {"live"|"history"} opts.source
 * @param {string} opts.type
 * @returns {boolean}
 */
export function maybeEmitNotification(session, norm, { source, type }) {
  const fromMe = !!norm.fromMe;
  if (!shouldNotify({ source, type, fromMe })) {
    // Hot path — DEBUG only (LOG_LEVEL=debug). Mirrors `wa_message_skipped`.
    session.log.debug(
      { id: norm.id, chatId: norm.chatId, source, type, fromMe },
      "[NOTIFICATION_SKIPPED]"
    );
    return false;
  }

  const payload = buildNotificationPayload(session.id, norm);

  // A preview with "@<digits>" mentions reads "@Name" in every alert (socket
  // popup, Web Push, FCM), as the chat bubble does. One contacts lookup, only
  // for previews that hold a mention; a failed lookup still alerts, with the
  // digits. The trigger above has already passed, so this is always true.
  if (MENTION_TOKEN.test(payload.preview)) {
    withMentionNames(session, payload, norm.chatId).finally(() => sendNotification(session, payload));
    return true;
  }
  sendNotification(session, payload);
  return true;
}

// "@<digits>" as resolveMentionsForText (backend/db.js) matches it.
const MENTION_TOKEN = /@\d{8,15}\b/;

/**
 * Replace each "@<digits>" whose mention resolved with "@<name>" (else its
 * phone); unresolved ones stay as they are. Pure; exported for tests.
 *
 * @param {string} text
 * @param {Array<{digits: string, name?: string|null, phone?: string|null}>} mentions
 * @returns {string}
 */
export function mentionsToNames(text, mentions) {
  let out = String(text ?? "");
  for (const m of mentions || []) {
    const label = m?.name || m?.phone;
    if (!m?.digits || !/^\d+$/.test(m.digits) || !label) continue;
    out = out.replace(new RegExp(`@${m.digits}\\b`, "g"), () => `@${label}`);
  }
  return out;
}

async function withMentionNames(session, payload, chatId) {
  try {
    const { resolveMentionsForText } = await import("../../db.js");
    const mentions = await resolveMentionsForText(session.id, payload.preview, chatId);
    payload.preview = mentionsToNames(payload.preview, mentions);
  } catch (e) {
    session.log.warn(
      { err: e?.message, msgId: payload.messageId, where: "notification" },
      "wa_mentions_resolve_failed"
    );
  }
}

// The emit + fan-out of one alert, unchanged from before mentions were named.
function sendNotification(session, payload) {
  session.emit("new_notification", payload);
  session.log.info(
    {
      sessionId: session.id,
      chatId: payload.chatId,
      messageId: payload.messageId,
      hasAvatar: !!payload.avatar,
    },
    "[NOTIFICATION_SENT]"
  );

  // Parallel fan-out: Web Push. Fire-and-forget so a slow push gateway
  // never delays the socket emit (already done) or back-pressures the
  // persistence path. Errors are swallowed inside fanOutWebPush — push is
  // an enhancement, never load-bearing.
  fanOutWebPush(session, payload);

  // Parallel fan-out: native FCM (Capacitor Android app). Separate channel,
  // same trigger + same gate. Additive — the Web Push path above is untouched.
  // No-op when FCM isn't configured (fcmEnabled() === false).
  fanOutFcm(session, payload);
}

// Lazy imports — these modules pull in DB + web-push and we don't want to
// require notifications/service.js consumers to wire them at import time.
// Resolved on first call so unit tests of shouldNotify/buildNotificationPayload
// don't touch DB.
let _pushMod = null;
let _pushDbMod = null;
let _presenceMod = null;
let _presenceDbMod = null;
let _authPoolMod = null;
let _fcmMod = null;
let _faceMod = null;
async function lazyDeps() {
  if (!_pushMod) {
    _pushMod = await import("./push.js");
    _pushDbMod = await import("./db.js");
    _presenceMod = await import("../realtime/presence-bridge.js");
    // Presence DB — source of truth for the Online/Offline button. Used to
    // gate every per-user push so an "offline" employee receives nothing.
    _presenceDbMod = await import("../presence/db.js");
    _authPoolMod = await import("../../db.js");
    _fcmMod = await import("./fcm.js");
    _faceMod = await import("../face/gate.js");
  }
  return {
    push: _pushMod,
    pushDb: _pushDbMod,
    presence: _presenceMod,
    presenceDb: _presenceDbMod,
    pool: _authPoolMod.pool,
    fcm: _fcmMod,
    face: _faceMod,
  };
}

/**
 * Daily Face unlock: while none of a user's sessions has passed today's
 * check, their OS push carries no sender or message text (it would show on
 * a lock screen). Delivery decisions are untouched; only the text changes.
 * A failed lookup hides the text (fail closed).
 */
async function pushForFaceLock(deps, userId, payload) {
  let hide;
  try {
    hide = await deps.face.hidePushContentFor(userId);
  } catch {
    hide = true;
  }
  if (!hide) return payload;
  const { avatar: _avatar, ...rest } = payload;
  return { ...rest, title: "4XBO Portal", body: "New message", url: "/whatsapp" };
}

// 60s cache of "who should receive shared-inbox notifications". Today this
// is "every enabled, active auth_user" — admin/operator/hr/manager all read
// the same inbox. Re-evaluate when role-based delivery enters the picture.
let _audienceCache = { ts: 0, ids: [] };
const AUDIENCE_TTL_MS = 60_000;

async function getAudienceUserIds(pool) {
  const now = Date.now();
  if (_audienceCache.ts && now - _audienceCache.ts < AUDIENCE_TTL_MS) {
    return _audienceCache.ids;
  }
  try {
    // Active users only — DB column varies by deployment; check both common
    // spellings. enabled is the existing column per CLAUDE.md / auth schema.
    const { rows } = await pool.query(
      `SELECT id FROM auth_users WHERE enabled = TRUE ORDER BY id`
    );
    _audienceCache = { ts: now, ids: rows.map((r) => Number(r.id)) };
  } catch (e) {
    // If the query fails, return the last good list rather than fanning
    // out to nobody — degraded > silent.
    if (!_audienceCache.ids.length) _audienceCache = { ts: now, ids: [] };
  }
  return _audienceCache.ids;
}

// Quiet hours are a local-time window picked on the user's device, so the hour
// is read in the zone saved with them (settings.timeZone), never in the
// server's own clock zone: on a UTC server, 10 PM → 7 AM set in India silenced
// pushes from 3:30 AM to 12:30 PM IST and let them through at night. Rows
// without a zone (saved before it was stored) keep the server's local hour.
const hourFormats = new Map();
function localHour(now, timeZone) {
  if (timeZone) {
    try {
      let f = hourFormats.get(timeZone);
      if (!f) {
        f = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" });
        hourFormats.set(timeZone, f);
      }
      return Number(f.format(now));
    } catch {
      // Unknown zone: the server's hour below.
    }
  }
  return new Date(now).getHours();
}

/**
 * Push policy gate. Mirrors the frontend rules so the same prefs always
 * land at the same answer regardless of which fan-out delivers.
 *
 *  - sound_enabled OR desktop_enabled OFF       → push deliver? still YES
 *    (those flags control in-app behaviour; push is a separate channel.
 *    The user can revoke push per-device in settings if they want silence.)
 *  - mute_until > now                            → skip
 *  - in quiet hours (start..end in the user's zone, wrapping ok) → skip
 *  - chat-level mute for this chat               → skip
 */
export function evaluatePushPolicy(settings, chatPrefs, now = Date.now()) {
  if (!settings) return { deliver: true, reason: "no_settings" };
  if (settings.muteUntil && Number(settings.muteUntil) > now) {
    return { deliver: false, reason: "global_muted" };
  }
  if (chatPrefs?.mutedUntil && Number(chatPrefs.mutedUntil) > now) {
    return { deliver: false, reason: "chat_muted" };
  }
  const qhs = settings.quietHoursStart;
  const qhe = settings.quietHoursEnd;
  if (qhs != null && qhe != null && qhs !== qhe) {
    const h = localHour(now, settings.timeZone);
    const inWindow =
      qhs < qhe ? h >= qhs && h < qhe : h >= qhs || h < qhe; // wraps midnight
    if (inWindow) return { deliver: false, reason: "quiet_hours" };
  }
  return { deliver: true, reason: "ok" };
}

async function fanOutWebPush(session, payload) {
  let deps;
  try {
    deps = await lazyDeps();
  } catch (e) {
    session.log.warn({ err: e?.message }, "push_deps_load_failed");
    return;
  }
  if (!deps.push.webPushEnabled()) return;

  let userIds;
  try {
    userIds = await getAudienceUserIds(deps.pool);
  } catch (e) {
    session.log.warn({ err: e?.message }, "push_audience_failed");
    return;
  }
  if (!userIds.length) return;

  const pushPayload = {
    title: payload.customerName || "WhatsApp",
    body: payload.preview || "New message",
    chatId: payload.chatId,
    sessionId: payload.sessionId,
    messageId: payload.messageId,
    avatar: payload.avatar || null,
    ts: payload.ts,
    url: `/whatsapp?chat=${encodeURIComponent(payload.chatId)}`,
  };

  // Optional per-chat mute lookup — uses the chat_user_prefs table when
  // it exists (Phase 1D.6). Best-effort: if the table doesn't exist yet
  // the lookup throws + we fall through to "no chat-level mute". Cached
  // per-message to avoid N queries against the same table.
  let chatPrefsByUser = null;
  try {
    const { rows } = await deps.pool.query(
      `SELECT user_id, muted_until FROM chat_user_prefs
        WHERE session_id = $1 AND chat_id = $2 AND muted_until IS NOT NULL`,
      [payload.sessionId, payload.chatId]
    );
    chatPrefsByUser = new Map(
      rows.map((r) => [Number(r.user_id), { mutedUntil: Number(r.muted_until) }])
    );
  } catch {
    chatPrefsByUser = new Map();
  }

  await Promise.all(
    userIds.map(async (userId) => {
      // Presence gate — the Online/Offline button is the single source of
      // truth. An offline employee receives no Web Push at all.
      if (!(await deps.presenceDb.canReceiveNotifications(userId))) {
        session.log.debug(
          { userId, chatId: payload.chatId },
          "[Notifications] Blocked because user offline"
        );
        return;
      }
      session.log.debug(
        { userId, chatId: payload.chatId, channel: "web_push" },
        "[Notifications] Allowed for user"
      );
      // Active-chat suppression — user already looking at this chat on web.
      if (deps.presence.isUserActivelyViewing(userId, payload.chatId)) {
        session.log.debug(
          { userId, chatId: payload.chatId },
          "[PUSH_SKIPPED] active_chat"
        );
        return;
      }
      let settings;
      try {
        settings = await deps.pushDb.getOrCreateSettings(userId);
      } catch {
        // Settings lookup failed — default to deliver (degraded > silent).
        settings = null;
      }
      const policy = evaluatePushPolicy(
        settings,
        chatPrefsByUser.get(userId) || null
      );
      if (!policy.deliver) {
        session.log.debug(
          { userId, chatId: payload.chatId, reason: policy.reason },
          "[PUSH_SKIPPED]"
        );
        return;
      }
      try {
        const body = await pushForFaceLock(deps, userId, pushPayload);
        await deps.push.sendPushToUser(userId, body, {
          chatId: payload.chatId,
        });
      } catch (e) {
        session.log.warn(
          { err: e?.message, userId, chatId: payload.chatId },
          "push_send_threw_unexpectedly"
        );
      }
    })
  );
}

/**
 * Native FCM fan-out — sibling to fanOutWebPush for the Capacitor Android app.
 *
 * Intentionally mirrors fanOutWebPush's structure so it reuses the EXACT same
 * gate primitives (getAudienceUserIds, isUserActivelyViewing,
 * getOrCreateSettings, evaluatePushPolicy). Only the delivery transport and
 * the payload shape differ. Keeping it a separate function leaves the Web Push
 * path byte-for-byte unchanged (additive). No-op when FCM isn't configured.
 *
 * Payload shape (per spec):
 *   title: "New Message"
 *   body : "{Contact Name}: {Message Preview}"
 *   data : { chatId, messageId, contactId }   (+ sessionId, url, ts)
 */
async function fanOutFcm(session, payload) {
  let deps;
  try {
    deps = await lazyDeps();
  } catch (e) {
    session.log.warn({ err: e?.message }, "fcm_deps_load_failed");
    return;
  }
  if (!deps.fcm.fcmEnabled()) return;

  let userIds;
  try {
    userIds = await getAudienceUserIds(deps.pool);
  } catch (e) {
    session.log.warn({ err: e?.message }, "fcm_audience_failed");
    return;
  }
  if (!userIds.length) return;

  const name = payload.customerName || "WhatsApp";
  const preview = payload.preview || "New message";
  const fcmPayload = {
    title: "New Message",
    body: `${name}: ${preview}`,
    chatId: payload.chatId,
    messageId: payload.messageId,
    contactId: payload.chatId, // contact identity == chat JID for this surface
    sessionId: payload.sessionId,
    ts: payload.ts,
    url: `/whatsapp?chat=${encodeURIComponent(payload.chatId)}`,
  };

  // Per-chat mute lookup — same source of truth as the Web Push path.
  let chatPrefsByUser;
  try {
    const { rows } = await deps.pool.query(
      `SELECT user_id, muted_until FROM chat_user_prefs
        WHERE session_id = $1 AND chat_id = $2 AND muted_until IS NOT NULL`,
      [payload.sessionId, payload.chatId]
    );
    chatPrefsByUser = new Map(
      rows.map((r) => [Number(r.user_id), { mutedUntil: Number(r.muted_until) }])
    );
  } catch {
    chatPrefsByUser = new Map();
  }

  await Promise.all(
    userIds.map(async (userId) => {
      // Presence gate — same single source of truth as Web Push. An offline
      // employee receives no Android FCM at all.
      if (!(await deps.presenceDb.canReceiveNotifications(userId))) {
        session.log.debug(
          { userId, chatId: payload.chatId },
          "[Notifications] Blocked because user offline"
        );
        return;
      }
      session.log.debug(
        { userId, chatId: payload.chatId, channel: "fcm" },
        "[Notifications] Allowed for user"
      );
      // Active-chat suppression — same rule as Web Push: a user already
      // viewing this chat gets the in-app socket event, not an OS push.
      if (deps.presence.isUserActivelyViewing(userId, payload.chatId)) {
        return;
      }
      let settings;
      try {
        settings = await deps.pushDb.getOrCreateSettings(userId);
      } catch {
        settings = null;
      }
      const policy = evaluatePushPolicy(
        settings,
        chatPrefsByUser.get(userId) || null
      );
      if (!policy.deliver) return;
      try {
        const body = await pushForFaceLock(deps, userId, fcmPayload);
        await deps.fcm.sendFcmToUser(userId, body, {
          chatId: payload.chatId,
        });
      } catch (e) {
        session.log.warn(
          { err: e?.message, userId, chatId: payload.chatId },
          "fcm_send_threw_unexpectedly"
        );
      }
    })
  );
}
