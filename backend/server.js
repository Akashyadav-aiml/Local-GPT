import "dotenv/config";
import express from "express";
import http from "http";
import cors from "cors";
import multer from "multer";
import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import { fileURLToPath } from "url";
import { Server as SocketServer } from "socket.io";

import cookie from "cookie";
import { mountAuthAndHr } from "./src/index.js";
import { SESSION_COOKIE } from "./src/auth/config.js";
import { loadSession } from "./src/auth/sessions.js";
import { socketLocked, startFaceSocketSweep } from "./src/face/gate.js";
import { requireAuth } from "./src/middleware/requireAuth.js";
import { requireCsrf } from "./src/middleware/requireCsrf.js";
import { rateLimit } from "./src/middleware/rateLimit.js";
import { securityHeaders } from "./src/middleware/securityHeaders.js";
import { logger } from "./src/util/logger.js";
import { sendError, asyncRoute } from "./src/util/httpError.js";
import {
  setStatus as setPresenceStatus,
  pruneOlderThan as prunePresenceLog,
  touchLastSeen,
  getManualStatus,
  getMyPresence,
} from "./src/presence/db.js";
import { createIdleTracker, bindIdleTracker, idleMsFromEnv } from "./src/presence/idle.js";
import { recordActivity } from "./src/hr/activity.js";

import {
  pool,
  initSchema,
  getAllChats,
  getMessages,
  getOldestMessage,
  getRecentIncoming,
  clearUnread,
  purgeUnsupportedMessages,
} from "./db.js";

import {
  downloadAndPersistMedia,
  assertUnderMediaDir,
} from "./src/whatsapp/media.js";
import {
  repairHistoricalSenderNames,
  countNameRepairCandidates,
  nameRepairBlocked,
} from "./src/whatsapp/name-repair.js";
import {
  backfillGroupParticipantPn,
  isGroupLidBackfillRunning,
} from "./src/whatsapp/group-lid-backfill.js";
import { replayDlq, pendingDlqCount } from "./src/whatsapp/dlq.js";
import { drainOutbox, pendingOutboxCount } from "./src/whatsapp/outbox.js";
import { mediaSweepTick } from "./src/whatsapp/media-sweeper.js";

import {
  initWhatsAppSessionSchema,
  getSession,
  isSessionOwner,
  getCompanySession,
  listAllSessions,
} from "./src/whatsapp/db.js";
import { initWaEventsSchema } from "./src/whatsapp/events.js";
import { initReceiptsSchema } from "./src/whatsapp/receipts.js";
import { sessionManager } from "./src/whatsapp/sessionManager.js";
import { initNotificationSchema } from "./src/notifications/db.js";
import notificationRouter from "./src/notifications/routes.js";
import { initIssuesSchema } from "./src/issues/db.js";
import issuesRouter from "./src/issues/routes.js";
import { initDevelopmentSchema } from "./src/development/db.js";
import developmentRouter from "./src/development/routes.js";
import { initNewsSchema } from "./src/news/db.js";
import newsRouter from "./src/news/routes.js";
import { runNewsScrape, runSessionBroadcasts, checkNewsTimezone } from "./src/news/service.js";
import aiRouter from "./src/ai/routes.js";
import { initCredentialsSchema } from "./src/credentials/db.js";
import { initVaultSchema } from "./src/credentials/vault.js";
import { credentialsKeyConfigured } from "./src/credentials/crypto.js";
import credentialsRouter from "./src/credentials/routes.js";
import { initTicketingSchema } from "./src/ticketing/db.js";
import ticketingRouter from "./src/ticketing/routes.js";
import { startTicketEngine } from "./src/ticketing/engine.js";
import { initTelegramSchema } from "./src/telegram/db.js";
import telegramRouter from "./src/telegram/routes.js";
import { telegramService } from "./src/telegram/service.js";
import { setTelegramIO, joinTelegramRoom } from "./src/telegram/realtime.js";
import { initSlackSchema } from "./src/slack/db.js";
import slackRouter from "./src/slack/routes.js";
import { slackService } from "./src/slack/service.js";
import { setSlackIO, joinSlackRoom } from "./src/slack/realtime.js";
import pushRouter from "./src/notifications/push-routes.js";
import { initPushSchema, validatePushBootEnv } from "./src/notifications/push.js";
import { initFcmSchema, initFcm, validateFcmBootEnv } from "./src/notifications/fcm.js";
import { bindRealtime } from "./src/realtime/presence-bridge.js";
import waSessionsRouter, { requireSessionOwner } from "./src/whatsapp/routes.js";
import waCompanyRouter from "./src/whatsapp/company-routes.js";
import waCollabRouter from "./src/whatsapp/collab-routes.js";
import waMaintenanceRouter from "./src/whatsapp/maintenance-routes.js";
import waSupportRouter from "./src/whatsapp/support-routes.js";
import waCannedRouter from "./src/whatsapp/canned-routes.js";
import waProfileRouter from "./src/whatsapp/profile-routes.js";
import waExportRouter from "./src/whatsapp/export-routes.js";
import waChatListRouter from "./src/whatsapp/chat-list-routes.js";
import {
  initCollabSchema,
  acquireLock as collabAcquireLock,
  refreshLock as collabRefreshLock,
  releaseLock as collabReleaseLock,
  releaseAllLocksForUser,
  sweepExpiredLocks,
  recordActivity as collabRecordActivity,
  pruneActivity as collabPruneActivity,
  LOCK_TTL_MS,
  LOCK_HEARTBEAT_MS,
} from "./src/whatsapp/collab.js";

const STATUS_BROADCAST = "status@broadcast";
const isStatusJid = (jid) => jid === STATUS_BROADCAST || jid?.endsWith("@broadcast");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Persistent volume mounts — VPS supplies AUTH_DIR/MEDIA_DIR/UPLOAD_DIR via
// env. Fall back to repo-relative paths for dev. Resolved to absolute so
// downstream `path.resolve` / static-serve roots are stable regardless of
// process cwd.
const AUTH_DIR = process.env.AUTH_DIR
  ? path.resolve(process.env.AUTH_DIR)
  : path.join(__dirname, "auth");
const UPLOAD_DIR = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, "uploads");
const MEDIA_DIR = process.env.MEDIA_DIR
  ? path.resolve(process.env.MEDIA_DIR)
  : path.join(__dirname, "media");

// Startup dir validation. Each persistent path MUST exist + be writable
// before we bind the port — otherwise inbound media downloads / Baileys
// auth saves fail later with cryptic EACCES errors mid-traffic. mkdir is
// idempotent (recursive). accessSync(W_OK) confirms we can actually write.
function ensureRequiredDir(name, dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    logger.info({ dir: name, path: dir }, "boot_dir_ready");
  } catch (e) {
    logger.fatal(
      { dir: name, path: dir, err: e.message },
      "boot_dir_unwritable"
    );
    process.exit(1);
  }
}
ensureRequiredDir("AUTH_DIR", AUTH_DIR);
ensureRequiredDir("UPLOAD_DIR", UPLOAD_DIR);
ensureRequiredDir("MEDIA_DIR", MEDIA_DIR);

// ---------- express + socket.io ----------
const app = express();
app.disable("x-powered-by");
app.set("trust proxy", Number(process.env.TRUST_PROXY) || 1);
app.use(securityHeaders());
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || "http://localhost:3000";
const allowedOrigins = FRONTEND_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean);
app.use(
  cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (allowedOrigins.includes(origin)) return cb(null, true);
      cb(new Error(`CORS: origin not allowed: ${origin}`));
    },
    credentials: true,
  })
);
// JSON body limit kept tight — uploads go through multer, never raw JSON.
const JSON_LIMIT = process.env.JSON_BODY_LIMIT || "1mb";
app.use(express.json({ limit: JSON_LIMIT }));
// Auth-gated static media serve.
//
// Defense in depth:
//   1. requireAuth() — every /media/* GET must carry a valid session cookie.
//      Frontend rewrites in next.config.js forward cookies on /media/:path*
//      so <img src="/media/..."> works for any logged-in user.
//   2. Path-traversal guard — express.static is already rooted at MEDIA_DIR,
//      but the explicit `..` check is defense-in-depth and refuses any URL
//      that decodes into a segment outside the root.
//   3. The static handler itself disallows symlink escapes within MEDIA_DIR.
const mediaTraversalGuard = (req, res, next) => {
  const decoded = decodeURIComponent(req.path || "/");
  if (decoded.split(/[\\/]/).some((seg) => seg === "..")) {
    return res.status(400).json({ error: "bad media path" });
  }
  next();
};
app.use(
  "/media",
  requireAuth(),
  mediaTraversalGuard,
  express.static(MEDIA_DIR, {
    maxAge: "30d",
    immutable: true,
    fallthrough: true,
  })
);

app.get("/", (_req, res) => {
  res.json({
    ok: true,
    service: "whatsapp-demo-backend",
    frontend: FRONTEND_ORIGIN,
    docs: "/api/* — see specs/001-portal-auth-rbac/contracts",
  });
});

// 200 MB. Raised from 25 MB so large archives/videos send instead of being
// rejected. The route buffers the whole file in memory (fsp.readFile), so
// this is a RAM-per-concurrent-send ceiling — going much past this wants a
// streaming upload, not a bigger number. Override with UPLOAD_MAX_BYTES.
const UPLOAD_MAX_BYTES =
  Number(process.env.UPLOAD_MAX_BYTES) || 200 * 1024 * 1024;
const upload = multer({
  dest: UPLOAD_DIR,
  limits: {
    fileSize: UPLOAD_MAX_BYTES,
    files: 1,
    fields: 10,
    fieldNameSize: 100,
    fieldSize: 1 * 1024 * 1024,
  },
});

const httpServer = http.createServer(app);
const SOCKET_CORS_ALLOW = (process.env.SOCKET_CORS_ORIGIN || FRONTEND_ORIGIN)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const io = new SocketServer(httpServer, {
  cors: {
    origin: SOCKET_CORS_ALLOW.length ? SOCKET_CORS_ALLOW : allowedOrigins,
    credentials: true,
    methods: ["GET", "POST"],
  },
  transports: ["websocket", "polling"],
  allowEIO3: false,
  maxHttpBufferSize: 25 * 1024 * 1024,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60_000,
    // Re-run the io.use auth middleware on recovery so a session revoked
    // during the disconnect window (logout, admin disable, role change,
    // password reset, password change) cannot ride a recovered socket
    // back into the wa:<sessionId> room. The DB session lookup is cheap
    // and already cached.
    skipMiddlewares: false,
  },
  pingTimeout: 25_000,
  pingInterval: 20_000,
});
app.set("io", io);
sessionManager.setIO(io);
// Daily Face unlock: sockets whose session turns locked get `face:required`.
startFaceSocketSweep(io);
// Telegram inbox: its own room ("tg:inbox") and events; never the wa:* rooms.
setTelegramIO(io);
// Slack inbox: its own room ("slack:inbox") and events; never the wa:*/tg:* rooms.
setSlackIO(io);

// ---------- presence ----------
const userSockets = new Map();
const pendingOffline = new Map();
const OFFLINE_DEBOUNCE_MS = 5_000;

// Expose io + userSockets to background modules (notifications/push fan-out)
// via the presence bridge. Done once here so consumers don't need to know
// about server.js internals — keeps the cycle-import boundary clean.
bindRealtime({ io, userSockets });

function emitPresenceUpdate(row) {
  if (!row) return;
  io.emit("presence:update", {
    user_id: row.user_id,
    status: row.status,
    since: row.since,
    last_seen: row.last_seen,
  });
}

// What coworkers see while the Online/Offline toggle stays put: online while
// the person uses the portal, away ("Inactive") after PRESENCE_IDLE_MS
// (default 60 min) without input, online again on the next input, offline
// when the toggle is off or the last tab closes. See src/presence/idle.js.
const idlePresence = createIdleTracker({
  idleMs: idleMsFromEnv(),
  setStatus: setPresenceStatus,
  getManualStatus,
  touchLastSeen,
  getPresence: getMyPresence,
  emit: emitPresenceUpdate,
  isConnected: (userId) => userSockets.has(userId),
});
bindIdleTracker(idlePresence);
setInterval(() => {
  idlePresence.sweep().catch((e) => logger.error({ err: e?.message }, "presence_idle_sweep_failed"));
}, Math.min(60_000, Math.floor(idlePresence.idleMs / 2))).unref();

// ---------- helpers ----------

/**
 * Render a Content-Disposition filename that is safe in HTTP headers.
 * Strips control chars + quote + backslash, then ASCII-encodes a fallback
 * and adds RFC 5987 `filename*` for unicode names.
 */
function safeContentDispositionFilename(name) {
  const cleaned = String(name || "file")
    .replace(/[\r\n"\\]/g, "")
    .replace(/[ -]/g, "")
    .slice(0, 200) || "file";
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, "_");
  const encoded = encodeURIComponent(cleaned);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

// ---------- REST ----------

// Shared company inbox — single global WhatsApp pairing, everyone reads,
// admin pairs/disconnects, admin+operator send. This is the primary
// surface for the portal.
app.use("/api/wa/company", waCompanyRouter);

// Legacy per-user sessions router. Kept for back-compat with admin
// tooling that may have referenced explicit session ids. Not used by
// the new shared-inbox UI.
app.use("/api/wa/sessions", waSessionsRouter);

// Multi-agent collaboration surface (locks + internal notes + activity).
// Sibling to /api/wa/company so the existing send/read/history endpoints
// stay untouched — frontend can adopt these endpoints incrementally without
// any change to the working chat flow.
app.use("/api/wa/company/collab", waCollabRouter);

// Phase 2A — support-CRM (chat claim/status/assign + tags + bulk).
app.use("/api/wa/company/support", waSupportRouter);

// Phase 2B — canned replies + customer profiles.
app.use("/api/wa/company/canned", waCannedRouter);
app.use("/api/wa/company/profiles", waProfileRouter);

// Phase 3H — bulk export (CSV transcript per chat).
app.use("/api/wa/company/export", waExportRouter);

// Custom chat lists (the "+" filter chips above the chat list).
app.use("/api/wa/company/lists", waChatListRouter);

// Shared WhatsApp maintenance controls (Re-sync / Recover Missing).
// Auth-only, no role gate — every portal user can repair their own view
// of the inbox. Rate limited internally so click-spam can't fan out to
// WhatsApp. Emits `history_updated` on success so connected clients
// refetch chats + messages.
app.use("/api/whatsapp", waMaintenanceRouter);

// Per-user notification preferences (sound, volume, mute, quiet hours).
// Read by the frontend NotificationProvider on app boot; patched from the
// settings UI. Backend itself does not gate notifications by these — the
// `new_notification` event is always emitted, the frontend decides whether
// to play the sound based on the user's settings.
app.use("/api/notification-settings", notificationRouter);

// Web Push (PWA mobile notifications). Public key endpoint is open (no
// auth — the PWA needs to read it before subscribing); subscribe/unsubscribe
// are auth + CSRF protected like every other write surface. Push fan-out
// runs inside maybeEmitNotification (notifications/service.js) so the
// trigger rules and gating stay aligned with the in-app sound/popup path.
app.use("/api/push", pushRouter);

// Issues — internal shared issue board for the support team. Self-contained:
// own tables only, reads auth_users + hr_employees to label authors, never
// touches WhatsApp / notification / presence code. Everyone reads + creates +
// comments; only admins change status / mark solved.
app.use("/api/issues", issuesRouter);

// Development — task board for the mobile app's work. Self-contained like
// Issues: own tables, reads auth_users + hr_employees for names. Everyone
// reads, adds, edits and moves cards and manages projects; the adder or an
// admin deletes a card.
app.use("/api/development", developmentRouter);

// Forex News — self-contained module. Reads the calendar (scraped on a
// Phase-4 tick) and dispatches operator-selected events to curated WhatsApp
// groups via sessionManager.sendText (no second send path). Owns only its
// news_* tables; never touches the chat/messages/media write paths.
app.use("/api/news", newsRouter);

// AI writing help — suggestion only; never sends. Own module, no WhatsApp,
// notification or presence imports. Off unless ANTHROPIC_API_KEY is set.
app.use("/api/ai", aiRouter);

// Credentials — client logins per project, values AES-256-GCM encrypted at
// rest (CREDENTIALS_ENC_KEY). Own tables only; admin + operator; every reveal
// is audited and rate-limited. Answers 503 while the key is unset.
app.use("/api/credentials", credentialsRouter);

// Ticketing (docs/ticketing-plan.md): admin-only Group tags (each client's
// WhatsApp groups under one tag) and the tickets employees open, close and
// attach chat messages to by hand (src/ticketing/tickets.js). Sends nothing, only
// reads chats/messages/group_metadata. Not mounted unless TICKETING_ENABLED=1;
// while off, only /config answers ({ enabled: false }) and the sidebar hides it.
if (process.env.TICKETING_ENABLED === "1") app.use("/api/ticketing", ticketingRouter);
else app.get("/api/ticketing/config", (_req, res) => res.json({ enabled: false, canAdmin: false }));

// Telegram inbox (docs/telegram-inbox-plan.md): the company Telegram account,
// paired by QR. Self-contained: own tg_* tables, own Socket.IO room and
// events, never imports WhatsApp / notification / presence code. With
// TELEGRAM_ENABLED off only /config answers ({ enabled: false }).
app.use("/api/telegram", telegramRouter);

// Slack inbox: the company Slack workspace, connected by bot + app tokens
// (entered on the Slack page or in .env). Self-contained: own slack_* tables,
// own Socket.IO room and events, never imports WhatsApp / Telegram /
// notification / presence code. With SLACK_ENABLED off only /config answers.
app.use("/api/slack", slackRouter);

// Convenience: the user's "active" session is whichever one they choose in
// the UI — the server doesn't pick one for them. The client sends sessionId
// on every request via path/query.

app.get(
  "/api/wa/sessions/:sessionId/chats",
  requireAuth(),
  requireSessionOwner(),
  asyncRoute(async (req, res) => {
    const chats = (await getAllChats(req.session.id)).filter((c) => !isStatusJid(c.id));
    res.json(chats);
  })
);

app.get(
  "/api/wa/sessions/:sessionId/messages/:chatId",
  requireAuth(),
  requireSessionOwner(),
  asyncRoute(async (req, res) => {
    if (isStatusJid(req.params.chatId)) return res.json([]);
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const before = req.query.before != null ? Number(req.query.before) || null : null;
    res.json(await getMessages(req.session.id, req.params.chatId, limit, before));
  })
);

app.get(
  "/api/wa/sessions/:sessionId/media/:chatId/:msgId",
  requireAuth(),
  requireSessionOwner(),
  asyncRoute(async (req, res) => {
    const { chatId, msgId } = req.params;
    if (isStatusJid(chatId)) return res.status(404).json({ error: "status media not stored" });
    const result = await downloadAndPersistMedia({
      sessionId: req.session.id,
      chatId,
      msgId,
      reuploadRequest: sessionManager.reuploadRequest(req.session.id),
    });
    if (result.error) return res.status(result.code || 500).json({ error: result.error });

    const safePath = assertUnderMediaDir(result.localPath);
    if (req.query.download === "1") {
      const fallback = `${result.type || "file"}-${msgId}`;
      const name =
        result.filename || `${fallback}.${path.extname(safePath).slice(1) || "bin"}`;
      res.setHeader("Content-Disposition", safeContentDispositionFilename(name));
    }
    if (result.mimetype) res.setHeader("Content-Type", result.mimetype);
    res.sendFile(safePath);
  })
);

app.post(
  "/api/wa/sessions/:sessionId/read/:chatId",
  requireAuth(),
  requireSessionOwner(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const chatId = req.params.chatId;
    const sessionId = req.session.id;
    try {
      const cleared = await clearUnread(sessionId, chatId);
      if (cleared) {
        // Emit chat delta to this session's room only.
        const live = sessionManager.get(sessionId);
        if (live) live._emitChatDelta(chatId);
      }
    } catch (e) {
      logger.error({ err: e?.message, sessionId, chatId }, "clear_unread_failed");
    }
    try {
      const recent = await getRecentIncoming(sessionId, chatId, 30);
      if (recent.length) {
        const keys = recent.map((r) => ({
          remoteJid: chatId,
          id: r.id,
          fromMe: false,
          participant: r.sender,
        }));
        await sessionManager.readMessages(sessionId, keys);
      }
    } catch {}
    res.json({ ok: true });
  })
);

// Send-rate caps protect WhatsApp account from auto-ban.
const SEND_CAPACITY = Number(process.env.SEND_RATE_CAPACITY) || 20;
const SEND_REFILL = Number(process.env.SEND_RATE_REFILL_PER_SEC) || 5;
const sendLimiter = rateLimit({
  capacity: SEND_CAPACITY,
  refillPerSec: SEND_REFILL,
  scope: "send",
});

app.post(
  "/api/wa/sessions/:sessionId/send/text",
  requireAuth(),
  requireSessionOwner(),
  sendLimiter,
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const { chatId, text } = req.body || {};
    if (!chatId || typeof text !== "string" || !text.trim()) {
      const e = new Error("chatId and text required");
      e.status = 400;
      throw e;
    }
    await sessionManager.sendText(req.session.id, chatId, text);
    const ev = await recordActivity({
      userId: req.user.id,
      kind: "message.text.sent",
      detail: { sessionId: req.session.id, chatId, length: text.length },
    });
    if (ev) {
      io.to("role:admin").emit("activity:update", {
        user_id: ev.user_id,
        kind: ev.kind,
        ts: ev.ts,
        id: ev.id,
        detail: ev.detail,
      });
    }
    res.json({ ok: true });
  })
);

const ALLOWED_DOC_MIMES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "text/plain",
  "text/csv",
]);

function classifyMedia(mime) {
  if (mime && mime.startsWith("image/")) return "image";
  if (mime && ALLOWED_DOC_MIMES.has(mime)) return "document";
  return null;
}

app.post(
  "/api/wa/sessions/:sessionId/send/media",
  requireAuth(),
  requireSessionOwner(),
  sendLimiter,
  requireCsrf(),
  upload.single("file"),
  async (req, res) => {
    const file = req.file;
    const cleanup = () => {
      if (file) fsp.unlink(file.path).catch(() => {});
    };
    try {
      const { chatId, caption } = req.body || {};
      if (!file) {
        const e = new Error("file part required");
        e.status = 400;
        throw e;
      }
      if (!chatId) {
        cleanup();
        const e = new Error("chatId required");
        e.status = 400;
        throw e;
      }
      const mime = file.mimetype || "";
      const kind = classifyMedia(mime);
      if (!kind) {
        cleanup();
        const e = new Error("unsupported file type — only images and documents are allowed");
        e.status = 415;
        throw e;
      }

      const buffer = await fsp.readFile(file.path);
      const payload =
        kind === "image"
          ? { image: buffer, caption: caption || "" }
          : {
              document: buffer,
              mimetype: mime,
              fileName: file.originalname,
              caption: caption || "",
            };

      await sessionManager.sendMedia(req.session.id, chatId, payload);
      cleanup();

      const ev = await recordActivity({
        userId: req.user.id,
        kind: "message.media.sent",
        detail: {
          sessionId: req.session.id,
          chatId,
          kind,
          mime,
          bytes: file.size,
          filename: file.originalname || null,
        },
      });
      if (ev) {
        io.to("role:admin").emit("activity:update", {
          user_id: ev.user_id,
          kind: ev.kind,
          ts: ev.ts,
          id: ev.id,
          detail: ev.detail,
        });
      }
      res.json({ ok: true });
    } catch (e) {
      cleanup();
      sendError(req, res, e);
    }
  }
);

app.post(
  "/api/wa/sessions/:sessionId/history/:chatId",
  requireAuth(),
  requireSessionOwner(),
  requireCsrf(),
  asyncRoute(async (req, res) => {
    const chatId = req.params.chatId;
    const count = Math.min(Number(req.query.count) || 50, 200);
    const oldest = await getOldestMessage(req.session.id, chatId);
    if (!oldest) {
      const e = new Error("no anchor message — re-pair to fetch full history");
      e.status = 400;
      throw e;
    }
    await sessionManager.fetchMessageHistory(
      req.session.id,
      count,
      { remoteJid: chatId, id: oldest.id, fromMe: !!oldest.fromMe },
      Math.floor(oldest.ts / 1000)
    );
    res.json({ ok: true, requested: count });
  })
);

// Liveness probe. No auth, no DB, no secrets. Returns 200 as long as the
// Node event loop is responsive. Suitable for k8s livenessProbe / external
// uptime monitors. If this stops returning 200 the orchestrator should
// restart the process.
app.get("/healthz", (_req, res) => {
  res.status(200).json({ ok: true });
});

// Readiness probe. No auth. Returns 200 only when every critical dependency
// is reachable + the WA session (if any has been paired) is connected.
// 503 when the backend is up but can't serve traffic meaningfully — load
// balancers should drain such an instance instead of routing user requests.
app.get("/readyz", async (_req, res) => {
  const checks = { db: false, whatsapp: false };
  try {
    if (pool) {
      await pool.query("SELECT 1");
      checks.db = true;
    } else {
      // SKIP_DB / in-memory dev mode — treat as ready for the purpose of
      // this probe so dev environments don't fail readiness.
      checks.db = true;
    }
  } catch {
    checks.db = false;
  }
  try {
    const wa = sessionManager.health();
    // "Ready" when at least one paired session is connected. If no session
    // row exists yet (fresh install awaiting QR pair) we still report ready
    // for WA — the portal can serve the pair-QR page in that state.
    checks.whatsapp = wa.sessionCount === 0 ? true : wa.connected;
  } catch {
    checks.whatsapp = false;
  }
  const ready = checks.db && checks.whatsapp;
  res.status(ready ? 200 : 503).json({ ready, checks });
});

// ---------- socket.io ----------
// Dev/demo bypass mirrors the REST middleware (src/middleware/requireAuth.js).
// Without this, DISABLE_AUTH=1 leaves REST working but every socket handshake
// is rejected with "unauthenticated" — the UI shows "Reconnecting…" forever
// and no realtime messages reach the client. Refuses to engage in production.
const AUTH_DISABLED =
  process.env.DISABLE_AUTH === "1" && process.env.NODE_ENV !== "production";

let _demoSocketUser = null;
async function loadDemoSocketUser() {
  if (_demoSocketUser) return _demoSocketUser;
  const { rows } = await pool.query(
    `SELECT id, username, role
       FROM auth_users WHERE role = 'admin' AND enabled = TRUE
       ORDER BY id ASC LIMIT 1`
  );
  if (!rows[0]) return null;
  _demoSocketUser = {
    id: rows[0].id,
    username: rows[0].username,
    name: rows[0].username,
    role: rows[0].role,
  };
  return _demoSocketUser;
}

io.use(async (socket, next) => {
  try {
    if (AUTH_DISABLED) {
      const u = await loadDemoSocketUser();
      if (!u) return next(new Error("no_admin_for_demo"));
      socket.data.user = u;
      return next();
    }
    const raw = socket.handshake.headers.cookie || "";
    const cookies = cookie.parse(raw);
    const sid = cookies[SESSION_COOKIE];
    const sess = await loadSession(sid);
    if (!sess) return next(new Error("unauthenticated"));
    // Daily Face unlock: no realtime feed until this session passes today's check.
    if (await socketLocked(sess)) return next(new Error("face_required"));
    socket.data.user = sess.user;
    socket.data.faceSession = { sid: sess.sid, user: sess.user };
    next();
  } catch {
    next(new Error("auth error"));
  }
});

io.on("connection", async (socket) => {
  const user = socket.data.user;
  if (!user) return socket.disconnect(true);

  const userId = user.id;
  const isAdmin = user.role === "admin";

  socket.join(`user:${userId}`);
  if (isAdmin) socket.join("role:admin");
  joinTelegramRoom(socket);
  joinSlackRoom(socket);
  // Track which WA session rooms this socket has joined so we can leave them
  // cleanly on a session switch. Map<sessionId, true>.
  socket.data.waRooms = new Set();

  // Auto-join the shared company room so every authed user receives the
  // same realtime inbox without needing to call wa:subscribe. The room
  // name is derived server-side from the company session row; clients
  // never learn or pick the session id.
  try {
    const companySession = await getCompanySession();
    if (companySession) {
      const room = `wa:${companySession.id}`;
      socket.join(room);
      socket.data.waRooms.add(companySession.id);
      const live = sessionManager.get(companySession.id);
      socket.emit("status", {
        connected: !!live?.connected,
        sessionId: companySession.id,
        company: true,
      });
      if (isAdmin && live?.currentQR) {
        socket.emit("qr", { qr: live.currentQR, sessionId: companySession.id });
      }
      if (live) {
        const snap = live.getSyncSnapshot();
        if (snap.active) socket.emit("sync:progress", snap);
        else if (snap.completedAt) socket.emit("sync:complete", snap);
      }
      try {
        const chats = (await getAllChats(companySession.id))
          .filter((c) => !(c.id === "status@broadcast" || c.id?.endsWith("@broadcast")));
        socket.emit("chats", chats, companySession.id);
      } catch (e) {
        logger.error({ err: e?.message }, "company_chats_emit_failed");
      }
    } else {
      socket.emit("status", { connected: false, company: true, paired: false });
    }
  } catch (e) {
    logger.error({ err: e?.message }, "company_room_autojoin_failed");
  }

  const pending = pendingOffline.get(userId);
  if (pending) {
    clearTimeout(pending);
    pendingOffline.delete(userId);
  }

  let set = userSockets.get(userId);
  if (!set) {
    set = new Set();
    userSockets.set(userId, set);
  }
  const wasEmpty = set.size === 0;
  set.add(socket.id);
  // Ms since this tab's last real input (sent by the client on every
  // (re)connect), so an automatic reconnect of an idle tab isn't activity.
  const handshakeIdleMs = socket.handshake.auth?.idleMs;
  if (wasEmpty) {
    try {
      await idlePresence.connected(userId, handshakeIdleMs);
    } catch (e) {
      logger.error({ err: e?.message, userId }, "presence_online_failed");
    }
  } else {
    touchLastSeen(userId).catch(() => {});
    idlePresence.activity(userId, handshakeIdleMs).catch(() => {});
  }

  // Real input in this tab (pointer, keys, touch, scroll, focus), throttled
  // client-side to about once a minute plus the first input after a pause.
  socket.on("presence:activity", (payload) => {
    idlePresence
      .activity(userId, payload?.idleMs)
      .catch((e) => logger.error({ err: e?.message, userId }, "presence_activity_failed"));
  });

  // ---- WhatsApp session subscription ----
  // Client emits {sessionId} → server validates ownership → joins the room.
  // All WA events for that session land here and only here.
  socket.on("wa:subscribe", async ({ sessionId } = {}, ack) => {
    try {
      if (!sessionId) return ack?.({ ok: false, error: "session_id required" });
      const ok = await isSessionOwner(sessionId, userId);
      if (!ok) return ack?.({ ok: false, error: "forbidden" });
      const room = `wa:${sessionId}`;
      if (!socket.data.waRooms.has(sessionId)) {
        socket.join(room);
        socket.data.waRooms.add(sessionId);
      }
      // Replay current state so the client gets an immediate snapshot
      // without waiting on the next Baileys event.
      const live = sessionManager.get(sessionId);
      const connected = !!live?.connected;
      socket.emit("status", { connected, sessionId });
      if (live?.currentQR) socket.emit("qr", { qr: live.currentQR, sessionId });
      // Replay sync state so a tab that joins mid-sync renders the banner
      // and progress totals without waiting for the next progress chunk.
      if (live) {
        const snap = live.getSyncSnapshot();
        if (snap.active) socket.emit("sync:progress", snap);
        else if (snap.completedAt) socket.emit("sync:complete", snap);
      }
      try {
        const chats = (await getAllChats(sessionId)).filter((c) => !isStatusJid(c.id));
        socket.emit("chats", chats, sessionId);
      } catch (e) {
        logger.error({ err: e?.message, sessionId }, "wa_subscribe_chats_failed");
      }
      ack?.({ ok: true });
    } catch (e) {
      logger.error({ err: e?.message, sessionId }, "wa_subscribe_failed");
      ack?.({ ok: false, error: "subscribe failed" });
    }
  });

  socket.on("wa:unsubscribe", ({ sessionId } = {}, ack) => {
    if (sessionId && socket.data.waRooms.has(sessionId)) {
      socket.leave(`wa:${sessionId}`);
      socket.data.waRooms.delete(sessionId);
    }
    ack?.({ ok: true });
  });

  // ---- Collaboration gateway ----
  // Client-side events for the shared inbox:
  //   agent:typing   { chatId, isTyping }  → server fans out AGENT_TYPING.
  //                                          Refreshes the lock as a side
  //                                          effect so an actively-typing
  //                                          operator keeps the lock without
  //                                          a separate heartbeat.
  //   agent:viewing  { chatId }            → AGENT_ACTIVE; presence-of-eyes
  //                                          on the chat.
  //   agent:lock     { chatId, op }        → op ∈ acquire | release | refresh.
  //                                          Returns the resulting lock (or
  //                                          409 if held by another user).
  //
  // All events are best-effort with ack callbacks. The REST surface
  // (/api/wa/company/collab) covers the same operations for first-load and
  // CSRF-protected mutations.

  function companySessionRoom() {
    return [...socket.data.waRooms][0] || null;
  }

  // Resolve the user's friendly display name once per socket. The session
  // payload (sessions.js → loadSession) only carries `username` + `role`;
  // hr_employees.name is the canonical display string used across the app
  // (matches the COALESCE pattern in listActiveLocks). Cached on
  // socket.data.user.displayName so a chatty typist only pays the DB cost
  // on the first keystroke per connection. DB-fail → username fallback so
  // a transient outage never strips the name from the typing indicator.
  async function resolveDisplayName() {
    const cached = socket.data.user.displayName;
    if (cached !== undefined) return cached;
    try {
      const { rows } = await pool.query(
        `SELECT COALESCE(e.name, u.username) AS n
           FROM auth_users u
           LEFT JOIN hr_employees e ON e.user_id = u.id
          WHERE u.id = $1`,
        [userId]
      );
      const name = rows[0]?.n || socket.data.user.username || null;
      socket.data.user.displayName = name;
      return name;
    } catch (e) {
      logger.debug({ err: e?.message, userId }, "resolve_display_name_failed");
      const fallback = socket.data.user.username || null;
      socket.data.user.displayName = fallback;
      return fallback;
    }
  }

  // Active-chat tracking — frontend emits `presence:active_chat` with the
  // chatId the user is currently viewing (or null when closing the chat /
  // switching away). The push fan-out reads `socket.data.activeChatId` via
  // the presence bridge to suppress redundant lock-screen pushes for a
  // chat the user is actively reading on web. Multi-tab safe: each tab
  // tracks its own active chat; push checks ALL sockets for a user.
  socket.on("presence:active_chat", (chatId, ack) => {
    socket.data.activeChatId = chatId && typeof chatId === "string" ? chatId : null;
    // Opening a chat also subscribes it to WhatsApp presence, so a chat outside
    // the boot-time top-N still gets typing indicators the moment it's viewed.
    // Fire-and-forget: a failed subscribe must never break active-chat tracking.
    const sid = companySessionRoom();
    if (sid && socket.data.activeChatId) {
      sessionManager
        .subscribePresence(sid, socket.data.activeChatId)
        .catch(() => {});
    }
    ack?.({ ok: true });
  });

  socket.on("agent:typing", async ({ chatId, isTyping } = {}, ack) => {
    const sessionId = companySessionRoom();
    if (!sessionId || !chatId) return ack?.({ ok: false, error: "bad_args" });
    // Hold the lock alongside the typing emit — when an operator stops
    // typing the lock TTL keeps running, but a refresh per keystroke
    // window is cheap enough to keep the hold tight.
    let lock = null;
    try {
      if (isTyping) {
        const r = await collabRefreshLock(sessionId, chatId, userId);
        lock = r.lock;
      }
    } catch (e) {
      logger.debug({ err: e?.message }, "lock_refresh_on_typing_failed");
    }
    const userName = await resolveDisplayName();
    io.to(`wa:${sessionId}`).emit("AGENT_TYPING", {
      sessionId,
      chatId,
      userId,
      userName,
      isTyping: !!isTyping,
      until: Date.now() + 10_000,
    });
    ack?.({ ok: true, lock });
  });

  socket.on("agent:viewing", async ({ chatId } = {}, ack) => {
    const sessionId = companySessionRoom();
    if (!sessionId || !chatId) return ack?.({ ok: false, error: "bad_args" });
    io.to(`wa:${sessionId}`).emit("AGENT_ACTIVE", {
      sessionId,
      chatId,
      userId,
      userName: user.name || user.email || null,
      at: Date.now(),
    });
    ack?.({ ok: true });
  });

  socket.on("agent:lock", async ({ chatId, op } = {}, ack) => {
    const sessionId = companySessionRoom();
    if (!sessionId || !chatId || !op) return ack?.({ ok: false, error: "bad_args" });
    try {
      if (op === "acquire") {
        const r = await collabAcquireLock(sessionId, chatId, userId);
        if (!r.acquired) {
          return ack?.({ ok: false, error: "locked_by_other", lock: r.lock });
        }
        await collabRecordActivity(sessionId, chatId, userId, "lock_acquired", {
          via: "socket",
        }).catch(() => {});
        if (r.holderChanged) {
          io.to(`wa:${sessionId}`).emit("LOCK_ACQUIRED", {
            sessionId,
            chatId,
            userId,
            userName: user.name || user.email || null,
            acquiredAt: Number(r.lock.acquired_at),
            expiresAt: Number(r.lock.expires_at),
          });
        }
        return ack?.({ ok: true, lock: r.lock });
      }
      if (op === "release") {
        const r = await collabReleaseLock(sessionId, chatId, userId);
        if (r.released) {
          await collabRecordActivity(sessionId, chatId, userId, "lock_released", {
            via: "socket",
          }).catch(() => {});
          io.to(`wa:${sessionId}`).emit("LOCK_RELEASED", { sessionId, chatId, userId });
        }
        return ack?.({ ok: true, released: r.released });
      }
      if (op === "refresh") {
        const r = await collabRefreshLock(sessionId, chatId, userId);
        return ack?.({ ok: r.ok, lock: r.lock });
      }
      return ack?.({ ok: false, error: "bad_op" });
    } catch (e) {
      logger.error({ err: e?.message }, "agent_lock_failed");
      ack?.({ ok: false, error: "internal" });
    }
  });

  socket.on("disconnect", () => {
    const s = userSockets.get(userId);
    if (!s) return;
    s.delete(socket.id);
    if (s.size > 0) return;
    userSockets.delete(userId);
    const timer = setTimeout(async () => {
      pendingOffline.delete(userId);
      if (userSockets.has(userId)) return;
      try {
        // Toggled off: already offline, nothing to write. An inactive user
        // keeps their last input as "last seen".
        const row = await idlePresence.disconnected(userId);
        if (row) emitPresenceUpdate(row);
      } catch (e) {
        logger.error({ err: e?.message, userId }, "presence_offline_failed");
      }
      // Drop every chat lock the user still held — a closed tab must not
      // pin a conversation. Fan-out LOCK_RELEASED so other agents repaint.
      try {
        const released = await releaseAllLocksForUser(userId);
        for (const r of released) {
          io.to(`wa:${r.session_id}`).emit("LOCK_RELEASED", {
            sessionId: r.session_id,
            chatId: r.chat_id,
            userId: r.user_id,
            reason: "disconnect",
          });
        }
      } catch (e) {
        logger.error({ err: e?.message, userId }, "lock_release_on_disconnect_failed");
      }
    }, OFFLINE_DEBOUNCE_MS);
    pendingOffline.set(userId, timer);
  });
});

// JSON-only error fallback. Express's default `finalhandler` emits an HTML
// "Internal Server Error" page when nothing else handles a thrown error, which
// breaks API clients that expect JSON. This handler converts any error that
// reached the bottom of the middleware chain into a JSON envelope and logs the
// full stack so it's diagnosable from logs alone. Must be registered AFTER all
// routes have mounted, so we attach it once boot finishes (see boot phase 3).
function jsonErrorFallback(err, req, res, _next) {
  if (res.headersSent) return;
  const status = err?.status || 500;
  logger.error(
    { err: err?.message, stack: err?.stack, route: req.originalUrl, status },
    "unhandled_route_error"
  );
  res.status(status).json({
    error:
      process.env.NODE_ENV === "production" && status >= 500
        ? "internal server error"
        : err?.message || "internal server error",
    code: err?.code || "internal_error",
  });
}

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason?.message || String(reason), stack: reason?.stack }, "unhandled_rejection");
});
process.on("uncaughtException", (err) => {
  logger.fatal({ err: err?.message || String(err), stack: err?.stack }, "uncaught_exception");
  // Crash hard on an unrecoverable state — the process supervisor restarts us.
  setTimeout(() => process.exit(1), 100).unref?.();
});

const PORT = process.env.PORT || 4000;

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, "shutdown_start");
  const hardKill = setTimeout(() => {
    logger.error("shutdown_drain_timeout");
    process.exit(1);
  }, 25_000);
  hardKill.unref?.();
  try {
    httpServer.close();
    io.disconnectSockets(true);
    await new Promise((r) => io.close(r));
    await sessionManager.shutdown();
    await telegramService.shutdown();
    await slackService.shutdown();
    if (pool) await pool.end().catch(() => {});
    logger.info("shutdown_clean_exit");
    clearTimeout(hardKill);
    process.exit(0);
  } catch (e) {
    logger.error({ err: e?.message }, "shutdown_failed");
    process.exit(1);
  }
}
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Single-shot startup. Every dependency below must succeed in order or
// the process exits — refusing to bind the HTTP port is safer than
// serving requests against a half-migrated DB. Logs are kept structured
// so Render's log scanner can pick them up on boot incidents.
(async () => {
  logger.info({ env: process.env.NODE_ENV || "development" }, "boot_start");

  // Phase 1 — auth + HR. mountAuthAndHr internally:
  //   1. validateBootEnv (refuses prod boot on missing secrets)
  //   2. initAuthSchema  → CREATE TABLE auth_users, auth_sessions, …
  //   3. initHrSchema, initActivitySchema, initPresenceSchema
  //   4. bootstrapAdmin  → first admin row, idempotent
  //   5. app.use mounts  → /api/auth, /api/users, /api/employees, …
  try {
    await mountAuthAndHr(app);
    logger.info("boot_auth_hr_ready");
  } catch (e) {
    logger.fatal({ err: e.message }, "boot_auth_hr_failed");
    process.exit(1);
  }

  // Phase 2 — WhatsApp schema. ORDER MATTERS:
  //   whatsapp_sessions has FK → auth_users(id) and MUST be created
  //   before initSchema's chats/messages tables that FK whatsapp_sessions.
  //   The collab schema (locks/notes/activity) also FKs whatsapp_sessions
  //   and adds replied_by_user_id to messages, so it runs LAST of the
  //   three to satisfy ordering.
  try {
    await initWhatsAppSessionSchema();
    logger.info("boot_whatsapp_sessions_schema_ready");
    await initSchema();
    logger.info("boot_chat_message_schema_ready");
    await initCollabSchema();
    logger.info("boot_collab_schema_ready");
    // FKs messages(session_id, chat_id, id) — must follow initSchema.
    await initReceiptsSchema();
    logger.info("boot_receipts_schema_ready");
    await initWaEventsSchema();
    logger.info("boot_wa_events_schema_ready");
    await initNotificationSchema();
    logger.info("boot_notification_schema_ready");
    await initIssuesSchema();
    logger.info("boot_issues_schema_ready");
    await initDevelopmentSchema();
    logger.info("boot_development_schema_ready");
    await initNewsSchema();
    logger.info("boot_news_schema_ready");
    await initCredentialsSchema();
    // Vault logins + sessions for the Credentials section (FKs auth_users).
    await initVaultSchema();
    logger.info("boot_credentials_schema_ready");
    if (credentialsKeyConfigured()) logger.info("credentials_configured");
    else logger.warn("credentials_not_configured");
    await initTicketingSchema();
    logger.info("boot_ticketing_schema_ready");
    await initTelegramSchema();
    logger.info("boot_telegram_schema_ready");
    await initSlackSchema();
    logger.info("boot_slack_schema_ready");
    // Validate the Forex-News scheduler clock now that the schema is ready. Logs
    // news_timezone_ok, or news_timezone_unresolved (loud) and switches the
    // auto-broadcast gate to a fixed UTC+4 fallback so a degraded Node/ICU on the
    // VPS can't silently shift every London/US send off its UAE send-time.
    checkNewsTimezone();
    await initPushSchema();
    logger.info("boot_push_schema_ready");
    validatePushBootEnv();
    await initFcmSchema();
    logger.info("boot_fcm_schema_ready");
    initFcm();
    validateFcmBootEnv();
  } catch (e) {
    logger.fatal({ err: e.message }, "boot_schema_failed");
    process.exit(1);
  }

  // Register JSON error fallback last — Express runs error middleware in the
  // order it was added, so this must come AFTER every router/middleware that
  // could throw. Without this, an unhandled async rejection or sync throw
  // would fall through to Express's default finalhandler and return an HTML
  // "Internal Server Error" page that breaks JSON-expecting clients.
  app.use(jsonErrorFallback);

  // Phase 3 — bind the port. By this point every dependency the HTTP
  // surface needs is in place: DB pool, all tables, all routes.
  //
  // Bind to `::` (dual-stack IPv6 + IPv4) instead of `0.0.0.0` (v4-only).
  // On Windows, `localhost` resolves to `::1` first; with a v4-only listener
  // every dev request eats ~200ms of TCP fallback before succeeding. The
  // dual-stack listener accepts both transports in one socket.
  const HOST = process.env.HOST || "::";
  httpServer.listen(PORT, HOST, () => {
    logger.info({ port: PORT, host: HOST }, "boot_listening");
  });

  // Phase 4 — auto-resume previously paired WhatsApp sessions. Without this
  // any restart leaves a stale `status=connected` row whose Baileys socket
  // never woke up — phone shows the device linked, but inbound messages
  // never reach the backend (and therefore never reach the portal). Only
  // sessions that have on-disk auth creds (`auth/<id>/creds.json`) are
  // resumed; the rest get their status reset to `pending` so the UI shows
  // the QR pane instead of pretending to be live.
  try {
    const sessions = await listAllSessions();
    for (const s of sessions) {
      const credsPath = path.join(AUTH_DIR, s.id, "creds.json");
      const hasCreds = fs.existsSync(credsPath);
      if (hasCreds) {
        sessionManager.start(s.id).catch((e) =>
          logger.error({ err: e?.message, sessionId: s.id }, "boot_resume_failed")
        );
        logger.info({ sessionId: s.id }, "boot_resume_scheduled");
      } else if (s.status === "connected") {
        // Stale `connected` flag from a previous boot — no creds means we
        // can't actually resume. Drop it to pending so the UI prompts for
        // a fresh pair instead of claiming a live connection.
        await pool.query(
          `UPDATE whatsapp_sessions SET status='pending', updated_at=$2 WHERE id=$1`,
          [s.id, Date.now()]
        ).catch(() => {});
      }
      // One-shot cleanup of legacy "[unsupported message type]" rows that
      // leaked through the old _normalize fallback. Safe to run every boot
      // — the helper short-circuits when there's nothing to delete.
      purgeUnsupportedMessages(s.id)
        .then((r) => {
          if (r.messagesDeleted > 0) {
            logger.info(
              { sessionId: s.id, ...r },
              "boot_purged_unsupported_messages"
            );
            // Push a fresh chat list to anyone connected so the panel
            // repaints without the stale previews.
            getAllChats(s.id)
              .then((chats) =>
                io.to(`wa:${s.id}`).emit(
                  "chats",
                  chats.filter((c) => !isStatusJid(c.id)),
                  s.id
                )
              )
              .catch(() => {});
          }
        })
        .catch((e) =>
          logger.error(
            { err: e?.message, sessionId: s.id },
            "boot_purge_unsupported_failed"
          )
        );

      // Historical sender-name repair (one-shot, deferred). Backfills contacts
      // rows for group/incoming participants whose rows predate the live
      // name-persist fix and still render "Unknown"/"WhatsApp System". Deferred
      // 30s so it never competes with the initial history sync that
      // sessionManager.start() kicks off; cheap-when-idle (skips on 0
      // candidates) and self-idempotent across reboots.
      setTimeout(() => {
        Promise.resolve()
          .then(async () => {
            if (nameRepairBlocked(s.id)) return;
            const n = await countNameRepairCandidates(s.id);
            if (n === 0) return;
            const summary = await repairHistoricalSenderNames(s.id, {
              batchSize: 500,
              onProgress: (snap) => io.to(`wa:${s.id}`).emit("repair:progress", snap),
            });
            io.to(`wa:${s.id}`).emit("repair:complete", {
              sessionId: s.id,
              active: false,
              ...summary,
            });
            io.to(`wa:${s.id}`).emit("history_updated", {
              sessionId: s.id,
              ts: Date.now(),
              reason: "name_repair",
            });
          })
          .catch((e) =>
            logger.error({ err: e?.message, sessionId: s.id }, "boot_name_repair_failed")
          );
      }, 30_000).unref?.();

      // Group LID → PN historical backfill. One-shot per session, gated by
      // app_migrations so a second boot is a no-op. Deferred +45s so it
      // staggers AFTER the +30s name-repair sweep and never hammers the
      // messages table at the same time as live history-sync ingest.
      // Migration key is session-scoped because `app_migrations` is
      // process-global — the first session to claim a global name would
      // skip every other tenant on the same backend forever.
      setTimeout(() => {
        Promise.resolve()
          .then(async () => {
            if (isGroupLidBackfillRunning(s.id)) return;
            const MIGRATION = `backfill_group_participant_pn_v1:${s.id}`;
            const applied = await pool.query(
              `SELECT 1 FROM app_migrations WHERE name = $1`,
              [MIGRATION]
            );
            if (applied.rowCount > 0) return;
            const summary = await backfillGroupParticipantPn(s.id);
            // Only mark applied on a real (non-dry) run so ops can re-run
            // after un-setting DRY_RUN_GROUP_LID_BACKFILL.
            if (!summary.dryRun) {
              await pool.query(
                `INSERT INTO app_migrations (name, applied_at) VALUES ($1, $2)
                   ON CONFLICT (name) DO NOTHING`,
                [MIGRATION, Date.now()]
              );
            }
            logger.info({ ...summary }, "boot_group_lid_backfill_done");
            if (summary.messagesUpdated > 0 && !summary.dryRun) {
              io.to(`wa:${s.id}`).emit("history_updated", {
                sessionId: s.id,
                ts: Date.now(),
                reason: "group_lid_backfill",
              });
            }
          })
          .catch((e) =>
            logger.error(
              { err: e?.message, sessionId: s.id },
              "boot_group_lid_backfill_failed"
            )
          );
      }, 45_000).unref?.();
    }
  } catch (e) {
    logger.error({ err: e?.message }, "boot_resume_scan_failed");
  }

  // DLQ drain — once at boot (after sessions are scheduled to start), then
  // every 5 min for the long-outage case where the DB recovers after boot.
  // Replay is idempotent: the (session_id, chat_id, id) PK on messages
  // drops any duplicate writes if the same WAMessage already landed via
  // history-sync after the original failure.
  const DLQ_REPLAY_INTERVAL_MS = Number(process.env.DLQ_REPLAY_INTERVAL_MS) || 5 * 60_000;
  const drainDlq = async () => {
    try {
      const pending = await pendingDlqCount();
      if (pending === 0) return;
      const r = await replayDlq(sessionManager);
      logger.info(
        { pendingBefore: pending, ...r },
        "dlq_drain_cycle"
      );
    } catch (e) {
      logger.error({ err: e?.message }, "dlq_drain_failed");
    }
  };
  // Initial drain delayed 15s so Phase 4 session resumes have time to bring
  // `sessionManager.get(id)` online before replay tries to feed it messages.
  setTimeout(drainDlq, 15_000).unref?.();
  setInterval(drainDlq, DLQ_REPLAY_INTERVAL_MS).unref?.();

  // Outbound send queue drain — the periodic backstop to the on-reconnect
  // flush wired in sessionManager. Tighter cadence than the inbound DLQ
  // because a queued OUTGOING message is UX-sensitive (an agent is waiting on
  // it). drainOutbox is a no-op when the queue is empty or the session is
  // still offline, so a short interval is cheap.
  const OUTBOX_DRAIN_INTERVAL_MS = Number(process.env.OUTBOX_DRAIN_INTERVAL_MS) || 30_000;
  const drainOutboxTick = async () => {
    try {
      const pending = await pendingOutboxCount();
      if (pending === 0) return;
      await drainOutbox(sessionManager);
    } catch (e) {
      logger.error({ err: e?.message }, "outbox_drain_tick_failed");
    }
  };
  setTimeout(drainOutboxTick, 20_000).unref?.();
  setInterval(drainOutboxTick, OUTBOX_DRAIN_INTERVAL_MS).unref?.();

  // Weekend large-media sweep. Same wall-clock-tick idiom as the news
  // scheduler and the SLA aggregator (no cron, no Redis): the tick fires
  // often, and mediaSweepTick itself decides whether the moment is inside the
  // Sat/Sun-evening window and whether today's run already happened. Never
  // throws, and paces its unlinks so a big cleanup can't starve inbound
  // handling. See src/whatsapp/media-sweeper.js.
  const MEDIA_SWEEP_TICK_MS =
    Number(process.env.MEDIA_SWEEP_TICK_MS) || 15 * 60_000;
  setInterval(() => {
    mediaSweepTick(MEDIA_DIR).catch((e) =>
      logger.error({ err: e?.message }, "media_sweep_tick_failed")
    );
  }, MEDIA_SWEEP_TICK_MS).unref?.();

  const NINETY_DAYS = 90 * 24 * 60 * 60 * 1000;
  setInterval(async () => {
    try {
      const n = await prunePresenceLog(NINETY_DAYS);
      if (n > 0) logger.info({ rows: n }, "presence_log_pruned");
    } catch (e) {
      logger.error({ err: e?.message }, "presence_prune_failed");
    }
  }, 60 * 60 * 1000).unref?.();

  // Lock sweeper: every 30s remove rows whose expires_at < now and fan-out
  // LOCK_RELEASED for each so disconnected agents free their chats even
  // when the user-disconnect path didn't fire (e.g. crashed Node process,
  // hard power loss, OOM kill).
  setInterval(async () => {
    try {
      const expired = await sweepExpiredLocks();
      for (const r of expired) {
        io.to(`wa:${r.session_id}`).emit("LOCK_RELEASED", {
          sessionId: r.session_id,
          chatId: r.chat_id,
          userId: r.user_id,
          reason: "expired",
        });
      }
      if (expired.length) logger.debug({ count: expired.length }, "locks_swept");
    } catch (e) {
      logger.error({ err: e?.message }, "lock_sweep_failed");
    }
  }, 30_000).unref?.();

  // Activity log retention: prune rows older than 30 days every 6 hours.
  setInterval(async () => {
    try {
      const n = await collabPruneActivity();
      if (n > 0) logger.info({ rows: n }, "agent_activity_pruned");
    } catch (e) {
      logger.error({ err: e?.message }, "agent_activity_prune_failed");
    }
  }, 6 * 60 * 60 * 1000).unref?.();

  // Forex News scraper — low-frequency pull of the economic calendar into
  // news_events. Same wall-clock-interval idiom as the media sweep; NO cron/Redis
  // (C5). runNewsScrape never throws, so a down feed can't kill the interval.
  // One warm fetch ~20s post-boot (so the page has data after a deploy), then
  // every NEWS_SCRAPE_INTERVAL_MS (default 30min). This module only SENDS to
  // WhatsApp via sessionManager on operator action — there is no send tick.
  const NEWS_SCRAPE_INTERVAL_MS = Number(
    process.env.NEWS_SCRAPE_INTERVAL_MS || 30 * 60_000
  );
  setTimeout(() => {
    runNewsScrape("boot").catch((e) =>
      logger.error({ err: e?.message }, "news_fetch_failed")
    );
  }, 20_000).unref?.();
  setInterval(() => {
    runNewsScrape("interval").catch((e) =>
      logger.error({ err: e?.message }, "news_fetch_failed")
    );
  }, NEWS_SCRAPE_INTERVAL_MS).unref?.();

  // Forex News session scheduler (Phase 2 auto-broadcast). A 30s tick matches
  // each enabled group's configured London/US send-minute (UAE) and dispatches
  // the session message to that group via the existing send pipeline. Two ticks
  // per minute + an atomic per-day claim make it robust to minor drift while
  // never double-sending. runSessionBroadcasts never throws. Nothing auto-sends
  // until an admin enables a session on a group, so this is inert by default.
  const NEWS_SESSION_TICK_MS = Number(
    process.env.NEWS_SESSION_TICK_MS || 30_000
  );
  setInterval(() => {
    runSessionBroadcasts("tick").catch((e) =>
      logger.error({ err: e?.message }, "news_session_failed")
    );
  }, NEWS_SESSION_TICK_MS).unref?.();

  // Ticketing engine: only the per-minute SLA check (src/ticketing/sla.js).
  // Nothing opens, closes or links a ticket on its own; chat messages join a
  // ticket only through Attach to ticket. Off with the feature flag.
  if (process.env.TICKETING_ENABLED === "1") startTicketEngine({ io });

  // Telegram inbox: reconnect the paired company account (no-op when off or
  // never paired). Runs in the background and never throws.
  telegramService.boot();
  // Slack inbox: connect the workspace when the feature is on and tokens are
  // configured (no-op otherwise). Runs in the background and never throws.
  slackService.boot();
})();
