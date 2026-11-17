// /api/telegram: the company Telegram inbox (docs/telegram-inbox-plan.md §6).
//
//   GET    /config                                any signed-in user
//   GET    /account/status                        admin   pairing state (QR)
//   POST   /account/qr/start | /phone/start | /phone/code | /password | /cancel     admin
//   POST   /account/disconnect                    admin   logs out, keeps every chat
//   DELETE /account/data                          admin   typed confirm, while disconnected
//   GET    /chats, /chats/:peerId/messages, /unread            writer
//   POST   /chats/:peerId/send | /send-media | /read           writer
//   PATCH  /chats/:peerId/messages/:msgId                       writer (the sender only)
//   DELETE /chats/:peerId/messages/:msgId                       writer (company messages)
//   GET    /chats/:peerId/messages/:msgId/media, /chats/:peerId/photo   writer
//
// writer = admin | operator; viewers get 403. Mutations need CSRF. Never
// imports WhatsApp, notification or presence code (test-enforced).

import express from "express";
import multer from "multer";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { sendError } from "../util/httpError.js";
import { audit, ipOf } from "../auth/audit.js";

import { telegramConfig, validApp } from "./config.js";
import {
  currentAccount,
  deleteAccountData,
  saveAppCredentials,
  listChats,
  listMessages,
  getPeer,
  getMessage,
  getMessageByClientId,
  mapMessage,
  unreadTotals,
} from "./db.js";
import { telegramService, TelegramHttpError } from "./service.js";
import { telegramPairing } from "./pairing.js";
import { absMediaPath, contentDisposition } from "./media.js";

const router = express.Router();

const admin = requireRole("admin");
const writer = requireRole("admin", "operator");
const sendLimit = rateLimit({ capacity: 30, refillPerSec: 1, scope: "tg-send" });
const pairLimit = rateLimit({ capacity: 10, refillPerSec: 0.2, scope: "tg-pair" });
const secretLimit = rateLimit({ capacity: 5, refillPerSec: 1 / 12, scope: "tg-secret" });

const ID_RE = /^-?\d{1,20}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEXT_MAX = 4096;
const CAPTION_MAX = 1024;

/**
 * Like util/httpError's asyncRoute, but a TelegramHttpError keeps its own
 * user-facing message even at 5xx (offline, Telegram refused), where
 * sendError would hide it in production and log a server error.
 */
function asyncRoute(fn) {
  return (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch((e) =>
      e instanceof TelegramHttpError
        ? res.status(e.status).json({ error: e.message, code: e.code })
        : sendError(req, res, e)
    );
}

function bad(code, message) {
  return new TelegramHttpError(400, code, message);
}

function idParam(raw, what) {
  const s = String(raw ?? "");
  if (!ID_RE.test(s)) throw bad("bad_id", `invalid ${what}`);
  return s;
}

function actorOf(req) {
  return { id: req.user.id, username: req.user.username, ip: ipOf(req) };
}

async function accountOrThrow() {
  const account = await currentAccount();
  if (!account) throw new TelegramHttpError(404, "no_account", "Telegram isn't connected yet.");
  return account;
}

function clientIdOf(raw) {
  if (raw == null || raw === "") return null;
  if (!UUID_RE.test(String(raw))) throw bad("bad_client_id", "clientId must be a UUID");
  return String(raw).toLowerCase();
}

function textOf(raw, max, { required = true } = {}) {
  const text = typeof raw === "string" ? raw : "";
  if (required && !text.trim()) throw bad("empty", "Type a message first.");
  if (text.length > max) throw bad("too_long", `Telegram allows ${max} characters.`);
  return text;
}

/** A retry of a send that already went through gets the same message back. */
async function earlierSend(accountId, clientId) {
  if (!clientId) return null;
  const row = await getMessageByClientId(accountId, clientId);
  return row ? mapMessage(row) : null;
}

// Every route needs a portal session.
router.use(requireAuth());

router.get(
  "/config",
  asyncRoute(async (req, res) => {
    const canAdmin = req.user.role === "admin";
    const cfg = telegramConfig();
    if (!cfg.enabled) {
      return res.json({ enabled: false, status: "disconnected", account: null, canAdmin, appConfigured: false, appSource: null, apiId: null });
    }
    const account = await currentAccount();
    let status = telegramService.status;
    if (status === "disconnected" && account?.status === "logged_out") status = "logged_out";
    res.json({
      enabled: true,
      status,
      account: account ? { id: account.id, name: account.name, username: account.username, phone: account.phone } : null,
      canAdmin,
      appConfigured: cfg.appConfigured,
      appSource: cfg.appSource,
      // The app id isn't secret; admins see it to know which app is set. The hash never leaves the server.
      apiId: canAdmin ? cfg.apiId : null,
    });
  })
);

// Everything below needs the feature on.
router.use((_req, res, next) => {
  if (!telegramConfig().enabled) {
    return res.status(503).json({ error: "Telegram isn't turned on for this portal.", code: "telegram_disabled" });
  }
  next();
});

// ── Account (admin) ───────────────────────────────────────────────────────

router.get("/account/status", admin, (_req, res) => res.json(telegramPairing.status()));

// One-time setup from the Telegram page: the portal's app from my.telegram.org.
// Checked with Telegram before it is saved; the api_hash is stored encrypted
// and never returned. Values in backend/.env win and can't be changed here.
router.put(
  "/account/app",
  admin,
  requireCsrf(),
  pairLimit,
  asyncRoute(async (req, res) => {
    const apiId = String(req.body?.apiId ?? "").trim();
    const apiHash = String(req.body?.apiHash ?? "").trim().toLowerCase();
    if (!validApp(apiId, apiHash)) {
      throw bad("bad_app", "api_id is a number and api_hash is 32 letters and digits. Copy both from my.telegram.org.");
    }
    if (telegramConfig().appSource === "env") {
      throw new TelegramHttpError(409, "app_from_env", "This portal's Telegram app is set in backend/.env; change it there.");
    }
    if (telegramService.connected()) {
      throw new TelegramHttpError(409, "disconnect_first", "Disconnect Telegram before changing its app.");
    }
    await telegramPairing.cancel();
    await telegramPairing.verifyApp(apiId, apiHash);
    await saveAppCredentials(apiId, apiHash, req.user.id);
    await audit({
      eventType: "telegram.app_saved",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      sourceIp: ipOf(req),
      detail: { apiId: Number(apiId) },
    });
    res.json({ ok: true, apiId: Number(apiId) });
  })
);

router.post(
  "/account/qr/start",
  admin,
  requireCsrf(),
  pairLimit,
  asyncRoute(async (req, res) => res.json(await telegramPairing.startQr(actorOf(req))))
);

router.post(
  "/account/phone/start",
  admin,
  requireCsrf(),
  pairLimit,
  asyncRoute(async (req, res) => res.json(await telegramPairing.startPhone(actorOf(req), req.body?.phone)))
);

router.post(
  "/account/phone/code",
  admin,
  requireCsrf(),
  secretLimit,
  asyncRoute(async (req, res) => res.json(await telegramPairing.submitCode(req.body?.code)))
);

router.post(
  "/account/password",
  admin,
  requireCsrf(),
  secretLimit,
  asyncRoute(async (req, res) => res.json(await telegramPairing.submitPassword(req.body?.password, ipOf(req))))
);

router.post(
  "/account/cancel",
  admin,
  requireCsrf(),
  asyncRoute(async (_req, res) => {
    await telegramPairing.cancel();
    res.json({ ok: true });
  })
);

router.post(
  "/account/disconnect",
  admin,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    await telegramPairing.cancel();
    await telegramService.disconnect(actorOf(req));
    res.json({ ok: true });
  })
);

router.delete(
  "/account/data",
  admin,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const account = await accountOrThrow();
    if (telegramService.connected()) {
      throw new TelegramHttpError(409, "disconnect_first", "Disconnect Telegram before deleting its data.");
    }
    if (String(req.body?.confirmName ?? "").trim() !== account.name) {
      throw bad("confirm_mismatch", "Type the account name exactly to confirm.");
    }
    const deleted = await deleteAccountData(account.id);
    telegramService.forgetAccount(account.id);
    await audit({
      eventType: "telegram.data_deleted",
      actorUserId: req.user.id,
      actorUsername: req.user.username,
      sourceIp: ipOf(req),
      detail: { accountId: account.id, account: account.name, ...deleted },
    });
    res.json({ ok: true, deleted });
  })
);

// ── Inbox (admin + operator) ───────────────────────────────────────────────

router.get(
  "/unread",
  writer,
  asyncRoute(async (_req, res) => {
    const account = await currentAccount();
    res.json(account ? await unreadTotals(account.id) : { total: 0, chats: 0 });
  })
);

router.get(
  "/chats",
  writer,
  asyncRoute(async (req, res) => {
    const account = await currentAccount();
    if (!account) return res.json({ chats: [] });
    const q = typeof req.query.q === "string" ? req.query.q.slice(0, 100) : "";
    res.json({ chats: await listChats(account.id, { q, limit: Number(req.query.limit) || 300 }) });
  })
);

router.get(
  "/chats/:peerId/messages",
  writer,
  asyncRoute(async (req, res) => {
    const account = await accountOrThrow();
    const peerId = idParam(req.params.peerId, "chat");
    const before = req.query.before != null && req.query.before !== "" ? idParam(req.query.before, "message") : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const peer = await getPeer(account.id, peerId);
    if (!peer) throw new TelegramHttpError(404, "not_found", "Chat not found");
    let page = await listMessages(account.id, peerId, { before, limit });
    // The DB ran out: page older history in from Telegram (only then).
    if (!page.hasMore && page.rows.length < limit && telegramService.connected()) {
      const oldest = page.rows[0] ? String(page.rows[0].msg_id) : before;
      const want = limit - page.rows.length;
      const got = await telegramService.fetchOlder(peer, oldest, want).catch(() => 0);
      if (got > 0) {
        page = await listMessages(account.id, peerId, { before, limit });
        if (got >= want) page.hasMore = true;
      }
    }
    res.json({ messages: page.rows.map(mapMessage), hasMore: page.hasMore });
  })
);

router.post(
  "/chats/:peerId/send",
  writer,
  requireCsrf(),
  sendLimit,
  asyncRoute(async (req, res) => {
    const account = await accountOrThrow();
    const peerId = idParam(req.params.peerId, "chat");
    const clientId = clientIdOf(req.body?.clientId);
    const dupe = await earlierSend(account.id, clientId);
    if (dupe) return res.json({ message: dupe });
    const text = textOf(req.body?.text, TEXT_MAX);
    const replyTo = req.body?.replyTo ? idParam(req.body.replyTo, "reply") : null;
    res.json({ message: await telegramService.sendText(peerId, { text, replyTo, clientId }, req.user) });
  })
);

let upload = null;
function uploader() {
  const max = telegramConfig().uploadMaxBytes;
  if (!upload || upload.max !== max) {
    upload = { max, mw: multer({ storage: multer.memoryStorage(), limits: { fileSize: max, files: 1 } }).single("file") };
  }
  return upload.mw;
}

function receiveFile(req, res, next) {
  uploader()(req, res, (err) => {
    if (err?.code === "LIMIT_FILE_SIZE") {
      const mb = Math.round(telegramConfig().uploadMaxBytes / 1024 / 1024);
      return res.status(413).json({ error: `Files up to ${mb} MB.`, code: "too_large" });
    }
    if (err) return res.status(400).json({ error: "Upload failed", code: "bad_upload" });
    next();
  });
}

router.post(
  "/chats/:peerId/send-media",
  writer,
  requireCsrf(),
  sendLimit,
  receiveFile,
  asyncRoute(async (req, res) => {
    const account = await accountOrThrow();
    const peerId = idParam(req.params.peerId, "chat");
    if (!req.file?.buffer?.length) throw bad("no_file", "Choose a file.");
    const clientId = clientIdOf(req.body?.clientId);
    const dupe = await earlierSend(account.id, clientId);
    if (dupe) return res.json({ message: dupe });
    const caption = textOf(req.body?.caption, CAPTION_MAX, { required: false });
    const replyTo = req.body?.replyTo ? idParam(req.body.replyTo, "reply") : null;
    const message = await telegramService.sendMedia(
      peerId,
      {
        buffer: req.file.buffer,
        // multer decodes the multipart filename as latin1.
        name: Buffer.from(req.file.originalname || "file", "latin1").toString("utf8"),
        mime: req.file.mimetype,
        caption,
        replyTo,
        clientId,
        voice: req.body?.voice === "1",
      },
      req.user
    );
    res.json({ message });
  })
);

router.patch(
  "/chats/:peerId/messages/:msgId",
  writer,
  requireCsrf(),
  sendLimit,
  asyncRoute(async (req, res) => {
    await accountOrThrow();
    const peerId = idParam(req.params.peerId, "chat");
    const msgId = idParam(req.params.msgId, "message");
    const text = textOf(req.body?.text, TEXT_MAX);
    res.json({ message: await telegramService.editText(peerId, msgId, text, req.user) });
  })
);

router.delete(
  "/chats/:peerId/messages/:msgId",
  writer,
  requireCsrf(),
  sendLimit,
  asyncRoute(async (req, res) => {
    await accountOrThrow();
    await telegramService.deleteForEveryone(idParam(req.params.peerId, "chat"), idParam(req.params.msgId, "message"));
    res.json({ ok: true });
  })
);

router.post(
  "/chats/:peerId/read",
  writer,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    await accountOrThrow();
    await telegramService.markRead(idParam(req.params.peerId, "chat"));
    res.json({ ok: true });
  })
);

router.get(
  "/chats/:peerId/messages/:msgId/media",
  writer,
  asyncRoute(async (req, res) => {
    const account = await accountOrThrow();
    const peerId = idParam(req.params.peerId, "chat");
    const msgId = idParam(req.params.msgId, "message");
    const existing = await getMessage(account.id, peerId, msgId);
    if (!existing?.has_media) throw new TelegramHttpError(404, "not_found", "No file for this message");
    const row = await telegramService.ensureMedia(peerId, msgId);
    const abs = absMediaPath(row.media_path);
    res.setHeader("Content-Disposition", contentDisposition(row.media_name || `telegram-${msgId}`, req.query.download === "1"));
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (row.media_mime) res.type(row.media_mime);
    res.sendFile(abs, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "File not found", code: "not_found" });
    });
  })
);

router.get(
  "/chats/:peerId/photo",
  writer,
  asyncRoute(async (req, res) => {
    await accountOrThrow();
    const abs = await telegramService.avatar(idParam(req.params.peerId, "chat"));
    if (!abs) return res.status(404).json({ error: "No photo", code: "not_found" });
    res.setHeader("Cache-Control", "private, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("image/jpeg");
    res.sendFile(abs, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "No photo", code: "not_found" });
    });
  })
);

export default router;
