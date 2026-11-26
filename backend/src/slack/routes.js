// /api/slack: the company Slack inbox. Mirrors telegram/routes.js.
//
//   GET    /config                                   any signed-in user
//   PUT    /account/tokens                           admin  save bot+app tokens, connect
//   POST   /account/connect | /account/disconnect    admin
//   DELETE /account/tokens                           admin  forget tokens (disconnect first)
//   DELETE /account/data                             admin  typed confirm, while disconnected
//   GET    /chats, /chats/:channelId/messages, /unread            writer
//   POST   /chats/:channelId/send | /send-media                  writer
//   GET    /chats/:channelId/messages/:ts/media                  writer
//
// writer = admin | operator; viewers get 403. Mutations need CSRF. Never
// imports WhatsApp, Telegram, notification or presence code (test-enforced).

import express from "express";
import multer from "multer";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { sendError } from "../util/httpError.js";
import { audit, ipOf } from "../auth/audit.js";

import { slackConfig, validTokens } from "./config.js";
import {
  currentWorkspace,
  deleteWorkspaceData,
  saveTokens,
  clearTokens,
  listChats,
  listMessages,
  getChannel,
  getMessage,
  getMessageByClientId,
  mapMessage,
  unreadTotals,
} from "./db.js";
import { slackService, SlackHttpError } from "./service.js";
import { contentDisposition } from "./media.js";

const router = express.Router();

const admin = requireRole("admin");
const writer = requireRole("admin", "operator");
const sendLimit = rateLimit({ capacity: 30, refillPerSec: 1, scope: "slack-send" });
const adminLimit = rateLimit({ capacity: 10, refillPerSec: 0.2, scope: "slack-admin" });

const CHANNEL_RE = /^[CDGW][A-Z0-9]{6,}$/;
const TS_RE = /^\d{10}\.\d{6}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEXT_MAX = 12000;

function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch((e) =>
      e instanceof SlackHttpError
        ? res.status(e.status).json({ error: e.message, code: e.code })
        : sendError(req, res, e)
    );
}

function bad(code, message) {
  return new SlackHttpError(400, code, message);
}

function channelParam(raw) {
  const s = String(raw ?? "");
  if (!CHANNEL_RE.test(s)) throw bad("bad_channel", "invalid channel");
  return s;
}

function tsParam(raw, what = "message") {
  const s = String(raw ?? "");
  if (!TS_RE.test(s)) throw bad("bad_ts", `invalid ${what}`);
  return s;
}

function clientIdOf(raw) {
  if (raw == null || raw === "") return null;
  if (!UUID_RE.test(String(raw))) throw bad("bad_client_id", "clientId must be a UUID");
  return String(raw).toLowerCase();
}

function textOf(raw, max, { required = true } = {}) {
  const text = typeof raw === "string" ? raw : "";
  if (required && !text.trim()) throw bad("empty", "Type a message first.");
  if (text.length > max) throw bad("too_long", `Slack allows ${max} characters.`);
  return text;
}

function actorOf(req) {
  return { id: req.user.id, username: req.user.username, ip: ipOf(req) };
}

async function workspaceOrThrow() {
  const workspace = await currentWorkspace();
  if (!workspace) throw new SlackHttpError(404, "no_workspace", "Slack isn't connected yet.");
  return workspace;
}

async function earlierSend(workspaceId, clientId) {
  if (!clientId) return null;
  const row = await getMessageByClientId(workspaceId, clientId);
  return row ? mapMessage(row) : null;
}

router.use(requireAuth());

router.get(
  "/config",
  asyncRoute(async (req, res) => {
    const canAdmin = req.user.role === "admin";
    const cfg = slackConfig();
    if (!cfg.enabled) {
      return res.json({ enabled: false, status: "disconnected", workspace: null, canAdmin, tokensConfigured: false, tokenSource: null });
    }
    const workspace = await currentWorkspace();
    let status = slackService.status;
    if (status === "disconnected" && workspace?.status === "logged_out") status = "logged_out";
    res.json({
      enabled: true,
      status,
      workspace: workspace ? { id: workspace.id, name: workspace.name, teamId: workspace.teamId } : null,
      canAdmin,
      tokensConfigured: cfg.tokensConfigured,
      tokenSource: cfg.tokenSource,
    });
  })
);

// Everything below needs the feature on.
router.use((_req, res, next) => {
  if (!slackConfig().enabled) {
    return res.status(503).json({ error: "Slack isn't turned on for this portal.", code: "slack_disabled" });
  }
  next();
});

// ── Account (admin) ─────────────────────────────────────────────────────────

router.put(
  "/account/tokens",
  admin,
  requireCsrf(),
  adminLimit,
  asyncRoute(async (req, res) => {
    const botToken = String(req.body?.botToken ?? "").trim();
    const appToken = String(req.body?.appToken ?? "").trim();
    if (!validTokens(botToken, appToken)) {
      throw bad("bad_tokens", "The bot token starts xoxb- and the app token starts xapp-. Copy both from api.slack.com/apps.");
    }
    if (slackConfig().tokenSource === "env") {
      throw new SlackHttpError(409, "tokens_from_env", "Slack tokens are set in backend/.env; change them there.");
    }
    if (slackService.connected()) {
      throw new SlackHttpError(409, "disconnect_first", "Disconnect Slack before changing its tokens.");
    }
    await saveTokens(botToken, appToken, req.user.id);
    await audit({
      eventType: "slack.tokens_saved",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      sourceIp: ipOf(req),
    });
    // Connect right away so the admin sees it come online.
    const status = await slackService.connect(actorOf(req));
    res.json({ ok: true, ...status });
  })
);

router.post(
  "/account/connect",
  admin,
  requireCsrf(),
  adminLimit,
  asyncRoute(async (req, res) => res.json(await slackService.connect(actorOf(req))))
);

router.post(
  "/account/disconnect",
  admin,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    await slackService.disconnect(actorOf(req));
    res.json({ ok: true });
  })
);

router.delete(
  "/account/tokens",
  admin,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    if (slackConfig().tokenSource === "env") {
      throw new SlackHttpError(409, "tokens_from_env", "Slack tokens are set in backend/.env; remove them there.");
    }
    if (slackService.connected()) {
      throw new SlackHttpError(409, "disconnect_first", "Disconnect Slack before clearing its tokens.");
    }
    await clearTokens();
    await audit({ eventType: "slack.tokens_cleared", actorUserId: req.user.id, actorUsername: req.user.username, sourceIp: ipOf(req) });
    res.json({ ok: true });
  })
);

router.delete(
  "/account/data",
  admin,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const workspace = await workspaceOrThrow();
    if (slackService.connected()) {
      throw new SlackHttpError(409, "disconnect_first", "Disconnect Slack before deleting its data.");
    }
    if (String(req.body?.confirmName ?? "").trim() !== workspace.name) {
      throw bad("confirm_mismatch", "Type the workspace name exactly to confirm.");
    }
    const deleted = await deleteWorkspaceData(workspace.id);
    slackService.forgetWorkspace(workspace.id);
    await audit({
      eventType: "slack.data_deleted",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      sourceIp: ipOf(req),
      detail: { workspaceId: workspace.id, team: workspace.name, ...deleted },
    });
    res.json({ ok: true, deleted });
  })
);

// ── Inbox (admin + operator) ─────────────────────────────────────────────────

router.get(
  "/unread",
  writer,
  asyncRoute(async (_req, res) => {
    const workspace = await currentWorkspace();
    res.json(workspace ? await unreadTotals(workspace.id) : { total: 0, chats: 0 });
  })
);

router.get(
  "/chats",
  writer,
  asyncRoute(async (req, res) => {
    const workspace = await currentWorkspace();
    if (!workspace) return res.json({ chats: [] });
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : "";
    res.json({ chats: await listChats(workspace.id, { q, limit: Number(req.query.limit) || 300 }) });
  })
);

router.get(
  "/chats/:channelId/messages",
  writer,
  asyncRoute(async (req, res) => {
    const workspace = await workspaceOrThrow();
    const channelId = channelParam(req.params.channelId);
    const before = req.query.before != null && req.query.before !== "" ? Number(req.query.before) : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const channel = await getChannel(workspace.id, channelId);
    if (!channel) throw new SlackHttpError(404, "not_found", "Chat not found");
    let page = await listMessages(workspace.id, channelId, { before, limit });
    // The DB ran out: page older history in from Slack (only then).
    if (!page.hasMore && page.rows.length < limit && slackService.connected()) {
      const oldest = page.rows[0] ? page.rows[0].ts : null;
      if (oldest) {
        const got = await slackService.fetchOlder(channelId, oldest, limit - page.rows.length).catch(() => 0);
        if (got > 0) {
          page = await listMessages(workspace.id, channelId, { before, limit });
          if (got >= limit - page.rows.length) page.hasMore = true;
        }
      }
    }
    res.json({ messages: page.rows.map(mapMessage), hasMore: page.hasMore });
  })
);

router.post(
  "/chats/:channelId/send",
  writer,
  requireCsrf(),
  sendLimit,
  asyncRoute(async (req, res) => {
    const workspace = await workspaceOrThrow();
    const channelId = channelParam(req.params.channelId);
    const clientId = clientIdOf(req.body?.clientId);
    const dupe = await earlierSend(workspace.id, clientId);
    if (dupe) return res.json({ message: dupe });
    const text = textOf(req.body?.text, TEXT_MAX);
    const threadTs = req.body?.threadTs ? tsParam(req.body.threadTs, "thread") : null;
    res.json({ message: await slackService.sendText(channelId, { text, threadTs, clientId }, req.user) });
  })
);

let upload = null;
function uploader() {
  const max = slackConfig().uploadMaxBytes;
  if (!upload || upload.max !== max) {
    upload = { max, mw: multer({ storage: multer.memoryStorage(), limits: { fileSize: max, files: 1 } }).single("file") };
  }
  return upload.mw;
}

function receiveFile(req, res, next) {
  uploader()(req, res, (err) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      const mb = Math.round(slackConfig().uploadMaxBytes / 1024 / 1024);
      return res.status(413).json({ error: `Files up to ${mb} MB.`, code: "too_large" });
    }
    if (err) return res.status(400).json({ error: "Upload failed", code: "bad_upload" });
    next();
  });
}

router.post(
  "/chats/:channelId/send-media",
  writer,
  requireCsrf(),
  sendLimit,
  receiveFile,
  asyncRoute(async (req, res) => {
    const workspace = await workspaceOrThrow();
    const channelId = channelParam(req.params.channelId);
    if (!req.file?.buffer?.length) throw bad("no_file", "Choose a file.");
    const clientId = clientIdOf(req.body?.clientId);
    const dupe = await earlierSend(workspace.id, clientId);
    if (dupe) return res.json({ message: dupe });
    const caption = textOf(req.body?.caption, TEXT_MAX, { required: false });
    const threadTs = req.body?.threadTs ? tsParam(req.body.threadTs, "thread") : null;
    const message = await slackService.sendFile(
      channelId,
      {
        buffer: req.file.buffer,
        name: Buffer.from(req.file.originalname || "file", "latin1").toString("utf8"),
        caption,
        threadTs,
        clientId,
      },
      req.user
    );
    res.json({ message });
  })
);

router.get(
  "/chats/:channelId/messages/:ts/media",
  writer,
  asyncRoute(async (req, res) => {
    const workspace = await workspaceOrThrow();
    const channelId = channelParam(req.params.channelId);
    const ts = tsParam(req.params.ts);
    const existing = await getMessage(workspace.id, channelId, ts);
    if (!existing?.has_media) throw new SlackHttpError(404, "not_found", "No file for this message");
    const { abs, mime, name } = await slackService.mediaMeta(channelId, ts);
    res.setHeader("Content-Disposition", contentDisposition(name, req.query.download === "1"));
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (mime) res.type(mime);
    res.sendFile(abs, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "File not found", code: "not_found" });
    });
  })
);

export default router;
