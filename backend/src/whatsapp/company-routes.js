import express from "express";
import path from "path";
import fsp from "fs/promises";
import multer from "multer";
import { fileURLToPath } from "url";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { recordActivity } from "../hr/activity.js";
import { logger } from "../util/logger.js";
import { sendError, asyncRoute } from "../util/httpError.js";

import {
  getOrCreateCompanySession,
  getCompanySession,
  recentSyncLogs,
  getGroupMetadata,
} from "./db.js";
import { listRecentConnectionEvents } from "./events.js";
import { sessionManager } from "./sessionManager.js";
import {
  repairHistoricalSenderNames,
  countNameRepairCandidates,
  isNameRepairRunning,
} from "./name-repair.js";
import { attributeOutgoingMessage } from "./collab.js";
import { scheduleAvatarFetch } from "./avatars.js";
import {
  downloadAndPersistMedia,
  assertUnderMediaDir,
} from "./media.js";
import {
  pool,
  getAllChats,
  getMessages,
  getOldestMessage,
  getRecentIncoming,
  clearUnread,
  setContactCustomName,
  getChatById,
  getSenderProfile,
  getContactInfo,
  setContactMeta,
} from "../../db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.resolve(__dirname, "../../uploads");

function safeContentDispositionFilename(name) {
  const cleaned = String(name || "file")
    .replace(/[\r\n"\\]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .slice(0, 200) || "file";
  const ascii = cleaned.replace(/[^\x20-\x7E]/g, "_");
  const encoded = encodeURIComponent(cleaned);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

const router = express.Router();

// 1 burst, 1 token / 120s — a full-history name backfill is a heavy, rarely
// needed maintenance op; this keeps an impatient admin from stacking runs.
const nameRepairLimiter = rateLimit({
  capacity: 1,
  refillPerSec: 1 / 120,
  scope: "wa-name-repair",
});

const STATUS_BROADCAST = "status@broadcast";
const isStatusJid = (jid) => jid === STATUS_BROADCAST || jid?.endsWith("@broadcast");

const UPLOAD_MAX_BYTES = Number(process.env.UPLOAD_MAX_BYTES) || 25 * 1024 * 1024;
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

const SEND_CAPACITY = Number(process.env.SEND_RATE_CAPACITY) || 20;
const SEND_REFILL = Number(process.env.SEND_RATE_REFILL_PER_SEC) || 5;
const sendLimiter = rateLimit({
  capacity: SEND_CAPACITY,
  refillPerSec: SEND_REFILL,
  scope: "send",
});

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

/**
 * Attach the company session row to the request. Auto-creates the row if
 * the caller is an admin and none exists yet. Non-admin callers see
 * `req.companySession = null` if no pairing exists yet — they get a
 * read-only "waiting for admin to connect" view.
 */
async function loadCompanySession(req, _res, next) {
  try {
    const adminId = req.user?.role === "admin" ? req.user.id : null;
    req.companySession = await getOrCreateCompanySession(adminId);
    next();
  } catch (e) {
    logger.error({ err: e?.message, userId: req.user?.id }, "company_session_load_failed");
    next(e);
  }
}

/**
 * Require that the company session exists and is paired. 503 if not.
 * Used by send / read / history / media paths where there's nothing
 * meaningful to do without a live connection.
 */
function requireCompanyConnected(req, res, next) {
  const sess = req.companySession;
  if (!sess) return res.status(503).json({ error: "company WhatsApp not paired" });
  next();
}

// ---------- meta ----------

router.get("/", requireAuth(), loadCompanySession, (req, res) => {
  const sess = req.companySession;
  if (!sess) {
    return res.json({
      paired: false,
      connected: false,
      isAdmin: req.user.role === "admin",
    });
  }
  const live = sessionManager.get(sess.id);
  const isAdmin = req.user.role === "admin";
  res.json({
    paired: true,
    sessionId: sess.id,
    label: sess.label,
    deviceName: sess.deviceName || null,
    phoneNumber: sess.phoneNumber,
    status: sess.status,
    connected: !!live?.connected,
    hasQR: !!live?.currentQR,
    qr: isAdmin ? live?.currentQR || null : null,
    isAdmin,
    canSend: ["admin", "operator"].includes(req.user.role),
  });
});

// ---------- admin-only lifecycle ----------

router.post(
  "/connect",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    await sessionManager.start(sess.id);
    res.json({ ok: true, sessionId: sess.id });
  })
);

router.post(
  "/refresh-qr",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) {
      const e = new Error("no company session");
      e.status = 503;
      throw e;
    }
    await sessionManager.stop(sess.id);
    await sessionManager.start(sess.id);
    res.json({ ok: true });
  })
);

router.post(
  "/disconnect",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.json({ ok: true });
    // Destroy clears Baileys creds + on-disk auth dir + chats/messages
    // via DB cascade. The row itself stays so the next /connect re-uses
    // the same session id (and the same wa:<id> room URL).
    await sessionManager.destroy(sess.id);
    res.json({ ok: true });
  })
);

// ---------- read-anyone endpoints ----------

router.get(
  "/chats",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.json([]);
    const chats = (await getAllChats(sess.id)).filter((c) => !isStatusJid(c.id));
    res.json(chats);
  })
);

router.get(
  "/messages/:chatId",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.json([]);
    if (isStatusJid(req.params.chatId)) return res.json([]);
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
    const before = req.query.before != null ? Number(req.query.before) || null : null;
    res.json(await getMessages(sess.id, req.params.chatId, limit, before));
  })
);

router.get(
  "/media/:chatId/:msgId",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.status(404).json({ error: "no company session" });
    const { chatId, msgId } = req.params;
    if (isStatusJid(chatId)) return res.status(404).json({ error: "status media not stored" });

    const result = await downloadAndPersistMedia({
      sessionId: sess.id,
      chatId,
      msgId,
      reuploadRequest: sessionManager.reuploadRequest(sess.id),
    });
    if (result.error) {
      return res.status(result.code || 500).json({ error: result.error });
    }

    const safePath = assertUnderMediaDir(result.localPath);
    if (req.query.download === "1") {
      const fallback = `${result.type || "file"}-${msgId}`;
      const name =
        result.filename ||
        `${fallback}.${path.extname(safePath).slice(1) || "bin"}`;
      res.setHeader("Content-Disposition", safeContentDispositionFilename(name));
    }
    if (result.mimetype) res.setHeader("Content-Type", result.mimetype);
    res.sendFile(safePath);
  })
);

// ---------- send / mutate (admin + operator) ----------

router.post(
  "/read/:chatId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chatId = req.params.chatId;
    try {
      const cleared = await clearUnread(sess.id, chatId);
      if (cleared) {
        const live = sessionManager.get(sess.id);
        if (live) live._emitChatDelta(chatId);
      }
    } catch (e) {
      logger.error({ err: e?.message, sessionId: sess.id, chatId }, "clear_unread_failed");
    }
    try {
      const recent = await getRecentIncoming(sess.id, chatId, 30);
      if (recent.length) {
        const keys = recent.map((r) => ({
          remoteJid: chatId,
          id: r.id,
          fromMe: false,
          participant: r.sender,
        }));
        await sessionManager.readMessages(sess.id, keys);
      }
    } catch {}
    res.json({ ok: true });
  })
);

router.post(
  "/send/text",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId, text } = req.body || {};
    if (!chatId || typeof text !== "string" || !text.trim()) {
      const e = new Error("chatId and text required");
      e.status = 400;
      throw e;
    }
    // Resolve sender profile up front so attribution lands on the message
    // row at INSERT time (inside sessionManager.sendText). Cache hits make
    // this near-free; cold path is one hr_employees SELECT.
    const senderProfile = await getSenderProfile(req.user).catch(() => null);
    const result = await sessionManager.sendText(
      sess.id,
      chatId,
      text,
      senderProfile
    );
    if (result?.id) {
      // Belt-and-braces UPDATE for the rare case where insertMessage saw the
      // Baileys-echo row first (ON CONFLICT DO NOTHING — our pending row lost
      // the race to its own echo). attributeOutgoingMessage guards on
      // replied_by_user_id IS NULL so it's a no-op when the eager insert won.
      attributeOutgoingMessage(sess.id, chatId, result.id, senderProfile).catch(
        (e) => logger.debug({ err: e?.message }, "send_attribution_failed")
      );
    }
    const ev = await recordActivity({
      userId: req.user.id,
      kind: "message.text.sent",
      detail: { sessionId: sess.id, chatId, length: text.length },
    });
    const io = req.app.get("io");
    if (ev && io) {
      io.to("role:admin").emit("activity:update", {
        user_id: ev.user_id,
        kind: ev.kind,
        ts: ev.ts,
        id: ev.id,
        detail: ev.detail,
      });
    }
    // Return the Baileys-assigned id so the frontend can reconcile its
    // optimistic bubble's local id with the real one before the socket
    // echo arrives — otherwise mergeIncoming sees a different id and the
    // user briefly sees their own message twice (ghost bubble).
    res.json({ ok: true, id: result?.id || null });
  })
);

router.post(
  "/send/media",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  upload.single("file"),
  async (req, res) => {
    const sess = req.companySession;
    const file = req.file;
    const cleanup = () => {
      if (file) fsp.unlink(file.path).catch(() => {});
    };
    try {
      if (!file) {
        const e = new Error("file part required");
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
      const { chatId, caption } = req.body || {};
      if (!chatId) {
        cleanup();
        const e = new Error("chatId required");
        e.status = 400;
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
      const result = await sessionManager.sendMedia(sess.id, chatId, payload);
      cleanup();
      if (result?.id) {
        getSenderProfile(req.user)
          .then((profile) =>
            attributeOutgoingMessage(sess.id, chatId, result.id, profile)
          )
          .catch((e) =>
            logger.debug({ err: e?.message }, "send_media_attribution_failed")
          );
      }
      const ev = await recordActivity({
        userId: req.user.id,
        kind: "message.media.sent",
        detail: {
          sessionId: sess.id,
          chatId,
          kind,
          mime,
          bytes: file.size,
          filename: file.originalname || null,
        },
      });
      const io = req.app.get("io");
      if (ev && io) {
        io.to("role:admin").emit("activity:update", {
          user_id: ev.user_id,
          kind: ev.kind,
          ts: ev.ts,
          id: ev.id,
          detail: ev.detail,
        });
      }
      // Return Baileys id so frontend can reconcile optimistic bubble.
      res.json({ ok: true, id: result?.id || null });
    } catch (e) {
      cleanup();
      sendError(req, res, e);
    }
  }
);

// Manual whole-account history re-fetch. Walks top N chats by recency and
// asks Baileys for the next chunk back per chat. Results land via
// `messaging-history.set`; duplicates are dropped by message PK.
// Idempotent against concurrent invocations — second call returns 409.
router.post(
  "/sync",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chats = Math.min(Math.max(Number(req.body?.chats) || 20, 1), 100);
    const perChat = Math.min(Math.max(Number(req.body?.perChat) || 50, 1), 200);
    const result = await sessionManager.runManualSync(sess.id, { chats, perChat });
    res.json(result);
  })
);

// Thin alias for "Recover Missing Messages" UI. Same engine as /sync — walks
// top N chats by recency, asks Baileys for the next page back, lets results
// stream in via messaging-history.set. Dedup by messages PK guarantees no
// re-inserts. Returns instantly; final recovered count surfaces to the client
// via the existing sync:* socket events (useSyncState).
router.post(
  "/recover-missing",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chats = Math.min(Math.max(Number(req.body?.chats) || 20, 1), 100);
    const perChat = Math.min(Math.max(Number(req.body?.perChat) || 50, 1), 200);
    const result = await sessionManager.runManualSync(sess.id, { chats, perChat });
    res.json({ success: true, scheduledChats: result?.scheduledChats ?? 0 });
  })
);

router.get(
  "/sync/logs",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.json([]);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
    res.json(await recentSyncLogs(sess.id, limit));
  })
);

// Recent WhatsApp connection events for /admin/whatsapp-status. Admin-only
// because the events contain disconnect reasons that may leak internal
// error messages (rate-limit codes, Baileys internals, etc).
router.get(
  "/connection-events",
  requireAuth(),
  requireRole("admin"),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.json([]);
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    res.json(await listRecentConnectionEvents(sess.id, limit));
  })
);

// ---------- Group info panel ----------
//
// Returns group metadata + per-participant display name + cached profile
// picture. Refreshes from Baileys if the stored row is older than 6h or
// missing. Open to any authenticated portal user.

const GROUP_REFRESH_MS = 6 * 60 * 60 * 1000;

router.get(
  "/groups/:groupId/info",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.status(503).json({ error: "no company session" });
    const groupId = req.params.groupId;
    if (!groupId.endsWith("@g.us")) {
      return res.status(400).json({ error: "not a group jid" });
    }

    // Read cached metadata. Refresh from Baileys when stale OR missing
    // entirely. The refresh upserts the same row, so the post-refresh
    // read returns fresh data.
    let meta = await getGroupMetadata(sess.id, groupId);
    const stale =
      !meta || Date.now() - meta.updatedAt > GROUP_REFRESH_MS;
    if (stale) {
      const refreshed = await sessionManager.refreshGroupMetadata(
        sess.id,
        groupId
      );
      if (refreshed) meta = refreshed;
    }
    if (!meta) {
      return res.status(404).json({ error: "group metadata unavailable" });
    }

    // Enrich each participant with contact name + avatar from contacts
    // table. Single query keyed on the participant JIDs.
    const jids = meta.participants.map((p) => p.jid).filter(Boolean);
    let contactsByJid = new Map();
    if (jids.length && pool) {
      const placeholders = jids.map((_, i) => `$${i + 2}`).join(",");
      const { rows } = await pool.query(
        `SELECT jid, custom_name, name, push_name, verified_name, notify, phone, avatar_url
           FROM contacts
          WHERE session_id = $1 AND jid IN (${placeholders})`,
        [sess.id, ...jids]
      );
      contactsByJid = new Map(rows.map((r) => [r.jid, r]));
    }

    const participants = meta.participants.map((p) => {
      const c = contactsByJid.get(p.jid) || {};
      const phoneLocal = String(p.jid || "").split("@")[0] || null;
      return {
        jid: p.jid,
        phoneNumber: c.phone || phoneLocal,
        displayName:
          c.custom_name || c.name || c.push_name || c.verified_name || c.notify || null,
        profilePhotoUrl: c.avatar_url || null,
        isAdmin: !!p.isAdmin,
        isSuperAdmin: !!p.isSuperAdmin,
      };
    });

    // Chat-level stats so the drawer can show "X messages", first message
    // ts, last activity. Cheap two-row query.
    let messageCount = 0;
    let firstMessageAt = null;
    let lastMessageAt = null;
    if (pool) {
      const { rows } = await pool.query(
        `SELECT COUNT(*)::bigint AS n, MIN(ts) AS first_ts, MAX(ts) AS last_ts
           FROM messages
          WHERE session_id = $1 AND chat_id = $2`,
        [sess.id, groupId]
      );
      const r = rows[0] || {};
      messageCount = Number(r.n) || 0;
      firstMessageAt = r.first_ts ? Number(r.first_ts) : null;
      lastMessageAt = r.last_ts ? Number(r.last_ts) : null;
    }

    res.json({
      groupId: meta.groupId,
      name: meta.name,
      description: meta.description,
      owner: meta.owner,
      creationTime: meta.creationTime,
      participants,
      memberCount: participants.length,
      messageCount,
      firstMessageAt,
      lastMessageAt,
      cachedAt: meta.updatedAt,
    });
  })
);

// ---------- Contact info panel ----------
//
// Single aggregate endpoint feeds the chat-info side drawer in one
// round-trip: chat row + CRM metadata + media counts + 12 most recent
// media items. Read-only and open to every authenticated portal user.

router.get(
  "/contacts/:chatId/info",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.status(503).json({ error: "no company session" });
    if (isStatusJid(req.params.chatId)) {
      return res.status(404).json({ error: "status broadcast has no info" });
    }
    const info = await getContactInfo(sess.id, req.params.chatId);
    if (!info) return res.status(404).json({ error: "chat not found" });
    res.json(info);
  })
);

// PATCH meta — tags, pinned, mutedUntil, important, customName.
// Admin + operator. Emits `contact_updated` so every open client repaints
// the chat-info panel + chat-list row without a refetch.
router.patch(
  "/contacts/:chatId/meta",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.status(503).json({ error: "no company session" });
    const chatId = req.params.chatId;
    if (chatId.endsWith("@g.us")) {
      return res.status(400).json({ error: "contact metadata not supported for groups" });
    }
    if (!chatId.endsWith("@s.whatsapp.net")) {
      return res.status(400).json({ error: "unsupported chat type" });
    }
    const info = await setContactMeta(
      sess.id,
      chatId,
      req.body || {},
      req.user?.id || null
    );
    if (!info) return res.status(500).json({ error: "update failed" });

    const io = req.app.get("io");
    if (io) {
      io.to(`wa:${sess.id}`).emit("contact_updated", {
        sessionId: sess.id,
        chatId,
        contact: info.contact,
        ts: Date.now(),
      });
    }
    res.json(info);
  })
);

// Admin-only CRM rename. PUT semantics: replace whatever custom_name is
// currently stored. Empty body / explicit null clears the override. Refuses
// group jids — group subjects are owned by WhatsApp and must remain in
// sync with the upstream metadata; UI hides the menu item for groups but
// this guard is defense-in-depth.
router.put(
  "/contacts/:chatId/name",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) {
      return sendError(res, 503, "no company session paired yet");
    }
    const chatId = req.params.chatId;
    if (!chatId || typeof chatId !== "string") {
      return sendError(res, 400, "missing chatId");
    }
    if (chatId.endsWith("@g.us")) {
      return sendError(res, 400, "group names are managed by WhatsApp");
    }
    if (!chatId.endsWith("@s.whatsapp.net")) {
      return sendError(res, 400, "unsupported chat type");
    }
    const raw = req.body?.customName;
    const customName =
      raw === null || raw === undefined ? null : String(raw).trim().slice(0, 200);
    const ok = await setContactCustomName(
      sess.id,
      chatId,
      customName || null,
      req.user?.id || null
    );
    if (!ok) return sendError(res, 400, "rename rejected");

    // Push the freshly-resolved row to every connected client so chat list
    // and headers update instantly without waiting for a refetch. Also update
    // the in-memory name map so live group bubbles / message pushes from this
    // participant reflect the rename before any refetch.
    const live = sessionManager.get(sess.id);
    if (live) {
      live.setCustomContactName(chatId, customName || null);
      live._emitChatDelta(chatId).catch(() => {});
    }
    logger.info(
      { sessionId: sess.id, chatId, hasCustom: !!customName, by: req.user?.id || null },
      "[CONTACT_UPDATED]"
    );

    // Audit. Admin renames are worth recording for compliance + traceability.
    try {
      await recordActivity({
        userId: req.user.id,
        kind: customName ? "wa.contact.rename" : "wa.contact.rename.clear",
        detail: { sessionId: sess.id, chatId, customName: customName || null },
      });
    } catch (e) {
      logger.error({ err: e?.message }, "rename_audit_failed");
    }

    const chat = await getChatById(sess.id, chatId);
    res.json({ ok: true, chat });
  })
);

// Admin-only historical sender-name repair. Backfills the shared `contacts`
// table for group/incoming participants whose old rows still render
// "Unknown"/"WhatsApp System" (saved before the live name-persist fix). Returns
// immediately with the candidate count; the backfill runs in the background and
// streams `repair:progress` → `repair:complete`, then `history_updated` so open
// threads relabel with no manual reload. See backend/src/whatsapp/name-repair.js.
router.post(
  "/repair-names",
  requireAuth(),
  requireRole("admin"),
  nameRepairLimiter,
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return sendError(res, 503, "company WhatsApp not paired");
    if (isNameRepairRunning(sess.id)) {
      return sendError(res, 409, "name repair already running");
    }
    if (sessionManager.get(sess.id)?._manualSyncRunning) {
      return sendError(res, 409, "sync running; try again shortly");
    }

    const io = req.app.get("io");
    const candidates = await countNameRepairCandidates(sess.id);

    // Fire-and-forget; respond now so the UI can switch to the progress strip.
    repairHistoricalSenderNames(sess.id, {
      batchSize: 500,
      onProgress: (snap) => io?.to(`wa:${sess.id}`).emit("repair:progress", snap),
    })
      .then((summary) => {
        io?.to(`wa:${sess.id}`).emit("repair:complete", {
          sessionId: sess.id,
          active: false,
          ...summary,
        });
        io?.to(`wa:${sess.id}`).emit("history_updated", {
          sessionId: sess.id,
          ts: Date.now(),
          reason: "name_repair",
        });
        logger.info({ userId: req.user?.id, sessionId: sess.id, ...summary }, "wa_name_repair_done");
      })
      .catch((e) =>
        logger.error({ err: e?.message, sessionId: sess.id }, "wa_name_repair_failed")
      );

    res.json({ ok: true, candidates });
  })
);

// Lazy avatar refresh — fired by the frontend on chat-open. Idempotent
// + cheap to call: scheduleAvatarFetch short-circuits on the 24h freshness
// window AND on the in-flight dedupe Map, so spamming this from a tab
// loop produces at most one Baileys round-trip per JID per day.
//
// Returns the CURRENTLY-CACHED avatarUrl immediately so the UI can render
// the existing image without waiting for the background fetch. If a fresh
// URL lands moments later, the next chat-list broadcast (or a manual
// refresh) picks it up.
router.post(
  "/chats/:chatId/avatar/refresh",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) {
      return res.status(503).json({ error: "company WhatsApp not paired" });
    }
    const chatId = req.params.chatId;
    if (!chatId || typeof chatId !== "string") {
      return res.status(400).json({ error: "missing chatId" });
    }
    const live = sessionManager.get(sess.id);
    const sock = live?.sock || null;
    const isGroup = chatId.endsWith("@g.us");
    const isUser = chatId.endsWith("@s.whatsapp.net");
    const supported = isGroup || isUser;

    logger.debug(
      {
        sessionId: sess.id,
        userId: req.user?.id,
        chatId,
        isGroup,
        sockConnected: !!live?.connected,
        supported,
      },
      "avatar_lazy_refresh"
    );

    // Return the cached row regardless of whether we can schedule a fetch.
    const cached = await getChatById(sess.id, chatId).catch(() => null);
    const avatarUrl = cached?.avatarUrl || null;

    if (!supported) {
      // @lid / @broadcast / @newsletter / etc. — no avatar fetch possible.
      return res.json({ ok: true, scheduled: false, avatarUrl });
    }
    if (!sock || !live?.connected) {
      // Backend can't talk to WhatsApp right now — caller still gets the
      // cached URL.
      return res.json({ ok: true, scheduled: false, avatarUrl });
    }
    scheduleAvatarFetch({
      sock,
      sessionId: sess.id,
      jid: chatId,
      chatJid: chatId,
      io: req.app.get("io"),
    });
    res.json({ ok: true, scheduled: true, avatarUrl });
  })
);

router.post(
  "/history/:chatId",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chatId = req.params.chatId;
    const count = Math.min(Number(req.query.count) || 50, 200);
    const oldest = await getOldestMessage(sess.id, chatId);
    if (!oldest) {
      const e = new Error("no anchor message — re-pair to fetch full history");
      e.status = 400;
      throw e;
    }
    await sessionManager.fetchMessageHistory(
      sess.id,
      count,
      { remoteJid: chatId, id: oldest.id, fromMe: !!oldest.fromMe },
      Math.floor(oldest.ts / 1000)
    );
    res.json({ ok: true, requested: count });
  })
);

export default router;
