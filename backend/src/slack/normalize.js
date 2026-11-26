// The ONLY place Slack events and entities become rows. Live events, the
// connect-time sync, history paging and portal sends all pass through here, so
// every message is shaped the same whichever way it arrives (mirrors
// telegram/normalize.js). service.js reads raw event fields for routing, but no
// message parsing lives anywhere else.
//
// Slack ids: channel ids are strings ("C…" public channel, "G…" private group /
// multi-person DM, "D…" direct message). A message's id is its "ts", a string
// like "1700000000.000100" that is also its timestamp (seconds, 6-dp). We keep
// the ts string as the message id and derive ms for ordering.

/** "C…"→channel, "G…"→group, "D…"→im; anything else → channel. */
export function channelKindFromId(id) {
  const c = String(id || "")[0];
  if (c === "D") return "im";
  if (c === "G") return "group";
  return "channel";
}

/** Slack "ts" ("1700000000.000100") → epoch milliseconds. */
export function tsToMs(ts) {
  const n = Number.parseFloat(String(ts || "0"));
  return Number.isFinite(n) ? Math.round(n * 1000) : Date.now();
}

/** A user's display label, best field first. */
export function userDisplayName(user) {
  if (!user) return null;
  const p = user.profile || {};
  return p.display_name || p.real_name || user.real_name || user.name || null;
}

/** A channel/DM row from a conversations.* object. */
export function peerFromConversation(c) {
  if (!c?.id) return null;
  const kind = c.is_im ? "im" : c.is_mpim || c.is_group ? "group" : channelKindFromId(c.id);
  return {
    channelId: c.id,
    kind,
    name: c.is_im ? "" : c.name || c.name_normalized || "",
    isMember: c.is_member !== false,
    isPrivate: !!c.is_private || kind !== "channel",
    userId: c.user || null, // the other party of a DM
  };
}

/** Each Slack file → a compact media descriptor. url_private needs the bot token to fetch. */
function fileDescriptor(f) {
  return {
    id: f.id,
    name: f.name || f.title || "file",
    mime: f.mimetype || null,
    size: f.size ?? null,
    width: f.original_w ?? null,
    height: f.original_h ?? null,
    urlPrivate: f.url_private || f.url_private_download || null,
  };
}

/**
 * A Slack "message" event (or a message object from history) → a normalized
 * row. `selfUserId`/`selfBotId` decide fromMe. `fromName` is resolved by the
 * caller (users.info) since the event only carries ids. The caller adds the
 * numeric `workspaceId` (db.js scoping key) before persisting.
 */
export function messageRow(m, { channelId, selfUserId = null, selfBotId = null, fromName = null } = {}) {
  const ts = String(m.ts);
  const files = Array.isArray(m.files) ? m.files.map(fileDescriptor) : [];
  const isService = typeof m.subtype === "string" && SERVICE_SUBTYPES.has(m.subtype);
  const fromMe = (!!selfUserId && m.user === selfUserId) || (!!selfBotId && m.bot_id === selfBotId);
  return {
    channelId,
    ts,
    threadTs: m.thread_ts && m.thread_ts !== ts ? String(m.thread_ts) : null,
    fromId: m.user || null,
    fromName,
    fromMe,
    tsMs: tsToMs(ts),
    text: typeof m.text === "string" ? m.text : "",
    type: isService ? "service" : files.length ? "file" : "text",
    hasMedia: files.length > 0,
    files,
    editedAt: m.edited?.ts ? tsToMs(m.edited.ts) : null,
  };
}

// Subtypes that are channel housekeeping, not a person's message. They persist
// (so the timeline is faithful) but never raise unread.
const SERVICE_SUBTYPES = new Set([
  "channel_join",
  "channel_leave",
  "channel_topic",
  "channel_purpose",
  "channel_name",
  "channel_archive",
  "channel_unarchive",
  "group_join",
  "group_leave",
  "bot_add",
  "bot_remove",
]);

/** Does this inbound file message warrant downloading its first file eagerly? */
export function eagerMedia(row) {
  const f = row.files?.[0];
  return !!f && (f.size == null || f.size <= 10 * 1024 * 1024);
}
