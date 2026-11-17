// The live Telegram connection (docs/telegram-inbox-plan.md §8): one GramJS
// client for the current account, its update handlers, the connect-time sync,
// and every call the inbox makes (send, edit, delete, read, media).
//
// One connection only: never run two backends with the same session. Telegram
// ends a session used from two places at once.

import { Api, utils } from "telegram";
import { NewMessage } from "telegram/events/index.js";
import { EditedMessage } from "telegram/events/EditedMessage.js";
import { DeletedMessage } from "telegram/events/DeletedMessage.js";
import { Raw } from "telegram/events/Raw.js";
import { CustomFile } from "telegram/client/uploads.js";
import { returnBigInt } from "telegram/Helpers.js";
import fsp from "node:fs/promises";

import { telegramConfig } from "./config.js";
import { createTelegramClient, rpcError, floodSeconds } from "./client.js";
import {
  currentAccount,
  accountSession,
  setAccountStatus,
  updateAccountProfile,
  upsertPeer,
  setDialogState,
  getPeer,
  getMessage,
  maxMsgId,
  markDeleted,
  markOutgoingRead,
  setUnread,
  setMediaPath,
  listChats,
  getChat,
  mapMessage,
} from "./db.js";
import { peerFromEntity, peerIdOf, messageRow, displayName, eagerMedia } from "./normalize.js";
import { persistTelegramMessage } from "./ingest.js";
import { emitInbox, emitAdmins } from "./realtime.js";
import { replayTelegramDlq, pendingTelegramDlq } from "./dlq.js";
import { writeMedia, messageMediaRel, absMediaPath, avatarRel, mediaExists, toVoiceOgg } from "./media.js";
import { audit } from "../auth/audit.js";
import { logger } from "../util/logger.js";

const SYNC_MESSAGES = 50;
const HEALTH_MS = 60_000;
const DLQ_MS = 5 * 60_000;
const AVATAR_TTL_MS = 7 * 24 * 3_600_000;
const LOGGED_OUT = new Set([
  "AUTH_KEY_UNREGISTERED",
  "AUTH_KEY_INVALID",
  "AUTH_KEY_DUPLICATED",
  "SESSION_REVOKED",
  "SESSION_EXPIRED",
  "USER_DEACTIVATED",
  "USER_DEACTIVATED_BAN",
]);

export class TelegramHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const offline = () => new TelegramHttpError(503, "telegram_offline", "Telegram isn't connected right now.");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs fn; on FLOOD_WAIT up to maxWait seconds, waits and tries once more. */
async function withFlood(fn, maxWait = 120) {
  try {
    return await fn();
  } catch (e) {
    const s = floodSeconds(e);
    if (s == null || s > maxWait) throw e;
    logger.warn({ seconds: s }, "tg_flood_wait");
    await sleep(s * 1000 + 500);
    return fn();
  }
}

class TelegramService {
  constructor() {
    this.client = null;
    this.account = null; // { id, name, username, phone, ... } of the live account
    this.status = "disconnected";
    this.syncing = false;
    this.timers = {};
    this.downloads = new Map(); // "peer:msg" -> Promise<raw row>
    this.mediaQueue = Promise.resolve();
  }

  publicStatus() {
    return { status: this.status, account: this.account ? pickAccount(this.account) : null };
  }

  _setStatus(status) {
    this.status = status;
    const payload = this.publicStatus();
    emitInbox("tg:status", payload);
    emitAdmins("tg:status", payload);
    logger.info({ status, accountId: this.account?.id ?? null }, "tg_status");
  }

  connected() {
    return this.status === "connected" && !!this.client;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Boot Phase 4: reconnect the stored account. Never throws. */
  async boot() {
    if (!telegramConfig().enabled) return;
    if (!this.timers.dlq) {
      this.timers.dlq = setInterval(() => this._drainDlq(), DLQ_MS);
      this.timers.dlq.unref?.();
      setTimeout(() => this._drainDlq(), 15_000).unref?.();
    }
    try {
      const account = await currentAccount();
      this.account = account;
      if (!account || account.status !== "connected" || !account.hasSession) return;
      if (!telegramConfig().appConfigured) {
        logger.warn({ accountId: account.id }, "tg_boot_no_app");
        return;
      }
      this._setStatus("connecting");
      const session = await accountSession(account.id);
      const client = createTelegramClient(session);
      await client.connect();
      if (!(await client.checkAuthorization())) {
        await this._loggedOut(client, "authorization_missing");
        return;
      }
      await this.adopt(account, client);
    } catch (e) {
      logger.error({ err: e?.message }, "tg_boot_failed");
      if (this.status === "connecting") this._setStatus("disconnected");
    }
  }

  /** Takes over a connected, authorized client (from boot or a finished pairing). */
  async adopt(account, client) {
    if (this.client && this.client !== client) await this.client.destroy().catch(() => {});
    this.client = client;
    this.account = account;
    this._registerHandlers(client);
    try {
      const me = await client.getMe();
      if (me) {
        const profile = { name: displayName(me) || account.name, username: me.username || null, phone: me.phone ? `+${me.phone}` : null };
        await updateAccountProfile(account.id, profile);
        this.account = { ...account, ...profile };
      }
    } catch (e) {
      logger.warn({ err: e?.message }, "tg_get_me_failed");
    }
    this._setStatus("connected");
    logger.info({ accountId: account.id }, "tg_connected");
    if (!this.timers.health) {
      this.timers.health = setInterval(() => this._health(), HEALTH_MS);
      this.timers.health.unref?.();
    }
    this.sync().catch((e) => logger.error({ err: e?.message }, "tg_sync_failed"));
  }

  /** Admin Disconnect: logs out on Telegram, wipes the session, keeps every chat. */
  async disconnect(actor) {
    const account = this.account || (await currentAccount());
    const client = this.client;
    this.client = null;
    if (client) {
      await client.invoke(new Api.auth.LogOut()).catch((e) => logger.warn({ err: rpcError(e) }, "tg_logout_call_failed"));
      await client.destroy().catch(() => {});
    }
    if (account) await setAccountStatus(account.id, "disconnected", { clearSession: true });
    this._setStatus("disconnected");
    logger.info({ accountId: account?.id ?? null }, "tg_disconnected");
    await audit({
      eventType: "telegram.disconnected",
      actorUserId: actor?.id ?? null,
      actorUsername: actor?.username ?? null,
      sourceIp: actor?.ip ?? null,
      detail: account ? { accountId: account.id, account: account.name } : null,
    });
  }

  /** Clean process exit: close the socket, keep the session. */
  async shutdown() {
    for (const t of Object.values(this.timers)) clearInterval(t);
    const c = this.client;
    this.client = null;
    if (c) await c.destroy().catch(() => {});
  }

  async _loggedOut(client, reason) {
    const account = this.account;
    if (client === this.client) this.client = null;
    await client?.destroy().catch(() => {});
    if (account) await setAccountStatus(account.id, "logged_out", { clearSession: true });
    this._setStatus("logged_out");
    logger.warn({ reason, accountId: account?.id ?? null }, "tg_logged_out_remotely");
    await audit({
      eventType: "telegram.logged_out_remotely",
      outcome: "success",
      detail: { reason, accountId: account?.id ?? null },
    });
  }

  async _health() {
    const client = this.client;
    if (!client) return;
    try {
      await client.invoke(new Api.updates.GetState());
    } catch (e) {
      if (LOGGED_OUT.has(rpcError(e))) await this._loggedOut(client, rpcError(e));
    }
  }

  async _drainDlq() {
    try {
      if ((await pendingTelegramDlq()) === 0) return;
      const r = await replayTelegramDlq(async (row) => {
        const res = await persistTelegramMessage(row, { live: false, emit: true });
        if (!res) throw new Error("persist failed again");
      });
      logger.info(r, "tg_dlq_drain");
    } catch (e) {
      logger.error({ err: e?.message }, "tg_dlq_drain_failed");
    }
  }

  // ── Updates ───────────────────────────────────────────────────────────────

  _registerHandlers(client) {
    const guard = (name, fn) => async (event) => {
      if (client !== this.client) return;
      try {
        await fn(event);
      } catch (e) {
        logger.error({ err: e?.message, handler: name }, "tg_update_failed");
      }
    };
    client.addEventHandler(guard("new", (ev) => this.ingestApiMessage(ev.message, { live: true })), new NewMessage({}));
    client.addEventHandler(guard("edit", (ev) => this.ingestApiMessage(ev.message, { live: false })), new EditedMessage({}));
    client.addEventHandler(guard("delete", (ev) => this._onDeleted(ev)), new DeletedMessage({}));
    client.addEventHandler(
      guard("read", (u) => this._onRead(u)),
      new Raw({
        types: [
          Api.UpdateReadHistoryOutbox,
          Api.UpdateReadChannelOutbox,
          Api.UpdateReadHistoryInbox,
          Api.UpdateReadChannelInbox,
        ],
      })
    );
  }

  /** Api.Message → peer row + normalized message → the single pipeline. */
  async ingestApiMessage(message, { live = false, emit = true, clientId = null, sentByUserId = null } = {}) {
    if (!message || !(message instanceof Api.Message || message instanceof Api.MessageService)) return null;
    const accountId = this.account?.id;
    if (!accountId) return null;
    let chat = message.chat;
    if (!chat && live) chat = await message.getChat?.().catch(() => null);
    const peer = chat ? peerFromEntity(chat) : null;
    if (peer) await upsertPeer(accountId, peer);
    let fromName = null;
    if (!message.out && peer && peer.kind !== "user") {
      let sender = message.sender;
      if (!sender && live) sender = await message.getSender?.().catch(() => null);
      fromName = displayName(sender) || (message.post ? peer.title : null);
    }
    let forwardedFrom = null;
    if (message.fwdFrom) {
      const f = message.forward;
      forwardedFrom = displayName(f?.sender) || displayName(f?.chat) || message.fwdFrom.fromName || null;
    }
    const row = { ...messageRow(accountId, message, { fromName, forwardedFrom }), clientId, sentByUserId };
    const r = await persistTelegramMessage(row, { live, emit, kind: peer?.kind });
    if (r?.inserted && live && eagerMedia(row)) this._queueDownload(row.peerId, row.msgId, message);
    return r;
  }

  async _onDeleted(ev) {
    const accountId = this.account?.id;
    if (!accountId) return;
    const peerId = ev.peer ? peerIdOf(ev.peer) : null;
    const rows = await markDeleted(accountId, peerId, (ev.deletedIds || []).map(String));
    await this._emitRows(rows);
  }

  async _onRead(u) {
    const accountId = this.account?.id;
    if (!accountId) return;
    if (u instanceof Api.UpdateReadHistoryOutbox || u instanceof Api.UpdateReadChannelOutbox) {
      const peerId = u instanceof Api.UpdateReadChannelOutbox ? peerIdOf(new Api.PeerChannel({ channelId: u.channelId })) : peerIdOf(u.peer);
      await this._emitRows(await markOutgoingRead(accountId, peerId, String(u.maxId)), { chats: false });
      return;
    }
    // Read on another device (the phone): follow its unread count.
    const peerId = u instanceof Api.UpdateReadChannelInbox ? peerIdOf(new Api.PeerChannel({ channelId: u.channelId })) : peerIdOf(u.peer);
    await setUnread(accountId, peerId, u.stillUnreadCount ?? 0, String(u.maxId));
    const chat = await getChat(accountId, peerId);
    if (chat) emitInbox("tg:chats", { chats: [chat] });
  }

  async _emitRows(rows, { chats = true } = {}) {
    const peers = new Set();
    for (const r of rows) {
      emitInbox("tg:message-update", { message: mapMessage(r) });
      peers.add(String(r.peer_id));
    }
    if (!chats || !peers.size) return;
    const list = (await Promise.all([...peers].map((p) => getChat(this.account.id, p)))).filter(Boolean);
    if (list.length) emitInbox("tg:chats", { chats: list });
  }

  // ── Sync ──────────────────────────────────────────────────────────────────

  /**
   * After every connect: the newest chats, their unread/read state and the
   * messages newer than what the DB already holds (≤ 50 per chat). Older
   * history loads only when someone scrolls up (history()).
   */
  async sync() {
    if (this.syncing || !this.connected()) return;
    this.syncing = true;
    const client = this.client;
    const accountId = this.account.id;
    let done = 0;
    let total = 0;
    try {
      const dialogs = await withFlood(() => client.getDialogs({ limit: telegramConfig().syncChats }));
      total = dialogs.length;
      emitInbox("tg:sync", { active: true, done, total });
      for (const d of dialogs) {
        if (client !== this.client) return;
        const peer = peerFromEntity(d.entity);
        if (peer) {
          await upsertPeer(accountId, peer);
          await setDialogState(accountId, peer.peerId, {
            unreadCount: d.unreadCount,
            pinned: d.pinned,
            archived: d.archived,
            readInboxMaxId: d.dialog?.readInboxMaxId != null ? String(d.dialog.readInboxMaxId) : null,
            readOutboxMaxId: d.dialog?.readOutboxMaxId != null ? String(d.dialog.readOutboxMaxId) : "0",
          });
          const top = d.message?.id ?? 0;
          const have = await maxMsgId(accountId, peer.peerId);
          if (top > have) {
            const msgs = await withFlood(() => client.getMessages(d.entity, { limit: SYNC_MESSAGES, minId: have }));
            for (const m of [...msgs].reverse()) await this.ingestApiMessage(m, { emit: false });
          }
          if (d.dialog?.readOutboxMaxId) await markOutgoingRead(accountId, peer.peerId, String(d.dialog.readOutboxMaxId));
        }
        done++;
        if (done % 5 === 0 || done === total) emitInbox("tg:sync", { active: true, done, total });
      }
      emitInbox("tg:chats", { chats: await listChats(accountId) });
      logger.info({ chats: total }, "tg_sync_done");
    } finally {
      this.syncing = false;
      emitInbox("tg:sync", { active: false, done, total });
    }
  }

  /**
   * Older messages for a chat whose DB history is exhausted. Fetches one page
   * before `beforeMsgId` from Telegram into the DB. Returns how many came back.
   */
  async fetchOlder(peerRow, beforeMsgId, limit) {
    if (!this.connected()) return 0;
    const input = await this._inputPeer(peerRow);
    const msgs = await withFlood(() =>
      this.client.getMessages(input, { limit, offsetId: beforeMsgId ? Number(beforeMsgId) : 0 })
    );
    for (const m of [...msgs].reverse()) await this.ingestApiMessage(m, { emit: false });
    return msgs.length;
  }

  // ── Outbound ──────────────────────────────────────────────────────────────

  async _inputPeer(peerRow) {
    const marked = String(peerRow.peer_id);
    try {
      return await this.client.getInputEntity(returnBigInt(marked));
    } catch {
      // Not in GramJS's in-memory cache (e.g. after a restart): build it from the stored access hash.
    }
    const [id, type] = utils.resolveId(returnBigInt(marked));
    if (type === Api.PeerUser) {
      if (!peerRow.access_hash) throw new TelegramHttpError(409, "peer_unknown", "This chat isn't reachable yet. Open it on the phone once, then try again.");
      return new Api.InputPeerUser({ userId: id, accessHash: returnBigInt(peerRow.access_hash) });
    }
    if (type === Api.PeerChat) return new Api.InputPeerChat({ chatId: id });
    if (!peerRow.access_hash) throw new TelegramHttpError(409, "peer_unknown", "This chat isn't reachable yet. Open it on the phone once, then try again.");
    return new Api.InputPeerChannel({ channelId: id, accessHash: returnBigInt(peerRow.access_hash) });
  }

  /**
   * The current account's id. Offline paths (read marks, stored files) can run
   * before any connect cached it, e.g. right after boot with a disconnected account.
   */
  async _accountId() {
    if (this.account?.id) return this.account.id;
    this.account = await currentAccount();
    return this.account?.id ?? null;
  }

  async _peerOrThrow(peerId) {
    const accountId = await this._accountId();
    const row = accountId ? await getPeer(accountId, peerId) : null;
    if (!row) throw new TelegramHttpError(404, "not_found", "Chat not found");
    return row;
  }

  _requireOnline() {
    if (!this.connected()) throw offline();
  }

  async sendText(peerId, { text, replyTo, clientId }, user) {
    this._requireOnline();
    const peer = await this._peerOrThrow(peerId);
    const input = await this._inputPeer(peer);
    const sent = await this._send(() =>
      this.client.sendMessage(input, { message: text, replyTo: replyTo ? Number(replyTo) : undefined, parseMode: false, linkPreview: true })
    );
    return this._afterSend(sent, clientId, user);
  }

  async sendMedia(peerId, { buffer, name, mime, caption, replyTo, clientId, voice }, user) {
    this._requireOnline();
    const peer = await this._peerOrThrow(peerId);
    const input = await this._inputPeer(peer);
    let data = buffer;
    let fileName = name || "file";
    const opts = { caption: caption || "", replyTo: replyTo ? Number(replyTo) : undefined, parseMode: false, workers: 4 };
    if (voice) {
      const ogg = /^audio\/ogg/.test(mime || "") ? { buffer, seconds: 0 } : await toVoiceOgg(buffer);
      data = ogg.buffer;
      fileName = "voice.ogg";
      opts.voiceNote = true;
      opts.attributes = [new Api.DocumentAttributeAudio({ voice: true, duration: ogg.seconds || 0 })];
    } else {
      // Telegram rejects photos over 10 MB; send those (and anything not an image/video) as a file.
      const isImage = /^image\/(jpeg|png|webp)$/.test(mime || "");
      const isVideo = /^video\//.test(mime || "");
      if ((isImage && data.length > 10 * 1024 * 1024) || (!isImage && !isVideo)) opts.forceDocument = true;
      if (isVideo) opts.supportsStreaming = true;
    }
    opts.file = new CustomFile(fileName, data.length, "", data);
    const sent = await this._send(() => this.client.sendFile(input, opts));
    const r = await this._afterSend(sent, clientId, user, { raw: true });
    // We already hold the bytes: store them instead of downloading them back.
    if (r && r.has_media && !r.media_path) {
      const rel = messageMediaRel(r);
      await writeMedia(rel, data);
      const updated = await setMediaPath(this.account.id, String(r.peer_id), String(r.msg_id), rel);
      return mapMessage(updated);
    }
    return mapMessage(r);
  }

  async _send(fn) {
    try {
      return await fn();
    } catch (e) {
      throw mapSendError(e);
    }
  }

  async _afterSend(sent, clientId, user, { raw = false } = {}) {
    const r = await this.ingestApiMessage(sent, { live: true, clientId: clientId || null, sentByUserId: user?.id ?? null });
    if (!r) throw new TelegramHttpError(500, "persist_failed", "Sent, but saving it failed; it will appear shortly.");
    return raw ? r.row : mapMessage(r.row);
  }

  async editText(peerId, msgId, text, user) {
    this._requireOnline();
    const row = await getMessage(this.account.id, peerId, msgId);
    if (!row) throw new TelegramHttpError(404, "not_found", "Message not found");
    if (!row.from_me || row.sent_by_user_id !== user.id) {
      throw new TelegramHttpError(403, "not_sender", "Only the person who sent a message can edit it.");
    }
    if (row.deleted_at) throw new TelegramHttpError(409, "deleted", "This message was deleted.");
    const peer = await this._peerOrThrow(peerId);
    const input = await this._inputPeer(peer);
    let edited;
    try {
      edited = await this.client.editMessage(input, { message: Number(msgId), text, parseMode: false });
    } catch (e) {
      if (rpcError(e) === "MESSAGE_NOT_MODIFIED") return mapMessage(row);
      if (rpcError(e) === "MESSAGE_EDIT_TIME_EXPIRED") throw new TelegramHttpError(409, "edit_expired", "This message is too old to edit.");
      throw mapSendError(e);
    }
    const r = await this.ingestApiMessage(edited, { live: false });
    return mapMessage(r?.row || (await getMessage(this.account.id, peerId, msgId)));
  }

  async deleteForEveryone(peerId, msgId) {
    this._requireOnline();
    const row = await getMessage(this.account.id, peerId, msgId);
    if (!row) throw new TelegramHttpError(404, "not_found", "Message not found");
    if (!row.from_me) throw new TelegramHttpError(403, "not_sender", "Only the company's own messages can be deleted.");
    const peer = await this._peerOrThrow(peerId);
    const input = await this._inputPeer(peer);
    await this._send(() => this.client.deleteMessages(input, [Number(msgId)], { revoke: true }));
    await this._emitRows(await markDeleted(this.account.id, peerId, [String(msgId)]));
  }

  /** After "Delete Telegram data": the deleted account is no longer the current one. */
  forgetAccount(accountId) {
    if (this.account?.id !== accountId) return;
    this.account = null;
    this._setStatus("disconnected");
  }

  async markRead(peerId) {
    const accountId = await this._accountId();
    if (!accountId) throw offline();
    const peer = await this._peerOrThrow(peerId);
    if (this.connected() && peer.unread_count > 0) {
      const input = await this._inputPeer(peer);
      const maxId = Number(peer.last_message_id || 0);
      const call = input instanceof Api.InputPeerChannel
        ? new Api.channels.ReadHistory({ channel: input, maxId })
        : new Api.messages.ReadHistory({ peer: input, maxId });
      await this._send(() => this.client.invoke(call));
    }
    await setUnread(accountId, peerId, 0);
    const chat = await getChat(accountId, peerId);
    if (chat) emitInbox("tg:chats", { chats: [chat] });
  }

  // ── Media ─────────────────────────────────────────────────────────────────

  _queueDownload(peerId, msgId, message) {
    this.mediaQueue = this.mediaQueue
      .then(() => this.ensureMedia(peerId, msgId, message))
      .catch((e) => logger.warn({ err: e?.message, peerId, msgId }, "tg_media_eager_failed"));
  }

  /**
   * The message's file on disk (downloads it on first use). Returns the raw
   * row with media_path set. One download per message at a time.
   */
  async ensureMedia(peerId, msgId, message = null) {
    const accountId = await this._accountId();
    if (!accountId) throw offline();
    const row = await getMessage(accountId, peerId, msgId);
    if (!row || !row.has_media) throw new TelegramHttpError(404, "not_found", "No file for this message");
    if (row.media_path && (await mediaExists(row.media_path))) return row;
    const key = `${peerId}:${msgId}`;
    if (this.downloads.has(key)) return this.downloads.get(key);
    const job = (async () => {
      this._requireOnline();
      let msg = message;
      if (!msg) {
        const peer = await this._peerOrThrow(peerId);
        const input = await this._inputPeer(peer);
        [msg] = await withFlood(() => this.client.getMessages(input, { ids: [Number(msgId)] }));
      }
      if (!msg?.media) throw new TelegramHttpError(410, "media_gone", "This file is no longer available on Telegram.");
      const buf = await withFlood(() => this.client.downloadMedia(msg, {}));
      if (!buf || !buf.length) throw new TelegramHttpError(410, "media_gone", "This file is no longer available on Telegram.");
      const rel = messageMediaRel(row);
      await writeMedia(rel, buf);
      const updated = await setMediaPath(accountId, peerId, msgId, rel);
      emitInbox("tg:message-update", { message: mapMessage(updated) });
      return updated;
    })();
    this.downloads.set(key, job);
    try {
      return await job;
    } finally {
      this.downloads.delete(key);
    }
  }

  /** Small profile photo for a chat, cached a week. Returns an absolute path or null. */
  async avatar(peerId) {
    const accountId = await this._accountId();
    if (!accountId) return null;
    const rel = avatarRel(accountId, peerId);
    const abs = absMediaPath(rel);
    let fresh = false;
    try {
      fresh = Date.now() - (await fsp.stat(abs)).mtimeMs < AVATAR_TTL_MS;
    } catch {}
    if (fresh || !this.connected()) return (await mediaExists(rel)) ? abs : null;
    const peer = await getPeer(accountId, peerId);
    if (!peer?.has_photo) return null;
    try {
      const input = await this._inputPeer(peer);
      const buf = await this.client.downloadProfilePhoto(input, { isBig: false });
      if (!buf || !buf.length) return (await mediaExists(rel)) ? abs : null;
      await writeMedia(rel, buf);
      return abs;
    } catch (e) {
      logger.debug({ err: e?.message, peerId }, "tg_avatar_failed");
      return (await mediaExists(rel)) ? abs : null;
    }
  }
}

function pickAccount(a) {
  return { id: a.id, name: a.name, username: a.username ?? null, phone: a.phone ?? null };
}

function mapSendError(e) {
  if (e instanceof TelegramHttpError) return e;
  const name = rpcError(e);
  const flood = floodSeconds(e);
  if (flood != null) return new TelegramHttpError(429, "flood_wait", `Telegram asks to wait ${flood} s before sending again.`);
  if (/^(CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|USER_BANNED_IN_CHANNEL|CHAT_RESTRICTED)$/.test(name)) {
    return new TelegramHttpError(403, "write_forbidden", "The company account can't post in this chat.");
  }
  if (name === "USER_IS_BLOCKED" || name === "YOU_BLOCKED_USER" || name === "PEER_ID_INVALID") {
    return new TelegramHttpError(403, "blocked", "This person can't be messaged (blocked or not reachable).");
  }
  if (name === "MESSAGE_TOO_LONG") return new TelegramHttpError(400, "too_long", "The message is too long for Telegram (4096 characters).");
  if (name === "MEDIA_CAPTION_TOO_LONG") return new TelegramHttpError(400, "too_long", "The caption is too long for Telegram.");
  if (name === "MESSAGE_ID_INVALID") return new TelegramHttpError(404, "not_found", "Telegram no longer has this message.");
  if (name === "MESSAGE_DELETE_FORBIDDEN") return new TelegramHttpError(403, "delete_forbidden", "Telegram doesn't allow deleting this message for everyone.");
  logger.error({ err: e?.message, rpc: name }, "tg_send_failed");
  return new TelegramHttpError(502, "telegram_error", "Telegram didn't accept that. Try again.");
}

export const telegramService = new TelegramService();
