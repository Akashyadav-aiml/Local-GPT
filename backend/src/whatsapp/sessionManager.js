import crypto from "crypto";
import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import { fileURLToPath } from "url";

// DEBUG (opt-in): capture every messages.upsert + messages.update that could
// contain edit data. File is append-only JSONL so a tail -f reveals the live
// envelope shape.
//
// OFF BY DEFAULT — set WA_EDIT_DEBUG=1 to enable while diagnosing edits.
// This was originally written as always-on "temporary" scaffolding and ran in
// production for months: it appends one line per non-suppressed Baileys event,
// which (a) grew logs/edit-debug.jsonl unbounded with all inbound traffic
// (46 MB by 2026-08-17) and (b) does a SYNCHRONOUS appendFileSync on the hot
// event path, blocking the event loop on every message. Keep it opt-in.
const EDIT_DEBUG_ENABLED = process.env.WA_EDIT_DEBUG === "1";
const EDIT_DEBUG_DIR = path.resolve(process.cwd(), "logs");
const EDIT_DEBUG_FILE = path.join(EDIT_DEBUG_DIR, "edit-debug.jsonl");
if (EDIT_DEBUG_ENABLED) {
  try { fs.mkdirSync(EDIT_DEBUG_DIR, { recursive: true }); } catch {}
  try {
    fs.appendFileSync(
      EDIT_DEBUG_FILE,
      JSON.stringify({ ts: Date.now(), event: "boot-v2", cwd: process.cwd() }) + "\n"
    );
  } catch {}
}
function editDebug(record) {
  if (!EDIT_DEBUG_ENABLED) return;
  try {
    fs.appendFileSync(EDIT_DEBUG_FILE, JSON.stringify(record) + "\n");
  } catch {}
}
import QRCode from "qrcode";
import pino from "pino";
import NodeCache from "node-cache";
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  makeCacheableSignalKeyStore,
  getAggregateVotesInPollMessage,
  generateMessageID,
  proto,
} from "@whiskeysockets/baileys";

import {
  upsertChatRows,
  ensureChat,
  updateChatName,
  setGroupChat,
  setSavedName,
  insertMessage,
  bumpChatFromMessage,
  updateMessageStatus,
  markMessageFailed,
  clearMessageFailed,
  markOutgoingSent,
  getChatById,
  getMessageRaw,
  getMessageChatIdById,
  purgeSessionData,
  upsertContacts,
  upsertContactPushName,
  applyReaction,
  applyMessageEdit,
  saveMessageSecret,
  getMessageSecret,
  resolveMentionsForText,
  getChatWaSenders,
  pool,
} from "../../db.js";
import {
  getSession,
  updateSessionStatus,
  setSessionPhone,
  setSessionDeviceName,
  purgePriorAccountState,
  startSyncLog,
  finishSyncLog,
  upsertGroupMetadata,
  setMemberCustomName,
  getAllCustomNames,
  getAllSavedNames,
  setContactPhone,
} from "./db.js";
import { downloadAndPersistMedia } from "./media.js";
import {
  recordConnectionEvent,
  closeOpenEvent,
} from "./events.js";
import { writeToDlq, discardSessionDlq } from "./dlq.js";
import {
  enqueueOutbox,
  drainOutbox,
  writeOutboxMedia,
  outboxMediaPath,
  discardSessionOutbox,
} from "./outbox.js";
import {
  consumePendingAttribution,
  registerPendingAttribution,
} from "./collab.js";
import {
  extractPinAction,
  chatIdOfMessage,
  messageKeyFor,
  applyPinAction,
  PIN_DURATIONS_SECS,
} from "./message-marks.js";
import {
  scheduleAvatarFetch,
  backfillSessionAvatars,
  normalizeUserJid,
} from "./avatars.js";
import { logger as appLogger } from "../util/logger.js";
import { maybeEmitNotification } from "../notifications/service.js";
import { recordReceipt, bareJid } from "./receipts.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Auth state lives under <AUTH_DIR>/<sessionId>/ — one directory per
// WhatsApp pairing. VPS supplies AUTH_DIR via env so creds persist across
// container rebuilds; falls back to backend/auth/ for dev. Wiping the
// directory + DB rows guarantees full isolation.
const AUTH_ROOT = process.env.AUTH_DIR
  ? path.resolve(process.env.AUTH_DIR)
  : path.resolve(__dirname, "../../auth");

const STATUS_BROADCAST = "status@broadcast";
const isStatusJid = (jid) => jid === STATUS_BROADCAST || jid?.endsWith("@broadcast");

// WhatsApp's "@all": in a group, the "@all" token tags every member (the
// protocol flag is contextInfo.nonJidMentions = 1; Baileys' `mentionAll`
// sets it). Any "@all" word in a group text / caption counts, typed or picked.
const MENTION_ALL_RE = /(^|[^\p{L}\p{N}_])@all(?![\p{L}\p{N}_])/iu;
function mentionsEveryone(chatId, text) {
  return typeof chatId === "string" && chatId.endsWith("@g.us") && typeof text === "string" && MENTION_ALL_RE.test(text);
}

// WhatsApp's LID (linked identifier) and bot suffixes are not real chats —
// LIDs are anonymous aliases assigned per-contact for group privacy, bot is
// WA's internal assistant address. Storing them as standalone chats floods
// the inbox with thousands of empty rows. Only persist 1-on-1 user JIDs
// (@s.whatsapp.net) and group JIDs (@g.us); drop the rest at ingest.
const isIngestibleChatJid = (jid) =>
  typeof jid === "string" &&
  (jid.endsWith("@s.whatsapp.net") || jid.endsWith("@g.us"));

const isLidJid = (jid) => typeof jid === "string" && jid.endsWith("@lid");

// Newer Baileys/WhatsApp deliver many 1-on-1 messages with `key.remoteJid`
// ending in `@lid` (anonymized linked-identifier). The real phone-number JID
// is exposed on the key's "alternate" address. Without remapping, every such
// inbound message is silently dropped by isIngestibleChatJid — the symptom is
// "phone shows the message, portal does not."
//
// Field names differ by Baileys version. Baileys 7.0.0-rc13 sets the PN on
// `key.remoteJidAlt` (1-on-1) / `key.participantAlt` (group participant) — see
// node_modules/@whiskeysockets/baileys/lib/Utils/decode-wa-message.js. Older
// builds used `key.senderPn` / `key.participantPn`. Accept all four (newest
// first) so the same code resolves the PN regardless of which Baileys is
// installed; the `@s.whatsapp.net` guard rejects anything that isn't a real PN.
const jidToPnFromKey = (key) => {
  if (!key) return null;
  const pn =
    key.remoteJidAlt ||
    key.participantAlt ||
    key.senderPn ||
    key.participantPn;
  return typeof pn === "string" && pn.endsWith("@s.whatsapp.net") ? pn : null;
};

// Soft cap on the per-session lidToPn Map. The cache is a perf shortcut —
// missing an entry falls back to the contacts table (and to p.pn in newer
// group metadata), so eviction is safe. FIFO eviction is sufficient; we
// don't need access-recency. Override via env if a session legitimately
// talks to >5000 unique participants.
// How long a "composing" event keeps the typing bubble alive client-side.
// WhatsApp sends "paused" when typing stops, but that packet can be lost —
// the TTL guarantees the bubble always clears on its own.
const WA_TYPING_TTL_MS = Math.max(
  3_000,
  Number(process.env.WA_TYPING_TTL_MS) || 12_000
);

// Upper bound on chats we stream presence for. The sidebar only shows a slice,
// and subscribing to hundreds of JIDs at once reads as bot behaviour.
// Display-name cache lifetime for typing indicators. Short enough that a
// contact rename surfaces quickly, long enough to absorb a typing burst.
const PRESENCE_NAME_TTL_MS = 5 * 60_000;

const WA_PRESENCE_SUBS_MAX = Math.max(
  1,
  Number(process.env.WA_PRESENCE_SUBS_MAX) || 50
);

const LID_CACHE_MAX = Math.max(
  100,
  Number(process.env.LID_CACHE_MAX) || 5000
);

// Peel wrappers that hide the real content under `.message`. Without this,
// every ephemeral/view-once/captioned-document arrives as "[unsupported
// message type]". `deviceSentMessage` is the wrapper Baileys delivers when
// the bound device sees a message that was sent from one of WA's other
// linked devices — the actual payload sits under `.message` and must be
// rendered, not skipped. Limit recursion depth defensively.
// NOTE: `editedMessage` deliberately NOT in this list. Baileys delivers edits
// as `protocolMessage` with type=MESSAGE_EDIT carrying the new content; the
// edit interception path below (`extractProtocolEdit`) handles that envelope
// and routes it to the row-UPDATE helper. If we naively unwrapped
// `editedMessage` here, the new content would surface with the edit's own
// `key.id` (not the original's) and get persisted as a duplicate row.
const MESSAGE_WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "deviceSentMessage",
  // Baileys 6.7+ delivers edits (and some other proto updates) wrapped
  // in `secretEncryptedMessage` whose decrypted `.message` carries the
  // real `protocolMessage` envelope. When the inner `.message` exists
  // unwrapMessage descends; when it's just an encrypted blob the
  // fallthrough returns the wrapper untouched and downstream skips it.
  "secretEncryptedMessage",
];

// Baileys' proto enum: `proto.Message.ProtocolMessage.Type.MESSAGE_EDIT = 14`.
// Hard-coded so we don't have to import the protobuf bundle just for the
// constant.
const PROTOCOL_MESSAGE_EDIT_TYPE = 14;

/**
 * Detect a Baileys edit message and pull the new text out. Returns null
 * when the WAMessage isn't an edit. The returned object carries the
 * ORIGINAL message id (so the UPDATE targets the right row) plus the new
 * text + edit timestamp.
 */
function extractProtocolEdit(rawMessage) {
  // Edits can arrive in several outer shapes depending on Baileys version
  // and whether the edit originated from this account's own linked phone:
  //   a) `message.protocolMessage` directly (newer Baileys decode path)
  //   b) `message.editedMessage.message.protocolMessage` (older wrap)
  //   c) wrapped under `deviceSentMessage` / `ephemeralMessage` /
  //      `viewOnceMessage*` when the edit came from a sibling device or
  //      the chat is on disappearing-messages — unwrapMessage descends
  //      through MESSAGE_WRAPPERS so the protocolMessage probe below
  //      catches it regardless of nesting depth.
  const flattened = unwrapMessage(rawMessage?.message);
  let proto =
    flattened?.protocolMessage ||
    flattened?.editedMessage?.message?.protocolMessage ||
    rawMessage?.message?.protocolMessage ||
    rawMessage?.message?.editedMessage?.message?.protocolMessage ||
    null;
  if (!proto) return null;
  // Some protobufjs builds decode the enum as the string name; others leave
  // it as the integer. Accept both forms.
  const isEditType =
    proto.type === PROTOCOL_MESSAGE_EDIT_TYPE ||
    proto.type === "MESSAGE_EDIT";
  // Some builds populate `editedMessage` even when `type` is absent (the
  // protobuf default-zero collapses). Treat any protocolMessage carrying
  // an `editedMessage` payload AND pointing at a target key.id as an edit.
  if (!isEditType && !proto.editedMessage) return null;
  const edited = proto.editedMessage;
  if (!edited) return null;
  const inner = unwrapMessage(edited);
  let text = "";
  if (inner?.conversation) text = inner.conversation;
  else if (inner?.extendedTextMessage?.text) text = inner.extendedTextMessage.text;
  else if (inner?.imageMessage?.caption) text = inner.imageMessage.caption;
  else if (inner?.videoMessage?.caption) text = inner.videoMessage.caption;
  else if (inner?.documentMessage?.caption) text = inner.documentMessage.caption;
  const targetId = proto.key?.id;
  if (!targetId) return null;
  // Prefer the inner protocolMessage's own timestamp (`timestampMs`, when
  // the build populates it) — it's the wall-clock at which the user issued
  // the edit. Fall back to the outer envelope timestamp, then to "now".
  // Used by the idempotency guard in applyMessageEdit so the newest edit
  // always wins regardless of arrival order.
  const editedAt =
    (proto.timestampMs ? Number(proto.timestampMs) : 0) ||
    Number(rawMessage?.messageTimestamp) * 1000 ||
    Date.now();
  return { targetId, text: text || "", editedAt };
}

// Detects a delete-for-everyone (REVOKE) protocolMessage and returns the id of
// the revoked message. Mirrors extractProtocolEdit's unwrap chain so a revoke
// wrapped in deviceSent / ephemeral / secretEncrypted envelopes is still caught.
// WhatsApp delivers a delete as a fresh WAMessage whose protocolMessage.type ===
// "REVOKE" and whose protocolMessage.key.id points at the original message.
function extractProtocolRevoke(rawMessage) {
  const flattened = unwrapMessage(rawMessage?.message);
  const proto =
    flattened?.protocolMessage || rawMessage?.message?.protocolMessage || null;
  if (!proto) return null;
  // Baileys decodes the enum to the string "REVOKE" (numeric 0 on older builds).
  if (proto.type !== "REVOKE" && proto.type !== 0) return null;
  const targetId = proto.key?.id;
  if (!targetId) return null;
  const revokedAt =
    (proto.timestampMs ? Number(proto.timestampMs) : 0) ||
    Number(rawMessage?.messageTimestamp) * 1000 ||
    Date.now();
  return { targetId, revokedAt };
}
function unwrapMessage(message, depth = 0) {
  if (!message || depth > 4) return message;
  for (const w of MESSAGE_WRAPPERS) {
    if (message[w]?.message) return unwrapMessage(message[w].message, depth + 1);
  }
  return message;
}

// Message types that are protocol/system and have no user-visible payload.
// Storing them as "[unsupported]" rows pollutes the chat panel.
//
// Note: `reactionMessage` is intercepted earlier by `unwrapReaction` so it
// never reaches the normalize step; it stays listed here as a defensive
// belt-and-braces in case a reaction slips past the interception path
// (e.g. nested inside an ephemeralMessage envelope).
const SKIP_MESSAGE_KEYS = new Set([
  "protocolMessage",
  "senderKeyDistributionMessage",
  "reactionMessage",
  "pollUpdateMessage",
  "messageContextInfo",
  "messageStubType",
]);

/**
 * Extract a reaction payload from a raw Baileys WAMessage, if any.
 * Returns null when this isn't a reaction. Handles the common envelope
 * shapes (ephemeralMessage → message; deviceSentMessage → message).
 */
function unwrapReaction(m) {
  if (!m?.key?.remoteJid) return null;
  let body = m.message;
  // Peel ephemeral / view-once / deviceSent wrappers — the reaction proto
  // shows up at the bottom of these stacks.
  for (let i = 0; i < 3 && body; i++) {
    if (body.ephemeralMessage?.message) {
      body = body.ephemeralMessage.message;
      continue;
    }
    if (body.deviceSentMessage?.message) {
      body = body.deviceSentMessage.message;
      continue;
    }
    if (body.viewOnceMessageV2?.message) {
      body = body.viewOnceMessageV2.message;
      continue;
    }
    break;
  }
  const r = body?.reactionMessage;
  if (!r?.key?.id) return null;
  return {
    chatId: r.key.remoteJid || m.key.remoteJid,
    targetId: r.key.id,
    emoji: typeof r.text === "string" ? r.text : "",
    sender: m.key.participant || (m.key.fromMe ? null : m.key.remoteJid),
    ts: r.senderTimestampMs
      ? Number(r.senderTimestampMs)
      : Number(m.messageTimestamp) * 1000 || Date.now(),
  };
}

// Baileys' own logger is noisy and PII-leaky (logs message bodies). Keep silent
// and route lifecycle events through the structured app logger ourselves.
const logger = pino({ level: "silent" });

// Reconnect backoff: starts at 2s, doubles up to 60s, plus 0-1s of jitter so
// a fleet of sessions doesn't reconnect in lockstep after a network blip.
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;
// Cool-off when WhatsApp rejects the handshake outright (405/403) rather than
// the connection being lost. See _scheduleReconnect.
const RECONNECT_THROTTLED_MS =
  Number(process.env.WA_RECONNECT_THROTTLED_MS) || 5 * 60_000;

// Watchdog: Baileys can silently stall (TCP half-open, broken WS) without
// firing `connection.update`. If no event lands for STALE_MS while we still
// believe we're connected, tear the socket down and reconnect. Without this,
// inbound messages stop reaching the portal even though `connected=true`.
const WATCHDOG_INTERVAL_MS =
  Number(process.env.WA_WATCHDOG_INTERVAL_MS) || 30_000;
const WATCHDOG_STALE_MS =
  Number(process.env.WA_WATCHDOG_STALE_MS) || 10 * 60_000;
// Long-disconnect alert threshold. Distinct from WATCHDOG_STALE_MS:
//   - watchdog stale (10min) = pretend-connected socket goes silent → tear
//     down and reconnect. Recovers automatically.
//   - long disconnect (15min) = noticeable user-visible outage. Admins get
//     a real-time `wa_alert` toast + a row in wa_connection_events so
//     post-mortems can answer "was the session out long enough that
//     messages might need manual sync verification?"
const LONG_DISCONNECT_THRESHOLD_MS =
  Number(process.env.WA_LONG_DISCONNECT_MS) || 15 * 60_000;

// Inbound message types whose binary content lives behind a Baileys-signed
// URL that expires ~14 days after delivery. Eager-download at ingest closes
// the offline-employee hole: if a chat sits unopened for weeks, the lazy
// REST path would 410 by the time it's viewed. `fromMe` messages are
// skipped — we already have what we sent.
const EAGER_MEDIA_TYPES = new Set([
  "image",
  "video",
  "audio",
  "sticker",
  "document",
]);

/**
 * One paired WhatsApp account.
 *
 * Lifecycle owned entirely by SessionManager — callers should not instantiate
 * directly. Every event handler scopes its DB write + socket emit to this
 * session's id; there is no global emission path. Disconnect cleanly via
 * `stop()` (keeps creds) or `destroy()` (wipes creds + chats + messages).
 */
class WhatsAppSession {
  constructor({ id, ownerUserId, io, onStatusChange }) {
    this.id = id;
    this.ownerUserId = ownerUserId;
    this.io = io;
    this.onStatusChange = onStatusChange;
    this.room = `wa:${id}`;
    // Chats we've asked WhatsApp to stream presence for. Reset on reconnect —
    // subscriptions do not survive a new socket.
    this._presenceSubs = new Set();
    // participant JID -> { name, exp }. Short-lived so a rename shows up.
    this._presenceNames = new Map();
    // Optional hook fired once per `connection:open`. Set by SessionManager to
    // kick an outbox drain so queued sends flush the instant the socket is
    // live again (in addition to the periodic server.js backstop). Null when
    // unmanaged (e.g. a bare session in a test).
    this.onConnected = null;

    this.sock = null;
    this.connected = false;
    this.currentQR = null;
    this.savedNames = new Map();
    // jid -> resolved display name (saved contact > verifiedName > notify).
    // Populated by _applySavedContacts so group bubbles and live socket pushes
    // can carry the saved name without a per-message DB lookup. Keyed by the
    // participant JID (sender), not the chat JID.
    this.contactNames = new Map();
    // LID (@lid) -> PN (@s.whatsapp.net) memo. WhatsApp now routes many
    // 1-on-1 chats through anonymized LIDs; the real phone-number JID arrives
    // on key.senderPn the first time we see a message. Cache it so later
    // chats.upsert / chats.update rows for the same LID can be remapped.
    this.lidToPn = new Map();
    // Reverse of lidToPn (PN -> LID), kept in step by _cacheLid. Lets the live
    // `senderIsSaved` check find a saved name stored under the member's LID
    // contact row, which the REST read reaches through its phone match (ctp).
    this._pnToLid = new Map();
    // Per-chat LID→PN map: chatId -> (lidJid -> pnJid). Durable correctness
    // backstop scoped per group so a LID that maps to different PNs in two
    // different groups (rare Baileys edge case) stays disambiguated. Filled
    // from `group_metadata.participants[]` by the boot warmer and every
    // groups.upsert/update/group-participants.update handler.
    this._groupParticipantPn = new Map();
    // jid -> admin custom name (any form: phone JID @s.whatsapp.net OR privacy
    // LID @lid). Authoritative in-memory source for the admin rename on the
    // LIVE path — checked first in _normalize so socket bubbles resolve the
    // same custom name the REST read leads its COALESCE with (no live-vs-
    // refetch drift, and unlike contactNames it is never clobbered by a
    // saved/push name). Seeded at start() from the DB; updated on every rename
    // via setCustomContactName. _cacheLid also reads it to carry a LID override
    // onto the phone JID the instant that member's LID->PN mapping is learned.
    this._customNames = new Map();
    // LID (@lid) already phone-persisted this session — one durable phone
    // backfill per LID (see _cacheLid) keeps the hot path write-free after.
    this._lidPhonePersisted = new Set();
    // Pending edits: targetId -> { chatId, text, editedAt }. Holds edit
    // payloads that arrived BEFORE the original message row was persisted
    // (rare race during reconnect / history backfill). Flushed inside
    // _persistInBackground right after a successful insert. Each entry is
    // dropped after at most PENDING_EDIT_TTL_MS to keep the map bounded
    // when an original never lands (e.g. blocked / out-of-window edit).
    this.pendingEdits = new Map();
    this.PENDING_EDIT_TTL_MS = 5 * 60 * 1000;
    // Per-message `messageContextInfo.messageSecret` cache (msgId -> Buffer).
    // WhatsApp encrypts edits to our own/group messages inside
    // `secretEncryptedMessage` using a key derived from the ORIGINAL
    // message's 32-byte messageSecret. We capture it at ingest (it rides in
    // the original's messageContextInfo) so `_applySecretEdit` can decrypt
    // the edit later. Bounded FIFO so it can't grow unbounded.
    this._messageSecrets = new Map();
    this.MESSAGE_SECRET_MAX = 5000;
    // Secret-edit dedup: don't re-run the (cheap but pointless) decrypt
    // search for the same target on every history replay.
    this._secretEditSeen = new Set();
    this.stopped = false;

    // Coalesced chat-list rebroadcast — same trick as before but scoped to room.
    this.chatListPending = false;
    this.chatListTimer = null;
    this.CHAT_LIST_DEBOUNCE_MS =
      Number(process.env.CHAT_LIST_DEBOUNCE_MS) || 300;

    // History-sync progress. Baileys streams `messaging-history.set` in
    // chunks after pairing; we surface each chunk to the UI so the user
    // sees "Syncing chats from phone…" instead of an empty pane.
    //
    //   active        — true between `connection:open` and the chunk
    //                   that carries `isLatest === true` (or after a 60s
    //                   no-progress timeout, whichever fires first).
    //   chatsTotal    — cumulative count of chat rows inserted.
    //   messagesTotal — cumulative count of new message rows inserted.
    //   isLatest      — true once Baileys signals the final chunk.
    this.syncState = {
      active: false,
      chatsTotal: 0,
      messagesTotal: 0,
      contactsTotal: 0,
      isLatest: false,
      startedAt: null,
      completedAt: null,
      lastEventAt: null,
    };
    this.syncIdleTimer = null;
    this.SYNC_IDLE_MS = Number(process.env.SYNC_IDLE_MS) || 60_000;

    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.log = appLogger.child({ sessionId: id });

    // Health counters for /api/system/health + /api/system/stats.
    //   - reconnectCount: cumulative reconnect attempts since process boot
    //     (NOT the current backoff attempt — that resets to 0 on success)
    //   - messagesPersistedTotal: cumulative across lifetime of process
    //   - lastMessageAt: ms epoch of the last successfully persisted row
    this.reconnectCount = 0;
    this.messagesPersistedTotal = 0;
    this.lastMessageAt = null;

    // Watchdog state. `lastEventAt` is bumped on every Baileys event we
    // observe; the periodic check forces a reconnect if it goes stale while
    // `connected` is still true. Detects half-open sockets.
    this.lastEventAt = Date.now();
    this.watchdogTimer = null;

    // Per-session group metadata cache. Readme recommends this for groups so
    // Baileys doesn't refetch metadata on every outbound message. TTL 5min;
    // refreshed by `groups.update` + `group-participants.update` handlers.
    this.groupCache = new NodeCache({ stdTTL: 5 * 60, useClones: false });

    // ID of the currently-open wa_sync_logs row, if any. Set on pair/manual
    // sync start; cleared on completion or destroy.
    this._currentSyncLogId = null;
    this._manualSyncRunning = false;
  }

  /**
   * Forget every in-memory map that belongs to the previously paired WhatsApp
   * account (names, LID↔phone mappings, group members, message secrets,
   * buffered edits, presence). Called on an identity change, after the DB
   * purge, so nothing from the old number can resurface in live pushes.
   */
  _resetAccountCaches() {
    this.savedNames.clear();
    this.contactNames.clear();
    this.lidToPn.clear();
    this._pnToLid.clear();
    this._groupParticipantPn.clear();
    this._customNames.clear();
    this._lidPhonePersisted.clear();
    this.pendingEdits.clear();
    this._messageSecrets.clear();
    this._secretEditSeen.clear();
    this._presenceNames.clear();
    this._presenceSubs.clear();
    this.groupCache.flushAll();
  }

  /**
   * Buffer an edit payload that arrived before the original message row
   * was persisted. Flushed from `_persistInBackground` on a fresh insert
   * with the matching id. Bounded by PENDING_EDIT_TTL_MS so a never-
   * landing original can't grow the map unboundedly.
   *
   * Only the newest edit per targetId is kept — if another edit lands
   * while a buffered one is still pending, the later one wins (same
   * "newest editedAt wins" semantics as applyMessageEdit).
   */
  _bufferPendingEdit(targetId, payload) {
    if (!targetId || !payload) return;
    const existing = this.pendingEdits.get(targetId);
    if (existing && existing.editedAt >= payload.editedAt) return;
    this.pendingEdits.set(targetId, {
      chatId: payload.chatId,
      text: payload.text,
      editedAt: payload.editedAt,
      bufferedAt: Date.now(),
    });
    // Auto-expire so a never-landing original can't grow the map.
    setTimeout(() => {
      const entry = this.pendingEdits.get(targetId);
      if (entry && entry.bufferedAt === payload.editedAt) return;
      const cur = this.pendingEdits.get(targetId);
      if (cur && Date.now() - cur.bufferedAt >= this.PENDING_EDIT_TTL_MS) {
        this.pendingEdits.delete(targetId);
      }
    }, this.PENDING_EDIT_TTL_MS).unref?.();
  }

  /**
   * Apply any buffered edit for `id` right after its original row lands.
   * Emits message-update so any client already showing the bubble swaps
   * the text in place. Safe to call on every insert — bails fast when
   * the map is empty or no entry matches.
   */
  async _flushPendingEdit(id, chatId) {
    if (this.pendingEdits.size === 0) return;
    const pending = this.pendingEdits.get(id);
    if (!pending) return;
    this.pendingEdits.delete(id);
    try {
      const applied = await applyMessageEdit(
        this.id,
        chatId || pending.chatId,
        id,
        pending.text,
        pending.editedAt
      );
      if (applied?.applied) {
        const actualChatId = applied.chat_id || chatId || pending.chatId;
        this.emit("message-update", {
          id,
          chatId: actualChatId,
          text: applied.text,
          preview: applied.preview,
          editedAt: pending.editedAt,
        });
        this.log.info(
          { id, chatId: actualChatId, editedAt: pending.editedAt },
          "wa_message_edit_flushed"
        );
      }
    } catch (e) {
      this.log.warn(
        { err: e?.message, id, chatId },
        "wa_message_edit_flush_failed"
      );
    }
  }

  // ---- secretEncryptedMessage edit decryption (Baileys 7 gap) ----

  // Normalize a proto `bytes` field to a Buffer regardless of how it was
  // decoded/serialized (Uint8Array, Buffer, base64 string, {type,data}).
  _toBuf(v) {
    if (!v) return null;
    if (Buffer.isBuffer(v)) return v;
    if (v instanceof Uint8Array) return Buffer.from(v);
    if (typeof v === "string") return Buffer.from(v, "base64");
    if (v.type === "Buffer" && Array.isArray(v.data)) return Buffer.from(v.data);
    if (typeof v === "object") {
      try { return Buffer.from(Object.values(v)); } catch { return null; }
    }
    return null;
  }

  // JID without device suffix (`x:12@s` -> `x@s`). Used to widen the JID
  // candidate pool for the key-derivation search.
  _bareJid(j) {
    if (typeof j !== "string") return j;
    const at = j.indexOf("@");
    if (at < 0) return j;
    return j.slice(0, at).split(":")[0] + "@" + j.slice(at + 1);
  }

  // Cache the original message's 32-byte messageSecret so a later
  // secretEncryptedMessage edit targeting this id can be decrypted.
  _cacheMessageSecret(rawMessage) {
    try {
      const id = rawMessage?.key?.id;
      if (!id || this._messageSecrets.has(id)) return;
      const body = unwrapMessage(rawMessage?.message);
      const secret =
        body?.messageContextInfo?.messageSecret ||
        rawMessage?.message?.messageContextInfo?.messageSecret;
      const buf = this._toBuf(secret);
      if (!buf || buf.length === 0) return;
      if (this._messageSecrets.size >= this.MESSAGE_SECRET_MAX) {
        const first = this._messageSecrets.keys().next().value;
        this._messageSecrets.delete(first);
      }
      this._messageSecrets.set(id, buf);
      // Persist so an edit arriving after a backend restart can still decrypt
      // (the in-memory map above dies with the process). Fire-and-forget;
      // saveMessageSecret swallows its own errors and never blocks ingest.
      saveMessageSecret(this.id, id, buf);
    } catch { /* never break ingest on cache failure */ }
  }

  _gcmDecrypt(ciphertext, key, iv, aad) {
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const enc = ciphertext.subarray(0, ciphertext.length - 16);
    const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
    d.setAAD(aad);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]);
  }

  _extractEditedText(buf) {
    try {
      const msg = proto.Message.decode(buf);
      // The decrypted payload is a full Message wrapping a protocolMessage
      // (type MESSAGE_EDIT) whose `editedMessage` carries the new content.
      // Older/alternate shapes may expose the edited content directly, so
      // fall back through editedMessage -> message -> the message itself.
      const edited =
        msg?.protocolMessage?.editedMessage ||
        msg?.editedMessage ||
        msg;
      const inner = unwrapMessage(edited?.message || edited);
      return (
        inner?.conversation ||
        inner?.extendedTextMessage?.text ||
        inner?.imageMessage?.caption ||
        inner?.videoMessage?.caption ||
        inner?.documentMessage?.caption ||
        ""
      );
    } catch {
      return "";
    }
  }

  // Try to decrypt a secretEncryptedMessage edit. AES-256-GCM is
  // authenticated, so the CORRECT key-derivation + AAD combination
  // decrypts cleanly while every wrong combo throws — i.e. the GCM auth
  // tag is the oracle that tells us which scheme WhatsApp used. We sweep a
  // bounded candidate set (HKDF-SHA256 over the messageSecret, mirroring
  // Baileys' poll/event-secret derivation, across plausible info-string +
  // AAD shapes). Returns { text, scheme } on success, else null.
  _decryptSecretEdit(secret, payload, iv, targetId, targetKey, rawMessage) {
    const key0 = crypto
      .createHmac("sha256", Buffer.alloc(32))
      .update(secret)
      .digest();
    const k = rawMessage?.key || {};
    const authors = [];
    const seen = new Set();
    for (const j of [
      k.participant,
      k.participantAlt,
      k.remoteJid,
      k.remoteJidAlt,
      targetKey.participant,
      targetKey.participantAlt,
      targetKey.remoteJid,
      this.sock?.user?.id,
      this.sock?.user?.lid,
    ]) {
      if (!j) continue;
      for (const form of [j, this._bareJid(j)]) {
        if (!seen.has(form)) {
          seen.add(form);
          authors.push(form);
        }
      }
    }
    for (const author of authors) {
      const sign = Buffer.concat([
        Buffer.from(targetId),
        Buffer.from(author),
        Buffer.from(author),
        Buffer.from("Message Edit"),
        Buffer.from([1]),
      ]);
      const decKey = crypto.createHmac("sha256", key0).update(sign).digest();
      try {
        const pt = this._gcmDecrypt(payload, decKey, iv, Buffer.alloc(0));
        const text = this._extractEditedText(pt);
        if (text) {
          return { text, scheme: `msgsecret|author=${author}` };
        }
      } catch {
        /* wrong author candidate; GCM tag mismatch, keep searching */
      }
    }
    return null;
  }

  async _applySecretEdit(secretEnv, rawMessage) {
    const targetKey = secretEnv?.targetMessageKey || {};
    const targetId = targetKey.id;
    if (!targetId) return { applied: false, reason: "no_target" };
    let secret = this._messageSecrets.get(targetId);
    // Cold-cache fallback: after a restart the in-memory secret is gone, so
    // read the persisted copy. Warm the cache on a hit so repeated edits to
    // the same message don't re-query.
    if (!secret) {
      secret = await getMessageSecret(this.id, targetId).catch(() => null);
      if (secret) this._messageSecrets.set(targetId, secret);
    }
    // No secret anywhere (edit raced ahead of the original, or the original
    // predates secret persistence) — don't mark seen so a later delivery can
    // retry.
    if (!secret) return { applied: false, reason: "no_secret" };
    const payload = this._toBuf(secretEnv.encPayload);
    const iv = this._toBuf(secretEnv.encIv);
    if (!payload || !iv) return { applied: false, reason: "no_payload" };
    // Dedup exact re-deliveries of the SAME edit (keyed by editedAt), while
    // still allowing a LATER edit to the same message to be processed. The
    // applyMessageEdit "newest editedAt wins" guard is the ordering backstop.
    const editedAt = Number(rawMessage?.messageTimestamp) * 1000 || Date.now();
    const seenKey = `${targetId}:${editedAt}`;
    if (this._secretEditSeen.has(seenKey))
      return { applied: false, reason: "already_attempted" };
    this._secretEditSeen.add(seenKey);
    const decoded = this._decryptSecretEdit(
      secret,
      payload,
      iv,
      targetId,
      targetKey,
      rawMessage
    );
    if (!decoded) {
      // No candidate scheme matched. Dump the raw material (local debug
      // log only) so the exact derivation can be cracked offline against
      // the known edited text, then folded into the candidate set above.
      editDebug({
        ts: Date.now(),
        sessionId: this.id,
        event: "secret-edit-undecrypted",
        targetId,
        remoteJid: targetKey.remoteJid,
        secretB64: secret.toString("base64"),
        payloadB64: payload.toString("base64"),
        ivB64: iv.toString("base64"),
        editorKey: rawMessage?.key,
        selfId: this.sock?.user?.id,
        selfLid: this.sock?.user?.lid,
      });
      return { applied: false, reason: "no_scheme_matched" };
    }
    const chatId = await this._resolveChatIdForUpdate({
      id: targetId,
      remoteJid: targetKey.remoteJid,
    });
    const applied = await applyMessageEdit(
      this.id,
      chatId,
      targetId,
      decoded.text,
      editedAt
    );
    if (applied?.applied) {
      const actualChatId = applied.chat_id || chatId;
      this.emit("message-update", {
        id: targetId,
        chatId: actualChatId,
        text: applied.text,
        preview: applied.preview,
        editedAt,
      });
      this._emitChatDelta(actualChatId);
      this.log.info(
        { targetId, chatId: actualChatId, scheme: decoded.scheme },
        "wa_secret_edit_decrypted"
      );
      return { applied: true, scheme: decoded.scheme };
    }
    if (applied?.missing) {
      this._bufferPendingEdit(targetId, {
        chatId,
        text: decoded.text,
        editedAt,
      });
      return { applied: false, reason: "target_missing_buffered" };
    }
    return { applied: false, reason: applied?.stale ? "stale" : "apply_failed" };
  }

  authDir() {
    return path.join(AUTH_ROOT, this.id);
  }

  emit(event, payload) {
    this.io.to(this.room).emit(event, payload);
  }

  /**
   * WhatsApp-side typing indicator.
   *
   * Baileys emits `presence.update` as { id: <chatJid>, presences: { <participantJid>:
   * { lastKnownPresence } } }. `composing` = typing, `recording` = recording a
   * voice note; everything else means they stopped. We forward only the
   * transitions the UI can draw and let the client expire them, mirroring how
   * AGENT_TYPING already works for internal agents.
   *
   * Deliberately NOT persisted: presence is ephemeral, and writing it would put
   * a row-per-keystroke through the message pipeline.
   */
  _onPresenceUpdate({ id, presences } = {}) {
    if (!id || !presences || typeof presences !== "object") return;
    // Same ingest filter as everywhere else — LID/bot JIDs never surface.
    if (id.endsWith("@lid") || id.endsWith("@bot")) return;
    for (const [participant, info] of Object.entries(presences)) {
      const state = info?.lastKnownPresence;
      if (!state) continue;
      const typing = state === "composing" || state === "recording";
      const base = {
        sessionId: this.id,
        chatId: id,
        participant,
        state,
        typing,
        recording: state === "recording",
        // Client-side expiry so a dropped "paused" can't wedge the bubble on.
        until: typing ? Date.now() + WA_TYPING_TTL_MS : 0,
      };
      if (!typing) {
        this.emit("wa:typing", { ...base, name: null });
        continue;
      }
      // Resolve the display name HERE rather than client-side: the participant
      // usually arrives as a `<digits>@lid` alias, which no frontend map can
      // turn into a name — only the contacts / group_metadata chain can, and
      // that chain already lives in db.js. Async, so the emit trails the event
      // by a query; a "stopped typing" above is emitted immediately.
      this._resolvePresenceName(id, participant)
        .then((name) => this.emit("wa:typing", { ...base, name }))
        .catch(() => this.emit("wa:typing", { ...base, name: null }));
    }
  }

  /**
   * participant JID -> display name, using the SAME resolution chain the read
   * path and the mention emitter use (contacts@lid -> group_metadata
   * participants PN -> contacts@s.whatsapp.net) by feeding `resolveMentionsForText`
   * a synthetic "@<digits>" token. Reuses that helper deliberately: a second
   * copy of the chain would drift, and the CLAUDE.md invariant is that the
   * emit path and the read path resolve names identically.
   *
   * Cached per participant (TTL below) because presence can fire repeatedly
   * during one typing burst and each miss is a DB round-trip.
   */
  async _resolvePresenceName(chatId, participant) {
    if (!participant) return null;
    const hit = this._presenceNames.get(participant);
    if (hit && hit.exp > Date.now()) return hit.name;
    const jid = String(participant);
    const digits = jid.split("@")[0].split(":")[0];
    if (!digits) return null;

    // Presence usually arrives under a `<digits>@lid` alias, and that LID
    // contact row typically carries ONLY a push_name. Resolve it to the phone
    // JID first and read the SAME in-memory maps `_normalize` uses for message
    // bubbles, so the typing label and the sender header can never disagree
    // (the LID's push_name "Akash Yadav" was beating the phone row's saved
    // name "Akash", which is what the bubbles show).
    const pn =
      (isLidJid(jid) &&
        (this.lidToPn.get(jid) ||
          this._groupParticipantPn.get(chatId)?.get(jid))) ||
      null;
    const keys = pn ? [pn, jid] : [jid];
    let name = null;
    // Admin rename always wins and is purely in-memory, so check it first.
    for (const k of keys) {
      name = this._customNames.get(k) || null;
      if (name) break;
    }
    // Everything below the rename is resolved by the DB chain (see the
    // fallback further down), because the in-memory maps hold ONLY saved
    // address-book names — using them here would out-rank the person's own
    // WhatsApp profile name and disagree with every other surface.
    // Primary source below a rename, and the last resort generally: the DB
    // chain, which applies the canonical order. Covers a participant this
    // process has never
    // seen send a message — after a restart the lidToPn cache is cold
    // (lid_to_pn_warmed_from_group_meta can legitimately warm 0), so `pn`
    // above is often null on the first typing event.
    if (!name) {
      try {
        const target = pn ? pn.split("@")[0] : digits;
        let rows = await resolveMentionsForText(this.id, `@${target}`, chatId);
        let row = rows?.[0] || null;
        // resolveMentionsForText checks the LID contact row FIRST, and a LID
        // row usually holds only a push_name. When it hands back a phone,
        // re-resolve against that phone JID so a real saved name wins — the
        // same precedence the message bubbles apply.
        if (!pn && row?.phone) {
          const phoneDigits = String(row.phone).replace(/[^0-9]/g, "");
          if (phoneDigits && phoneDigits !== target) {
            const better = await resolveMentionsForText(
              this.id,
              `@${phoneDigits}`,
              chatId
            );
            if (better?.[0]?.name) row = better[0];
          }
        }
        name = row?.name || null;
      } catch {
        name = null;
      }
    }
    // In-memory saved names only if the DB gave us nothing at all.
    if (!name) {
      for (const k of keys) {
        name = this.savedNames.get(k) || this.contactNames.get(k) || null;
        if (name) break;
      }
    }
    this._presenceNames.set(participant, {
      name,
      exp: Date.now() + PRESENCE_NAME_TTL_MS,
    });
    return name;
  }

  /**
   * Ask WhatsApp to stream presence for a chat. Required before any
   * presence.update arrives for that JID. Cheap and idempotent, but tracked in
   * a Set so a chat the agent flips between doesn't re-subscribe on every
   * switch — that would be needless traffic on a number we keep low-profile.
   */
  /**
   * Post-connect presence setup: go "available" (WhatsApp withholds contacts'
   * presence from an offline client) and subscribe to the most recent chats so
   * the sidebar can show "X is typing…" without the chat being open.
   *
   * Capped at WA_PRESENCE_SUBS_MAX. Subscribing to every chat on a large
   * account is a burst of traffic that makes a number look automated, and the
   * sidebar only ever renders the top slice anyway.
   */
  async _bootstrapPresence() {
    if (!this.sock || !this.connected) return;
    try {
      await this.sock.sendPresenceUpdate("available");
    } catch (e) {
      this.log?.debug({ err: e?.message }, "wa_presence_available_failed");
    }
    try {
      const { getAllChats } = await import("../../db.js");
      const chats = await getAllChats(this.id);
      const targets = chats.slice(0, WA_PRESENCE_SUBS_MAX);
      for (const c of targets) await this.subscribePresence(c.id);
      this.log?.info(
        { sessionId: this.id, subscribed: this._presenceSubs.size },
        "wa_presence_subscribed"
      );
    } catch (e) {
      this.log?.debug({ err: e?.message }, "wa_presence_bulk_subscribe_failed");
    }
  }

  async subscribePresence(chatId) {
    if (!chatId || !this.sock || !this.connected) return;
    if (chatId.endsWith("@lid") || chatId.endsWith("@bot")) return;
    if (this._presenceSubs.has(chatId)) return;
    this._presenceSubs.add(chatId);
    try {
      await this.sock.presenceSubscribe(chatId);
    } catch (e) {
      // Never fatal — a failed subscribe just means no typing dots.
      this._presenceSubs.delete(chatId);
      this.log?.debug({ err: e?.message, chatId }, "wa_presence_subscribe_failed");
    }
  }

  // Bounded setter for `lidToPn`. Evicts the oldest entry (Map iteration
  // order is insertion order) before adding a new one beyond LID_CACHE_MAX.
  // Used everywhere a LID→PN mapping is learned so the Map cannot grow
  // unbounded over the weeks-to-months lifetime of a paired session.
  _cacheLid(lid, pn) {
    if (!lid || !pn) return;
    if (
      this.lidToPn.size >= LID_CACHE_MAX &&
      !this.lidToPn.has(lid)
    ) {
      const oldest = this.lidToPn.keys().next().value;
      if (oldest !== undefined) {
        const oldPn = this.lidToPn.get(oldest);
        this.lidToPn.delete(oldest);
        if (this._pnToLid.get(oldPn) === oldest) this._pnToLid.delete(oldPn);
      }
    }
    this.lidToPn.set(lid, pn);
    if (isLidJid(lid) && pn.endsWith("@s.whatsapp.net")) this._pnToLid.set(pn, lid);
    // Durably backfill the participant's phone onto their LID contact row the
    // first time we learn their LID->PN mapping from a live message. WhatsApp's
    // group metadata often omits the PN for privacy LIDs, so without this the
    // member-list number vanishes after a restart wipes the in-memory map.
    // Once per LID per session (Set guard) so the hot path stays write-free.
    if (
      typeof lid === "string" &&
      lid.endsWith("@lid") &&
      pn.endsWith("@s.whatsapp.net") &&
      !this._lidPhonePersisted.has(lid)
    ) {
      this._lidPhonePersisted.add(lid);
      // Strip the device suffix (`...:0@s.whatsapp.net`) — persisting it
      // concatenates the device index onto the number (919890848294 -> 
      // 9198908482940) and every later format/compare is then wrong.
      setContactPhone(this.id, lid, pn.split("@")[0].split(":")[0]).catch(
        () => {}
      );
    }
    // Carry an admin custom-name from a renamed LID onto the freshly-learned
    // phone JID so a member labelled while "Unknown" (LID-only) shows that name
    // once their messages arrive under the PN. O(1) guard on the hot path; the
    // contactNames equality check makes repeat calls a no-op after the first.
    const carriedName = this._customNames.get(lid);
    if (
      carriedName &&
      pn.endsWith("@s.whatsapp.net") &&
      this._customNames.get(pn) !== carriedName
    ) {
      this._customNames.set(pn, carriedName);
      this.contactNames.set(pn, carriedName);
      setMemberCustomName(this.id, pn, carriedName, null).catch(() => {});
    }
  }

  // Per-chat LID→PN durable fallback. Same LID can in theory map to different
  // PNs across groups (rare Baileys edge case), so scope by chat. Populated
  // by `_indexGroupMetaParticipants` (called from the boot warmer + every
  // groups.upsert/update/group-participants.update handler). Read inside
  // `_normalize` after the global `lidToPn` LRU misses, so the global cache
  // stays the hot path and this Map is the correctness backstop.
  _cacheGroupParticipantPn(chatId, lid, pn) {
    if (!chatId || !lid || !pn) return;
    let m = this._groupParticipantPn.get(chatId);
    if (!m) {
      m = new Map();
      this._groupParticipantPn.set(chatId, m);
    }
    m.set(lid, pn);
  }

  // Walk a normalized group metadata payload and cache every (lid → pn) pair
  // both globally (for the live `_normalize` hot path) and per-chat (for the
  // durable cross-group fallback). Idempotent; safe to call multiple times.
  _indexGroupMetaParticipants(chatId, meta) {
    const ps = Array.isArray(meta?.participants) ? meta.participants : [];
    let n = 0;
    for (const p of ps) {
      // Two shapes reach here: stored rows ({ jid, pn }) and raw Baileys 7
      // metadata ({ id, phoneNumber }). Reading only the stored names meant
      // live group metadata never taught the cache a single LID→PN mapping.
      const lid = [p?.jid, p?.id].find((j) => typeof j === "string" && j.endsWith("@lid"));
      const pn = [p?.pn, p?.phoneNumber].find(
        (j) => typeof j === "string" && j.endsWith("@s.whatsapp.net")
      );
      if (!lid || !pn) continue;
      this._cacheLid(bareJid(lid), bareJid(pn));
      this._cacheGroupParticipantPn(chatId, bareJid(lid), bareJid(pn));
      n++;
    }
    return n;
  }

  // Boot warmer: hydrates `lidToPn` + `_groupParticipantPn` from the durable
  // `group_metadata.participants[]` JSONB column. Runs once inside `start()`
  // BEFORE the socket event handlers attach, so the very first inbound
  // messaging-history.set chunk on this connection already has remap data
  // even though the in-memory caches were empty on process boot. Cheap: one
  // SELECT, bounded by the per-tenant group roster.
  async _warmLidToPnFromGroupMeta() {
    try {
      const { rows } = await pool.query(
        `SELECT group_id, participants FROM group_metadata WHERE session_id = $1`,
        [this.id]
      );
      let warmed = 0;
      let groups = 0;
      for (const r of rows) {
        const ps = Array.isArray(r.participants) ? r.participants : [];
        const meta = { participants: ps };
        warmed += this._indexGroupMetaParticipants(r.group_id, meta);
        groups++;
      }
      this.log.info({ groups, warmed }, "lid_to_pn_warmed_from_group_meta");
    } catch (e) {
      this.log.warn({ err: e?.message }, "lid_to_pn_warm_failed");
    }
  }

  // Boot-load the LID->custom-name pending map from the DB so member renames
  // done in a previous process still propagate onto the phone JID the next
  // time the member's LID->PN mapping is learned. One small SELECT (renamed
  // LID members only). Runs in start() right after the LID->PN warmer.
  /**
   * Boot-load saved contact names into the live maps.
   *
   * `savedNames` / `contactNames` were previously filled ONLY by Baileys
   * `contacts.*` events, so after every restart they sat empty until WhatsApp
   * re-emitted a contact. A live message from a saved contact therefore
   * rendered as "+phone ~pushName" while a REST refetch of the same message
   * showed the saved name — the exact read-path/emit-path divergence
   * CLAUDE.md warns about. Loading them here keeps the two identical from the
   * first message after boot.
   */
  async _loadSavedNames() {
    try {
      const rows = await getAllSavedNames(this.id);
      for (const r of rows) {
        if (!r.jid || !r.savedName) continue;
        this.savedNames.set(r.jid, r.savedName);
        // Custom names win; never let a saved name clobber an admin rename.
        if (!this._customNames.has(r.jid)) this.contactNames.set(r.jid, r.savedName);
      }
      this.log.info({ count: rows.length }, "saved_names_loaded");
    } catch (e) {
      this.log.warn({ err: e?.message }, "saved_names_load_failed");
    }
  }

  async _loadCustomNames() {
    try {
      const rows = await getAllCustomNames(this.id);
      for (const r of rows) {
        if (r.jid && r.customName) this._customNames.set(r.jid, r.customName);
      }
      this.log.info({ count: rows.length }, "custom_names_loaded");
    } catch (e) {
      this.log.warn({ err: e?.message }, "custom_names_load_failed");
    }
  }

  /**
   * Public snapshot of sync state, suitable for emitting on replay
   * (wa:subscribe) so a late-joining socket can render the right UI.
   */
  getSyncSnapshot() {
    return {
      sessionId: this.id,
      ...this.syncState,
    };
  }

  _markSyncStart() {
    if (this.syncState.active) return;
    this.syncState = {
      active: true,
      chatsTotal: 0,
      messagesTotal: 0,
      contactsTotal: 0,
      isLatest: false,
      startedAt: Date.now(),
      completedAt: null,
      lastEventAt: Date.now(),
    };
    this.emit("sync:start", this.getSyncSnapshot());
    this._armSyncIdleWatchdog();
  }

  _markSyncProgress(delta) {
    if (!this.syncState.active) this._markSyncStart();
    this.syncState.chatsTotal += delta.chatsTotal || 0;
    this.syncState.messagesTotal += delta.messagesTotal || 0;
    this.syncState.contactsTotal += delta.contactsTotal || 0;
    this.syncState.lastEventAt = Date.now();
    this.emit("sync:progress", this.getSyncSnapshot());
    this._armSyncIdleWatchdog();
  }

  _markSyncComplete() {
    if (!this.syncState.active && this.syncState.completedAt) return;
    this.syncState.active = false;
    this.syncState.isLatest = true;
    this.syncState.completedAt = Date.now();
    if (this.syncIdleTimer) {
      clearTimeout(this.syncIdleTimer);
      this.syncIdleTimer = null;
    }
    this.emit("sync:complete", this.getSyncSnapshot());
    // Close out the durable sync log row tied to this pair/sync cycle.
    if (this._currentSyncLogId) {
      finishSyncLog(this._currentSyncLogId, {
        status: "success",
        chatsAdded: this.syncState.chatsTotal,
        messagesAdded: this.syncState.messagesTotal,
        contactsAdded: this.syncState.contactsTotal,
      }).catch(() => {});
      this._currentSyncLogId = null;
    }
    this._manualSyncRunning = false;
    // After the final history chunk, force one more chat-list rebroadcast
    // so the UI definitely lands on the post-sync chat ordering even if
    // the debounce timer was empty.
    this._scheduleChatListBroadcast();
  }

  /**
   * Watchdog: if Baileys stops emitting history events for SYNC_IDLE_MS,
   * we declare sync complete. Handles the edge case where the account
   * has nothing to sync (isLatest never arrives because there is no
   * history beyond the first chunk).
   */
  _armSyncIdleWatchdog() {
    if (this.syncIdleTimer) clearTimeout(this.syncIdleTimer);
    this.syncIdleTimer = setTimeout(() => {
      if (this.syncState.active) {
        this.log.info("sync_idle_complete");
        this._markSyncComplete();
      }
    }, this.SYNC_IDLE_MS);
  }

  async start() {
    // Track when this connection attempt began so the eventual `wa_connected`
    // log line carries durationMs (handshake + history-handshake total).
    this._connectStartedAt = Date.now();
    // Transition the row to 'resuming' so the admin UI can render a yellow
    // "Reconnecting…" pill instead of a stale-green "connected" during the
    // handshake. If the handshake succeeds, _setConnected(true) overwrites
    // back to 'connected'. If it fails with loggedOut, the existing wipe
    // path resets to 'pending'. Either way the misleading "connected"
    // window is closed.
    updateSessionStatus(this.id, "resuming").catch(() => {});
    // Snapshot the newest message ts we already have in DB. Used by
    // _onHistorySet to compute history_gap_seconds — the elapsed time
    // between "last message we knew about" and "newest message in the
    // first reconnect history chunk". A long gap = the backend was offline
    // while WhatsApp queued + then redelivered. Best-effort: failure here
    // just means we won't surface a gap alert on this reconnect.
    try {
      const { rows } = await pool.query(
        `SELECT COALESCE(MAX(ts), 0)::bigint AS m FROM messages WHERE session_id = $1`,
        [this.id]
      );
      this._gapBaselineTs = Number(rows[0]?.m) || 0;
    } catch {
      this._gapBaselineTs = 0;
    }
    await fsp.mkdir(this.authDir(), { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir());
    const { version } = await fetchLatestBaileysVersion();

    // Warm LID→PN caches from durable `group_metadata.participants[]` BEFORE
    // makeWASocket. Doing it AFTER but BEFORE onEv races the socket — Baileys
    // can fire `connection.update` during the few-ms gap and the event is
    // lost. Pure DB read, no socket dependency, so it's safe to run here.
    await this._warmLidToPnFromGroupMeta();
    await this._loadCustomNames();
    // Order matters: custom names first, so _loadSavedNames never overwrites
    // an admin rename in contactNames.
    await this._loadSavedNames();

    this.sock = makeWASocket({
      version,
      // Wrapping the raw signal key store in the cacheable variant cuts repeat
      // disk reads — readme recommends this for any production deployment.
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      logger,
      printQRInTerminal: false,
      // Browsers.macOS('Desktop') signals to WhatsApp that the client is a
      // desktop pairing, which unlocks the larger history sync window.
      browser: Browsers.macOS("WA Demo Portal"),
      syncFullHistory: true,
      // Presence: the paired number announces itself as available. WhatsApp
      // only streams contacts' presence (typing / recording) to a client that
      // is itself online, so this is the price of typing indicators — the
      // number now shows as online to contacts and its last-seen updates.
      // Flip back to false (and drop the sendPresenceUpdate on open) to undo.
      markOnlineOnConnect: true,
      // Per-session group metadata cache; populated/refreshed in group event
      // handlers. Skips an XMPP round-trip on every outbound group message.
      cachedGroupMetadata: async (jid) => this.groupCache.get(jid),
      // Required for retry/decryption of poll updates and out-of-order messages.
      // Returns the WA message proto for a key, or undefined if we don't have it.
      getMessage: async (key) => {
        try {
          const row = await getMessageRaw(this.id, key.remoteJid, key.id);
          return row?.rawMessage || undefined;
        } catch {
          return undefined;
        }
      },
    });

    // Watchdog touch wrapper. Every event we register goes through this so
    // the half-open detector below sees activity from any Baileys signal,
    // not just message arrivals.
    const onEv = (event, handler) => {
      this.sock.ev.on(event, (...args) => {
        // DEBUG (temporary): trace every Baileys event the session sees,
        // so we can identify the actual channel WhatsApp edits arrive on.
        // High-noise event names suppressed; everything else gets one line
        // with a minimal payload shape.
        const SUPPRESS = new Set([
          "creds.update",
          "connection.update",
          "presence.update",
          "blocklist.set",
          "blocklist.update",
        ]);
        if (!SUPPRESS.has(event)) {
          try {
            const a0 = args[0];
            editDebug({
              ts: Date.now(),
              sessionId: this.id,
              event: "BAILEYS_EVENT",
              name: event,
              argType: Array.isArray(a0) ? "array" : typeof a0,
              count: Array.isArray(a0) ? a0.length : undefined,
              firstKey:
                Array.isArray(a0) && a0[0]?.key
                  ? a0[0].key
                  : a0?.key || undefined,
              firstUpdate:
                Array.isArray(a0) && a0[0]?.update
                  ? a0[0].update
                  : undefined,
            });
          } catch {}
        }
        this.lastEventAt = Date.now();
        return handler(...args);
      });
    };

    this.sock.ev.on("creds.update", saveCreds);
    onEv("connection.update", (u) => this._onConnectionUpdate(u));
    onEv("chats.upsert", (chats) => this._onChatsUpsert(chats));
    onEv("chats.update", (chats) => this._onChatsUpsert(chats));
    onEv("contacts.upsert", (cs) => this._onContacts(cs));
    onEv("contacts.update", (cs) => this._onContacts(cs));
    onEv("messaging-history.set", (h) => this._onHistorySet(h));
    onEv("groups.upsert", (gs) => this._onGroupsUpsert(gs));
    onEv("groups.update", (gs) => this._onGroupsUpdate(gs));
    onEv("group-participants.update", (e) =>
      this._onGroupParticipantsUpdate(e)
    );
    onEv("messages.update", (u) => this._onMessagesUpdate(u));
    onEv("message-receipt.update", (u) => this._onReceiptUpdate(u));
    onEv("messages.upsert", (p) => this._onMessagesUpsert(p));
    onEv("call", (calls) => this._onCall(calls));
    onEv("presence.update", (u) => this._onPresenceUpdate(u));

    this._startWatchdog();
    await updateSessionStatus(this.id, "connecting");
  }

  _startWatchdog() {
    // Reset on every (re)start so a slow reconnect doesn't immediately
    // re-trigger the stale check.
    this.lastEventAt = Date.now();
    if (this.watchdogTimer) return;
    this.watchdogTimer = setInterval(
      () => this._checkLiveness(),
      WATCHDOG_INTERVAL_MS
    );
    this.watchdogTimer.unref?.();
  }

  _stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * Half-open socket detector. If we still think we're connected but Baileys
   * has gone silent past STALE_MS, tear down the socket and let the existing
   * reconnect path bring it back. Without this the portal silently stops
   * receiving messages while the WA app still shows the device as linked.
   */
  _checkLiveness() {
    if (this.stopped) return;
    const idleMs = Date.now() - this.lastEventAt;
    // DEBUG heartbeat — verifies watchdog is actually running. Once per
    // WATCHDOG_INTERVAL_MS (default 60s) → safe at debug level even in prod.
    this.log.debug(
      { idleMs, connected: this.connected, staleThreshold: WATCHDOG_STALE_MS },
      "wa_watchdog_tick"
    );
    // Long-disconnect alert. Fires regardless of `connected` state because
    // an unhealthy "connected=true" silent socket is just as much an outage
    // as a real disconnect — both result in no messages reaching the portal.
    // Latched via this._longDisconnectAlerted; cleared on next successful
    // wa_connected event.
    if (idleMs >= LONG_DISCONNECT_THRESHOLD_MS && !this._longDisconnectAlerted) {
      this._longDisconnectAlerted = true;
      this.log.warn(
        { idleMs, connected: this.connected },
        "LONG_DISCONNECT"
      );
      recordConnectionEvent(this.id, "long_disconnect", {
        reason: "watchdog_threshold_exceeded",
        metadata: { idleMs, connected: this.connected, thresholdMs: LONG_DISCONNECT_THRESHOLD_MS },
      }).catch(() => {});
      this.io
        ?.to("role:admin")
        .emit("wa_alert", {
          type: "disconnect",
          sessionId: this.id,
          duration: idleMs,
          connected: this.connected,
          ts: Date.now(),
        });
    }
    if (!this.connected) return;
    if (idleMs < WATCHDOG_STALE_MS) return;
    this.log.warn({ idleMs }, "wa_watchdog_stale_forcing_reconnect");
    this._setConnected(false, { force: true });
    try {
      this.sock?.ev?.removeAllListeners?.();
    } catch {}
    try {
      this.sock?.end?.(new Error("watchdog_stale"));
    } catch {}
    this.sock = null;
    if (!this.stopped) this._scheduleReconnect();
  }

  /**
   * Tear down the socket without touching auth creds — the next start() will
   * reuse the pairing. Used on transient disconnects, server shutdowns,
   * session-switch in UI.
   */
  async stop() {
    this.stopped = true;
    this._stopWatchdog();
    if (this.chatListTimer) {
      clearTimeout(this.chatListTimer);
      this.chatListTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    try {
      this.sock?.ev?.removeAllListeners?.();
    } catch {}
    try {
      this.sock?.end?.(undefined);
    } catch {}
    this.sock = null;
    this.connected = false;
    this.currentQR = null;
    this.savedNames.clear();
    this.contactNames.clear();
    this.groupCache.flushAll();
  }

  /**
   * Hard destroy — Baileys logout, wipe auth dir, purge chats/messages.
   * The caller (SessionManager.destroy) handles the DB row deletion which
   * cascades to chats/messages via FK, but we also call purgeSessionData
   * explicitly so SKIP_DB mode + the in-memory stores stay clean.
   */
  async destroy() {
    try {
      if (this.sock) {
        await this.sock.logout().catch(() => {});
      }
    } catch {}
    await this.stop();
    try {
      await fsp.rm(this.authDir(), { recursive: true, force: true });
    } catch {}
    await purgeSessionData(this.id).catch(() => {});
  }

  // ---------- internal handlers ----------

  _setConnected(connected, extras = {}) {
    if (this.connected === connected && !extras.force) return;
    this.connected = connected;
    this.emit("status", { connected, sessionId: this.id });
    updateSessionStatus(this.id, connected ? "connected" : "disconnected", extras)
      .catch(() => {});
    this.onStatusChange?.(this.id, connected ? "connected" : "disconnected");
  }

  async _onConnectionUpdate(u) {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      this.currentQR = await QRCode.toDataURL(qr);
      this.connected = false;
      // Log the QR emission (without the QR payload itself — it's an auth
      // secret) so verification harnesses can prove the pair flow started.
      this.log.info({ sessionId: this.id }, "wa_qr_emitted");
      recordConnectionEvent(this.id, "qr_emitted").catch(() => {});
      // QR is admin-only — emit to the role:admin room intersected with
      // this session's room. Operators / viewers must never see the QR
      // (they could pair their own phone to the company account).
      // socket.io has no native intersection; broadcast to role:admin
      // and let admins anywhere receive it. The session is global by
      // design (shared inbox), so admin-anywhere == admin-of-this-session.
      this.io.to("role:admin").emit("qr", { qr: this.currentQR, sessionId: this.id });
      this.emit("status", { connected: false, sessionId: this.id });
      await updateSessionStatus(this.id, "pending").catch(() => {});
    }
    if (connection === "connecting") {
      // Baileys emits "connecting" during socket open + auth handshake.
      // Log it so the events table shows the full transition sequence
      // (connecting → open) rather than skipping straight to connected.
      recordConnectionEvent(this.id, "connecting").catch(() => {});
    }
    if (connection === "open") {
      this.currentQR = null;
      // Capture before reset so the wa_connected log carries the actual
      // attempt count that produced this success (not the post-reset zero).
      const succeededOnAttempt = this.reconnectAttempts;
      this.reconnectAttempts = 0;
      const phone = this.sock?.user?.id?.split("@")?.[0] || null;

      // Identity-change guard. If a different phone re-paired to the same
      // session ID, everything the old account left behind must NOT leak into
      // the new pairing's view or be sent from the new number. Compare
      // normalized phones (strip suffix after ':' which is Baileys' device
      // suffix). Business data (notes, tags, customer profiles, Forex News
      // targets) is kept; see purgePriorAccountState.
      try {
        const row = await getSession(this.id);
        const stored = (row?.phoneNumber || "").split(":")[0] || null;
        const incoming = (phone || "").split(":")[0] || null;
        const identityChanged = !!stored && !!incoming && stored !== incoming;
        if (identityChanged) {
          this.log.warn(
            { stored, incoming },
            "wa_identity_change_purging_prior_data"
          );
          await purgeSessionData(this.id).catch((e) =>
            this.log.error({ err: e?.message }, "identity_change_purge_failed")
          );
          const failed = await purgePriorAccountState(this.id);
          if (failed.length) this.log.error({ failed }, "identity_change_state_purge_failed");
          // Archive, never send/replay, the old account's queued work.
          await discardSessionOutbox(this.id);
          await discardSessionDlq(this.id);
          this._resetAccountCaches();
        }
        if (incoming && stored !== incoming) {
          await setSessionPhone(this.id, phone).catch(() => {});
        }
        // Capture the connected device's WhatsApp profile name so the
        // inbox header shows something human ("Acme Support") instead
        // of just the phone number. Baileys exposes this on
        // `sock.user.name` once the handshake completes — falls back to
        // `verifiedName` (WA Business) when the personal name is null.
        // A new account always overwrites (even with null) so the old
        // account's name never sticks.
        const deviceName =
          this.sock?.user?.name ||
          this.sock?.user?.verifiedName ||
          null;
        if (deviceName || identityChanged) {
          await setSessionDeviceName(this.id, deviceName).catch(() => {});
        }
        // Last, so clients that refetch on `reset` read the new phone + name.
        if (identityChanged) {
          this.emit("reset", { sessionId: this.id, reason: "identity_change" });
        }
      } catch (e) {
        this.log.error({ err: e?.message }, "identity_check_failed");
      }

      this._setConnected(true, { force: true, phoneNumber: phone });
      // Boundary log so verification harness can prove a successful link.
      // `durationMs` covers handshake from start() through the open event.
      const durationMs = this._connectStartedAt
        ? Date.now() - this._connectStartedAt
        : null;
      this.log.info(
        {
          phoneNumber: phone,
          attempt: succeededOnAttempt,
          durationMs,
        },
        "wa_connected"
      );
      // Close any open "disconnected" or "connecting" interval rows then
      // append a fresh "connected" row. Sequence reads as intervals in the
      // events table.
      closeOpenEvent(this.id, "disconnected").catch(() => {});
      closeOpenEvent(this.id, "connecting").catch(() => {});
      closeOpenEvent(this.id, "long_disconnect").catch(() => {});
      recordConnectionEvent(this.id, "connected", {
        metadata: { phoneNumber: phone, attempt: succeededOnAttempt, durationMs },
      }).catch(() => {});
      // Reset the long-disconnect alert latch so the next stale window
      // triggers a fresh alert instead of being suppressed.
      this._longDisconnectAlerted = false;
      this._connectStartedAt = null;
      // Track when we went online so the next close can report uptime.
      this._connectedAt = Date.now();
      // Presence subscriptions die with the old socket — start clean, then
      // announce availability and re-subscribe so typing indicators survive a
      // reconnect without an agent having to reopen every chat.
      this._presenceSubs.clear();
      this._bootstrapPresence().catch((e) =>
        this.log?.debug({ err: e?.message }, "wa_presence_bootstrap_failed")
      );
      this.emit("ready", { sessionId: this.id });
      // Flush any sends that queued while this session was offline. Fire-and-
      // forget — the periodic server.js drain is the backstop if this misses.
      try {
        this.onConnected?.();
      } catch (e) {
        this.log.warn({ err: e?.message }, "outbox_drain_on_connect_failed");
      }
      this._markSyncStart();
      this._currentSyncLogId = await startSyncLog(this.id, "pair").catch(() => null);
      this._hydrateGroups().catch(() => {});
      this._forceContactSync().catch(() => {});
      // One-shot avatar backfill for chats that pre-date the avatar
      // feature (or whose last fetch is older than the 24h window).
      // Walks the chats table for this session and schedules a fetch per
      // row; the per-session gate keeps Baileys pressure bounded.
      backfillSessionAvatars({
        sock: this.sock,
        sessionId: this.id,
        io: this.io,
      }).catch((e) =>
        this.log.warn({ err: e?.message }, "avatar_backfill_failed")
      );

      // Auto-backfill. WA's initial messaging-history.set covers only the most
      // recent activity. Iterate every anchored chat back to the 7-day cutoff
      // so each chat shows ~1 week of history without a manual sync click.
      // Throttled (200ms) and page-capped (10/chat) to stay clear of WA rate
      // limits. Guarded so we only run it once per connection cycle.
      if (!this._autoBackfillTimer) {
        this._autoBackfillTimer = setTimeout(() => {
          this._autoBackfillTimer = null;
          if (!this.connected || this._manualSyncRunning) return;
          this.runManualSync({ cutoffDays: 7, perChat: 200, throttleMs: 200 })
            .then((r) =>
              this.log.info(
                {
                  scheduledChats: r?.scheduledChats || 0,
                  pagesIssued: r?.pagesIssued || 0,
                },
                "auto_backfill_started"
              )
            )
            .catch((e) =>
              this.log.warn({ err: e?.message }, "auto_backfill_failed")
            );
        }, 12_000);
        this._autoBackfillTimer.unref?.();
      }
    }
    if (connection === "close") {
      if (this._autoBackfillTimer) {
        clearTimeout(this._autoBackfillTimer);
        this._autoBackfillTimer = null;
      }
      this._setConnected(false, { force: true });
      const code = lastDisconnect?.error?.output?.statusCode;
      const reasonName = lastDisconnect?.error?.message
        || lastDisconnect?.error?.output?.payload?.message
        || null;
      const loggedOut = code === DisconnectReason.loggedOut;
      const durationMs = this._connectedAt
        ? Date.now() - this._connectedAt
        : null;
      this._connectedAt = null;
      this.log.info({ code, loggedOut, durationMs }, "wa_connection_close");
      // Close the open "connected" interval, then append the appropriate
      // disconnect event. loggedOut is recorded distinctly because it
      // requires a QR rescan, not a silent reconnect.
      closeOpenEvent(this.id, "connected").catch(() => {});
      recordConnectionEvent(
        this.id,
        loggedOut ? "logged_out" : "disconnected",
        {
          reason: loggedOut ? "loggedOut" : reasonName,
          metadata: { code, durationMs },
        }
      ).catch(() => {});
      if (loggedOut) {
        // User unlinked from phone — wipe creds and chats so a fresh QR pair
        // does not show stale data. Push an admin alert so ops sees the
        // re-pair requirement immediately instead of when the inbox
        // mysteriously stops updating.
        //
        // INTENTIONAL DATA LOSS — read before changing.
        //
        // `purgeSessionData(this.id)` below DELETEs every row in chats,
        // messages, and contacts for this session. This wipes:
        //   * all customer message history (only recoverable from WA's
        //     own server retention window once re-paired)
        //   * every portal-sender attribution column on those rows
        //     (sender_role, sender_name, replied_by_user_id) — the
        //     `backfill_sender_role_v1` migration cannot recover these
        //     because the rows themselves are gone
        //   * every cached contact name override (custom_name)
        //
        // The rationale: a "loggedOut" disconnect means the WhatsApp
        // account was unlinked from the phone. A re-pair almost always
        // means a new device + potentially a new phone number. Carrying
        // stale chats forward into the new pairing would show messages
        // attributed to a session that no longer exists, and the new
        // pairing's history sync (messaging-history.set) brings the
        // relevant window back automatically.
        //
        // The trade-off is that admin labels on PRE-LOGOUT outgoing
        // messages cannot be restored after re-pair. The wa_alert below
        // surfaces this to operators so they're not surprised when the
        // inbox restarts empty.
        this.io
          ?.to("role:admin")
          .emit("wa_alert", {
            type: "logout",
            sessionId: this.id,
            reason: reasonName,
            ts: Date.now(),
            // Operator-visible field — the admin status page surfaces this
            // in the drift banner so the consequence is communicated.
            dataLoss: "all_chats_messages_contacts",
          });
        try {
          await fsp.rm(this.authDir(), { recursive: true, force: true });
          await fsp.mkdir(this.authDir(), { recursive: true });
        } catch {}
        this.savedNames.clear();
        this.contactNames.clear();
        await purgeSessionData(this.id).catch(() => {});
        this.emit("reset", { sessionId: this.id });
      }
      if (!this.stopped) this._scheduleReconnect(code);
    }
  }

  _scheduleReconnect(code = null) {
    if (this.reconnectTimer || this.stopped) return;
    const attempt = ++this.reconnectAttempts;
    // Cumulative counter (never resets on success) for /api/system/health.
    // `reconnectAttempts` is the backoff cursor that resets on connect.
    this.reconnectCount++;
    // Exponential backoff: 2s, 4s, 8s, … capped at RECONNECT_MAX_MS.
    let base = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_MIN_MS * 2 ** Math.min(attempt - 1, 6)
    );
    // Throttle codes get a much longer cool-off. 405/403 are WhatsApp
    // REFUSING THE HANDSHAKE (the close carries durationMs:null — the socket
    // never opened), which means the account/IP is being rate-limited rather
    // than the network having dropped. Retrying every 60s is itself the
    // abusive pattern that sustains the block: on 2026-08-17 that produced 24
    // rejected attempts across 71 straight minutes. Back off to
    // RECONNECT_THROTTLED_MS instead so the cool-off can actually elapse.
    const throttled = code === 405 || code === 403;
    if (throttled && attempt > 1) base = Math.max(base, RECONNECT_THROTTLED_MS);
    const jitter = crypto.randomInt(0, 1000);
    const delay = base + jitter;
    this.log.info(
      { attempt, delayMs: delay, code, throttled },
      "wa_reconnect_scheduled"
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      // Pair `wa_reconnect_scheduled` with `wa_reconnect_firing` so the
      // verification harness can detect timers that fired vs. cancelled.
      this.log.info({ attempt }, "wa_reconnect_firing");
      this.start().catch((e) =>
        this.log.error({ err: e?.message, attempt }, "wa_reconnect_failed")
      );
    }, delay);
    this.reconnectTimer.unref?.();
  }

  _pickSavedName(c) {
    return c?.name || c?.verifiedName || c?.notify || null;
  }

  /**
   * Apply (or clear) an admin custom rename to the in-memory name map so live
   * group bubbles and live message pushes reflect it immediately, instead of
   * waiting for a client refetch to pick up the DB COALESCE (which already
   * leads with custom_name). `_normalize` reads `contactNames.get(sender)`
   * first, so setting it here makes the custom name win on the hot path too.
   *
   * On clear (customName == null) we fall back to the Baileys-derived saved
   * name if we have one, otherwise drop the entry so resolution degrades to
   * pushName — never leaving a stale custom name behind.
   */
  setCustomContactName(jid, customName) {
    if (!jid) return;
    if (customName) {
      this._customNames.set(jid, customName);
      this.contactNames.set(jid, customName);
    } else {
      this._customNames.delete(jid);
      const fallback = this.savedNames.get(jid) || null;
      if (fallback) this.contactNames.set(jid, fallback);
      else this.contactNames.delete(jid);
    }
    this.log.debug({ jid, hasCustom: !!customName }, "live_name_map_updated");
  }

  /**
   * Admin rename of a GROUP MEMBER, robust to WhatsApp's LID/PN duality.
   * Writes the custom name onto the member's own JID and (when known) its
   * partner phone-JID form, updates the in-memory name map for live bubbles,
   * and registers a LID->name so a currently-"Unknown" (LID-only) member still
   * gets the label applied to their phone JID the moment their LID->PN mapping
   * is learned (see _cacheLid). `jid` is @lid or @s.whatsapp.net; an empty
   * `customName` clears the override. Returns the JID forms written.
   */
  async applyMemberCustomName(groupId, jid, customName, updatedBy) {
    if (!jid || jid.endsWith("@g.us")) return { forms: [] };
    const name =
      typeof customName === "string" && customName.trim()
        ? customName.trim()
        : null;
    const forms = new Set([jid]);
    if (isLidJid(jid)) {
      const pn =
        this.lidToPn.get(jid) ||
        this._groupParticipantPn.get(groupId)?.get(jid) ||
        null;
      if (pn && pn.endsWith("@s.whatsapp.net")) forms.add(pn);
    }
    for (const form of forms) {
      try {
        await setMemberCustomName(this.id, form, name, updatedBy);
      } catch (e) {
        this.log.warn({ err: e?.message, form }, "member_custom_name_write_failed");
      }
      this.setCustomContactName(form, name);
    }
    return { forms: [...forms] };
  }

  async _applySavedContacts(contacts) {
    if (!Array.isArray(contacts)) return 0;
    // Persist the full contact row alongside the chat-name shortcut so the
    // contacts table stays a source of truth for autocomplete / new-chat.
    upsertContacts(this.id, contacts).catch((e) =>
      this.log.error({ err: e?.message }, "upsertContacts_failed")
    );
    const writes = [];
    for (const c of contacts) {
      if (!c?.id) continue;
      const name = this._pickSavedName(c);
      // Populate in-memory contact map for EVERY contact (including LID-suffix
      // participant aliases). The map drives senderName resolution for live
      // message pushes; group bubbles need it for LID participants too.
      if (name) this.contactNames.set(c.id, name);
      // A LID participant's saved name also goes in savedNames (as the boot
      // loader _loadSavedNames already does) so the live `senderIsSaved` check
      // finds it once the member's messages arrive under their phone JID.
      // No setSavedName write: that is the chat-name path, and a LID is no chat.
      if (name && isLidJid(c.id)) this.savedNames.set(c.id, name);
      // Chat-name update path only applies to real chat JIDs — LID and bot
      // participants are not chats and must not get a setSavedName call.
      if (!isIngestibleChatJid(c.id)) continue;
      if (!name) continue;
      if (this.savedNames.get(c.id) === name) continue;
      this.savedNames.set(c.id, name);
      writes.push(setSavedName(this.id, c.id, name));
    }
    await Promise.all(writes);
    return writes.length;
  }

  async _onChatsUpsert(chats) {
    // Remap @lid chat ids to @s.whatsapp.net when we already cached the
    // mapping from a prior message. Unmapped LIDs are dropped — they'll
    // anchor a row the next time _onMessagesUpsert sees a message with
    // key.senderPn for them, so they aren't lost.
    const rows = [];
    for (const c of chats) {
      if (!c?.id || isStatusJid(c.id)) continue;
      let id = c.id;
      if (isLidJid(id)) {
        const pn = this.lidToPn.get(id);
        if (!pn) continue;
        id = pn;
      }
      if (!isIngestibleChatJid(id)) continue;
      rows.push(id === c.id ? c : { ...c, id });
    }
    if (!rows.length) return;
    await upsertChatRows(this.id, rows);
    // Fire-and-forget profile-picture cache. Each call is dedup'd in-flight
    // and skipped if the avatar was fetched <24h ago, so a bulk upsert from
    // a boot resume is cheap.
    for (const r of rows) {
      scheduleAvatarFetch({ sock: this.sock, sessionId: this.id, jid: r.id, chatJid: r.id, io: this.io });
    }
    this._scheduleChatListBroadcast();
  }

  async _onContacts(contacts) {
    const n = await this._applySavedContacts(contacts);
    if (n) this.log.debug({ saved: n }, "wa_contacts_synced");
    for (const c of contacts) {
      if (!c?.id) continue;
      // `imgUrl: "changed" | "removed"` is WhatsApp's push when a contact or
      // group changes its picture (Baileys lowers the `picture` notification
      // to contacts.update). Bypass the 24h cache so the new photo, or its
      // removal, shows at once. The push usually names a person by LID, which
      // the fetcher can't use: map it to the phone JID from the local store.
      const pictureChanged = c.imgUrl === "changed" || c.imgUrl === "removed";
      let jid = c.id;
      if (pictureChanged && isLidJid(jid)) {
        const lid = bareJid(jid);
        jid =
          this.lidToPn.get(lid) ||
          (await this.sock?.signalRepository?.lidMapping
            ?.getPNForLID(lid)
            .catch(() => null)) ||
          jid;
      }
      if (pictureChanged) {
        this.log.info({ jid, imgUrl: c.imgUrl }, "wa_picture_changed");
      }
      scheduleAvatarFetch({
        sock: this.sock,
        sessionId: this.id,
        jid,
        chatJid: jid,
        io: this.io,
        force: pictureChanged,
      });
    }
    this._scheduleChatListBroadcast();
  }

  async _onHistorySet(payload) {
    const { chats, contacts, messages, isLatest } = payload || {};
    // Same LID remap as _onChatsUpsert. Unmapped LIDs are dropped here —
    // the matching message in the same payload will create the row via
    // bumpChatFromMessage after _normalize remaps it.
    const chatRows = [];
    for (const c of chats || []) {
      if (!c?.id || isStatusJid(c.id)) continue;
      let id = c.id;
      if (isLidJid(id)) {
        const pn = this.lidToPn.get(id);
        if (!pn) continue;
        id = pn;
      }
      if (!isIngestibleChatJid(id)) continue;
      chatRows.push(id === c.id ? c : { ...c, id });
    }
    await upsertChatRows(this.id, chatRows);
    const savedN = await this._applySavedContacts(contacts || []);

    // Route every history message through the same persistence path the live
    // path uses (_persistIncomingMessage). Two history-specific knobs:
    //   * bump=false — bumpChatFromMessage overwrites unconditionally, so a
    //     batch of out-of-order history messages would clobber a newer
    //     last_ts. We pick the latest per chat and bump once at the end.
    //   * emit gated on payload size — above 200 messages we skip per-row
    //     socket fan-out; clients refetch from REST.
    const willEmit = (messages?.length || 0) <= 200;
    const insertedRows = [];
    for (const m of messages || []) {
      const norm = await this._persistIncomingMessage(m, {
        source: "history",
        emit: willEmit,
        bump: false,
        incUnread: false,
      });
      if (norm) insertedRows.push(norm);
    }
    if (!willEmit) {
      this.log.info(
        { count: messages?.length || 0 },
        "history_set_fanout_skipped"
      );
    }

    const latestPerChat = new Map();
    for (const n of insertedRows) {
      const prev = latestPerChat.get(n.chatId);
      if (!prev || n.ts > prev.ts) latestPerChat.set(n.chatId, n);
    }
    await Promise.all(
      [...latestPerChat.values()].map((n) =>
        bumpChatFromMessage(this.id, n, { incUnread: false })
      )
    );

    this._scheduleChatListBroadcast();

    // INFO-level batch counter for history chunks. Bounded volume: one line
    // per Baileys history chunk (Baileys streams chunks of up to a few
    // hundred). Verification asserts replay actually ingested missed
    // messages after a reconnect / boot-resume.
    this.log.info(
      {
        count: messages?.length || 0,
        inserted: insertedRows.length,
        isLatest: !!isLatest,
        progressTotal: this.syncState.messagesTotal,
      },
      "wa_history_set"
    );

    // Surface this chunk's deltas + cumulative totals to the UI.
    this._markSyncProgress({
      chatsTotal: chatRows.length,
      messagesTotal: insertedRows.length,
      contactsTotal: savedN,
    });

    // Baileys signals the final history chunk via `isLatest: true`. Once we
    // see it, complete the sync state machine immediately rather than
    // waiting on the idle watchdog.
    if (isLatest === true) {
      this._markSyncComplete();
      // History-gap metric. Compare the newest message ts we just persisted
      // against the newest ts we had in DB BEFORE this run (snapshot
      // captured at the top of `start()` via _gapBaselineTs). If the gap
      // exceeds 1h we likely missed messages during a backend outage —
      // emit a wa_alert to the admin room so the timeline panel can
      // surface it. Idempotent: clearing the baseline so the next reconnect
      // measures its own window. Only meaningful when prior runs had
      // already filled in the DB; on a fresh pair the baseline is 0 so the
      // "gap" is the whole conversation history (suppressed).
      const baseline = this._gapBaselineTs || 0;
      const newest = insertedRows.reduce(
        (max, n) => (n.ts > max ? n.ts : max),
        0
      );
      if (baseline > 0 && newest > baseline) {
        const gapSeconds = Math.round((newest - baseline) / 1000);
        this.log.info(
          { sessionId: this.id, gapSeconds, chunkSize: insertedRows.length },
          "wa_history_gap_observed"
        );
        if (gapSeconds > 3600) {
          this.io?.to("role:admin").emit("wa_alert", {
            type: "history_gap",
            sessionId: this.id,
            gapSeconds,
            chunkSize: insertedRows.length,
            ts: Date.now(),
          });
          recordConnectionEvent(this.id, "history_gap", {
            reason: `gap_seconds=${gapSeconds}`,
            metadata: { gapSeconds, chunkSize: insertedRows.length },
          }).catch(() => {});
        }
      }
      this._gapBaselineTs = 0;
    }
  }

  async _onGroupsUpsert(groups) {
    await Promise.all(
      groups
        .filter((g) => g.id)
        .map(async (g) => {
          await setGroupChat(this.id, g.id, g.subject);
          this.groupCache.set(g.id, g);
          // Persist the full participant roster to DB so the Group Info
          // drawer survives a backend restart.
          upsertGroupMetadata(this.id, g).catch(() => {});
          // Refresh in-memory LID→PN caches from this roster snapshot so live
          // ingest of the next group message can remap LID participants
          // without waiting for Baileys to redeliver `key.participantPn`.
          this._indexGroupMetaParticipants(g.id, g);
          scheduleAvatarFetch({ sock: this.sock, sessionId: this.id, jid: g.id, chatJid: g.id, io: this.io });
        })
    );
    this._scheduleChatListBroadcast();
  }

  async _onGroupsUpdate(groups) {
    await Promise.all(
      groups
        .filter((g) => g.id)
        .map(async (g) => {
          if (g.subject) await updateChatName(this.id, g.id, g.subject);
          // Refresh metadata so cachedGroupMetadata returns the new state on
          // subsequent sends; fall back silently if the fetch fails (we'll
          // refetch the next time someone sends).
          let meta = null;
          try {
            meta = await this.sock.groupMetadata(g.id);
            this.groupCache.set(g.id, meta);
            await upsertGroupMetadata(this.id, meta).catch(() => {});
            this._indexGroupMetaParticipants(g.id, meta);
          } catch {}
          // Tell every connected client to repaint the Group Info drawer.
          if (meta) {
            this.io?.to(this.room).emit("group_updated", {
              sessionId: this.id,
              groupId: g.id,
              ts: Date.now(),
            });
          }
          // A `groups.update` typically fires when the subject OR icon
          // changes — re-probe the avatar so the new icon lands within
          // the same cycle instead of waiting 24h.
          scheduleAvatarFetch({ sock: this.sock, sessionId: this.id, jid: g.id, chatJid: g.id, io: this.io });
        })
    );
    this._scheduleChatListBroadcast();
  }

  async _onGroupParticipantsUpdate(event) {
    const jid = event?.id;
    if (!jid) return;
    try {
      const meta = await this.sock.groupMetadata(jid);
      this.groupCache.set(jid, meta);
      await upsertGroupMetadata(this.id, meta).catch(() => {});
      this._indexGroupMetaParticipants(jid, meta);
      // Fan-out to clients so the member list repaints with the
      // promotion / demotion / add / remove that just landed.
      this.io?.to(this.room).emit("group_members_updated", {
        sessionId: this.id,
        groupId: jid,
        action: event?.action || null,
        participants: event?.participants || [],
        ts: Date.now(),
      });
    } catch (e) {
      this.log.debug({ err: e?.message }, "group_participants_refresh_failed");
    }
  }

  // Auto-reject incoming voice/video calls. Baileys cannot relay calls — the
  // remote side rings forever otherwise. Rejecting closes the call quickly so
  // the WA contact knows the line is one-way. No-op on offered/rejected states.
  async _onCall(calls) {
    if (!Array.isArray(calls) || !this.sock?.rejectCall) return;
    for (const c of calls) {
      if (c.status !== "offer") continue;
      try {
        await this.sock.rejectCall(c.id, c.from);
        this.log.debug({ callId: c.id, from: c.from }, "wa_call_rejected");
      } catch (e) {
        this.log.debug({ err: e?.message }, "wa_call_reject_failed");
      }
    }
  }

  // Receipts and status updates arrive keyed by whichever JID form Baileys
  // picked for the original delivery. For 1-on-1 personal chats that is
  // often the anonymized `@lid` variant even though the stored message row
  // (and chat row) is keyed by the @s.whatsapp.net PN. Three sources of
  // truth, tried in order:
  //   1. `key.senderPn` / `key.participantPn` on the receipt itself —
  //      cheapest, but Baileys typically omits these on receipt events.
  //   2. `this.lidToPn` in-memory map populated by prior inbound messages.
  //      Empty after a process restart, so cold cache is common.
  //   3. DB lookup by message id — `(session_id, id)` is unique within a
  //      session, so the stored row's chat_id IS the PN we want. Single
  //      indexed lookup, only on the cold-cache path.
  // Without (3) every receipt that lands before the matching `messages.upsert`
  // re-delivery (or before any inbound from the same person) is dropped,
  // freezing the outbound tick at SERVER_ACK regardless of true status.
  async _resolveChatIdForUpdate(key) {
    let chatId = key?.remoteJid;
    const id = key?.id;
    if (isLidJid(chatId)) {
      const pn = jidToPnFromKey(key) || this.lidToPn.get(chatId) || null;
      if (pn) {
        this._cacheLid(chatId, pn);
        chatId = pn;
      } else if (id) {
        const fallback = await getMessageChatIdById(this.id, id).catch(() => null);
        if (fallback) {
          this._cacheLid(chatId, fallback);
          chatId = fallback;
        }
      }
    }
    return chatId;
  }

  // A pin or unpin made on WhatsApp (the phone, another member, or the echo of
  // a portal pin) arrives as a pinInChatMessage naming the target message.
  // Record it and tell the room; the envelope itself still persists as the
  // "[pinned a message]" line, the way WhatsApp shows it in the chat.
  async _applyInboundPin(rawMessage) {
    const action = extractPinAction(rawMessage, unwrapMessage(rawMessage?.message));
    if (!action) return;
    try {
      const chatId =
        (await chatIdOfMessage(this.id, action.targetId)) ||
        (await this._resolveChatIdForUpdate({
          id: action.targetId,
          remoteJid: action.targetRemoteJid || rawMessage?.key?.remoteJid,
        }));
      if (!chatId) return;
      const changed = await applyPinAction(this.id, chatId, action.targetId, action);
      if (changed) {
        this.emit("chat:pins", { chatId });
        this.log.info(
          { chatId, msgId: action.targetId, pinned: action.pinned },
          "wa_message_pin_applied"
        );
      }
    } catch (e) {
      this.log.warn({ err: e?.message, msgId: action.targetId }, "wa_message_pin_apply_failed");
    }
  }

  async _onMessagesUpdate(updates) {
    editDebug({
      ts: Date.now(),
      sessionId: this.id,
      event: "messages.update",
      count: updates?.length || 0,
      updates,
    });

    const touchedChats = new Set();
    for (const u of updates) {
      const id = u.key?.id;
      const chatId = await this._resolveChatIdForUpdate(u.key);
      if (!chatId || !id) continue;

      // ----- WhatsApp protocol MESSAGE_EDIT -----
      // Baileys lowers a MESSAGE_EDIT protocolMessage into a
      // `messages.update` carrying the ORIGINAL key.id and the new
      // content. The wrapping depth varies by build, so probe every
      // shape observed in the wild:
      //   a) protocolMessage.editedMessage.message   (canonical doubled wrap)
      //   b) protocolMessage.editedMessage           (single wrap)
      //   c) editedMessage.message                   (already-unwrapped protocol)
      //   d) editedMessage                           (legacy older builds)
      // Apply the new text to the existing row in place (same id, same
      // reactions/quotes/ticks/forwarded flag preserved). No new row,
      // no notification.
      const editedInner =
        u.update?.message?.protocolMessage?.editedMessage?.message ||
        u.update?.message?.protocolMessage?.editedMessage ||
        u.update?.message?.editedMessage?.message ||
        u.update?.message?.editedMessage ||
        null;
      if (editedInner) {
        const inner = unwrapMessage(editedInner);
        let newText = "";
        if (inner?.conversation) newText = inner.conversation;
        else if (inner?.extendedTextMessage?.text)
          newText = inner.extendedTextMessage.text;
        else if (inner?.imageMessage?.caption)
          newText = inner.imageMessage.caption;
        else if (inner?.videoMessage?.caption)
          newText = inner.videoMessage.caption;
        else if (inner?.documentMessage?.caption)
          newText = inner.documentMessage.caption;
        const editedAt =
          Number(u.update?.messageTimestamp) * 1000 || Date.now();
        let applied = null;
        let err = null;
        try {
          applied = await applyMessageEdit(
            this.id,
            chatId,
            id,
            newText,
            editedAt
          );
          if (applied?.applied) {
            const actualChatId = applied.chat_id || chatId;
            this.emit("message-update", {
              id,
              chatId: actualChatId,
              text: applied.text,
              preview: applied.preview,
              editedAt,
            });
            touchedChats.add(actualChatId);
            this.log.info(
              { id, chatId: actualChatId, editedAt },
              "wa_message_edited"
            );
          } else if (applied?.missing) {
            // Edit raced ahead of the original row. Buffer it so the next
            // successful insert for the same id can apply the edit before
            // the bubble even paints — covers reconnect / history-set
            // backfill ordering.
            this._bufferPendingEdit(id, { chatId, text: newText, editedAt });
            this.log.info(
              { id, chatId, editedAt },
              "wa_message_edit_buffered"
            );
          } else if (applied?.stale) {
            // Already-applied or newer edit stored — drop silently.
            this.log.debug(
              { id, chatId, editedAt },
              "wa_message_edit_stale_ignored"
            );
          }
        } catch (e) {
          err = e?.message;
          this.log.warn(
            { err: e?.message, id, chatId },
            "wa_message_edit_apply_failed"
          );
        }
        editDebug({
          ts: Date.now(),
          sessionId: this.id,
          event: "edit-applied-from-update",
          id,
          chatId,
          newText,
          editedAt,
          applied: applied ? { text: applied.text, preview: applied.preview } : null,
          err,
        });
        continue;
      }

      let next;
      if (typeof u.update?.status === "number") next = u.update.status;
      else if (typeof u.update?.status === "string") {
        const map = {
          ERROR: 0,
          PENDING: 1,
          SERVER_ACK: 2,
          DELIVERY_ACK: 3,
          READ: 4,
          PLAYED: 5,
        };
        next = map[u.update.status];
      }
      if (typeof next !== "number") continue;
      // 1:1 receipt for an outgoing message: the chat IS the recipient and
      // Baileys puts the receipt's own time in messageTimestamp. Groups get
      // per-participant rows from message-receipt.update instead.
      // Fire-and-forget; recordReceipt never throws.
      if (next >= 3 && !chatId.endsWith("@g.us") && !isStatusJid(chatId)) {
        const at = Number(u.update?.messageTimestamp) * 1000 || Date.now();
        recordReceipt(
          this.id,
          chatId,
          id,
          chatId,
          next === 3 ? { deliveredAt: at } : next === 4 ? { readAt: at } : { playedAt: at }
        );
      }
      const changed = await updateMessageStatus(this.id, chatId, id, next);
      if (changed) {
        this.emit("message-update", { id, chatId, status: next });
        touchedChats.add(chatId);
      }
    }
    for (const id of touchedChats) this._emitChatDelta(id);
  }

  async _onReceiptUpdate(updates) {
    const touchedChats = new Set();
    // Our own devices also send receipts (read-self); they are not recipients.
    const selfJids = new Set(
      [bareJid(this.sock?.user?.id), bareJid(this.sock?.user?.lid)].filter(Boolean)
    );
    for (const u of updates) {
      const id = u.key?.id;
      const chatId = await this._resolveChatIdForUpdate(u.key);
      if (!chatId || !id) continue;
      const r = u.receipt || {};
      // Per-participant group receipt → "Message info" (Read by / Delivered
      // to). Stored under the PN when the LID mapping is already known; the
      // info route resolves any remaining LIDs. Fire-and-forget.
      const userJid = bareJid(r.userJid);
      if (chatId.endsWith("@g.us") && userJid && !selfJids.has(userJid)) {
        const recipient = userJid.endsWith("@lid")
          ? this.lidToPn.get(userJid) || userJid
          : userJid;
        recordReceipt(this.id, chatId, id, recipient, {
          deliveredAt: r.receiptTimestamp ? Number(r.receiptTimestamp) * 1000 : null,
          readAt: r.readTimestamp ? Number(r.readTimestamp) * 1000 : null,
          playedAt: r.playedTimestamp ? Number(r.playedTimestamp) * 1000 : null,
        });
      }
      const rType = r.type || r.readType;
      let inferred;
      if (r.playedTimestamp) inferred = 5;
      else if (r.readTimestamp || rType === "read" || rType === "read-self")
        inferred = 4;
      else if (r.receiptTimestamp || rType === "delivery") inferred = 3;
      else inferred = 3;
      const changed = await updateMessageStatus(this.id, chatId, id, inferred);
      if (changed) {
        this.emit("message-update", { id, chatId, status: inferred });
        touchedChats.add(chatId);
      }
    }
    for (const id of touchedChats) this._emitChatDelta(id);
  }

  async _onMessagesUpsert({ messages, type }) {
    // Fast loop — _persistIncomingMessage returns AFTER normalizing +
    // emitting the optimistic socket event, without waiting on any DB
    // write. The persistence + chat-delta + chat-list-broadcast all run
    // in setImmediate background promises started inside the helper.
    // Net effect: socket emit for message[0] happens within microseconds
    // of Baileys delivering the upsert batch, regardless of batch size
    // or current PG pool pressure.
    let emitted = 0;
    for (const m of messages) {
      const norm = await this._persistIncomingMessage(m, {
        source: "live",
        type,
      });
      if (norm) emitted++;
    }
    // INFO-level batch counter. Stays log-volume-safe (one line per Baileys
    // upsert batch, not per message). Verification harness aggregates these
    // to assert delivery from WA happened inside the close-reopen window.
    this.log.info(
      {
        count: messages?.length || 0,
        type,
        emitted,
      },
      "wa_messages_upsert"
    );
  }

  /**
   * Single persistence path for an incoming WAMessage.
   *
   * Plan #2 — every inbound message (live `messages.upsert` AND replay
   * `messaging-history.set`) routes through this function so extraction,
   * insertion, chat-row bump, and socket emit stay consistent. Dedup is
   * handled by the (session_id, chat_id, id) PK on `messages` plus the
   * `ON CONFLICT DO NOTHING` clause in `insertMessage`, so replaying the
   * same message on reconnect is a no-op.
   *
   * @param {*} rawMessage  Baileys WAMessage proto
   * @param {Object} opts
   * @param {"live"|"history"} opts.source  call site; gates expensive side
   *                                         effects (group metadata fetch)
   *                                         that don't make sense in batch
   *                                         replay.
   * @param {string}  opts.type     Baileys upsert type ("notify"/"append"/…)
   *                                — drives unread counter on live messages.
   * @param {boolean} opts.emit     true → fan out the "message" socket event.
   * @param {boolean} opts.bump     true → update chat last_ts/last_message.
   *                                History caller sets false and bumps the
   *                                latest message per chat once at the end
   *                                so out-of-order replays don't clobber a
   *                                newer last_ts.
   * @param {boolean} opts.incUnread  Override the unread-increment decision.
   * @returns {Object|null}  Normalized row on insert, null on skip
   *                         (duplicate, status broadcast, protocol-only).
   */
  async _persistIncomingMessage(rawMessage, opts = {}) {
    const { source = "live", type, emit = true, bump = true, incUnread } = opts;

    // Capture the per-message secret (rides in messageContextInfo on the
    // ORIGINAL message) so a later `secretEncryptedMessage` edit targeting
    // this id can be decrypted. Cheap, runs for every message.
    this._cacheMessageSecret(rawMessage);

    // ----- Reaction interception -----
    // Reaction messages used to fall into SKIP_MESSAGE_KEYS and silently drop.
    // Now we intercept them BEFORE _normalize so the emoji/retract is folded
    // into the target message's `reactions` JSONB and the wa:<sessionId> room
    // gets a message-update event. Reactions don't create their own message
    // row.
    // DEBUG: dump every upsert envelope shape so we can see what edits
    // look like on this Baileys build. Always-on for diagnostics; remove
    // once edit handling is proven stable.
    editDebug({
      ts: Date.now(),
      sessionId: this.id,
      event: "messages.upsert",
      key: rawMessage?.key,
      messageKeys: Object.keys(rawMessage?.message || {}),
      hasProtocol: !!rawMessage?.message?.protocolMessage,
      hasEditedWrapper: !!rawMessage?.message?.editedMessage,
      protocolType: rawMessage?.message?.protocolMessage?.type,
      protocolMessage: rawMessage?.message?.protocolMessage,
      editedMessage: rawMessage?.message?.editedMessage,
      // Newer WA builds wrap edits inside `secretEncryptedMessage`. Dump
      // its full shape on every occurrence so we can confirm the inner
      // path Baileys exposes (encrypted blob vs already-decrypted .message
      // carrying protocolMessage / editedMessage). Used by Step 0 of the
      // edit-fix runbook in whatsapp-edited-message-fix.md.
      hasSecretEncrypted: !!rawMessage?.message?.secretEncryptedMessage,
      secretEncryptedMessage: rawMessage?.message?.secretEncryptedMessage,
    });

    // ----- Encrypted-edit recovery (Baileys 6.7+ / 7.0 + WA 2024+ groups) -----
    // Newer WhatsApp builds wrap edits inside a `secretEncryptedMessage`
    // envelope tagged `secretEncType: MESSAGE_EDIT` (proto enum value 2).
    // Baileys 7.0.0-rc13 exposes the envelope but ships NO decryptor for
    // the encPayload, so the new text never reaches our handler through
    // the standard protocolMessage path.
    //
    // Workaround that requires zero crypto: when the envelope arrives we
    // know `targetMessageKey.id` — the ORIGINAL message id. Trigger a
    // targeted `fetchMessageHistory` for that chat with the original as
    // anchor. WhatsApp's server returns the LATEST form of each message,
    // which means the page will carry the edited text. That page comes
    // back via `messaging-history.set` → `_persistIncomingMessage` →
    // `insertMessage`, which already detects same-id-different-text and
    // returns `{ edited: true }`. `_persistInBackground` then emits the
    // existing `message-update` event and the bubble swaps in place.
    //
    // No new logic added downstream — we just kick the request that
    // gives the existing pipeline the data it needs.
    const secretEnv = rawMessage?.message?.secretEncryptedMessage;
    const isSecretEdit =
      secretEnv &&
      (secretEnv.secretEncType === 2 ||
        secretEnv.secretEncType === "MESSAGE_EDIT");
    if (isSecretEdit) {
      // Edits to our OWN messages (and some group edits) arrive here wrapped
      // in `secretEncryptedMessage` (secretEncType=MESSAGE_EDIT). Baileys
      // 7.0.0-rc13 ships no decryptor. Re-requesting the original via
      // requestPlaceholderResend was tried and WhatsApp returns NOT_FOUND,
      // so the only path to the edited text is decrypting `encPayload`
      // in-process using the ORIGINAL message's messageSecret — handled by
      // applySecretEdit() below when the secret is available.
      const targetKey = secretEnv.targetMessageKey || {};
      const applied = await this._applySecretEdit(secretEnv, rawMessage).catch(
        (e) => {
          this.log.warn(
            { err: e?.message, targetId: targetKey.id },
            "wa_secret_edit_decrypt_failed"
          );
          return null;
        }
      );
      editDebug({
        ts: Date.now(),
        sessionId: this.id,
        event: "secret-edit",
        targetId: targetKey.id,
        remoteJid: targetKey.remoteJid || rawMessage.key?.remoteJid,
        applied: applied || null,
      });
      if (!applied?.applied) {
        this.log.info(
          {
            targetId: targetKey.id,
            remoteJid: targetKey.remoteJid || rawMessage.key?.remoteJid,
            reason: applied?.reason || "decrypt_unavailable",
          },
          "wa_secret_edit_unsupported"
        );
      }
      // Never persist the encrypted envelope itself as a message row.
      return null;
    }

    // ----- Pin / unpin (side effect only) -----
    // Records the pin state; the envelope goes on through the pipeline so the
    // "[pinned a message]" line still lands in the chat.
    void this._applyInboundPin(rawMessage);

    // ----- Edit interception (protocolMessage path) -----
    // WhatsApp edits arrive as a fresh WAMessage carrying a protocolMessage
    // with type=MESSAGE_EDIT. The new text + the ORIGINAL message id live
    // inside that envelope. We patch the original row's text + record the
    // edit timestamp into raw_message JSONB (no schema change), then emit
    // `message-update` so connected clients swap the bubble text in place.
    // No new row is inserted — same id, same reactions, same replies.
    const editPayload = extractProtocolEdit(rawMessage);
    if (editPayload) {
      let chatId = null;
      let applied = null;
      let err = null;
      try {
        chatId = await this._resolveChatIdForUpdate(rawMessage.key);
        if (chatId) {
          applied = await applyMessageEdit(
            this.id,
            chatId,
            editPayload.targetId,
            editPayload.text,
            editPayload.editedAt
          );
          if (applied?.applied) {
            // Use the chat_id the UPDATE actually matched against —
            // applyMessageEdit returns it from its RETURNING clause and
            // may differ from the input chatId when the chat-id-agnostic
            // fallback fires (e.g. @lid vs @s.whatsapp.net).
            const actualChatId = applied.chat_id || chatId;
            this.emit("message-update", {
              id: editPayload.targetId,
              chatId: actualChatId,
              text: applied.text,
              preview: applied.preview,
              editedAt: editPayload.editedAt,
            });
            this.log.info(
              { id: editPayload.targetId, chatId: actualChatId, editedAt: editPayload.editedAt },
              "wa_message_edited"
            );
          } else if (applied?.missing) {
            this._bufferPendingEdit(editPayload.targetId, {
              chatId,
              text: editPayload.text,
              editedAt: editPayload.editedAt,
            });
            this.log.info(
              { id: editPayload.targetId, chatId, editedAt: editPayload.editedAt },
              "wa_message_edit_buffered"
            );
          } else if (applied?.stale) {
            this.log.debug(
              { id: editPayload.targetId, chatId, editedAt: editPayload.editedAt },
              "wa_message_edit_stale_ignored"
            );
          }
        }
      } catch (e) {
        err = e?.message;
        this.log.warn(
          { err: e?.message, targetId: editPayload.targetId },
          "wa_message_edit_apply_failed"
        );
      }
      editDebug({
        ts: Date.now(),
        sessionId: this.id,
        event: "edit-applied-from-upsert",
        targetId: editPayload.targetId,
        text: editPayload.text,
        editedAt: editPayload.editedAt,
        chatId,
        applied: applied ? { text: applied.text, preview: applied.preview } : null,
        err,
      });
      return null;
    }

    // ----- Revoke interception (delete-for-everyone) -----
    // A user (either party) deleting a message on WhatsApp arrives as a fresh
    // WAMessage carrying a protocolMessage type=REVOKE that points at the
    // original id. We do NOT remove the row — we stamp deleted_for_everyone_at
    // so the bubble keeps showing the original content with a "deleted" tag,
    // then emit `message-update`. The revoke envelope has no user content and is
    // skipped by _normalize anyway, so we return early. Match by (session_id,id)
    // because the revoke's remoteJid form can differ from the stored chat_id
    // (LID vs PN); RETURNING gives the row's real chat_id for the emit.
    const revokePayload = extractProtocolRevoke(rawMessage);
    if (revokePayload) {
      try {
        const chatId = await this._resolveChatIdForUpdate(rawMessage.key);
        const { rows } = await pool.query(
          `UPDATE messages
              SET deleted_for_everyone_at = $2
            WHERE session_id = $1 AND id = $3
              AND deleted_for_everyone_at IS NULL
            RETURNING chat_id`,
          [this.id, revokePayload.revokedAt, revokePayload.targetId]
        );
        if (rows.length) {
          const actualChatId = rows[0].chat_id || chatId;
          this.emit("message-update", {
            id: revokePayload.targetId,
            chatId: actualChatId,
            deletedForEveryoneAt: revokePayload.revokedAt,
          });
          this.log.info(
            { id: revokePayload.targetId, chatId: actualChatId },
            "wa_message_revoked"
          );
        }
      } catch (e) {
        this.log.warn(
          { err: e?.message, targetId: revokePayload.targetId },
          "wa_message_revoke_apply_failed"
        );
      }
      return null;
    }

    const reactPayload = unwrapReaction(rawMessage);
    if (reactPayload) {
      // For self-reactions (fromMe=true echoes of our own outbound react)
      // Baileys leaves `key.participant` empty, so unwrapReaction returned
      // sender=null. But the outbound apply path keys the entry by
      // `sock.user.id`. If the echo lands with sender=null, the
      // sender-keyed dedup inside applyReaction can't collapse the
      // round-trip into one row and the bubble shows `👍 2` after a
      // single self-react. Pin the echo's sender to the same id our
      // outbound apply used so the filter matches and the duplicate is
      // dropped.
      const echoSender =
        reactPayload.sender ||
        (rawMessage?.key?.fromMe ? this.sock?.user?.id || null : null);
      try {
        const next = await applyReaction(this.id, reactPayload.chatId, reactPayload.targetId, {
          emoji: reactPayload.emoji,
          sender: echoSender,
          ts: reactPayload.ts,
        });
        if (next) {
          // Use the chat_id the UPDATE actually matched against — when
          // the inbound reaction's `r.key.remoteJid` is the LID form but
          // the stored row lives at `<pn>@s.whatsapp.net`, the route
          // param chat_id no longer matches what connected clients have
          // open. Emitting with `actualChatId` ensures the bubble in the
          // user's currently-viewed chat receives the update.
          const emitChatId = next._chatId || reactPayload.chatId;
          this.emit("message-update", {
            id: reactPayload.targetId,
            chatId: emitChatId,
            reactions: next,
          });
          this.log.info(
            {
              msgId: reactPayload.targetId,
              chatId: emitChatId,
              count: next.length,
              emoji: reactPayload.emoji || "(retract)",
              sender: reactPayload.sender,
            },
            "wa_reaction_inbound_emitted"
          );
        } else {
          this.log.warn(
            { msgId: reactPayload.targetId, chatId: reactPayload.chatId },
            "wa_reaction_target_not_found"
          );
        }
      } catch (e) {
        this.log.debug(
          { err: e?.message, msgId: reactPayload.targetId },
          "reaction_apply_failed"
        );
      }
      return null;
    }

    // Latency budget for the perceived <500ms target:
    //   t0   wa_received_ts   — Baileys handler entry
    //   t1   socket_emit_ts   — bubble pushed to every connected client
    //   t2   db_write_ts      — INSERT + chat bump committed
    //
    // Strategy: minimize (t1 - t0). _normalize is in-memory only (Map
    // lookups + protobuf unwrap), so it stays on the critical path. The
    // entire DB write surface — insertMessage, bumpChatFromMessage,
    // groupMetadata refresh, contacts upsert, chat-delta + chat-list
    // broadcast, eager media — moves into a background promise that
    // fires immediately after the emit.
    //
    // Trade-off: a backend crash in the (t1, t2) window leaves a row
    // emitted but not persisted. After reconnect, useMessages refetches
    // from REST and the row disappears for ~seconds until the DLQ replay
    // (if any) lands. Acceptable for the latency win — the alternative
    // is a 500ms-plus delay before EVERY message renders.
    const t0 = Date.now();

    let norm;
    try {
      norm = await this._normalize(rawMessage);
    } catch (e) {
      // _normalize never throws today, but defensively route to DLQ if
      // it ever does — the raw Baileys envelope is still recoverable.
      this.log.error(
        { err: e?.message, waMessageId: rawMessage?.key?.id },
        "wa_normalize_threw"
      );
      await writeToDlq({ sessionId: this.id, rawMessage, error: e });
      return null;
    }

    if (!norm) {
      // DEBUG: hot path. Only emits when LOG_LEVEL=debug. Reasons include
      // status broadcast, @lid/@bot JID, protocol/system message,
      // deviceSentMessage wrapper that recursed empty.
      this.log.debug(
        { id: rawMessage?.key?.id, reason: "normalize_skip", source },
        "wa_message_skipped"
      );
      return null;
    }

    // -------- Portal attribution attach (single source of truth) --------
    //
    // Outgoing rows that originated from a portal send route arrive here
    // via the Baileys echo. The send route already registered the
    // resolved profile keyed by msgId in the pendingAttribution registry,
    // so we overwrite the Baileys-derived senderName (which is the
    // operator phone's own pushName, useless to operators) with the
    // portal user's display name + role + id. Effect: attribution is
    // baked into the row on the very first insert (no race with the
    // post-hoc UPDATE), and the sanitised emit carries the name so
    // connected clients render "Admin"/"<Name>" instantly.
    //
    // Skipped for incoming rows entirely; portal attribution only
    // applies to fromMe.
    if (norm.fromMe) {
      const attribution = consumePendingAttribution(norm.id);
      if (attribution) {
        norm.senderId = attribution.userId || null;
        norm.senderRole = attribution.role || null;
        // Portal display name wins over the Baileys-derived pushName so
        // ChatPanel's portalSenderLabel renders the operator, not "+phone".
        norm.senderName = attribution.displayName || norm.senderName || null;
      }
    }

    // -------- Optimistic emit (BEFORE any DB write) --------
    //
    // mergeIncoming in the frontend dedupes by message id, so if the
    // same WAMessage arrives a second time (history-set replay, manual
    // sync, DLQ replay) the React state ignores the duplicate. The
    // insertMessage `ON CONFLICT DO NOTHING` clause likewise drops the
    // second insert. Optimistic emit is therefore safe against replays.
    let tEmit = null;
    if (emit) {
      tEmit = Date.now();
      const sanitized = this._sanitize(norm);
      // Resolve "@<digits>" mention tokens against the contacts table so the
      // socket bubble paints with real names instead of raw 15-digit LIDs.
      // Failure must NOT block the emit — DLQ/optimistic-emit invariants
      // require this branch to always send a frame even when the DB is
      // momentarily unreachable.
      try {
        sanitized.mentions = await resolveMentionsForText(
          this.id,
          sanitized.text,
          sanitized.chatId
        );
      } catch (e) {
        sanitized.mentions = [];
        this.log.warn(
          { err: e?.message, msgId: norm.id },
          "wa_mentions_resolve_failed"
        );
      }
      // Emit BOTH event names. `message` is the legacy event every existing
      // hook (`useMessages`, useSocketEvent inside ChatPanel) listens for;
      // `new_message` is the canonical name per the support-portal spec and
      // is what new code should subscribe to. mergeIncoming on the frontend
      // dedupes by message id, so a tab listening to both names renders
      // exactly one bubble. Cheap to emit twice — same socket frame.
      this.emit("message", sanitized);
      this.emit("new_message", sanitized);
      // DEBUG: paired with `wa_message_latency` so verification harness
      // can confirm both halves (emit + persist) for each id.
      this.log.debug(
        {
          id: norm.id,
          chatId: norm.chatId,
          source,
          emit_latency_ms: tEmit - t0,
        },
        "socket_emit_success"
      );
      // NOTE: the chat bubble (`message`/`new_message`) is emitted optimistically
      // here for instant render. The `new_notification` chime/popup is NOT — it
      // fires from _persistInBackground only after the row is confirmed inserted,
      // so a duplicate / history-replay / reconnect-replay can never alert.
    }

    // -------- Background persistence --------
    //
    // setImmediate yields back to the Baileys event loop iteration so a
    // burst of upserts doesn't queue N microtasks on the same tick. The
    // background promise is fire-and-forget; any failure routes to DLQ.
    setImmediate(() => {
      this._persistInBackground(rawMessage, norm, {
        source,
        type,
        emit,
        bump,
        incUnread,
        t0,
        tEmit,
      }).catch((e) => {
        this.log.error(
          { err: e?.message, msgId: norm.id },
          "wa_persist_background_failed"
        );
      });
    });

    return norm;
  }

  /**
   * Off-critical-path persistence. Runs AFTER the optimistic socket emit
   * so user-perceived latency is bounded by `_normalize` + one socket
   * write, not by DB roundtrips or Baileys group-metadata fetches.
   *
   * Failure modes:
   *   * insertMessage / bumpChatFromMessage throws (DB down) → writeToDlq
   *     with the raw Baileys envelope. Periodic DLQ drain replays.
   *   * dedupe skip (ON CONFLICT) → returns early. No metrics logged
   *     for duplicates so the latency histogram stays clean.
   */
  async _persistInBackground(rawMessage, norm, opts) {
    const { source, type, emit, bump, incUnread, t0, tEmit } = opts;
    let tDb = null;

    try {
      const result = await insertMessage(this.id, norm);
      if (!result) {
        // DEBUG: hot path. Expected during reconnect/history replay.
        this.log.debug(
          { id: norm.id, chatId: norm.chatId, source },
          "wa_message_duplicate"
        );
        return;
      }
      // Same-id-different-text upsert = WhatsApp edit re-delivered through
      // the normal upsert channel. Emit message-update so the bubble swaps
      // in place + skip the notification path (edits never alert).
      if (result.edited) {
        const editedAt = Date.now();
        this.emit("message-update", {
          id: norm.id,
          chatId: norm.chatId,
          text: result.text,
          preview: result.preview,
          editedAt,
        });
        // Refresh chat-list preview if this was the latest message.
        try {
          await pool.query(
            `UPDATE chats
                SET last_message = $4
              WHERE session_id = $1 AND id = $2 AND last_msg_id = $3`,
            [this.id, norm.chatId, norm.id, result.preview]
          );
        } catch {}
        this._emitChatDelta(norm.chatId).catch(() => {});
        this.log.info(
          { id: norm.id, chatId: norm.chatId, editedAt },
          "wa_message_edited_via_upsert"
        );
        return;
      }
      // Flush any edit that arrived for this id BEFORE the original row
      // landed (rare reconnect / history-set race). Applies the buffered
      // text + editedAt now that the row exists; emits message-update so
      // connected clients swap the bubble in place. Idempotent — the
      // applyMessageEdit guard rejects stale/duplicate edits.
      await this._flushPendingEdit(norm.id, norm.chatId);
      tDb = Date.now();

      // Notification decision + emit + structured logging. Placed AFTER the
      // dedup guard so `new_notification` fires exactly once per genuinely-new
      // message — duplicates, history sync, and reconnect/DLQ replays return
      // above and never alert. Trigger rules ("live notify, not fromMe") live
      // in backend/src/notifications/service.js. The bubble already rendered
      // optimistically in _persistIncomingMessage, so this ~1ms-later emit
      // doesn't affect perceived message latency.
      maybeEmitNotification(this, norm, { source, type });

      // DEBUG: hot path. One line per persisted message.
      this.log.debug(
        {
          id: norm.id,
          chatId: norm.chatId,
          type: norm.type,
          fromMe: norm.fromMe,
          source,
        },
        "wa_message_persisted"
      );

      this.messagesPersistedTotal++;
      this.lastMessageAt = tDb;

      // Group metadata refresh + push-name freshening (live only).
      if (source === "live") {
        const isGroup = norm.chatId.endsWith("@g.us");
        if (isGroup) {
          try {
            const meta = await this.sock?.groupMetadata?.(norm.chatId);
            if (meta?.subject)
              await updateChatName(this.id, norm.chatId, meta.subject);
          } catch {}
          // Freeze the participant's pushName under their JID (phone OR lid),
          // NOT the group JID, so later messages from them — including history
          // rows with no pushName — resolve to a name instead of the system
          // fallback. Only fill when we have no higher-priority name cached
          // (saved/custom names set via _applySavedContacts / rename win).
          if (
            norm.pushName &&
            norm.sender &&
            norm.sender !== norm.chatId &&
            !this.contactNames.has(norm.sender)
          ) {
            this.contactNames.set(norm.sender, norm.pushName);
            upsertContactPushName(this.id, norm.sender, norm.pushName).catch(
              (e) =>
                this.log.error(
                  { err: e?.message, sender: norm.sender },
                  "group_participant_pushname_failed"
                )
            );
          }
        } else if (norm.pushName && !norm.fromMe) {
          // Only the contact's own messages name them. A message the company
          // sent (from the portal or its phone) carries the COMPANY's own
          // profile name, which used to overwrite the customer's push_name and
          // chat name (5 contacts renamed "New" on the dev box, 2026-11-10).
          upsertContactPushName(this.id, norm.chatId, norm.pushName).catch(
            (e) =>
              this.log.error(
                { err: e?.message, chatId: norm.chatId },
                "upsertContactPushName_failed"
              )
          );
          if (!this.savedNames.has(norm.chatId)) {
            await updateChatName(this.id, norm.chatId, norm.pushName);
          }
        }
      }

      // Chat preview bump. Out-of-order safe via GREATEST guard in SQL.
      if (bump) {
        const inc =
          incUnread !== undefined
            ? incUnread
            : !norm.fromMe && type === "notify";
        await bumpChatFromMessage(this.id, norm, { incUnread: inc });
      }

      // Chat-list bump for the row we just updated. Live emits only;
      // history-set sets emit:false and runs its own batch broadcast at
      // the end of the chunk to keep N-message bursts down to one fan-out.
      if (emit) {
        this._emitChatDelta(norm.chatId).catch(() => {});
        this._scheduleChatListBroadcast();
      }

      // Eager media download. Fire-and-forget; the helper has its own
      // per-session concurrency gate + in-flight dedupe.
      //
      // LIVE ROWS ONLY. History-sourced rows (`messaging-history.set`, i.e. a
      // manual resync/recover or a post-pair backfill) are deliberately
      // excluded: their media URLs are almost always past WhatsApp's ~14-day
      // TTL, so the fetch is doomed anyway, and a resync replays thousands of
      // rows at once. On 2026-08-17 one resync fired 285 doomed requests at
      // mmg.whatsapp.net in ~2min and the account was met with handshake
      // rejections (`wa_connection_close code:405`) for the next 71 minutes.
      // Media for a history row is still fetched lazily, on demand, by the
      // REST media routes — which is the right time to spend the request.
      if (
        source !== "history" &&
        !norm.fromMe &&
        !norm.mediaDownloaded &&
        EAGER_MEDIA_TYPES.has(norm.type)
      ) {
        const sock = this.sock;
        const reupload = sock?.updateMediaMessage?.bind(sock);
        downloadAndPersistMedia({
          sessionId: this.id,
          chatId: norm.chatId,
          msgId: norm.id,
          reuploadRequest: reupload,
        })
          .then((r) => {
            if (r && !r.error) this._emitChatDelta(norm.chatId);
          })
          .catch((e) =>
            this.log.error(
              { err: e?.message, msgId: norm.id, chatId: norm.chatId },
              "eager_media_failed"
            )
          );
      }

      // Group-participant avatar fetch — also fire-and-forget; the
      // helper has its own 24h freshness + in-flight dedupe.
      if (
        source === "live" &&
        !norm.fromMe &&
        typeof norm.chatId === "string" &&
        norm.chatId.endsWith("@g.us") &&
        norm.sender
      ) {
        const senderJid = normalizeUserJid(norm.sender);
        if (senderJid) {
          scheduleAvatarFetch({
            sock: this.sock,
            sessionId: this.id,
            jid: senderJid,
            chatJid: norm.chatId,
            io: this.io,
          });
        }
      }

      // 1-on-1 incoming: schedule contact-avatar fetch keyed on the chat
      // JID. `_onChatsUpsert` covers the FIRST time we discover a chat,
      // but if WhatsApp privacy was flipped open later (user un-blocks
      // photo) or our initial Baileys event raced ahead of the picture
      // being available, the 24h cache check inside scheduleAvatarFetch
      // will short-circuit unless something nudges the JID — every
      // inbound message is a cheap nudge.
      if (
        source === "live" &&
        !norm.fromMe &&
        typeof norm.chatId === "string" &&
        norm.chatId.endsWith("@s.whatsapp.net")
      ) {
        scheduleAvatarFetch({
          sock: this.sock,
          sessionId: this.id,
          jid: norm.chatId,
          chatJid: norm.chatId,
          io: this.io,
        });
      }

      // Latency metrics. Only logged for messages that actually emitted
      // (skip metrics on dedupe/skip so the histogram reflects user-
      // observable latency).
      if (tEmit !== null) {
        this.log.debug(
          {
            msgId: norm.id,
            chatId: norm.chatId,
            wa_received_ts: t0,
            socket_emit_ts: tEmit,
            db_write_ts: tDb,
            emit_latency_ms: tEmit - t0,
            db_latency_ms: tDb - tEmit,
            total_latency_ms: tDb - t0,
          },
          "wa_message_latency"
        );
      }
    } catch (e) {
      this.log.error(
        {
          err: e?.message,
          waMessageId: rawMessage?.key?.id,
          chatId: rawMessage?.key?.remoteJid,
          source,
        },
        "wa_persist_failed_writing_to_dlq"
      );
      await writeToDlq({
        sessionId: this.id,
        rawMessage,
        error: e,
      });
    }
  }

  /**
   * Manual history sweep across every anchored chat. For each chat with at
   * least one stored message, walks backward via `sock.fetchMessageHistory`
   * one page at a time until the oldest stored message is older than the
   * cutoff (`cutoffDays`) or the per-chat page cap is reached. Chats with no
   * stored anchor are skipped — Baileys requires a `{remoteJid,id,fromMe}`
   * pivot to walk from.
   *
   * Results stream back through the existing `messaging-history.set` handler;
   * the (session_id, chat_id, id) PK drops duplicates so retrying is safe.
   *
   * Idempotent against concurrent invocations: a second call returns 409
   * until the first completes.
   *
   * @param {Object}  opts
   * @param {number}  opts.cutoffDays      target window in days (default 7); pass 0 to disable
   * @param {number}  opts.perChat         page size for fetchMessageHistory (default 200, max 200)
   * @param {number}  opts.maxPagesPerChat hard cap per chat to bound runtime (default 10)
   * @param {number}  opts.throttleMs      delay between fetchMessageHistory calls (default 200)
   * @param {number}  opts.chats           positive = top-N by recency; 0 = all anchored (default 0)
   * @param {number}  opts.waitForLandMs   max wait per page for results to land in DB (default 3000)
   */
  async runManualSync(opts = {}) {
    if (!this.sock || !this.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    if (this._manualSyncRunning) {
      throw Object.assign(new Error("sync already running"), { status: 409 });
    }

    const cutoffDays = Math.max(0, Number(opts.cutoffDays ?? 7));
    const perChat = Math.max(1, Math.min(Number(opts.perChat) || 200, 200));
    const maxPagesPerChat = Math.max(1, Math.min(Number(opts.maxPagesPerChat) || 10, 50));
    const throttleMs = Math.max(0, Math.min(Number(opts.throttleMs) || 200, 5_000));
    const chatLimit = Math.max(0, Number(opts.chats) || 0);
    const waitForLandMs = Math.max(500, Math.min(Number(opts.waitForLandMs) || 3_000, 15_000));
    const cutoffTs = cutoffDays > 0 ? Date.now() - cutoffDays * 86_400_000 : null;

    this._manualSyncRunning = true;
    this._markSyncStart();
    this._currentSyncLogId = await startSyncLog(this.id, "manual").catch(() => null);

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    try {
      const { getAllChats, getOldestMessage } = await import("../../db.js");
      const allChats = (await getAllChats(this.id)).filter(
        (c) => !isStatusJid(c.id) && isIngestibleChatJid(c.id)
      );
      const candidates = chatLimit > 0 ? allChats.slice(0, chatLimit) : allChats;

      let scheduled = 0;
      let pagesIssued = 0;
      for (const c of candidates) {
        if (!this.sock || !this.connected) break;
        let oldest = await getOldestMessage(this.id, c.id).catch(() => null);
        if (!oldest) continue;
        scheduled++;

        for (let page = 0; page < maxPagesPerChat; page++) {
          if (!this.sock || !this.connected) break;
          if (cutoffTs != null && oldest.ts <= cutoffTs) break;
          const prevOldestTs = oldest.ts;
          try {
            await this.sock.fetchMessageHistory(
              perChat,
              { remoteJid: c.id, id: oldest.id, fromMe: !!oldest.fromMe },
              Math.floor(oldest.ts / 1000)
            );
            pagesIssued++;
          } catch (e) {
            this.log.debug(
              { chatId: c.id, page, err: e?.message },
              "fetch_history_page_failed"
            );
            break;
          }
          // Be polite to WA. Then poll the DB for the new oldest message that
          // _onHistorySet should have inserted. The poll bounds total wait so
          // a server that silently drops the request doesn't stall the sweep.
          await sleep(throttleMs);
          const pollStart = Date.now();
          let landed = null;
          while (Date.now() - pollStart < waitForLandMs) {
            landed = await getOldestMessage(this.id, c.id).catch(() => null);
            if (landed && landed.ts < prevOldestTs) break;
            await sleep(150);
          }
          if (!landed || landed.ts >= prevOldestTs) break; // no progress — server has nothing older
          oldest = landed;
        }

        await sleep(throttleMs); // gap before next chat
      }

      // Close the run window via the existing idle watchdog so any trailing
      // history-set chunks finish flushing before _markSyncComplete fires.
      this._armSyncIdleWatchdog();
      this.log.info(
        { scheduledChats: scheduled, pagesIssued, cutoffDays },
        "manual_sync_done"
      );
      return { ok: true, scheduledChats: scheduled, pagesIssued, cutoffDays };
    } catch (e) {
      if (this._currentSyncLogId) {
        finishSyncLog(this._currentSyncLogId, {
          status: "failed",
          error: e?.message || "sync failed",
        }).catch(() => {});
        this._currentSyncLogId = null;
      }
      this._manualSyncRunning = false;
      throw e;
    }
  }

  async _hydrateGroups() {
    if (!this.sock) return;
    const groups = await this.sock.groupFetchAllParticipating();
    let n = 0;
    for (const g of Object.values(groups)) {
      if (!g.id) continue;
      await setGroupChat(this.id, g.id, g.subject);
      this.groupCache.set(g.id, g);
      // The fetch already carries every member's LID + phone. Store it and
      // warm the LID→PN cache now, so Group Info and sender names don't wait
      // for the drawer's 6 h refresh or a `groups.update`.
      await upsertGroupMetadata(this.id, g).catch(() => {});
      this._indexGroupMetaParticipants(g.id, g);
      n++;
    }
    this._scheduleChatListBroadcast();
    this.log.debug({ groups: n }, "groups_hydrated");
  }

  async _forceContactSync() {
    if (!this.sock || typeof this.sock.resyncAppState !== "function") return;
    // Pull the full address book on connect. critical_* alone covers blocked
    // contacts + key pinning; regular_high / regular_low ship phone-book names
    // for everyone else. Without these two, only contacts the user has chatted
    // with show their saved name — explaining the "not all contacts syncing"
    // symptom.
    try {
      await this.sock.resyncAppState(
        ["critical_block", "critical_unblock_low", "regular_high", "regular_low"],
        true
      );
    } catch (e) {
      this.log.debug({ err: e?.message }, "force_contact_sync_failed");
    }
  }

  _scheduleChatListBroadcast() {
    this.chatListPending = true;
    if (this.chatListTimer) return;
    this.chatListTimer = setTimeout(async () => {
      this.chatListTimer = null;
      if (!this.chatListPending) return;
      this.chatListPending = false;
      try {
        const { getAllChats } = await import("../../db.js");
        const chats = (await getAllChats(this.id)).filter(
          (c) => !isStatusJid(c.id)
        );
        this.emit("chats", chats);
      } catch (e) {
        this.log.error({ err: e?.message }, "emit_chats_failed");
      }
    }, this.CHAT_LIST_DEBOUNCE_MS);
  }

  async _emitChatDelta(chatId) {
    if (!chatId || isStatusJid(chatId)) return;
    try {
      const row = await getChatById(this.id, chatId);
      if (!row) return;
      this.emit("chat:update", row);
    } catch (e) {
      this.log.error({ err: e?.message }, "chat_update_failed");
    }
  }

  /**
   * Normalize a Baileys WAMessage into the row shape we persist + emit.
   *
   * Handles three things that previously caused inbound messages to vanish
   * from the portal even though the phone showed them:
   *   1. LID remapping. If key.remoteJid is `<n>@lid`, look at key.senderPn
   *      for the real `<n>@s.whatsapp.net` JID and use that as the chat key.
   *      Cache the mapping for later chats.upsert remaps.
   *   2. Wrapper unwrapping. ephemeralMessage / viewOnceMessage{,V2} /
   *      documentWithCaptionMessage / editedMessage wrap the real content
   *      under `.message`. Unwrap before content-type detection.
   *   3. Protocol-message skipping. protocolMessage / reactionMessage /
   *      senderKeyDistributionMessage / pollUpdateMessage / messageContextInfo
   *      have no user-visible payload — return null so we don't insert
   *      "[unsupported message type]" rows that confuse the operator.
   */
  async _normalize(m) {
    if (!m?.message) {
      this.log.debug({ id: m?.key?.id }, "wa_normalize_skip_no_message");
      return null;
    }
    let chatId = m.key.remoteJid;
    if (isStatusJid(chatId)) {
      this.log.debug({ id: m.key.id, chatId }, "wa_normalize_skip_status_jid");
      return null;
    }

    // LID → PN remap for 1-on-1 chats. Groups stay on @g.us as-is.
    if (isLidJid(chatId)) {
      const pn = jidToPnFromKey(m.key) || this.lidToPn.get(chatId) || null;
      if (!pn) {
        this.log.debug(
          { id: m.key.id, chatId, senderPn: m.key.senderPn, participantPn: m.key.participantPn },
          "wa_normalize_skip_lid_unmapped"
        );
        return null;
      }
      this._cacheLid(chatId, pn);
      chatId = pn;
    }
    if (!isIngestibleChatJid(chatId)) {
      this.log.debug(
        { id: m.key.id, chatId },
        "wa_normalize_skip_non_ingestible_jid"
      );
      return null;
    }

    const fromMe = !!m.key.fromMe;
    const id = m.key.id;
    const ts = Number(m.messageTimestamp) * 1000 || Date.now();
    // Participant can also be a LID in groups; prefer the PN form if Baileys
    // provided one so contactNames lookups and DB rows stay consistent.
    let sender = m.key.participant || m.key.remoteJid;
    if (isLidJid(sender)) {
      // Resolution chain:
      //   1. live message fields (Baileys' authoritative source)
      //   2. session-global lidToPn LRU (hot path)
      //   3. per-chat durable map seeded from group_metadata at boot AND
      //      refreshed on every group-meta event (correctness backstop —
      //      survives reboot via the warmer, disambiguates LIDs that map to
      //      different PNs across groups)
      const pPn =
        m.key.participantAlt ||
        m.key.participantPn ||
        m.key.senderPn ||
        this.lidToPn.get(sender) ||
        this._groupParticipantPn.get(chatId)?.get(sender) ||
        null;
      if (pPn && pPn.endsWith("@s.whatsapp.net")) {
        this._cacheLid(sender, pPn);
        this._cacheGroupParticipantPn(chatId, sender, pPn);
        sender = pPn;
      }
    }
    const pushName = m.pushName || "";
    // Order mirrors the read path's COALESCE exactly (admin rename -> the
    // person's OWN WhatsApp profile name -> the phone's address-book name).
    // `contactNames` is the saved-name map, so it now ranks BELOW pushName.
    // Keep these two in lockstep: if they diverge, a live bubble paints a
    // different name than the REST refetch of the same row.
    // The read path's COALESCE guards every contacts lookup with
    // `jid <> chat_id`. That guard matters: when a group-history row arrives
    // with no participant in the payload, `sender` falls back to the GROUP's
    // own jid, and `contactNames.get(sender)` then resolves the group's
    // SUBJECT — so the group "speaks" as one of its own members. REST returns
    // NULL for that shape; this path had no such guard, so it both emitted
    // and PERSISTED the group name as the author (4,104 rows by 2026-09-18).
    // Any real pushName is still kept in its own `push_name` column, so
    // nulling here loses no information.
    // Scoped to GROUPS deliberately: in a 1-on-1 chat there is no participant
    // field, so `sender` is legitimately equal to `chatId` for every inbound
    // DM. An unscoped check would blank the sender name on all direct
    // messages. Only a group can have a participant that is the chat itself,
    // and only there is the value wrong.
    const senderIsChatItself = chatId.endsWith("@g.us") && sender === chatId;
    const senderName = senderIsChatItself
      ? null
      : this._customNames.get(sender) || pushName || this.contactNames.get(sender) || null;
    // Mirror the REST read's `sender_is_saved` on the LIVE path: true when the
    // sender has a real saved identity (admin custom OR address-book/verified/
    // notify name), NOT merely a Baileys push_name. The frontend gates the
    // clean-name-vs-"+phone ~pushName" bubble header on this flag (Issue #4),
    // so without it a live message from a renamed member showed the number
    // until refresh. _customNames = admin renames, savedNames = saved/verified/
    // notify — exactly the columns the REST expression checks. The REST read
    // also matches a contact row by PHONE (`ctp`), which is how a member whose
    // saved name sits on their LID row reads as saved after a refresh; the
    // `_pnToLid` alias is the live equivalent of that phone match.
    const senderLid = this._pnToLid.get(sender);
    const senderIsSaved = !senderIsChatItself && !!(
      this._customNames.get(sender) ||
      this.savedNames.get(sender) ||
      (senderLid && (this._customNames.get(senderLid) || this.savedNames.get(senderLid)))
    );

    // Group sender-resolution trace. True system events (join/leave/subject/
    // encryption) are dropped earlier (SKIP_MESSAGE_KEYS / unwrap-null), so a
    // group message reaching here ALWAYS has a real participant and must never
    // be mislabeled "WhatsApp System". [GROUP_FALLBACK_USED] is WARN because an
    // unresolved participant is a real data gap worth surfacing at info level.
    if (chatId.endsWith("@g.us")) {
      const participant = m.key.participant || null;
      this.log.debug(
        { id, chatId, participant, sender, lid: isLidJid(participant) },
        "[GROUP_PARTICIPANT_FOUND]"
      );
      if (senderName) {
        this.log.debug(
          {
            id,
            sender,
            senderName,
            source: this.contactNames.get(sender) ? "contact" : "pushName",
          },
          "[GROUP_SENDER_RESOLVED]"
        );
      } else {
        this.log.warn(
          { id, chatId, sender, participant, hadPushName: !!pushName },
          "[GROUP_FALLBACK_USED]"
        );
      }
    }

    const inner = unwrapMessage(m.message);
    if (!inner || typeof inner !== "object") {
      this.log.debug(
        { id: m.key.id, chatId, outerKeys: Object.keys(m.message || {}) },
        "wa_normalize_skip_unwrap_null"
      );
      return null;
    }
    // Drop protocol/system payloads — nothing to render and they pollute the
    // chat panel as "[unsupported]" rows when stored.
    const keys = Object.keys(inner).filter((k) => inner[k] != null);
    if (keys.length === 0) {
      this.log.debug(
        { id: m.key.id, chatId, allKeys: Object.keys(inner) },
        "wa_normalize_skip_empty_inner"
      );
      return null;
    }
    if (keys.every((k) => SKIP_MESSAGE_KEYS.has(k))) {
      this.log.debug(
        { id: m.key.id, chatId, keys },
        "wa_normalize_skip_all_keys_skipped"
      );
      return null;
    }

    let type = "text";
    let text = "";
    let mimetype = null;
    let filename = null;
    let hasMedia = false;

    if (inner.conversation) {
      text = inner.conversation;
    } else if (inner.extendedTextMessage) {
      text = inner.extendedTextMessage.text || "";
    } else if (inner.imageMessage) {
      type = "image";
      text = inner.imageMessage.caption || "";
      mimetype = inner.imageMessage.mimetype;
      hasMedia = true;
    } else if (inner.videoMessage) {
      type = "video";
      text = inner.videoMessage.caption || "";
      mimetype = inner.videoMessage.mimetype;
      hasMedia = true;
    } else if (inner.documentMessage) {
      type = "document";
      filename = inner.documentMessage.fileName || "file";
      text = inner.documentMessage.caption || "";
      mimetype = inner.documentMessage.mimetype;
      hasMedia = true;
    } else if (inner.audioMessage) {
      type = "audio";
      mimetype = inner.audioMessage.mimetype;
      hasMedia = true;
      // Baileys exposes durationSeconds as a plain Number — surface for
      // the scrubber UI. PTT vs background music is distinguishable by
      // `inner.audioMessage.ptt` but we don't currently render either
      // differently.
      var _audioDuration = Number(inner.audioMessage.seconds || inner.audioMessage.duration || 0) || null;
    } else if (inner.stickerMessage) {
      type = "sticker";
      hasMedia = true;
    } else if (inner.locationMessage || inner.liveLocationMessage) {
      const loc = inner.locationMessage || inner.liveLocationMessage;
      text = loc?.name
        ? `[location] ${loc.name}`
        : `[location] ${loc?.degreesLatitude ?? "?"}, ${loc?.degreesLongitude ?? "?"}`;
    } else if (inner.contactMessage) {
      text = `[contact] ${inner.contactMessage.displayName || ""}`.trim();
    } else if (inner.contactsArrayMessage) {
      const n = inner.contactsArrayMessage.contacts?.length || 0;
      text = `[contacts × ${n}]`;
    } else if (inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3) {
      const poll = inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3;
      text = `[poll] ${poll?.name || ""}`.trim();
    } else if (inner.buttonsResponseMessage) {
      text = inner.buttonsResponseMessage.selectedDisplayText || "[button response]";
    } else if (inner.listResponseMessage) {
      text = inner.listResponseMessage.title || "[list response]";
    } else if (inner.templateButtonReplyMessage) {
      text = inner.templateButtonReplyMessage.selectedDisplayText || "[template reply]";
    } else if (inner.albumMessage) {
      // Album = parent stub announcing N child media messages that arrive
      // separately. The children render fine on their own; the parent is
      // just a header that says "N items". Persist a short preview so the
      // chat list bumps and the album shows up in history.
      const expected = inner.albumMessage.expectedImageCount
        || inner.albumMessage.expectedVideoCount
        || inner.albumMessage.expectedMessageCount
        || 0;
      text = expected ? `[album × ${expected}]` : "[album]";
    } else if (inner.callLogMessage || inner.scheduledCallCreationMessage) {
      // Missed / scheduled call rows from WhatsApp. Baileys exposes call
      // type + isVideo on callLogMessage; we surface a short label so the
      // bubble shows "Voice call" / "Video call" instead of the unhelpful
      // unsupported placeholder.
      const cl =
        inner.callLogMessage || inner.scheduledCallCreationMessage;
      const isVideo = !!cl?.isVideo;
      const callType = cl?.callOutcome || cl?.callType || "";
      const verb = isVideo ? "Video call" : "Voice call";
      text =
        callType && /missed|silenced|rejected/i.test(String(callType))
          ? `[${verb} — missed]`
          : `[${verb}]`;
    } else if (inner.groupInviteMessage) {
      // Tap-to-join link forwarded into a chat. Group subject is on the
      // payload; falling back to a generic label when absent.
      const subject = inner.groupInviteMessage.groupName || "group";
      text = `[group invite] ${subject}`.trim();
    } else if (inner.productMessage) {
      // WhatsApp Business catalog product card.
      const title = inner.productMessage.product?.title || "product";
      text = `[product] ${title}`.trim();
    } else if (inner.orderMessage) {
      // WhatsApp Business order card.
      const title = inner.orderMessage.orderTitle || "order";
      const count = inner.orderMessage.itemCount;
      text = count != null ? `[order] ${title} × ${count}` : `[order] ${title}`;
    } else if (inner.paymentInfo || inner.sendPaymentMessage || inner.requestPaymentMessage) {
      // Payment request / sent payment / receipt.
      text = "[payment]";
    } else if (inner.interactiveMessage || inner.interactiveResponseMessage) {
      // Interactive button / list message + the customer's tap response.
      const body =
        inner.interactiveMessage?.body?.text ||
        inner.interactiveResponseMessage?.body?.text ||
        "";
      text = body ? `[interactive] ${body}` : "[interactive]";
    } else if (inner.eventMessage) {
      // Calendar event share (WhatsApp Communities).
      const name = inner.eventMessage.name || "event";
      text = `[event] ${name}`.trim();
    } else if (inner.pinInChatMessage) {
      // Pin-message system event. An unpin leaves no line in the chat, as on
      // WhatsApp; _applyInboundPin has already recorded it.
      const pinType = inner.pinInChatMessage.type;
      if (pinType === 2 || pinType === "UNPIN_FOR_ALL") return null;
      text = "[pinned a message]";
    } else if (inner.keepInChatMessage) {
      // Keep-once notice — fires when a member keeps a disappearing message.
      text = "[kept a disappearing message]";
    } else if (inner.newsletterAdminInviteMessage) {
      const name = inner.newsletterAdminInviteMessage.newsletterName || "newsletter";
      text = `[newsletter invite] ${name}`.trim();
    } else if (inner.commentMessage) {
      const body = inner.commentMessage?.message?.conversation || "";
      text = body ? `[comment] ${body}` : "[comment]";
    } else if (inner.botInvokeMessage || inner.encReactionMessage) {
      // Bot invocation / encrypted reaction (rare admin/system events).
      text = "[system message]";
    } else {
      // Unknown but non-skip type — log once for diagnostics, then drop
      // the row. Previously we persisted "[unsupported message type]"
      // so the chat list still bumped, but those placeholders showed up
      // as ghost bubbles (most often from protocol MESSAGE_EDIT envelopes
      // that arrived without being recognised — those are now caught by
      // the edit interception in `_persistIncomingMessage` and the
      // `_onMessagesUpdate` edit handler, so this branch should be rare).
      const unknown = keys.find((k) => !SKIP_MESSAGE_KEYS.has(k));
      this.log.debug(
        { kind: unknown, id: m.key?.id, chatId, allKeys: keys },
        "wa_unknown_message_kind"
      );
      return null;
    }

    const preview = type === "text" ? text : `[${type}]${text ? " " + text : ""}`;
    const status = typeof m.status === "number" ? m.status : fromMe ? 1 : undefined;

    // Display-name resolution trace (DEBUG, hot path — mirrors wa_message_*).
    // `source` records which tier of the priority chain won so a "wrong name"
    // report can be triaged from logs without a repro.
    const fromContact = !!this.contactNames.get(sender);
    const nameSource = fromContact ? "contact" : pushName ? "pushName" : "none";
    if (fromContact) {
      this.log.debug({ id, sender, senderName }, "[CONTACT_RESOLVED]");
    }
    this.log.debug(
      { id, chatId, sender, senderName, source: nameSource, fromMe },
      "[DISPLAY_NAME_SELECTED]"
    );

    // Quoted reply extraction — Baileys stores the original message proto
    // inside contextInfo.quotedMessage. We persist a small snapshot so the
    // bubble can render a "reply to:" header without joining at read time.
    let quotedId = null;
    let quotedChatId = null;
    let quotedSender = null;
    let quotedPreview = null;
    let quotedType = null;
    const ctx =
      inner.extendedTextMessage?.contextInfo ||
      inner.imageMessage?.contextInfo ||
      inner.videoMessage?.contextInfo ||
      inner.documentMessage?.contextInfo ||
      inner.audioMessage?.contextInfo ||
      inner.stickerMessage?.contextInfo ||
      null;
    // Forwarded marker — Baileys sets contextInfo.isForwarded on the inner
    // message proto when the user (or our /messages/:id/forward route) sends
    // via `{ forward: WAMessage }`. Surface as a flat field so the socket
    // emit shape carries it on first paint; getMessages re-derives the same
    // bit from raw_message at REST refetch time.
    let isForwarded = !!ctx?.isForwarded;
    let forwardingScore = Number(ctx?.forwardingScore) || 0;
    if (ctx?.stanzaId && ctx?.quotedMessage) {
      quotedId = ctx.stanzaId;
      // "Reply privately" quotes a GROUP message from a 1:1 chat; WhatsApp
      // names that group in contextInfo.remoteJid. Only a group JID is taken:
      // a 1:1 remoteJid can be a LID / device form of this same chat, and a
      // status reply names status@broadcast, neither of which is a chat.
      quotedChatId =
        typeof ctx.remoteJid === "string" &&
        ctx.remoteJid.endsWith("@g.us") &&
        ctx.remoteJid !== chatId
          ? ctx.remoteJid
          : chatId;
      quotedSender = ctx.participant || null;
      const q = ctx.quotedMessage;
      if (q.conversation) {
        quotedType = "text";
        quotedPreview = q.conversation;
      } else if (q.extendedTextMessage?.text) {
        quotedType = "text";
        quotedPreview = q.extendedTextMessage.text;
      } else if (q.imageMessage) {
        quotedType = "image";
        quotedPreview = q.imageMessage.caption || "[image]";
      } else if (q.videoMessage) {
        quotedType = "video";
        quotedPreview = q.videoMessage.caption || "[video]";
      } else if (q.audioMessage) {
        quotedType = "audio";
        quotedPreview = "[voice message]";
      } else if (q.documentMessage) {
        quotedType = "document";
        quotedPreview = q.documentMessage.fileName || "[document]";
      } else if (q.stickerMessage) {
        quotedType = "sticker";
        quotedPreview = "[sticker]";
      } else {
        quotedType = "text";
        quotedPreview = "";
      }
      // Truncate long quote previews so they don't bloat each row.
      if (quotedPreview && quotedPreview.length > 200) {
        quotedPreview = quotedPreview.slice(0, 200) + "…";
      }
    }

    return {
      id,
      chatId,
      fromMe,
      sender,
      pushName,
      senderName,
      senderIsSaved,
      ts,
      type,
      text,
      mediaUrl: null,
      mimetype,
      filename,
      preview,
      status,
      // Persist inner for media rows (so eager-download has the proto) AND
      // for forwarded text rows (so getMessages' read-time JSON-path
      // subquery can resolve contextInfo.isForwarded → is_forwarded after
      // a refetch). Without the isForwarded branch the live socket emit
      // carries the flag but the 10-second poll overwrites it back to
      // false and the "↪ Forwarded" badge flickers off.
      rawMessage: (hasMedia || isForwarded) ? inner : null,
      mediaDownloaded: false,
      durationSeconds: typeof _audioDuration === "number" ? _audioDuration : null,
      quotedId,
      quotedChatId,
      quotedSender,
      quotedPreview,
      quotedType,
      isForwarded,
      forwardingScore,
    };
  }

  _sanitize(m) {
    const { rawMessage, ...rest } = m;
    return rest;
  }
}

/**
 * Process-wide manager. One Map<sessionId, WhatsAppSession>. All access to a
 * Baileys client routes through this object so the rest of the server never
 * touches a `sock` directly.
 */
class SessionManager {
  constructor() {
    this.sessions = new Map();
    // In-flight `start(sessionId)` promises. The sync `sessions.has()` check
    // alone is racy: two callers (watchdog reconnect + admin UI click) that
    // arrive while the map is empty both pass the check, both construct a
    // WhatsAppSession, and the second `sessions.set` overwrites the first
    // — leaving an orphan Baileys socket attached with no owner. We resolve
    // by remembering the in-flight Promise per sessionId so concurrent
    // callers share one boot.
    this._starting = new Map();
    this.io = null;
    this.onStatusChange = null;
  }

  setIO(io) {
    this.io = io;
  }
  setOnStatusChange(cb) {
    this.onStatusChange = cb;
  }

  get(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  has(sessionId) {
    return this.sessions.has(sessionId);
  }

  /**
   * Bring a session online. Idempotent — if already running, this is a no-op.
   * Concurrency-safe: a second call that arrives while the first is still
   * awaiting `getSession()` / `sess.start()` shares the same in-flight
   * Promise instead of constructing a parallel WhatsAppSession.
   * The session DB row must exist first (createSession in routes layer).
   */
  async start(sessionId) {
    if (this.sessions.has(sessionId)) return this.sessions.get(sessionId);
    const existing = this._starting.get(sessionId);
    if (existing) return existing;
    const p = (async () => {
      const row = await getSession(sessionId);
      if (!row) throw new Error(`session not found: ${sessionId}`);
      const sess = new WhatsAppSession({
        id: sessionId,
        ownerUserId: row.ownerUserId,
        io: this.io,
        onStatusChange: this.onStatusChange,
      });
      // Kick a queued-send flush the moment this session reconnects.
      sess.onConnected = () => {
        this._drainOutbox().catch(() => {});
      };
      this.sessions.set(sessionId, sess);
      try {
        await sess.start();
        return sess;
      } catch (e) {
        this.sessions.delete(sessionId);
        throw e;
      }
    })();
    this._starting.set(sessionId, p);
    try {
      return await p;
    } finally {
      this._starting.delete(sessionId);
    }
  }

  async stop(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    await sess.stop();
    this.sessions.delete(sessionId);
  }

  async destroy(sessionId) {
    const sess = this.sessions.get(sessionId);
    if (sess) {
      await sess.destroy();
      this.sessions.delete(sessionId);
    } else {
      // Even when not running, scrub the on-disk auth dir + DB rows.
      try {
        await fsp.rm(path.join(AUTH_ROOT, sessionId), {
          recursive: true,
          force: true,
        });
      } catch {}
      await purgeSessionData(sessionId).catch(() => {});
    }
  }

  /**
   * Send a text via the underlying Baileys socket. Throws if session is
   * offline. Returns `{ id }` — the Baileys-assigned WAMessage id — so the
   * caller can write attribution against the resulting messages row when
   * `messages.upsert` lands.
   */
  async sendText(
    sessionId,
    chatId,
    text,
    senderProfile = null,
    quoted = null,
    mentions = null
  ) {
    const sess = this.sessions.get(sessionId);
    // NOTE: no early "session not connected" throw any more. When the socket
    // is offline (mid-reconnect) the send is queued to the outbox and flushed
    // on reconnect — the PENDING row + optimistic bubble render immediately
    // either way. The route still returns the id so the client reconciles.
    // Single source of truth: write the outgoing row to PostgreSQL with a
    // PENDING status BEFORE the Baileys round-trip. The Baileys echo lands
    // back through messages.upsert with the same id we generated here, so
    // the ON CONFLICT DO NOTHING in insertMessage dedups it. Effect: the
    // thread can render the bubble (REST or socket) the instant /send/text
    // returns, instead of waiting for the upstream echo.
    const id = generateMessageID();
    const ts = Date.now();
    const me = sess?.sock?.user?.id || null;
    // Register attribution in case the eager insert below loses its race
    // against the Baileys echo (rare but possible under DB contention).
    // The echo path will then pick up the profile from the registry.
    if (senderProfile?.userId) {
      registerPendingAttribution(id, senderProfile);
    }
    // If the caller is replying to a specific message, denormalize the
    // quoted snapshot onto the pending row so the bubble renders the
    // "reply to:" header immediately (no wait for the Baileys echo).
    let quotedSnapshot = null;
    let quotedMessageProto = null;
    // Your own message: its author is this account, whatever `sender` the row
    // holds (history rows can carry the group's JID there).
    let quotedFromMe = false;
    if (quoted?.id && quoted?.chatId) {
      const orig = await getMessageRaw(sessionId, quoted.chatId, quoted.id);
      if (orig) {
        // Mirror the shape _normalize writes for inbound WhatsApp replies so
        // portal-originated and WhatsApp-originated quoted rows converge to
        // one data structure. Populating quotedPreview + quotedSender here is
        // what lets QuotedBlock render the "reply to:" card on outgoing
        // bubbles (an earlier version left both NULL, which silently dropped
        // the card via the empty-body guard in QuotedBlock).
        const previewForText =
          (orig.text || "").trim() || (orig.preview || "").trim();
        quotedSnapshot = {
          quotedId: orig.id,
          quotedChatId: orig.chatId,
          quotedSender: orig.sender || null,
          quotedPreview:
            orig.type === "text"
              ? previewForText
              : (previewForText || `[${orig.type || "media"}]`),
          quotedType: orig.type || "text",
        };
        // Build the minimum WAMessage proto Baileys needs to attach
        // contextInfo on send. Falling back to a plain text echo when the
        // raw envelope was already cleared by markMediaDownloaded.
        quotedFromMe = !!orig.fromMe;
        quotedMessageProto = orig.rawMessage
          ? orig.rawMessage
          : { conversation: orig.preview || orig.text || "" };
      }
    }

    // Resolve mentions → WhatsApp wire text BEFORE building the pending row so
    // the row stores the SAME text WhatsApp will echo back. Otherwise the
    // pending holds "@Akash" and the echo holds "@<number>", and
    // insertMessage's same-id-different-text rule mistakes the echo for a user
    // EDIT → a false "edited" tag. Storing the wire form makes the echo an exact
    // dup (no edit). The portal still shows the NAME because MessageBodyText
    // resolves the "@<number>" token back to the display name.
    const { wireText, mentionedJid } = await this._resolveOutgoingMentions(
      sessionId,
      chatId,
      text,
      mentions
    );
    // The text the pending row stores = the wire form when there are mentions,
    // so the WhatsApp echo is an exact dup (prevents the false "edited" flag).
    const storedText = mentionedJid.length ? wireText : text;

    const pending = {
      id,
      chatId,
      fromMe: true,
      sender: me,
      pushName: null,
      ts,
      type: "text",
      text: storedText,
      mediaUrl: null,
      mimetype: null,
      filename: null,
      preview: storedText,
      status: 0,
      rawMessage: null,
      mediaDownloaded: false,
      // Portal-sender attribution gets carried through the insert + socket
      // emit so the bubble can render "Admin"/"Employee: X" without waiting
      // for the post-hoc attributeOutgoingMessage UPDATE. Profile is supplied
      // by the send route; null for non-portal callers (none today).
      senderRole: senderProfile?.role || null,
      senderName: senderProfile?.displayName || null,
      senderId: senderProfile?.userId || null,
      ...(quotedSnapshot || {}),
    };
    await insertMessage(sessionId, pending);
    await bumpChatFromMessage(sessionId, pending, { incUnread: false });
    if (sess) {
      sess._emitChatDelta(chatId).catch(() => {});
      sess.emit("message", sess._sanitize(pending));
    } else {
      // No live session instance (paired but not started). Emit the optimistic
      // row straight to the room so connected clients still render it; the
      // outbox flush on reconnect carries the actual delivery.
      this.io?.to(`wa:${sessionId}`).emit("message", pending);
    }

    // The exact Baileys send payload — captured once so the live path and the
    // outbox replay path issue an identical send with the same message id.
    // wireText / mentionedJid were resolved above (before the pending insert).
    const messageBody = { text: mentionedJid.length ? wireText : text };
    if (quotedMessageProto && quoted?.id) {
      messageBody.contextInfo = {
        stanzaId: quoted.id,
        participant: quotedFromMe
          ? (me ? me.replace(/:\d+(?=@)/, "") : null) || quoted.sender
          : quoted.sender || me,
        quotedMessage: quotedMessageProto,
      };
    }
    if (mentionedJid.length) {
      // Merge with any quoted contextInfo so reply-with-mention works too.
      messageBody.contextInfo = {
        ...(messageBody.contextInfo || {}),
        mentionedJid,
      };
      appLogger.info(
        { chatId, id, text: wireText, mentionedJid },
        "[Mention] Outbound payload"
      );
    }
    if (mentionsEveryone(chatId, text)) {
      messageBody.contextInfo = { ...(messageBody.contextInfo || {}), nonJidMentions: 1 };
    }

    // ---- [Mention][Trace] stage: EXACT sendMessage PAYLOAD (logging only) ----
    if ((Array.isArray(mentions) && mentions.length) || mentionedJid.length) {
      appLogger.info(
        {
          stage: "BAILEYS_SENDMESSAGE",
          groupJid: chatId,
          mentionsParam: mentions,
          finalText: messageBody.text,
          finalMentionedJid: messageBody.contextInfo?.mentionedJid ?? null,
          exactPayload: messageBody,
        },
        "[Mention][Trace] exact sendMessage payload"
      );
    }

    if (sess?.sock && sess.connected) {
      try {
        await sess.sock.sendMessage(chatId, messageBody, { messageId: id });
        // sock.sendMessage resolves once the WA server has ACKed the message —
        // that's SERVER_ACK (=2 in Baileys' WAMessage.Status enum and what the
        // frontend StatusTick treats as the single-tick state).
        const ok = await updateMessageStatus(sessionId, chatId, id, 2);
        if (ok) sess.emit("message-update", { id, chatId, status: 2, failed: false });
        if (mentionedJid.length) {
          appLogger.info(
            { chatId, id, mentionedJid },
            "[Mention] WhatsApp send success"
          );
        }
        return { id };
      } catch (e) {
        // Transient send failure (network blip, XMPP error). Instead of
        // leaving the bubble on a clock that never advances, hand the send to
        // the outbox for bounded retry + backoff. A small initial delay keeps
        // the drain from immediately re-hitting the same failing socket.
        sess.log?.error({ err: e?.message, id, chatId }, "send_text_failed");
        await enqueueOutbox(
          { kind: "text", id, sessionId, chatId, ts, messageBody, senderProfile },
          2_000
        );
        return { id, queued: true };
      }
    }

    // Session offline → queue. Flushed on reconnect (onConnected) or by the
    // periodic server.js drain.
    await enqueueOutbox({ kind: "text", id, sessionId, chatId, ts, messageBody, senderProfile });
    return { id, queued: true };
  }

  /**
   * Turn every `@<name>` in an outgoing text or caption into the `@<digits>`
   * token WhatsApp needs, and collect the JIDs for `contextInfo.mentionedJid`.
   * Candidates: the composer's picked `mentions: [{ jid, name }]`, then (groups
   * only) the chat's known WhatsApp senders by display name. Longest name wins
   * ("@Ann Marie" over "@Ann"). Returns the text unchanged and no JIDs when
   * nothing matches.
   */
  async _resolveOutgoingMentions(sessionId, chatId, text, mentions = null) {
    let wireText = text;
    const mentionedJid = [];
    if (typeof text !== "string" || !text.includes("@")) {
      return { wireText, mentionedJid };
    }
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const candidates = [];
    if (Array.isArray(mentions)) {
      for (const m of mentions) {
        if (m && m.jid && m.name) candidates.push({ jid: m.jid, name: String(m.name) });
      }
    }
    // Group members as fallback candidates (only relevant for group chats).
    if (chatId.endsWith("@g.us")) {
      try {
        const members = await getChatWaSenders(sessionId, chatId);
        for (const mem of members) {
          if (mem.jid && mem.displayName)
            candidates.push({ jid: mem.jid, name: String(mem.displayName) });
        }
      } catch (e) {
        appLogger.warn({ err: e?.message, chatId }, "[Mention] member lookup failed");
      }
    }
    appLogger.info(
      { chatId, candidateCount: candidates.length, candidates: candidates.slice(0, 20) },
      "[Mention] Serialized mentions (candidates)"
    );
    // De-dup by name; longest name first so "@Ann Marie" wins over "@Ann".
    const seenName = new Set();
    const ordered = candidates
      .filter((c) => {
        const k = c.name.toLowerCase();
        if (seenName.has(k)) return false;
        seenName.add(k);
        return true;
      })
      .sort((a, b) => b.name.length - a.name.length);
    for (const c of ordered) {
      const digits = String(c.jid).split("@")[0];
      if (!digits) continue;
      const next = wireText.replace(new RegExp("@" + esc(c.name), "g"), "@" + digits);
      if (next !== wireText) {
        wireText = next;
        if (!mentionedJid.includes(c.jid)) {
          mentionedJid.push(c.jid);
          appLogger.info({ name: c.name, jid: c.jid }, "[Mention] WhatsApp JID resolved");
        }
      }
    }
    // A picked mention whose text is already in wire form ("@<digits>", e.g. a
    // client-side retry of a failed send) is still a tag.
    for (const m of Array.isArray(mentions) ? mentions : []) {
      const digits = String(m?.jid || "").split("@")[0];
      if (
        digits &&
        new RegExp("@" + esc(digits) + "\\b").test(wireText) &&
        !mentionedJid.includes(m.jid)
      ) {
        mentionedJid.push(m.jid);
      }
    }
    if (mentionedJid.length) {
      appLogger.info({ chatId, mentionedJid }, "[Mention] Mention JIDs attached");
    }
    return { wireText, mentionedJid };
  }

  /**
   * JIDs for every "@<digits>" token in text that is already in WhatsApp wire
   * form (a stored message or caption). Used where the original send's JIDs are
   * gone: forwarding, and /send/retry of a dead-lettered send. Tokens resolve
   * through `resolveMentionsForText`; an unresolved one is a known privacy LID
   * (`@lid`) or else a phone. Group JIDs (120363…) are skipped.
   */
  async _mentionJidsFromWireText(sessionId, chatId, text) {
    const jids = [];
    if (typeof text !== "string" || !text.includes("@")) return jids;
    const resolved = await resolveMentionsForText(sessionId, text, chatId).catch((e) => {
      appLogger.warn({ err: e?.message, chatId }, "wa_mention_wire_resolve_failed");
      return [];
    });
    const byDigits = new Map((resolved || []).map((r) => [r.digits, r.jid]));
    const lidToPn = this.sessions.get(sessionId)?.lidToPn;
    for (const [, d] of text.matchAll(/@(\d{8,15})\b/g)) {
      if (d.startsWith("120363")) continue;
      const jid =
        byDigits.get(d) || (lidToPn?.has(`${d}@lid`) ? `${d}@lid` : `${d}@s.whatsapp.net`);
      if (!jids.includes(jid)) jids.push(jid);
    }
    return jids;
  }

  /**
   * contextInfo that makes an outgoing message a reply to `quoted`
   * (`{ id, chatId, sender? }`), the same shape sendText attaches: the
   * original's stored WAMessage, or a plain-text stand-in once its raw
   * envelope was cleared. Null when there is no quote or the original is gone.
   */
  async _quoteContext(sessionId, quoted) {
    if (!quoted?.id || !quoted?.chatId) return null;
    const orig = await getMessageRaw(sessionId, quoted.chatId, quoted.id).catch(() => null);
    if (!orig) return null;
    // Device-less own JID ("91…:12@s.whatsapp.net" → "91…@s.whatsapp.net").
    const me = (this.sessions.get(sessionId)?.sock?.user?.id || "").replace(/:\d+(?=@)/, "") || null;
    return {
      stanzaId: quoted.id,
      // Your own message is authored by this account, whatever the row's sender.
      participant: orig.fromMe ? me || quoted.sender : quoted.sender || me,
      quotedMessage: orig.rawMessage || { conversation: orig.preview || orig.text || "" },
    };
  }

  /**
   * Send a media payload (image or document). Throws if session is offline.
   *
   * Generates the WAMessage id locally + registers portal attribution
   * BEFORE handing off to Baileys. Order matters: the Baileys echo can
   * land any time after `sock.sendMessage` starts uploading (network
   * traffic for the upload + immediate XMPP receipt), so registration
   * MUST happen synchronously before that await. Without this, a slow
   * upload OR a backend restart mid-upload leaves the persisted row with
   * NULL sender_name forever — visible to the user as a bubble that
   * "loses its sender" after the first refetch.
   *
   * Caller passes the resolved portal profile so the registry entry is
   * keyed on the same generated id we pin onto sock.sendMessage.
   */
  async sendMedia(sessionId, chatId, payload, senderProfile = null, mentions = null, quoted = null) {
    const sess = this.sessions.get(sessionId);
    const id = generateMessageID();
    if (senderProfile?.userId) {
      registerPendingAttribution(id, senderProfile);
    }

    // A caption tags people exactly like a text send: "@Name" becomes the
    // "@<digits>" wire token and the JIDs ride Baileys' `mentions` shorthand
    // (applied to the media message's own contextInfo). Without this the
    // recipient sees a plain "@Name" that tags nobody. Resolved before the
    // outbox stash so a queued send replays with the same caption + mentions.
    if (typeof payload.caption === "string" && payload.caption.includes("@")) {
      const { wireText, mentionedJid } = await this._resolveOutgoingMentions(
        sessionId,
        chatId,
        payload.caption,
        mentions
      );
      if (mentionedJid.length) {
        payload = { ...payload, caption: wireText, mentions: mentionedJid };
      }
    }

    // A reply: WhatsApp shows the quoted message above the photo / file.
    // Baileys merges this contextInfo with the `mentions` above. The outbox
    // keeps only the `quoted` reference and rebuilds it on replay.
    const quoteCtx = await this._quoteContext(sessionId, quoted);
    if (quoteCtx) payload = { ...payload, contextInfo: quoteCtx };
    if (mentionsEveryone(chatId, payload.caption)) payload = { ...payload, mentionAll: true };

    // Only image/video/document/audio(voice) payloads carry a re-persistable buffer
    // the outbox can durably stash + replay. Other payload shapes (vCard
    // contacts, location, forwarded protos) are NOT queueable — they keep the
    // original behavior (throw 503 offline / rethrow on error) so
    // contact/location/forward send routes are byte-for-byte unchanged.
    const queueable = !!(
      payload.image ||
      payload.video ||
      payload.document ||
      payload.audio
    );

    if (!sess?.sock || !sess.connected) {
      if (!queueable) {
        throw Object.assign(new Error("session not connected"), { status: 503 });
      }
      // Offline → durably stash the buffer + queue. The multer temp file the
      // route holds is unlinked right after this returns, so the buffer MUST be
      // copied to the persistent outbox media dir now or a backend restart
      // would lose the attachment.
      await this._enqueueMedia(sessionId, chatId, id, payload, senderProfile, quoteCtx ? quoted : null);
      return { id, queued: true };
    }

    try {
      const result = await sess.sock.sendMessage(chatId, payload, {
        messageId: id,
      });
      return { id: result?.key?.id || id };
    } catch (e) {
      if (!queueable) throw e;
      // Transient upload/send failure → queue for bounded retry instead of
      // surfacing a hard error and dropping the attachment.
      sess.log?.error({ err: e?.message, id, chatId }, "send_media_failed");
      await this._enqueueMedia(sessionId, chatId, id, payload, senderProfile, quoteCtx ? quoted : null);
      return { id, queued: true };
    }
  }

  /**
   * Durably persist a queued media buffer and append its outbox entry. Derives
   * kind/mime/filename/caption from the same Baileys payload the live send
   * uses so the drained send is byte-identical. No DB row is written here —
   * the eventual echo (on successful send) creates it, exactly like the live
   * media path; a failed placeholder row is only materialized at dead-letter
   * (see _failQueuedSend) so we never block the echo's raw_message.
   */
  async _enqueueMedia(sessionId, chatId, id, payload, senderProfile, quoted = null) {
    const isImage = !!payload.image;
    const isVideo = !!payload.video;
    const isAudio = !!payload.audio;
    const buffer =
      payload.image || payload.video || payload.document || payload.audio;
    const mediaKind = isImage
      ? "image"
      : isVideo
        ? "video"
        : isAudio
          ? "audio"
          : "document";
    const mime =
      payload.mimetype ||
      (isImage
        ? "image/jpeg"
        : isVideo
          ? "video/mp4"
          : isAudio
            ? "audio/ogg; codecs=opus"
            : "application/octet-stream");
    const filename = payload.fileName || null;
    const caption = payload.caption || "";
    // ext: prefer the real filename extension, else the mime subtype.
    let ext = "bin";
    if (filename && filename.includes(".")) {
      ext = filename.split(".").pop();
    } else if (mime.includes("/")) {
      ext = mime.split("/")[1].split(";")[0];
    }
    const mediaPath = await writeOutboxMedia(sessionId, id, ext, buffer);
    await enqueueOutbox({
      kind: "media",
      id,
      sessionId,
      chatId,
      ts: Date.now(),
      mediaPath,
      mediaKind,
      mime,
      filename,
      caption,
      // Caption mention JIDs (the caption above is already the wire form).
      ...(Array.isArray(payload.mentions) && payload.mentions.length
        ? { mentions: payload.mentions }
        : {}),
      ...(payload.mentionAll ? { mentionAll: true } : {}),
      // The message this replies to; _executeQueuedSend rebuilds its quote.
      ...(quoted?.id
        ? { quoted: { id: quoted.id, chatId: quoted.chatId, sender: quoted.sender || null } }
        : {}),
      // Carry the PTT flag so a replayed voice note is still sent as a true
      // WhatsApp push-to-talk bubble, not a generic audio attachment.
      ptt: !!payload.ptt,
      // Native voice-note metadata, preserved across the queue so a
      // reconnect-replayed voice note keeps its duration + waveform. waveform
      // is a Uint8Array → base64 for JSON-safe storage in the outbox entry.
      ...(typeof payload.seconds === "number" ? { seconds: payload.seconds } : {}),
      ...(payload.waveform
        ? { waveformB64: Buffer.from(payload.waveform).toString("base64") }
        : {}),
      senderProfile,
    });
  }

  /**
   * Batch-resolve WhatsApp privacy LIDs to real phone JIDs.
   *
   * Baileys 7 keeps a signed LID<->PN mapping in the Signal store
   * (`sock.signalRepository.lidMapping`), populated from the encrypted session
   * material. It is the ONLY way to get a phone number for a group participant
   * whose `pn` comes back null in group metadata — which is every member of a
   * privacy-LID group who has never sent us a message.
   *
   * Results are folded into the live `lidToPn` cache and returned as a Map so
   * the caller can also persist them. Never throws: an unmapped LID, an older
   * Baileys build without the store, or a store error all degrade to "no phone
   * known", exactly as before.
   */
  async resolveLidsToPns(sessionId, lids) {
    const out = new Map();
    const sess = this.sessions.get(sessionId);
    const store = sess?.sock?.signalRepository?.lidMapping;
    const list = [...new Set((lids || []).filter((j) => j && j.endsWith("@lid")))];
    if (!list.length) return out;

    // Anything already cached needs no round-trip.
    const missing = [];
    for (const lid of list) {
      const hit = sess?.lidToPn?.get(lid);
      if (hit) out.set(lid, hit);
      else missing.push(lid);
    }
    if (!missing.length || !store) return out;

    try {
      let pairs = null;
      if (typeof store.getPNsForLIDs === "function") {
        pairs = await store.getPNsForLIDs(missing);
      } else if (typeof store.getPNForLID === "function") {
        // Older shape — one call per LID, still bounded by `missing`.
        pairs = [];
        for (const lid of missing) {
          const pn = await store.getPNForLID(lid);
          if (pn) pairs.push({ lid, pn });
        }
      }
      for (const m of pairs || []) {
        if (!m?.lid || !m?.pn) continue;
        if (!String(m.pn).endsWith("@s.whatsapp.net")) continue;
        // Normalise away the device suffix HERE, at the single point the
        // mapping enters the app. The Signal store returns
        // `919670674595:0@s.whatsapp.net`, but every contacts row, message
        // sender and avatar key uses the bare `919670674595@s.whatsapp.net`
        // — so leaving the suffix on makes every downstream lookup miss and
        // a member with a perfectly good saved name resolves to nothing.
        const pn = String(m.pn).replace(/:\d+(?=@)/, "");
        out.set(m.lid, pn);
        sess?._cacheLid?.(m.lid, pn);
      }
      sess?.log?.debug(
        { asked: missing.length, resolved: out.size },
        "lid_pn_batch_resolved"
      );
    } catch (e) {
      sess?.log?.debug({ err: e?.message }, "lid_pn_batch_failed");
    }
    return out;
  }

  /** Subscribe one chat to WhatsApp presence (typing) for a live session. */
  async subscribePresence(sessionId, chatId) {
    const sess = this.sessions.get(sessionId);
    if (!sess) return;
    await sess.subscribePresence(chatId);
  }

  // ----- Outbox drain executors (called by outbox.drainOutbox) -----

  /** Kick a full outbox drain across all sessions. Safe to call repeatedly. */
  async _drainOutbox() {
    try {
      await drainOutbox(this);
    } catch (e) {
      appLogger.error({ err: e?.message }, "outbox_drain_failed");
    }
  }

  /**
   * Re-issue one queued send against the live socket. Returns true on success,
   * false when the session is not currently sendable (drain leaves the entry
   * queued without burning an attempt). Throws on an actual send error so the
   * drain applies backoff. Reuses the SAME message id, so the eventual echo
   * dedups via the (session_id, chat_id, id) PK.
   */
  async _executeQueuedSend(entry) {
    const sess = this.sessions.get(entry.sessionId);
    if (!sess?.sock || !sess.connected) return false;
    if (entry.kind === "text") {
      await sess.sock.sendMessage(entry.chatId, entry.messageBody, {
        messageId: entry.id,
      });
      const ok = await updateMessageStatus(entry.sessionId, entry.chatId, entry.id, 2);
      sess.emit("message-update", {
        id: entry.id,
        chatId: entry.chatId,
        status: 2,
        failed: false,
      });
      return true;
    }
    if (entry.kind === "media") {
      const buffer = await fsp.readFile(entry.mediaPath);
      let payload;
      if (entry.mediaKind === "image") {
        payload = { image: buffer, caption: entry.caption || "" };
      } else if (entry.mediaKind === "video") {
        payload = {
          video: buffer,
          mimetype: entry.mime || "video/mp4",
          caption: entry.caption || "",
        };
      } else if (entry.mediaKind === "audio") {
        // Rebuild the exact voice payload the live /send/voice path uses —
        // ptt:true + the preserved duration/waveform so the replay is still a
        // native WhatsApp voice note (mic icon, waveform, time).
        payload = {
          audio: buffer,
          mimetype: entry.mime || "audio/ogg; codecs=opus",
          ptt: entry.ptt !== false,
          ...(typeof entry.seconds === "number" ? { seconds: entry.seconds } : {}),
          ...(entry.waveformB64
            ? { waveform: new Uint8Array(Buffer.from(entry.waveformB64, "base64")) }
            : {}),
        };
      } else {
        payload = {
          document: buffer,
          mimetype: entry.mime,
          fileName: entry.filename,
          caption: entry.caption || "",
        };
      }
      if (entry.mediaKind !== "audio" && Array.isArray(entry.mentions) && entry.mentions.length) {
        payload.mentions = entry.mentions;
      }
      if (entry.mentionAll) payload.mentionAll = true;
      if (entry.quoted?.id) {
        const quoteCtx = await this._quoteContext(entry.sessionId, entry.quoted);
        if (quoteCtx) payload.contextInfo = quoteCtx;
      }
      if (entry.senderProfile?.userId) {
        registerPendingAttribution(entry.id, entry.senderProfile);
      }
      const result = await sess.sock.sendMessage(entry.chatId, payload, {
        messageId: entry.id,
      });
      // Backfill raw_message onto a pre-existing (dead-letter placeholder) row
      // so lazy media download works; no-op when the echo will create the row.
      await markOutgoingSent(
        entry.sessionId,
        entry.chatId,
        entry.id,
        result || null
      ).catch(() => {});
      sess.emit("message-update", {
        id: entry.id,
        chatId: entry.chatId,
        status: 2,
        failed: false,
      });
      return true;
    }
    return false;
  }

  /**
   * Mark a queued send permanently failed (retry budget exhausted). Text rows
   * already exist (PENDING since send time) — just stamp + emit. Media rows
   * don't exist yet (we deliberately don't pre-insert to avoid blocking the
   * echo), so materialize a minimal failed placeholder so the UI can show a
   * failed media bubble + retry. The durable media file is intentionally kept
   * so a later /send/retry can re-queue it.
   */
  async _failQueuedSend(entry) {
    const sess = this.sessions.get(entry.sessionId);
    if (entry.kind === "media") {
      // entry.mediaKind ∈ {image, document, audio} — all valid messages.type
      // values, so the failed placeholder renders with the right bubble shape
      // (image tile / doc tile / audio player) + Retry.
      const type = entry.mediaKind || "document";
      const previewFallback =
        type === "image"
          ? "[image]"
          : type === "audio"
            ? "[voice]"
            : entry.filename || "[document]";
      const placeholder = {
        id: entry.id,
        chatId: entry.chatId,
        fromMe: true,
        sender: sess?.sock?.user?.id || null,
        pushName: null,
        ts: entry.ts || Date.now(),
        type,
        text: entry.caption || "",
        mediaUrl: null,
        mimetype: entry.mime || null,
        filename: entry.filename || null,
        preview: entry.caption || previewFallback,
        status: 0,
        rawMessage: null,
        mediaDownloaded: false,
        // Voice notes carry their recorded length so a failed voice bubble
        // still shows its duration.
        durationSeconds: type === "audio" && entry.seconds ? entry.seconds : null,
        senderRole: entry.senderProfile?.role || null,
        senderName: entry.senderProfile?.displayName || null,
        senderId: entry.senderProfile?.userId || null,
      };
      try {
        await insertMessage(entry.sessionId, placeholder);
        await bumpChatFromMessage(entry.sessionId, placeholder, { incUnread: false });
        if (sess) sess.emit("message", sess._sanitize(placeholder));
      } catch (e) {
        appLogger.error({ err: e?.message, id: entry.id }, "outbox_fail_placeholder");
      }
    }
    await markMessageFailed(entry.sessionId, entry.chatId, entry.id).catch(() => {});
    const payload = { id: entry.id, chatId: entry.chatId, failed: true };
    if (sess) sess.emit("message-update", payload);
    else this.io?.to(`wa:${entry.sessionId}`).emit("message-update", payload);
    appLogger.warn(
      { id: entry.id, chatId: entry.chatId, kind: entry.kind },
      "outbox_send_dead_lettered"
    );
  }

  /**
   * Retry a previously-failed send (POST /send/retry). Clears the failed
   * marker, returns the message to the in-flight state, and either sends
   * immediately (connected) or re-queues (offline). Reuses the original
   * message id so no duplicate row is created. For media the durable outbox
   * file must still exist (kept across dead-letter).
   */
  async retrySend(sessionId, chatId, msgId) {
    const row = await getMessageRaw(sessionId, chatId, msgId);
    if (!row || !row.fromMe) {
      throw Object.assign(new Error("message not found"), { status: 404 });
    }
    let entry;
    if (row.type === "text") {
      const text = row.text || row.preview || "";
      // The stored text is the wire form; re-attach its tags or the retried
      // send reaches WhatsApp as bare numbers.
      const mentionedJid = await this._mentionJidsFromWireText(sessionId, chatId, text);
      entry = {
        kind: "text",
        id: msgId,
        sessionId,
        chatId,
        ts: Date.now(),
        messageBody: mentionedJid.length || mentionsEveryone(chatId, text)
          ? {
              text,
              contextInfo: {
                ...(mentionedJid.length ? { mentionedJid } : {}),
                ...(mentionsEveryone(chatId, text) ? { nonJidMentions: 1 } : {}),
              },
            }
          : { text },
        senderProfile: null,
      };
    } else if (["image", "document", "audio"].includes(row.type)) {
      let ext = "bin";
      if (row.filename && row.filename.includes(".")) ext = row.filename.split(".").pop();
      else if (row.mimetype && row.mimetype.includes("/")) ext = row.mimetype.split("/")[1].split(";")[0];
      const mediaPath = outboxMediaPath(sessionId, msgId, ext);
      if (!fs.existsSync(mediaPath)) {
        throw Object.assign(
          new Error("media no longer available — please re-upload"),
          { status: 410 }
        );
      }
      entry = {
        kind: "media",
        id: msgId,
        sessionId,
        chatId,
        ts: Date.now(),
        mediaPath,
        // row.type ∈ {image, document, audio} maps 1:1 to mediaKind.
        mediaKind: row.type,
        mime: row.mimetype || null,
        filename: row.filename || null,
        caption: row.text || "",
        ...(row.type !== "audio" && row.text
          ? { mentions: await this._mentionJidsFromWireText(sessionId, chatId, row.text) }
          : {}),
        ...(row.type !== "audio" && mentionsEveryone(chatId, row.text) ? { mentionAll: true } : {}),
        // Voice notes must replay as PTT. Our only audio sends are voice, so
        // a retried audio row is always push-to-talk.
        ptt: row.type === "audio" ? true : undefined,
        senderProfile: null,
      };
    } else {
      throw Object.assign(new Error("message type not retryable"), { status: 400 });
    }

    await clearMessageFailed(sessionId, chatId, msgId).catch(() => {});
    const sess = this.sessions.get(sessionId);
    // Return the bubble to the "sending" clock immediately.
    const clear = { id: msgId, chatId, failed: false };
    if (sess) sess.emit("message-update", clear);
    else this.io?.to(`wa:${sessionId}`).emit("message-update", clear);

    if (sess?.sock && sess.connected) {
      try {
        const ok = await this._executeQueuedSend(entry);
        if (ok) return { ok: true, queued: false };
      } catch (e) {
        appLogger.warn({ err: e?.message, id: msgId }, "outbox_retry_inline_failed");
      }
    }
    await enqueueOutbox(entry);
    return { ok: true, queued: true };
  }

  /** Mark messages as read on the WhatsApp side. */
  async readMessages(sessionId, keys) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) return;
    await sess.sock.readMessages(keys).catch(() => {});
  }

  // ----- Phase 3 helpers -----

  /**
   * Outbound reaction. Sends a Baileys `react` message AND immediately
   * updates the local target row's `reactions` array. WhatsApp echoes the
   * reaction back via messages.upsert → unwrapReaction → applyReaction,
   * which is idempotent (filter-by-sender then append), so the local
   * write doesn't race the echo.
   *
   * Pass emoji === "" to retract the agent's reaction.
   */
  async reactToMessage(sessionId, chatId, msgId, emoji, senderProfile = null) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    const meJid = sess.sock.user?.id || null;
    const origin = await getMessageRaw(sessionId, chatId, msgId);
    if (!origin) {
      throw Object.assign(new Error("target message not found"), { status: 404 });
    }
    const key = {
      remoteJid: chatId,
      id: msgId,
      fromMe: !!origin.fromMe,
      participant: origin.fromMe ? undefined : (origin.sender || undefined),
    };
    await sess.sock.sendMessage(chatId, {
      react: { text: emoji || "", key },
    });
    // Local apply so the bubble updates instantly without waiting on
    // the WhatsApp echo round-trip.
    try {
      const next = await applyReaction(sessionId, chatId, msgId, {
        emoji: emoji || "",
        sender: meJid,
        ts: Date.now(),
      });
      if (next) {
        const emitChatId = next._chatId || chatId;
        sess.emit("message-update", { id: msgId, chatId: emitChatId, reactions: next });
        sess.log.info(
          { msgId, chatId: emitChatId, count: next.length, emoji: emoji || "(retract)" },
          "wa_reaction_outbound_emitted"
        );
      } else {
        sess.log.warn(
          { msgId, chatId, emoji },
          "wa_reaction_target_not_found"
        );
      }
    } catch (e) {
      sess.log.debug({ err: e?.message, msgId }, "react_local_apply_failed");
    }
    return { ok: true };
  }

  /**
   * Pin (durationSecs = 24 h / 7 d / 30 d) or unpin a message for everyone in
   * the chat, as WhatsApp's own "Pin message". The local row is written at
   * once; WhatsApp's echo of the pin goes through _applyInboundPin and changes
   * nothing further.
   */
  async pinMessage(sessionId, chatId, msgId, { pinned, durationSecs, actorUserId = null }) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    if (pinned && !PIN_DURATIONS_SECS.includes(durationSecs)) {
      throw Object.assign(new Error("invalid pin duration"), { status: 400 });
    }
    const target = await messageKeyFor(sessionId, chatId, msgId);
    if (!target) {
      throw Object.assign(new Error("target message not found"), { status: 404 });
    }
    if (pinned && target.deleted) {
      throw Object.assign(new Error("message was deleted"), { status: 409 });
    }
    const actionTs = Date.now();
    await sess.sock.sendMessage(
      chatId,
      pinned ? { pin: target.key, type: 1, time: durationSecs } : { pin: target.key, type: 2 }
    );
    const changed = await applyPinAction(sessionId, chatId, msgId, {
      pinned,
      actionTs,
      durationSecs,
      actorUserId,
    });
    if (changed) sess.emit("chat:pins", { chatId });
    sess.log.info({ chatId, msgId, pinned, durationSecs }, "wa_message_pin_sent");
    return { ok: true };
  }

  /**
   * Forward an existing message to one or more target chats. Re-renders
   * the original payload via the cached rawMessage (media → re-upload
   * via Baileys URL; text → plain conversation). Each target send is
   * independent — partial failures don't roll back the others.
   */
  async forwardMessage(sessionId, sourceChatId, sourceMsgId, targetChatIds, senderProfile = null) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    const origin = await getMessageRaw(sessionId, sourceChatId, sourceMsgId);
    if (!origin) {
      throw Object.assign(new Error("source message not found"), { status: 404 });
    }
    // A forwarded message keeps its tags, as on WhatsApp: the stored text or
    // caption holds the wire form ("@<digits>"), so re-attach the mentioned
    // JIDs or the recipient sees a bare number instead of a tag.
    const fwdText = origin.type === "text" ? origin.text || "" : "";
    const fwdMentions = await this._mentionJidsFromWireText(
      sessionId,
      sourceChatId,
      origin.text || ""
    );
    const results = [];
    for (const target of targetChatIds) {
      try {
        let body = null;
        // WhatsApp's "Forwarded" label is driven by contextInfo on the
        // outgoing WAMessage — without it the recipient's WhatsApp + our
        // own echo path both see a plain new message, so neither the
        // recipient phone nor the portal can mark it as a forward.
        // Baileys' {forward: WAMessage} path stamps this automatically;
        // the text + text-fallback paths must do it explicitly.
        const fwdCtx = { isForwarded: true, forwardingScore: 1 };
        if (origin.type === "text") {
          body = {
            text: fwdText,
            contextInfo: fwdMentions.length ? { ...fwdCtx, mentionedJid: fwdMentions } : fwdCtx,
          };
        } else if (origin.rawMessage) {
          // Baileys supports forwarding by passing the original message
          // wrapped in { forward: WAMessage }. We reconstruct a minimal
          // WAMessage from the raw payload we still have on the row.
          // Baileys auto-stamps isForwarded + bumps forwardingScore on
          // the inner proto, but it also REPLACES the caption's contextInfo,
          // dropping its mentionedJid; the `mentions` shorthand puts the tags
          // back after the forward is built.
          body = {
            forward: {
              key: { remoteJid: sourceChatId, fromMe: !!origin.fromMe, id: sourceMsgId },
              message: origin.rawMessage,
            },
            ...(fwdMentions.length ? { mentions: fwdMentions } : {}),
          };
        } else {
          // Media payload missing (cache evicted) — best-effort fallback
          // sends the preview as text so the agent at least gets a hint.
          // Still tag as forwarded so the recipient sees the label.
          body = {
            text: `[${origin.type}] ${origin.text || ""}`.trim(),
            contextInfo: fwdMentions.length ? { ...fwdCtx, mentionedJid: fwdMentions } : fwdCtx,
          };
        }
        const r = await sess.sock.sendMessage(target, body);
        results.push({ chatId: target, ok: true, id: r?.key?.id || null });
        if (senderProfile?.userId && r?.key?.id) {
          registerPendingAttribution(r.key.id, senderProfile);
        }
      } catch (e) {
        results.push({ chatId: target, ok: false, error: e?.message });
      }
    }
    return { forwarded: results.filter((r) => r.ok).length, results };
  }

  /**
   * Delete a message for everyone (Baileys revoke). Writes the local row's
   * deleted_for_everyone_at stamp and emits a message-update so the bubble
   * renders "This message was deleted".
   *
   * NOTE: the row's text/preview is intentionally preserved so portal-local
   * undo (undoDeleteForEveryone) can restore the original body. WhatsApp's
   * revoke is permanent on the recipient phone — that part is irreversible
   * by protocol — but the portal can still rewind its own view of the row.
   */
  async deleteMessageForEveryone(sessionId, chatId, msgId) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    const origin = await getMessageRaw(sessionId, chatId, msgId);
    if (!origin) {
      throw Object.assign(new Error("target message not found"), { status: 404 });
    }
    const key = {
      remoteJid: chatId,
      id: msgId,
      fromMe: !!origin.fromMe,
      participant: origin.fromMe ? undefined : origin.sender || undefined,
    };
    await sess.sock.sendMessage(chatId, { delete: key });
    const now = Date.now();
    try {
      await pool.query(
        `UPDATE messages
            SET deleted_for_everyone_at = $4
          WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
        [sessionId, chatId, msgId, now]
      );
    } catch (e) {
      sess.log.warn({ err: e?.message, msgId }, "delete_local_mark_failed");
    }
    sess.emit("message-update", {
      id: msgId,
      chatId,
      deletedForEveryoneAt: now,
    });
    return { ok: true };
  }

  /**
   * Edit a message for everyone (Baileys edit). Restricted to the company's
   * OWN outbound TEXT messages, and only within WhatsApp's ~15-minute edit
   * window — outside that window WhatsApp silently drops the edit, so we
   * reject it here to keep the portal and WhatsApp consistent. Reuses
   * applyMessageEdit (the same helper the inbound edit path uses) to update
   * the row in place + stamp raw_message.__edit, then emits the existing
   * `message-update` event so every connected client swaps the bubble and
   * shows the "edited" tag.
   */
  async editMessage(sessionId, chatId, msgId, newText, mentions = null, actingUserId = null) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    const origin = await getMessageRaw(sessionId, chatId, msgId);
    if (!origin) {
      throw Object.assign(new Error("target message not found"), { status: 404 });
    }
    if (!origin.fromMe) {
      throw Object.assign(new Error("only your own messages can be edited"), { status: 400 });
    }
    if (origin.type !== "text") {
      throw Object.assign(new Error("only text messages can be edited"), { status: 400 });
    }
    // getMessageRaw does not return `ts`, so read the send time directly to
    // enforce WhatsApp's ~15-min edit window. Fail OPEN when ts is missing
    // (let WhatsApp be the authority) rather than falsely blocking an edit.
    const { rows: tsRows } = await pool.query(
      `SELECT ts, replied_by_user_id FROM messages WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
      [sessionId, chatId, msgId]
    );
    // Edit ownership is PERSONAL: only the portal user who actually sent the
    // message (messages.replied_by_user_id) may edit it. A shared inbox means
    // every agent sees the same outbound row, but one agent must not edit
    // another's — admins included. This is the authoritative gate (the UI hides
    // the affordance too). Skipped only when the caller passes no actingUserId.
    const repliedBy = tsRows[0]?.replied_by_user_id;
    if (
      actingUserId != null &&
      (repliedBy == null || Number(repliedBy) !== Number(actingUserId))
    ) {
      throw Object.assign(new Error("you can only edit messages you sent"), {
        status: 403,
      });
    }
    const sentAt = Number(tsRows[0]?.ts || 0);
    if (sentAt && Date.now() - sentAt > 15 * 60 * 1000) {
      throw Object.assign(new Error("edit window expired (15 minutes)"), { status: 400 });
    }
    const key = { remoteJid: chatId, id: msgId, fromMe: true };
    // Re-tag mentions so an edited message shows "@Name" on the recipient's
    // WhatsApp instead of a bare "@<number>". The edited text is the WhatsApp-wire
    // form ("@<digits>"); RE-RESOLVE it through the SAME resolver the send/socket
    // path uses — this works even when the client sends no `mentions` (e.g. a
    // stale bundle) and handles LID/PN. Also honour any caller-supplied jids whose
    // "@<digits>" token is still present.
    const editBody = { text: newText, edit: key };
    const mentionedJid = [];
    if (typeof newText === "string" && newText.includes("@")) {
      try {
        const resolved = await resolveMentionsForText(sessionId, newText, chatId);
        for (const r of resolved || []) {
          if (r?.jid && !mentionedJid.includes(r.jid)) mentionedJid.push(r.jid);
        }
      } catch (e) {
        sess.log.warn({ err: e?.message, msgId }, "wa_edit_mention_resolve_failed");
      }
      if (Array.isArray(mentions)) {
        for (const m of mentions) {
          const jid = String(m?.jid || "");
          const digits = jid.split("@")[0];
          if (jid && digits && newText.includes("@" + digits) && !mentionedJid.includes(jid)) {
            mentionedJid.push(jid);
          }
        }
      }
    }
    if (mentionedJid.length) {
      // Baileys' `mentions` shorthand — NOT a top-level `contextInfo`. In
      // generateWAMessageContent, `mentions` is applied to the inner text message
      // BEFORE the edit is wrapped into protocolMessage.editedMessage, so
      // mentionedJid lands in editedMessage.extendedTextMessage.contextInfo (where
      // WhatsApp reads it). A top-level `contextInfo` is merged AFTER the wrap onto
      // protocolMessage and ignored → recipient sees a bare "@<number>".
      editBody.mentions = mentionedJid;
      sess.log.info({ msgId, chatId, mentionedJid }, "wa_edit_mentions_attached");
    }
    if (mentionsEveryone(chatId, newText)) editBody.mentionAll = true;
    await sess.sock.sendMessage(chatId, editBody);
    const editedAt = Date.now();
    try {
      const applied = await applyMessageEdit(sessionId, chatId, msgId, newText, editedAt);
      if (applied?.applied) {
        const actualChatId = applied.chat_id || chatId;
        sess.emit("message-update", {
          id: msgId,
          chatId: actualChatId,
          text: applied.text,
          preview: applied.preview,
          editedAt,
        });
        sess.log.info({ msgId, chatId: actualChatId, editedAt }, "wa_message_edited_outbound");
      }
    } catch (e) {
      sess.log.warn({ err: e?.message, msgId }, "edit_local_apply_failed");
    }
    return { ok: true };
  }

  /**
   * Undo a portal-local delete-for-everyone. Clears the
   * deleted_for_everyone_at stamp so the bubble renders its original body
   * again across all connected clients. The recipient phone is NOT
   * un-revoked — WhatsApp's revoke is one-way at the protocol level — so
   * this only rewinds the portal's view of the row.
   */
  async undoDeleteForEveryone(sessionId, chatId, msgId) {
    const sess = this.sessions.get(sessionId);
    const { rows } = await pool.query(
      `UPDATE messages
          SET deleted_for_everyone_at = NULL
        WHERE session_id = $1 AND chat_id = $2 AND id = $3
          AND deleted_for_everyone_at IS NOT NULL
        RETURNING id`,
      [sessionId, chatId, msgId]
    );
    if (!rows[0]) {
      throw Object.assign(new Error("message not deleted or not found"), {
        status: 404,
      });
    }
    if (sess) {
      sess.emit("message-update", {
        id: msgId,
        chatId,
        deletedForEveryoneAt: null,
      });
    }
    return { ok: true };
  }

  async fetchMessageHistory(sessionId, count, anchor, secondsTs) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    await sess.sock.fetchMessageHistory(count, anchor, secondsTs);
  }

  /** Manual full-account history re-sync. Returns scheduled chat count. */
  async runManualSync(sessionId, opts = {}) {
    const sess = this.sessions.get(sessionId);
    if (!sess) {
      throw Object.assign(new Error("session not running"), { status: 503 });
    }
    return await sess.runManualSync(opts);
  }

  /**
   * On-demand refresh of a group's metadata. Used by the GET
   * /groups/:id/info route when the cached row is stale (>6h) or absent.
   * Returns the freshly persisted snapshot or null if the fetch failed.
   */
  async refreshGroupMetadata(sessionId, groupId) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) return null;
    try {
      const meta = await sess.sock.groupMetadata(groupId);
      if (!meta) return null;
      sess.groupCache.set(groupId, meta);
      return await upsertGroupMetadata(sessionId, meta);
    } catch (e) {
      return null;
    }
  }

  /** Used by the lazy media route. */
  reuploadRequest(sessionId) {
    const sess = this.sessions.get(sessionId);
    return sess?.sock?.updateMediaMessage;
  }

  list() {
    return [...this.sessions.values()].map((s) => ({
      id: s.id,
      ownerUserId: s.ownerUserId,
      connected: s.connected,
      hasQR: !!s.currentQR,
    }));
  }

  /**
   * Per-process WhatsApp health snapshot. Used by /api/system/health.
   * Aggregates across all live WhatsAppSession instances (currently the
   * single shared company session in practice, but the math holds for N).
   * Returns derived fields the dashboard expects so the route stays thin.
   */
  health() {
    const sessions = [...this.sessions.values()];
    const anyConnected = sessions.some((s) => s.connected);
    const lastEventAt = sessions.reduce(
      (max, s) => Math.max(max, s.lastEventAt || 0),
      0
    );
    const lastMessageAt = sessions.reduce(
      (max, s) => Math.max(max, s.lastMessageAt || 0),
      0
    );
    const reconnectCount = sessions.reduce(
      (sum, s) => sum + (s.reconnectCount || 0),
      0
    );
    const messagesPersistedTotal = sessions.reduce(
      (sum, s) => sum + (s.messagesPersistedTotal || 0),
      0
    );
    const STALE_MS =
      Number(process.env.WA_WATCHDOG_STALE_MS) || 10 * 60_000;
    const watchdogHealthy =
      !anyConnected || Date.now() - lastEventAt < STALE_MS;
    return {
      sessionCount: sessions.length,
      connected: anyConnected,
      phoneNumber: sessions.find((s) => s.connected)?.sock?.user?.id || null,
      lastEventAt: lastEventAt || null,
      lastMessageAt: lastMessageAt || null,
      reconnectCount,
      messagesPersistedTotal,
      watchdogHealthy,
      sessions: sessions.map((s) => ({
        id: s.id,
        connected: s.connected,
        hasQR: !!s.currentQR,
        reconnectCount: s.reconnectCount,
        messagesPersistedTotal: s.messagesPersistedTotal,
        lastMessageAt: s.lastMessageAt,
        lastEventAt: s.lastEventAt,
      })),
    };
  }

  async shutdown() {
    await Promise.all(
      [...this.sessions.values()].map((s) => s.stop().catch(() => {}))
    );
    this.sessions.clear();
  }
}

export const sessionManager = new SessionManager();
export { WhatsAppSession };
