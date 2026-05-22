import crypto from "crypto";
import path from "path";
import fsp from "fs/promises";
import { fileURLToPath } from "url";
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
  getChatById,
  getMessageRaw,
  getMessageChatIdById,
  purgeSessionData,
  upsertContacts,
  upsertContactPushName,
} from "../../db.js";
import {
  getSession,
  updateSessionStatus,
  setSessionPhone,
  setSessionDeviceName,
  startSyncLog,
  finishSyncLog,
  upsertGroupMetadata,
} from "./db.js";
import { downloadAndPersistMedia } from "./media.js";
import {
  recordConnectionEvent,
  closeOpenEvent,
} from "./events.js";
import { writeToDlq } from "./dlq.js";
import {
  scheduleAvatarFetch,
  backfillSessionAvatars,
  normalizeUserJid,
} from "./avatars.js";
import { logger as appLogger } from "../util/logger.js";
import { maybeEmitNotification } from "../notifications/service.js";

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
// is exposed on `key.senderPn`. Without remapping, every such inbound message
// is silently dropped by isIngestibleChatJid — the symptom is "phone shows
// the message, portal does not."
const jidToPnFromKey = (key) => {
  if (!key) return null;
  const pn = key.senderPn || key.participantPn;
  return typeof pn === "string" && pn.endsWith("@s.whatsapp.net") ? pn : null;
};

// Peel wrappers that hide the real content under `.message`. Without this,
// every ephemeral/view-once/captioned-document arrives as "[unsupported
// message type]". `deviceSentMessage` is the wrapper Baileys delivers when
// the bound device sees a message that was sent from one of WA's other
// linked devices — the actual payload sits under `.message` and must be
// rendered, not skipped. Limit recursion depth defensively.
const MESSAGE_WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
  "deviceSentMessage",
];
function unwrapMessage(message, depth = 0) {
  if (!message || depth > 4) return message;
  for (const w of MESSAGE_WRAPPERS) {
    if (message[w]?.message) return unwrapMessage(message[w].message, depth + 1);
  }
  return message;
}

// Message types that are protocol/system and have no user-visible payload.
// Storing them as "[unsupported]" rows pollutes the chat panel.
const SKIP_MESSAGE_KEYS = new Set([
  "protocolMessage",
  "senderKeyDistributionMessage",
  "reactionMessage",
  "pollUpdateMessage",
  "messageContextInfo",
  "messageStubType",
]);

// Baileys' own logger is noisy and PII-leaky (logs message bodies). Keep silent
// and route lifecycle events through the structured app logger ourselves.
const logger = pino({ level: "silent" });

// Reconnect backoff: starts at 2s, doubles up to 60s, plus 0-1s of jitter so
// a fleet of sessions doesn't reconnect in lockstep after a network blip.
const RECONNECT_MIN_MS = 2_000;
const RECONNECT_MAX_MS = 60_000;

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

  authDir() {
    return path.join(AUTH_ROOT, this.id);
  }

  emit(event, payload) {
    this.io.to(this.room).emit(event, payload);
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
    await fsp.mkdir(this.authDir(), { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir());
    const { version } = await fetchLatestBaileysVersion();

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
      markOnlineOnConnect: false,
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
      // session ID, the old chats/messages belong to the prior account and
      // must NOT leak into the new pairing's view. Compare normalized phones
      // (strip suffix after ':' which is Baileys' device suffix).
      try {
        const row = await getSession(this.id);
        const stored = (row?.phoneNumber || "").split(":")[0] || null;
        const incoming = (phone || "").split(":")[0] || null;
        if (stored && incoming && stored !== incoming) {
          this.log.warn(
            { stored, incoming },
            "wa_identity_change_purging_prior_data"
          );
          await purgeSessionData(this.id).catch(() => {});
          this.savedNames.clear();
          this.contactNames.clear();
          this.groupCache.flushAll();
          this.emit("reset", { sessionId: this.id, reason: "identity_change" });
        }
        if (incoming && stored !== incoming) {
          await setSessionPhone(this.id, phone).catch(() => {});
        }
        // Capture the connected device's WhatsApp profile name so the
        // inbox header shows something human ("Acme Support") instead
        // of just the phone number. Baileys exposes this on
        // `sock.user.name` once the handshake completes — falls back to
        // `verifiedName` (WA Business) when the personal name is null.
        const deviceName =
          this.sock?.user?.name ||
          this.sock?.user?.verifiedName ||
          null;
        if (deviceName) {
          await setSessionDeviceName(this.id, deviceName).catch(() => {});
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
      this.emit("ready", { sessionId: this.id });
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
        this.io
          ?.to("role:admin")
          .emit("wa_alert", {
            type: "logout",
            sessionId: this.id,
            reason: reasonName,
            ts: Date.now(),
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
      if (!this.stopped) this._scheduleReconnect();
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.stopped) return;
    const attempt = ++this.reconnectAttempts;
    // Cumulative counter (never resets on success) for /api/system/health.
    // `reconnectAttempts` is the backoff cursor that resets on connect.
    this.reconnectCount++;
    // Exponential backoff: 2s, 4s, 8s, … capped at RECONNECT_MAX_MS.
    const base = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_MIN_MS * 2 ** Math.min(attempt - 1, 6)
    );
    const jitter = crypto.randomInt(0, 1000);
    const delay = base + jitter;
    this.log.info({ attempt, delayMs: delay }, "wa_reconnect_scheduled");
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
      this.contactNames.set(jid, customName);
    } else {
      const fallback = this.savedNames.get(jid) || null;
      if (fallback) this.contactNames.set(jid, fallback);
      else this.contactNames.delete(jid);
    }
    this.log.debug({ jid, hasCustom: !!customName }, "live_name_map_updated");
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
      scheduleAvatarFetch({ sock: this.sock, sessionId: this.id, jid: c.id, chatJid: c.id, io: this.io });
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
        this.lidToPn.set(chatId, pn);
        chatId = pn;
      } else if (id) {
        const fallback = await getMessageChatIdById(this.id, id).catch(() => null);
        if (fallback) {
          this.lidToPn.set(chatId, fallback);
          chatId = fallback;
        }
      }
    }
    return chatId;
  }

  async _onMessagesUpdate(updates) {
    const touchedChats = new Set();
    for (const u of updates) {
      const id = u.key?.id;
      const chatId = await this._resolveChatIdForUpdate(u.key);
      if (!chatId || !id) continue;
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
    for (const u of updates) {
      const id = u.key?.id;
      const chatId = await this._resolveChatIdForUpdate(u.key);
      if (!chatId || !id) continue;
      const r = u.receipt || {};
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
      const inserted = await insertMessage(this.id, norm);
      if (!inserted) {
        // DEBUG: hot path. Expected during reconnect/history replay.
        this.log.debug(
          { id: norm.id, chatId: norm.chatId, source },
          "wa_message_duplicate"
        );
        return;
      }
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
        } else if (norm.pushName) {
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
      if (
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
      this.lidToPn.set(chatId, pn);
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
      const pPn = m.key.participantPn || m.key.senderPn || this.lidToPn.get(sender);
      if (pPn && pPn.endsWith("@s.whatsapp.net")) {
        this.lidToPn.set(sender, pPn);
        sender = pPn;
      }
    }
    const pushName = m.pushName || "";
    const senderName = this.contactNames.get(sender) || pushName || null;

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
    } else {
      // Unknown but non-skip type — log once for diagnostics, keep a generic
      // placeholder so the row still anchors a chat bump.
      const unknown = keys.find((k) => !SKIP_MESSAGE_KEYS.has(k));
      if (unknown) this.log.debug({ kind: unknown }, "wa_unknown_message_kind");
      text = "[unsupported message type]";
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

    return {
      id,
      chatId,
      fromMe,
      sender,
      pushName,
      senderName,
      ts,
      type,
      text,
      mediaUrl: null,
      mimetype,
      filename,
      preview,
      status,
      rawMessage: hasMedia ? inner : null,
      mediaDownloaded: false,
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
   * The session DB row must exist first (createSession in routes layer).
   */
  async start(sessionId) {
    if (this.sessions.has(sessionId)) return this.sessions.get(sessionId);
    const row = await getSession(sessionId);
    if (!row) throw new Error(`session not found: ${sessionId}`);
    const sess = new WhatsAppSession({
      id: sessionId,
      ownerUserId: row.ownerUserId,
      io: this.io,
      onStatusChange: this.onStatusChange,
    });
    this.sessions.set(sessionId, sess);
    try {
      await sess.start();
    } catch (e) {
      this.sessions.delete(sessionId);
      throw e;
    }
    return sess;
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
  async sendText(sessionId, chatId, text, senderProfile = null) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    // Single source of truth: write the outgoing row to PostgreSQL with a
    // PENDING status BEFORE the Baileys round-trip. The Baileys echo lands
    // back through messages.upsert with the same id we generated here, so
    // the ON CONFLICT DO NOTHING in insertMessage dedups it. Effect: the
    // thread can render the bubble (REST or socket) the instant /send/text
    // returns, instead of waiting for the upstream echo.
    const id = generateMessageID();
    const ts = Date.now();
    const me = sess.sock.user?.id || null;
    const pending = {
      id,
      chatId,
      fromMe: true,
      sender: me,
      pushName: null,
      ts,
      type: "text",
      text,
      mediaUrl: null,
      mimetype: null,
      filename: null,
      preview: text,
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
    };
    await insertMessage(sessionId, pending);
    await bumpChatFromMessage(sessionId, pending, { incUnread: false });
    sess._emitChatDelta(chatId).catch(() => {});
    sess.emit("message", sess._sanitize(pending));

    try {
      await sess.sock.sendMessage(chatId, { text }, { messageId: id });
      // sock.sendMessage resolves once the WA server has ACKed the message —
      // that's SERVER_ACK (=2 in Baileys' WAMessage.Status enum and what the
      // frontend StatusTick treats as the single-tick state). Writing 1
      // (PENDING) here leaves the bubble on the pending clock forever
      // because the subsequent DELIVERY_ACK / READ updates often arrive
      // keyed by the LID variant of the JID — handled by the receipt path,
      // but the SERVER_ACK transition needs to happen here, not there.
      const ok = await updateMessageStatus(sessionId, chatId, id, 2);
      if (ok) sess.emit("message-update", { id, chatId, status: 2 });
    } catch (e) {
      // Leave the PENDING row in place — UI shows a clock that never
      // advances, which is a clearer signal than a vanishing bubble.
      sess.log?.error({ err: e?.message, id, chatId }, "send_text_failed");
      throw e;
    }

    return { id };
  }

  /** Send a media payload (image or document). Throws if session is offline. */
  async sendMedia(sessionId, chatId, payload) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) {
      throw Object.assign(new Error("session not connected"), { status: 503 });
    }
    const result = await sess.sock.sendMessage(chatId, payload);
    return { id: result?.key?.id || null };
  }

  /** Mark messages as read on the WhatsApp side. */
  async readMessages(sessionId, keys) {
    const sess = this.sessions.get(sessionId);
    if (!sess?.sock || !sess.connected) return;
    await sess.sock.readMessages(keys).catch(() => {});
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
