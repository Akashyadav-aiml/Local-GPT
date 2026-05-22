// Notification trigger + payload builder for the shared company inbox.
//
// Single decision point for "does this inbound WhatsApp message deserve a
// realtime notification, and what does the client need to render it?". The
// persistence pipeline (`_persistIncomingMessage`) calls `maybeEmitNotification`
// once per normalized message; everything notification-shaped lives here so the
// trigger rules and payload shape can't drift across call sites.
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
  return true;
}
