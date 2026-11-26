// The live Slack connection: one Socket Mode stream + one WebClient for the
// connected workspace, its event handlers, the connect-time sync, and every
// call the inbox makes (send, history, media). Mirrors telegram/service.js.
//
// One connection only: never run two backends with the same app token. Slack
// allows multiple Socket Mode connections, but two inboxes would double-handle
// every event, so we treat it as single-connection like WhatsApp/Telegram.

import { slackConfig } from "./config.js";
import { createSlackClients, slackError } from "./client.js";
import {
  currentWorkspace,
  saveConnectedWorkspace,
  setWorkspaceStatus,
  upsertChannel,
  getChannel,
  getChat,
  getMessage,
  getMessageByClientId,
  listChats,
  maxTsMs,
  markDeleted,
  setUnread,
  setMediaPath,
  mapMessage,
} from "./db.js";
import { messageRow, peerFromConversation, userDisplayName, channelKindFromId, eagerMedia } from "./normalize.js";
import { persistSlackMessage } from "./ingest.js";
import { emitInbox, emitAdmins } from "./realtime.js";
import { replaySlackDlq, pendingSlackDlq } from "./dlq.js";
import { fileMediaRel, absMediaPath, mediaExists, writeMedia, downloadSlackFile } from "./media.js";
import { audit } from "../auth/audit.js";
import { logger } from "../util/logger.js";

const DLQ_MS = 5 * 60_000;
const USER_TTL_MS = 60 * 60_000;

export class SlackHttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const offline = () => new SlackHttpError(503, "slack_offline", "Slack isn't connected right now.");

class SlackService {
  constructor() {
    this.web = null;
    this.socket = null;
    this.workspace = null; // { id, teamId, name, botUserId }
    this.selfUserId = null;
    this.selfBotId = null;
    this.status = "disconnected";
    this.syncing = false;
    this.timers = {};
    this.users = new Map(); // userId -> { name, at }
    this.mediaQueue = Promise.resolve();
    this.downloads = new Map();
  }

  publicStatus() {
    return { status: this.status, workspace: this.workspace ? pickWorkspace(this.workspace) : null };
  }

  _setStatus(status) {
    this.status = status;
    const payload = this.publicStatus();
    emitInbox("slack:status", payload);
    emitAdmins("slack:status", payload);
    logger.info({ status, workspaceId: this.workspace?.id ?? null }, "slack_status");
  }

  connected() {
    return this.status === "connected" && !!this.web && !!this.socket;
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** Boot Phase 4: connect if the feature is on and tokens are configured. Never throws. */
  async boot() {
    const cfg = slackConfig();
    if (!cfg.enabled) return;
    if (!this.timers.dlq) {
      this.timers.dlq = setInterval(() => this._drainDlq(), DLQ_MS);
      this.timers.dlq.unref?.();
      setTimeout(() => this._drainDlq(), 15_000).unref?.();
    }
    this.workspace = await currentWorkspace();
    if (!cfg.tokensConfigured) return;
    // Only auto-reconnect a workspace that was connected (not one an admin disconnected).
    if (this.workspace && this.workspace.status !== "connected") return;
    await this.connect().catch((e) => logger.error({ err: e?.message }, "slack_boot_failed"));
  }

  /** Opens the Socket Mode stream and adopts the workspace. Admin "Connect" calls this too. */
  async connect(actor = null) {
    const cfg = slackConfig();
    if (!cfg.enabled) throw new SlackHttpError(503, "slack_disabled", "Slack isn't turned on for this portal.");
    if (!cfg.tokensConfigured) throw new SlackHttpError(409, "no_tokens", "Add the Slack bot and app tokens first.");
    if (this.connected()) return this.publicStatus();
    this._setStatus("connecting");
    const { web, socket } = createSlackClients(cfg.botToken, cfg.appToken);
    let auth;
    try {
      auth = await web.auth.test();
    } catch (e) {
      this._setStatus("disconnected");
      throw new SlackHttpError(401, "bad_tokens", `Slack rejected the token (${slackError(e) || "auth_failed"}).`);
    }
    this.web = web;
    this.socket = socket;
    this.selfUserId = auth.user_id || null;
    this.selfBotId = auth.bot_id || null;
    this.workspace = await saveConnectedWorkspace({
      teamId: auth.team_id,
      name: auth.team,
      botUserId: auth.user_id,
      byUserId: actor?.id ?? null,
    });
    this._registerHandlers(socket);
    socket.on("disconnect", () => {
      if (this.socket === socket && this.status === "connected") this._setStatus("connecting");
    });
    socket.on("authenticated", () => {
      if (this.socket === socket) this._setStatus("connected");
    });
    await socket.start();
    this._setStatus("connected");
    logger.info({ workspaceId: this.workspace.id, team: auth.team }, "slack_connected");
    if (actor) {
      await audit({
        eventType: "slack.connected",
        actorUserId: actor.id ?? null,
        actorUsername: actor.username ?? null,
        sourceIp: actor.ip ?? null,
        detail: { teamId: auth.team_id, team: auth.team },
      });
    }
    this.sync().catch((e) => logger.error({ err: e?.message }, "slack_sync_failed"));
    return this.publicStatus();
  }

  /** Admin Disconnect: closes the socket, keeps every chat. */
  async disconnect(actor) {
    const workspace = this.workspace || (await currentWorkspace());
    const socket = this.socket;
    this.socket = null;
    this.web = null;
    if (socket) await socket.disconnect().catch(() => {});
    if (workspace) await setWorkspaceStatus(workspace.id, "disconnected");
    this._setStatus("disconnected");
    logger.info({ workspaceId: workspace?.id ?? null }, "slack_disconnected");
    await audit({
      eventType: "slack.disconnected",
      actorUserId: actor?.id ?? null,
      actorUsername: actor?.username ?? null,
      sourceIp: actor?.ip ?? null,
      detail: workspace ? { workspaceId: workspace.id, team: workspace.name } : null,
    });
  }

  /** Clean process exit: close the socket, keep everything. */
  async shutdown() {
    for (const t of Object.values(this.timers)) clearInterval(t);
    const s = this.socket;
    this.socket = null;
    this.web = null;
    if (s) await s.disconnect().catch(() => {});
  }

  /** After "Delete Slack data": the deleted workspace is no longer the current one. */
  forgetWorkspace(workspaceId) {
    if (this.workspace?.id !== workspaceId) return;
    this.workspace = null;
    this._setStatus("disconnected");
  }

  async _drainDlq() {
    try {
      if ((await pendingSlackDlq()) === 0) return;
      const r = await replaySlackDlq(async (row) => {
        const res = await persistSlackMessage(row, { live: false, emit: true });
        if (!res) throw new Error("persist failed again");
      });
      logger.info(r, "slack_dlq_drain");
    } catch (e) {
      logger.error({ err: e?.message }, "slack_dlq_drain_failed");
    }
  }

  // ── Inbound ───────────────────────────────────────────────────────────────

  _registerHandlers(socket) {
    socket.on("message", async ({ event, ack }) => {
      try {
        await ack?.();
      } catch {}
      if (socket !== this.socket) return;
      try {
        await this._onMessage(event);
      } catch (e) {
        logger.error({ err: e?.message }, "slack_update_failed");
      }
    });
  }

  async _onMessage(event) {
    const ws = this.workspace;
    if (!ws || !event?.channel) return;
    if (event.subtype === "message_deleted") {
      const rows = await markDeleted(ws.id, event.channel, String(event.deleted_ts));
      await this._emitRows(rows);
      return;
    }
    if (event.subtype === "message_changed") {
      if (event.message?.ts) await this._ingestMessage(event.message, event.channel, { live: false });
      return;
    }
    await this._ingestMessage(event, event.channel, { live: true });
  }

  /** A Slack message object → channel row + normalized message → the single pipeline. */
  async _ingestMessage(m, channelId, { live = false, emit = true, clientId = null, sentByUserId = null } = {}) {
    const ws = this.workspace;
    if (!ws || !m?.ts) return null;
    const kind = m.channel_type ? mapChannelType(m.channel_type) : channelKindFromId(channelId);
    await upsertChannel(ws.id, { channelId, kind, name: "", isMember: true, isPrivate: kind !== "channel" });
    const isSelf = (this.selfUserId && m.user === this.selfUserId) || (this.selfBotId && m.bot_id === this.selfBotId);
    let fromName = null;
    if (m.user && !isSelf) fromName = await this._userName(m.user);
    else if (m.username) fromName = m.username; // bot_message carries a display name, no user id
    const row = { ...messageRow(m, { channelId, selfUserId: this.selfUserId, selfBotId: this.selfBotId, fromName }), workspaceId: ws.id, clientId, sentByUserId };
    const r = await persistSlackMessage(row, { live, emit, kind });
    if (r?.inserted && live && eagerMedia(row)) this._queueDownload(channelId, row.ts);
    return r;
  }

  async _emitRows(rows, { chats = true } = {}) {
    const channels = new Set();
    for (const r of rows) {
      emitInbox("slack:message-update", { message: mapMessage(r) });
      channels.add(String(r.channel_id));
    }
    if (!chats || !channels.size || !this.workspace) return;
    const list = (await Promise.all([...channels].map((c) => getChat(this.workspace.id, c)))).filter(Boolean);
    if (list.length) emitInbox("slack:chats", { chats: list });
  }

  /** A user's display name, cached an hour. */
  async _userName(userId) {
    const hit = this.users.get(userId);
    if (hit && Date.now() - hit.at < USER_TTL_MS) return hit.name;
    let name = null;
    try {
      const r = await this.web?.users.info({ user: userId });
      name = userDisplayName(r?.user);
    } catch (e) {
      logger.debug({ err: slackError(e), userId }, "slack_user_lookup_failed");
    }
    this.users.set(userId, { name, at: Date.now() });
    return name;
  }

  // ── Sync ──────────────────────────────────────────────────────────────────

  /** After connect: the channels/DMs the bot is in, and the newest messages per chat. */
  async sync() {
    if (this.syncing || !this.connected()) return;
    this.syncing = true;
    const ws = this.workspace;
    const limit = slackConfig().syncMessages;
    let done = 0;
    try {
      const convos = await this._allConversations();
      emitInbox("slack:sync", { active: true, done, total: convos.length });
      for (const c of convos) {
        if (!this.connected()) return;
        const peer = peerFromConversation(c);
        if (peer) {
          if (peer.kind === "im" && peer.userId) peer.userName = await this._userName(peer.userId);
          await upsertChannel(ws.id, peer);
          if (peer.isMember) {
            const have = await maxTsMs(ws.id, peer.channelId);
            await this._historyPage(peer.channelId, { limit, oldestMs: have });
          }
        }
        done++;
        if (done % 5 === 0 || done === convos.length) emitInbox("slack:sync", { active: true, done, total: convos.length });
      }
      emitInbox("slack:chats", { chats: await listChats(ws.id) });
      logger.info({ chats: convos.length }, "slack_sync_done");
    } finally {
      this.syncing = false;
      emitInbox("slack:sync", { active: false, done, total: done });
    }
  }

  async _allConversations() {
    const out = [];
    let cursor;
    do {
      const r = await this.web.conversations.list({
        types: "public_channel,private_channel,mpim,im",
        exclude_archived: true,
        limit: 200,
        cursor,
      });
      out.push(...(r.channels || []));
      cursor = r.response_metadata?.next_cursor || "";
    } while (cursor);
    return out;
  }

  /** One page of a channel's history into the DB. `oldestMs` skips what we already have. */
  async _historyPage(channelId, { limit, oldestMs = 0, latestTs = null }) {
    const params = { channel: channelId, limit };
    if (oldestMs > 0) params.oldest = (oldestMs / 1000).toFixed(6);
    if (latestTs) {
      params.latest = latestTs;
      params.inclusive = false;
    }
    let r;
    try {
      r = await this.web.conversations.history(params);
    } catch (e) {
      logger.debug({ err: slackError(e), channelId }, "slack_history_failed");
      return 0;
    }
    const msgs = r.messages || [];
    for (const m of [...msgs].reverse()) await this._ingestMessage(m, channelId, { emit: false });
    return msgs.length;
  }

  /** Older messages for a chat whose DB history is exhausted. Returns how many came back. */
  async fetchOlder(channelId, beforeTs, limit) {
    if (!this.connected()) return 0;
    return this._historyPage(channelId, { limit, latestTs: beforeTs });
  }

  // ── Outbound ────────────────────────────────────────────────────────────

  _requireOnline() {
    if (!this.connected()) throw offline();
  }

  async _channelOrThrow(channelId) {
    const row = this.workspace ? await getChannel(this.workspace.id, channelId) : null;
    if (!row) throw new SlackHttpError(404, "not_found", "Chat not found");
    return row;
  }

  async sendText(channelId, { text, threadTs, clientId }, user) {
    this._requireOnline();
    await this._channelOrThrow(channelId);
    let res;
    try {
      res = await this.web.chat.postMessage({ channel: channelId, text, thread_ts: threadTs || undefined });
    } catch (e) {
      throw mapSendError(e);
    }
    const msg = { ...res.message, ts: res.ts, user: this.selfUserId, bot_id: res.message?.bot_id || this.selfBotId };
    const r = await this._ingestMessage(msg, channelId, { live: true, clientId, sentByUserId: user?.id ?? null });
    if (!r) throw new SlackHttpError(500, "persist_failed", "Sent, but saving it failed; it will appear shortly.");
    return mapMessage(r.row);
  }

  async sendFile(channelId, { buffer, name, caption, threadTs, clientId }, user) {
    this._requireOnline();
    await this._channelOrThrow(channelId);
    let res;
    try {
      res = await this.web.files.uploadV2({
        channel_id: channelId,
        file: buffer,
        filename: name || "file",
        initial_comment: caption || undefined,
        thread_ts: threadTs || undefined,
      });
    } catch (e) {
      throw mapSendError(e);
    }
    // uploadV2 posts the share message itself; the socket echo persists it with
    // the bytes already on Slack. For an immediate return, re-read the newest
    // message of this channel if the echo landed; else return a light ack.
    const file = res?.files?.[0]?.files?.[0] || res?.files?.[0] || null;
    if (clientId) {
      const existing = await getMessageByClientId(this.workspace.id, clientId);
      if (existing) return mapMessage(existing);
    }
    return { pending: true, channelId, file: file ? { id: file.id, name: file.name } : null };
  }

  // ── Media ─────────────────────────────────────────────────────────────────

  _queueDownload(channelId, ts) {
    this.mediaQueue = this.mediaQueue
      .then(() => this.ensureMedia(channelId, ts).catch(() => {}))
      .catch(() => {});
  }

  /** Downloads the message's first file to disk (on first use). Returns the raw row. */
  async ensureMedia(channelId, ts) {
    const ws = this.workspace;
    if (!ws) throw offline();
    const row = await getMessage(ws.id, channelId, ts);
    if (!row || !row.has_media) throw new SlackHttpError(404, "not_found", "No file for this message");
    if (row.media_path && (await mediaExists(row.media_path))) return row;
    const key = `${channelId}:${ts}`;
    if (this.downloads.has(key)) return this.downloads.get(key);
    const job = (async () => {
      const file = Array.isArray(row.files) ? row.files[0] : null;
      if (!file?.urlPrivate) throw new SlackHttpError(410, "media_gone", "This file is no longer available.");
      const cfg = slackConfig();
      const buf = await downloadSlackFile(file.urlPrivate, cfg.botToken);
      const rel = fileMediaRel(channelId, ts, file);
      await writeMedia(rel, buf);
      const updated = await setMediaPath(ws.id, channelId, ts, rel);
      emitInbox("slack:message-update", { message: mapMessage(updated) });
      return updated;
    })();
    this.downloads.set(key, job);
    try {
      return await job;
    } finally {
      this.downloads.delete(key);
    }
  }

  async mediaMeta(channelId, ts) {
    const row = await this.ensureMedia(channelId, ts);
    const file = Array.isArray(row.files) ? row.files[0] : null;
    return { abs: absMediaPath(row.media_path), mime: file?.mime || null, name: file?.name || `slack-${ts}` };
  }
}

function pickWorkspace(w) {
  return { id: w.id, teamId: w.teamId, name: w.name };
}

function mapChannelType(t) {
  if (t === "im") return "im";
  if (t === "channel") return "channel";
  return "group"; // group, mpim, private channel
}

function mapSendError(e) {
  if (e instanceof SlackHttpError) return e;
  const name = slackError(e);
  if (name === "not_in_channel" || name === "is_archived" || name === "channel_not_found") {
    return new SlackHttpError(403, "write_forbidden", "The bot can't post in this channel. Invite it there first.");
  }
  if (name === "msg_too_long") return new SlackHttpError(400, "too_long", "The message is too long for Slack.");
  if (name === "rate_limited" || e?.code === "slack_webapi_rate_limited") {
    return new SlackHttpError(429, "rate_limited", "Slack asked to slow down. Try again shortly.");
  }
  logger.error({ err: e?.message, slack: name }, "slack_send_failed");
  return new SlackHttpError(502, "slack_error", "Slack didn't accept that. Try again.");
}

export const slackService = new SlackService();
