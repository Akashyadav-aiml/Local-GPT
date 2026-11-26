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
  getCommonGroups,
  setContactPhone,
} from "./db.js";
import { listRecentConnectionEvents } from "./events.js";
import { sessionManager } from "./sessionManager.js";
import { maintLimiter } from "./maintenance-routes.js";
import { transcodeToWhatsAppVoice } from "./voice.js";
import {
  repairHistoricalSenderNames,
  countNameRepairCandidates,
  isNameRepairRunning,
} from "./name-repair.js";
import {
  attributeOutgoingMessage,
  getChatUserPrefs,
  setChatUserPrefs,
} from "./collab.js";
import {
  listActivePins,
  setStar,
  listStarIds,
  listStarred,
} from "./message-marks.js";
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
  getChatWaSenders,
  setContactMeta,
  setDeletedForMe,
  ensureChat,
  resolveMentionsForText,
} from "../../db.js";
import { listReceipts } from "./receipts.js";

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
  "application/json",
  "text/html",
  "application/zip",
  "application/x-zip-compressed",
  "text/xml",
  "application/xml",
  "application/vnd.android.package-archive",
  "application/x-msdownload",
  "application/x-msdos-program",
  "application/vnd.microsoft.portable-executable",
]);
// Extension fallback: browsers report .apk/.exe (and sometimes .xml) as
// application/octet-stream or an EMPTY type depending on the OS registry, so
// MIME alone can't gate them. Only consulted when the MIME check missed.
//
// The list covers EVERY allowed document type, not just the three unreliable
// ones, because a file COPIED IN EXPLORER AND PASTED into the composer often
// arrives with an empty/octet-stream type regardless of extension — a pasted
// .docx or .pdf would 415 if the fallback only knew .xml/.apk/.exe.
const ALLOWED_DOC_EXTS = new Set([
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".txt",
  ".csv",
  ".json",
  ".html",
  ".htm",
  ".zip",
  ".xml",
  ".apk",
  ".exe",
]);
// Same reasoning for photos/videos: a pasted .mp4 or .png with a blank type
// must classify as media, not fall through to "document".
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".3gp", ".mkv"]);
const AUDIO_EXTS = new Set([
  ".mp3",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".wav",
  ".flac",
  ".amr",
]);
function classifyMedia(mime, filename = "") {
  if (mime && mime.startsWith("image/")) return "image";
  // Video sends back the composer's "Photos & videos" picker. Baileys takes a
  // { video } payload the same way it takes { image }; nothing else in the
  // pipeline needed to change.
  if (mime && mime.startsWith("video/")) return "video";
  // Audio backs the composer's "Audio" attach item. Sent with ptt:false so it
  // renders as a music/audio attachment, NOT a push-to-talk voice note — the
  // PTT path stays exclusively /send/voice + voice.js (Ogg/Opus transcode).
  if (mime && mime.startsWith("audio/")) return "audio";
  if (mime && ALLOWED_DOC_MIMES.has(mime)) return "document";
  const ext = path.extname(String(filename)).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return "image";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  // No allow-list: ANY other file sends as a document. The MIME/extension sets
  // above exist only to pick the right WhatsApp bubble (photo vs video vs
  // document) — they no longer gate what may be sent, so a copy-pasted file of
  // any type goes through instead of 415-ing. Baileys gets octet-stream for a
  // blank type (it must never receive an empty mimetype).
  return "document";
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

/**
 * Sanitize the optional `mentions: [{ jid, name }]` a send carries (WhatsApp
 * participants picked in the composer). Accepts the array (JSON body) or its
 * JSON string (multipart field on /send/media); anything malformed is [].
 */
function parseWaMentions(raw) {
  let list = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .slice(0, 50)
    .map((m) => ({
      jid: String(m?.jid || "").slice(0, 200),
      name: String(m?.name || "").slice(0, 200),
    }))
    .filter((m) => /@(s\.whatsapp\.net|lid|c\.us)$/.test(m.jid) && m.name);
}

/**
 * The optional `quoted` multipart field (JSON `{ id, chatId, sender? }`) on
 * /send/media and /send/voice: the message a file or voice note replies to,
 * as on /send/text. Malformed → null (sent as a plain message).
 */
function parseQuotedField(raw, chatId) {
  if (!raw) return null;
  try {
    const q = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!q || typeof q !== "object" || !q.id) return null;
    return {
      id: String(q.id).slice(0, 200),
      chatId: String(q.chatId || chatId).slice(0, 200),
      sender: q.sender ? String(q.sender).slice(0, 200) : null,
    };
  } catch {
    return null;
  }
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

// Per-employee unread counts (additive surface; does NOT touch getAllChats or
// the shared chats/chat:update broadcasts). Returns only chats with unread > 0
// for the requesting user. unread(chat) = inbound messages whose ts is newer
// than max(this user's per-chat last_read_ts, this user's global baseline).
// The client seeds its per-user unread map from here and keeps it live via the
// existing `new_notification` socket event.
router.get(
  "/chats/unread",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.json({ counts: {}, total: 0 });
    const userId = req.user.id;
    // Per-user baseline floor. If the settings row doesn't exist yet, treat
    // "now" as the floor (nothing counts as unread until the user acts) — safe
    // default; the row is created with this same baseline on first settings load.
    let baseline = Date.now();
    try {
      const { rows } = await pool.query(
        `SELECT unread_baseline_ts FROM notification_settings WHERE user_id = $1`,
        [userId]
      );
      if (rows[0]?.unread_baseline_ts != null) baseline = Number(rows[0].unread_baseline_ts);
    } catch {}
    let counts = {};
    let total = 0;
    try {
      const { rows } = await pool.query(
        `SELECT m.chat_id, COUNT(*)::int AS unread
           FROM messages m
           LEFT JOIN chat_user_prefs cup
             ON cup.session_id = m.session_id
            AND cup.chat_id    = m.chat_id
            AND cup.user_id    = $2
          WHERE m.session_id = $1
            AND m.from_me = FALSE
            AND m.ts > GREATEST(COALESCE(cup.last_read_ts, 0), $3)
          GROUP BY m.chat_id`,
        [sess.id, userId, baseline]
      );
      for (const r of rows) {
        if (isStatusJid(r.chat_id)) continue;
        const n = Number(r.unread) || 0;
        if (n > 0) {
          counts[r.chat_id] = n;
          total += n;
        }
      }
    } catch (e) {
      logger.error({ err: e?.message, sessionId: sess.id, userId }, "per_user_unread_failed");
    }
    res.json({ counts, total });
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
      const ext = path.extname(safePath).slice(1) || "bin";
      let name = result.filename;
      if (!name) {
        // The send time names the file, as on WhatsApp.
        const { rows } = await pool.query(
          `SELECT ts FROM messages WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
          [sess.id, chatId, msgId]
        );
        name = waDownloadName(result.type, rows[0]?.ts, ext, req.query.tz);
      }
      res.setHeader("Content-Disposition", safeContentDispositionFilename(name));
    }
    if (result.mimetype) res.setHeader("Content-Type", result.mimetype);
    res.sendFile(safePath);
  })
);

// WhatsApp's own save name for media that has no file name of its own:
// "WhatsApp Image 2026-11-10 at 21.49.12.jpeg" (Video / Audio likewise), in
// the downloader's time zone (`tz`, an IANA name from the browser; an
// unknown one falls back to the server's zone).
const WA_MEDIA_WORD = { image: "Image", sticker: "Image", video: "Video", audio: "Audio" };
function waDownloadName(type, ts, ext, tz) {
  const word = WA_MEDIA_WORD[type] || "File";
  const when = Number(ts) ? new Date(Number(ts)) : new Date();
  const opts = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  };
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: String(tz || "") || undefined });
  } catch {
    fmt = new Intl.DateTimeFormat("en-GB", opts);
  }
  const p = Object.fromEntries(fmt.formatToParts(when).map((x) => [x.type, x.value]));
  return `WhatsApp ${word} ${p.year}-${p.month}-${p.day} at ${p.hour}.${p.minute}.${p.second}.${ext}`;
}

// ---------------- GET /api/wa/company/messages/:chatId/:msgId/locate -------
//
// Which chat holds message :msgId (preferring :chatId), and when it was sent:
// `{ chatId, ts }`. Tapping a quote uses `chatId` when the original isn't in
// the open thread: "Reply privately" rows stored before quoted_chat_id
// honoured contextInfo.remoteJid point at the 1:1 chat while the original
// lives in the group. `ts` tells a jump how far back to page the thread out of
// Postgres; 404 means the portal never stored the message. Read-only, same
// audience as GET /messages/:chatId. No (session_id, id) index exists, so this
// scans the session's messages; it only runs on a tap, never on render.
router.get(
  "/messages/:chatId/:msgId/locate",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess || !pool) return res.status(404).json({ error: "message not found" });
    const { chatId, msgId } = req.params;
    const { rows } = await pool.query(
      `SELECT chat_id, ts FROM messages
        WHERE session_id = $1 AND id = $2
        ORDER BY (chat_id = $3) DESC
        LIMIT 1`,
      [sess.id, msgId, chatId]
    );
    if (!rows[0] || isStatusJid(rows[0].chat_id)) {
      return res.status(404).json({ error: "message not found" });
    }
    res.json({ chatId: rows[0].chat_id, ts: Number(rows[0].ts) });
  })
);

// ---------------- GET /api/wa/company/messages/:chatId/:msgId/info ---------
//
// WhatsApp-style "Message info" for an OUTGOING message: who it was delivered
// to and who read / played it, with times. Read-only; any signed-in user who
// can open the chat may ask. Per-recipient rows come from message_receipts
// (receipts.js); messages recorded before that table existed return an empty
// `recipients` list and the client falls back to `status`.
router.get(
  "/messages/:chatId/:msgId/info",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess || !pool) return res.status(404).json({ error: "message not found" });
    const { chatId, msgId } = req.params;
    const { rows: msgRows } = await pool.query(
      `SELECT from_me, ts, status FROM messages
        WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
      [sess.id, chatId, msgId]
    );
    const msg = msgRows[0];
    if (!msg) return res.status(404).json({ error: "message not found" });
    if (!msg.from_me) return res.status(400).json({ error: "info_outgoing_only" });

    const receipts = await listReceipts(sess.id, chatId, msgId);

    // A participant can be stored under its privacy LID (mapping unknown when
    // the receipt landed) and later under its phone JID. Resolve LIDs now and
    // merge, so one person is listed once with their earliest times.
    const lids = receipts.map((r) => r.userJid).filter((j) => j.endsWith("@lid"));
    const lidPn = lids.length
      ? await sessionManager.resolveLidsToPns(sess.id, lids).catch(() => new Map())
      : new Map();
    const earliest = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
    const byPerson = new Map();
    for (const r of receipts) {
      const isLid = r.userJid.endsWith("@lid");
      const pn = isLid ? lidPn.get(r.userJid) || null : r.userJid;
      const key = pn || r.userJid;
      const prev = byPerson.get(key);
      byPerson.set(key, {
        jid: key,
        pn,
        lid: prev?.lid || (isLid ? r.userJid : null),
        deliveredAt: earliest(prev?.deliveredAt, r.deliveredAt),
        readAt: earliest(prev?.readAt, r.readAt),
        playedAt: earliest(prev?.playedAt, r.playedAt),
      });
    }
    const people = [...byPerson.values()];

    // Names: the same priority as the group-members drawer (custom name →
    // contact pushName → latest pushName in this chat → saved / verified /
    // notify → names Baileys attached to group metadata). Phone only from a
    // real PN JID — LID digits are not a phone number.
    const lookup = [...new Set(people.flatMap((p) => [p.jid, p.lid].filter(Boolean)))];
    let contactsByJid = new Map();
    let pushNameByJid = new Map();
    if (lookup.length) {
      const ph = lookup.map((_, i) => `$${i + 2}`).join(",");
      const { rows } = await pool.query(
        `SELECT jid, custom_name, name, push_name, verified_name, notify, phone, avatar_url
           FROM contacts WHERE session_id = $1 AND jid IN (${ph})`,
        [sess.id, ...lookup]
      );
      contactsByJid = new Map(rows.map((r) => [r.jid, r]));
      const ph2 = lookup.map((_, i) => `$${i + 3}`).join(",");
      const { rows: pushRows } = await pool.query(
        `SELECT DISTINCT ON (sender) sender AS jid, push_name
           FROM messages
          WHERE session_id = $1 AND chat_id = $2 AND sender IN (${ph2})
            AND push_name IS NOT NULL AND push_name <> ''
          ORDER BY sender, ts DESC`,
        [sess.id, chatId, ...lookup]
      );
      pushNameByJid = new Map(pushRows.map((r) => [r.jid, r.push_name]));
    }
    const metaByJid = new Map();
    if (chatId.endsWith("@g.us") && people.length) {
      const meta = await getGroupMetadata(sess.id, chatId).catch(() => null);
      for (const p of meta?.participants || []) {
        if (p.jid) metaByJid.set(p.jid, p);
        if (p.pn) metaByJid.set(p.pn, p);
      }
    }

    const pick = (map, p) => map.get(p.jid) || (p.lid ? map.get(p.lid) : undefined);
    const recipients = people
      .map((p) => {
        const c = pick(contactsByJid, p) || {};
        const m = pick(metaByJid, p) || {};
        return {
          jid: p.jid,
          name:
            c.custom_name || c.push_name || pick(pushNameByJid, p) || c.name ||
            c.verified_name || c.notify || m.name || m.notify || m.verifiedName || null,
          phone: c.phone || (p.pn ? p.pn.split("@")[0] : null),
          avatarUrl: c.avatar_url || null,
          deliveredAt: p.deliveredAt,
          readAt: p.readAt,
          playedAt: p.playedAt,
        };
      })
      // Most recent activity first, as WhatsApp lists them.
      .sort(
        (a, b) =>
          (b.readAt ?? b.playedAt ?? b.deliveredAt ?? 0) -
          (a.readAt ?? a.playedAt ?? a.deliveredAt ?? 0)
      );

    res.json({
      id: msgId,
      chatId,
      isGroup: chatId.endsWith("@g.us"),
      ts: Number(msg.ts),
      status: msg.status,
      recipients,
    });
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
    // Per-employee read marker (additive). Stamps THIS agent's last_read_ts so
    // their personal unread (GET /chats/unread) clears, without touching any
    // other agent's count. The shared clearUnread() above is preserved as-is.
    try {
      const now = Date.now();
      await pool.query(
        `INSERT INTO chat_user_prefs (session_id, chat_id, user_id, last_read_ts, updated_at)
         VALUES ($1, $2, $3, $4, $4)
         ON CONFLICT (session_id, chat_id, user_id) DO UPDATE
           SET last_read_ts = GREATEST(chat_user_prefs.last_read_ts, EXCLUDED.last_read_ts),
               updated_at   = EXCLUDED.updated_at`,
        [sess.id, chatId, req.user.id, now]
      );
    } catch (e) {
      logger.error({ err: e?.message, sessionId: sess.id, chatId }, "per_user_read_mark_failed");
    }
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
    // Optional `quoted: { id, chatId, sender? }` — the message being
    // replied to. sendText reads the row from DB, denormalizes the
    // quoted snapshot onto the new row, and attaches contextInfo on
    // the Baileys send so the customer's phone shows the same quote.
    const quoted =
      req.body?.quoted && typeof req.body.quoted === "object"
        ? {
            id: String(req.body.quoted.id || "").slice(0, 200),
            chatId: String(req.body.quoted.chatId || chatId).slice(0, 200),
            sender: req.body.quoted.sender
              ? String(req.body.quoted.sender).slice(0, 200)
              : null,
          }
        : null;
    // Optional `mentions: [{ jid, name }]` — WhatsApp participants picked from
    // the composer mention dropdown. Sanitized to well-formed JIDs; sendText
    // turns each `@name` in the text into the `@<number>` token WhatsApp needs
    // and attaches contextInfo.mentionedJid so the participant is really tagged.
    const mentions = parseWaMentions(req.body?.mentions);
    // ---- [Mention][Trace] stage: BACKEND RECEIVE (logging only) ----
    // Fires for any "@"-bearing send so we can see exactly what arrived, plus a
    // per-mention membership check against the chat's real senders.
    if ((typeof text === "string" && text.includes("@")) || mentions.length) {
      let memberCheck = [];
      try {
        const members = await getChatWaSenders(sess.id, chatId);
        const memberJids = new Set(members.map((m) => m.jid));
        memberCheck = mentions.map((m) => ({
          jid: m.jid,
          name: m.name,
          includes: memberJids.has(m.jid),
        }));
      } catch (e) {
        memberCheck = [{ error: e?.message }];
      }
      logger.info(
        {
          stage: "BACKEND_RECEIVE",
          groupJid: chatId,
          finalText: text,
          rawMentions: req.body?.mentions ?? null,
          sanitizedMentions: mentions,
          memberCheck,
        },
        "[Mention][Trace] backend receive + membership"
      );
    }
    const result = await sessionManager.sendText(
      sess.id,
      chatId,
      text,
      senderProfile,
      quoted && quoted.id ? quoted : null,
      mentions.length ? mentions : null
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
    // `queued` is true when WhatsApp was offline and the send was parked in
    // the outbox for replay-on-reconnect (additive field; absent/false on the
    // normal connected path, so existing clients are unaffected).
    res.json({ ok: true, id: result?.id || null, queued: !!result?.queued });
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
      const kind = classifyMedia(mime, file.originalname || "");
      // classifyMedia never returns null now (everything unknown becomes a
      // document) — kept as a defensive guard only.
      if (!kind) {
        cleanup();
        const e = new Error("could not classify file");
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
          : kind === "video"
          ? {
              video: buffer,
              mimetype: mime || "video/mp4",
              caption: caption || "",
            }
          : kind === "audio"
          ? {
              audio: buffer,
              mimetype: mime || "audio/mpeg",
              // Explicitly NOT a voice note — the outbox persists this flag, so
              // a replayed send stays a plain audio attachment too.
              ptt: false,
            }
          : {
              document: buffer,
              // Never hand Baileys an empty mimetype (ext-fallback files can
              // arrive with type "") — octet-stream is the generic document.
              mimetype: mime || "application/octet-stream",
              fileName: file.originalname,
              caption: caption || "",
            };
      // Resolve sender profile up front so attribution can be registered
      // BEFORE Baileys begins the upload. Without this, a slow upload
      // could let the Baileys echo race attribution and the persisted
      // row would land with NULL sender_name.
      const senderProfile = await getSenderProfile(req.user).catch(() => null);
      // Optional `mentions` (JSON string field): participants picked in the
      // composer, so "@Name" in the caption becomes a real WhatsApp mention.
      const mentions = parseWaMentions(req.body?.mentions);
      const result = await sessionManager.sendMedia(
        sess.id,
        chatId,
        payload,
        senderProfile,
        mentions.length ? mentions : null,
        // Optional `quoted`: the message this file replies to.
        parseQuotedField(req.body?.quoted, chatId)
      );
      cleanup();
      if (result?.id) {
        // Belt-and-braces UPDATE in case the echo had already landed
        // before the registry consume ran (the registry is the primary
        // path; this UPDATE is a no-op when it wins).
        attributeOutgoingMessage(sess.id, chatId, result.id, senderProfile).catch(
          (e) => logger.debug({ err: e?.message }, "send_media_attribution_failed")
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
      // `queued` true when the session was offline and the media was stashed
      // durably for replay-on-reconnect (additive; false on the live path).
      res.json({ ok: true, id: result?.id || null, queued: !!result?.queued });
    } catch (e) {
      cleanup();
      sendError(req, res, e);
    }
  }
);

// Retry a previously-failed send (text or media). Reuses the original message
// id so no duplicate row/bubble is created; the durable outbox media buffer is
// re-queued for image/document rows. Sends immediately when connected, else
// re-queues for replay-on-reconnect. CSRF-protected — it is a state-changing,
// audit-worthy action just like /send/text.
router.post(
  "/send/retry",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const { chatId, msgId } = req.body || {};
    if (!chatId || !msgId) {
      const e = new Error("chatId and msgId required");
      e.status = 400;
      throw e;
    }
    const result = await sessionManager.retrySend(sess.id, chatId, msgId);
    const ev = await recordActivity({
      userId: req.user.id,
      kind: "message.retry",
      detail: { sessionId: sess.id, chatId, msgId, queued: !!result?.queued },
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
    res.json({ ok: true, queued: !!result?.queued });
  })
);

// Manual whole-account history re-fetch. Walks top N chats by recency and
// asks Baileys for the next chunk back per chat. Results land via
// `messaging-history.set`; duplicates are dropped by message PK.
// Idempotent against concurrent invocations — second call returns 409.
router.post(
  "/sync",
  requireAuth(),
  // Admin-only and on the same cooldown token as /api/whatsapp/resync and
  // /recover: one run can get the company number rate-limited by WhatsApp.
  requireRole("admin"),
  maintLimiter,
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
  requireRole("admin"),
  maintLimiter,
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

// Resolve a group's metadata participants to display rows: saved/push names,
// LID→PN via the Signal store, phone, avatar, admin flags. Shared by the info
// drawer and the composer @mention picker so both name members the same way.
// Returns the participants plus any LID→PN pairs the Signal store just taught
// us (the info route persists those).
async function resolveGroupParticipants(sess, groupId, meta) {
  // Resolve each member with the SAME priority used across the app
  // (custom_name -> saved name -> pushName -> verified_name -> notify ->
  // phone). Group metadata now carries the participant's phone JID (p.pn) and
  // self-reported WA names (p.name/p.notify/p.verifiedName) straight from
  // Baileys, so we look up the contacts table by BOTH the phone JID and the
  // (possibly @lid) participant JID, then fall back to the names Baileys gave
  // us, then to the real phone. The live lidToPn cache is only a last-resort
  // mapping for metadata that predates the p.pn field. No new resolver logic.
  const lidToPn = sessionManager.get(sess.id)?.lidToPn;

  // Ask Baileys' Signal LID<->PN store for every participant that group
  // metadata left without a phone. This is what turns a privacy-LID member
  // from "no number at all" into a real +number: `p.pn` is null for anyone
  // who has never messaged us, and the Signal store is the only source that
  // knows the mapping. Best-effort and batched; unresolved LIDs simply stay
  // numberless, exactly as before.
  const unmappedLids = meta.participants
    .filter((p) => !p.pn && p.jid && p.jid.endsWith("@lid"))
    .map((p) => p.jid);
  let resolvedLidPn = new Map();
  if (unmappedLids.length) {
    resolvedLidPn = await sessionManager
      .resolveLidsToPns(sess.id, unmappedLids)
      .catch(() => new Map());
  }

  const pnJidOf = (p) =>
    p.pn || resolvedLidPn.get(p.jid) || (lidToPn && lidToPn.get(p.jid)) || null;

  const lookup = new Set();
  for (const p of meta.participants) {
    if (p.jid) lookup.add(p.jid);
    const pn = pnJidOf(p);
    if (pn) lookup.add(pn);
  }
  const jids = [...lookup];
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

  // Most-recent WhatsApp pushName per participant, harvested from this group's
  // messages. This is where the real names live for LID-only participants that
  // have no saved contact row — without it they resolve to "Unknown". Read-only;
  // does not change membership, schema, or the response shape.
  let pushNameByJid = new Map();
  if (jids.length && pool) {
    const placeholders = jids.map((_, i) => `$${i + 3}`).join(",");
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (sender) sender AS jid, push_name
         FROM messages
        WHERE session_id = $1 AND chat_id = $2
          AND sender IN (${placeholders})
          AND push_name IS NOT NULL AND push_name <> ''
        ORDER BY sender, ts DESC`,
      [sess.id, groupId, ...jids]
    );
    pushNameByJid = new Map(rows.map((r) => [r.jid, r.push_name]));
  }

  // The company number itself is a member too; WhatsApp labels it "You".
  const selfDigits = String(sess.phoneNumber || "").split(/[:@]/)[0] || null;
  const participants = meta.participants.map((p) => {
    const pnJid = pnJidOf(p);
    const c =
      contactsByJid.get(p.jid) || (pnJid ? contactsByJid.get(pnJid) : null) || {};
    // Only derive a phone local-part from a real PN JID (s.whatsapp.net).
    // The `@lid` namespace carries WhatsApp's privacy aliases — those
    // digits are NOT a phone number and surfacing them as one paints a
    // fake `+<lid-digits>` under the member name (see Contact Info
    // drawer regression). When no PN mapping is known, leave the field
    // null so the UI just shows the saved/push name without a phone
    // line; the member still has the LID-keyed contact row for any
    // future PN backfill.
    // `.split(":")` is load-bearing: a PN JID can carry a device suffix
    // (`919670674595:0@s.whatsapp.net`). Keeping it turns a 12-digit number
    // into a 13-digit one, and formatPhoneNumber strips the colon rather
    // than the device, silently rendering somebody else's number.
    const phoneLocal = pnJid
      ? String(pnJid).split("@")[0].split(":")[0]
      : null;
    // Latest pushName this participant used in the group (either JID form).
    const msgPushName =
      pushNameByJid.get(p.jid) || (pnJid ? pushNameByJid.get(pnJid) : null);
    return {
      jid: p.jid,
      phoneNumber: c.phone || phoneLocal,
      // Resolution order: saved contact name -> contact pushName -> message
      // pushName (the reliable source for LID-only members) -> verified/notify
      // -> Baileys-attached member names -> null (UI then falls back to phone,
      // and only "Unknown" when there is genuinely no identity at all).
      displayName:
        c.custom_name || c.push_name || msgPushName || c.name ||
        c.verified_name || c.notify ||
        p.name || p.notify || p.verifiedName || null,
      profilePhotoUrl: c.avatar_url || null,
      // Additive: the @s.whatsapp.net JID to rename this member by (their PN
      // form; null when only a privacy LID is known — the UI then hides the
      // rename control). Consumed by the admin per-member custom-name control
      // via the EXISTING PUT /contacts/:jid/name route; custom_name already
      // wins in this list and in chat bubbles, so no resolver logic changes.
      pnJid:
        p.jid && p.jid.endsWith("@s.whatsapp.net") ? p.jid : pnJid || null,
      isAdmin: !!p.isAdmin,
      isSuperAdmin: !!p.isSuperAdmin,
      isSelf: !!selfDigits && phoneLocal === selfDigits,
    };
  });
  return { participants, resolvedLidPn };
}

// Mention-able members for a group, for the composer @mention picker:
// people who have sent messages here first (their JID + name are proven by
// real traffic), then every other current participant from group metadata,
// resolved like the info drawer. Without the second part a member who has
// never posted could not be tagged at all. The company number is excluded,
// as is a member with neither a name nor a phone. Read-only.
router.get(
  "/groups/:groupId/mention-members",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const groupId = req.params.groupId;
    // Mentions only make sense in groups → empty for 1-to-1 chats.
    if (!groupId.endsWith("@g.us")) return res.json([]);
    const senders = await getChatWaSenders(sess.id, groupId);
    const out = [];
    const seen = new Set();
    const digitsOf = (jid) => String(jid || "").split("@")[0].split(":")[0];
    for (const s of senders) {
      if (!s.jid || !s.displayName) continue;
      const phoneNumber =
        s.phone || (s.jid.includes("@s.whatsapp.net") ? digitsOf(s.jid) : null);
      out.push({
        jid: s.jid,
        displayName: s.displayName,
        phoneNumber,
        profilePhotoUrl: s.avatarUrl,
      });
      seen.add(s.jid);
      if (phoneNumber) seen.add(phoneNumber);
    }

    // Cached metadata only; a missing row is fetched once. The info drawer
    // owns the 6h staleness refresh, and live group events keep it current.
    let meta = await getGroupMetadata(sess.id, groupId);
    if (!meta) {
      meta = await sessionManager.refreshGroupMetadata(sess.id, groupId).catch(() => null);
    }
    if (meta?.participants?.length) {
      const { participants } = await resolveGroupParticipants(sess, groupId, meta);
      const extra = [];
      for (const p of participants) {
        if (p.isSelf) continue;
        // Tag by the phone JID when known (what the sender list uses); a
        // privacy-LID member keeps the LID, which WhatsApp also accepts.
        const jid = p.pnJid || p.jid;
        if (!jid || !(p.displayName || p.phoneNumber)) continue;
        if (seen.has(jid) || seen.has(p.jid) || (p.phoneNumber && seen.has(p.phoneNumber))) continue;
        seen.add(jid);
        if (p.phoneNumber) seen.add(p.phoneNumber);
        extra.push({
          jid,
          displayName: p.displayName,
          phoneNumber: p.phoneNumber,
          profilePhotoUrl: p.profilePhotoUrl,
        });
      }
      extra.sort((a, b) =>
        (a.displayName || `+${a.phoneNumber}`).localeCompare(b.displayName || `+${b.phoneNumber}`)
      );
      out.push(...extra);
    }
    res.json(out);
  })
);

// Who a few WhatsApp JIDs in this chat are, for the "who reacted" sheet:
// `?jids=<jid>,<jid>` (≤ 100). Reactions are stored under whatever JID
// WhatsApp sent, often a privacy `<digits>@lid` that no client-side map can
// name, and whose digits are NOT a phone number. Group members resolve like
// the info drawer (resolveGroupParticipants: LID→phone, saved name, the
// pushName they used here); anyone else (left the group, a 1:1 chat) through
// the Signal LID→PN store and the contacts chain the mention chips use.
// Returns { people: [{ jid, self, name, phone, pnJid, avatarUrl }] } in the
// order asked; `pnJid` null = no known phone (their chat can't be opened).
// Read-only.
router.get(
  "/chats/:chatId/people",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chatId = req.params.chatId;
    const jids = [
      ...new Set(
        String(req.query.jids || "")
          .split(",")
          .map((j) => j.trim())
          .filter((j) => /^\d{5,20}(:\d+)?@(s\.whatsapp\.net|lid)$/.test(j))
      ),
    ].slice(0, 100);
    if (!jids.length) return res.json({ people: [] });
    const digitsOf = (jid) => String(jid || "").split("@")[0].split(":")[0];
    const onlyDigits = (v) => String(v || "").replace(/\D/g, "") || null;
    const live = sessionManager.get(sess.id);
    // The company number reacts under its phone JID or, in some groups, its LID.
    const selfDigits = new Set(
      [sess.phoneNumber, live?.sock?.user?.id, live?.sock?.user?.lid].map(digitsOf).filter(Boolean)
    );

    const byDigits = new Map();
    if (chatId.endsWith("@g.us")) {
      const meta = await getGroupMetadata(sess.id, chatId);
      if (meta?.participants?.length) {
        const { participants } = await resolveGroupParticipants(sess, chatId, meta);
        for (const p of participants) {
          const person = {
            name: p.displayName || null,
            phone: onlyDigits(p.phoneNumber),
            pnJid: p.pnJid || null,
            avatarUrl: p.profilePhotoUrl || null,
          };
          byDigits.set(digitsOf(p.jid), person);
          if (p.pnJid) byDigits.set(digitsOf(p.pnJid), person);
        }
      }
    }

    const others = jids.filter((j) => !byDigits.has(digitsOf(j)) && !selfDigits.has(digitsOf(j)));
    if (others.length) {
      const lids = others.filter((j) => j.endsWith("@lid"));
      const lidPn = lids.length
        ? await sessionManager.resolveLidsToPns(sess.id, lids).catch(() => new Map())
        : new Map();
      const pnOf = (j) =>
        j.endsWith("@lid") ? lidPn.get(j) || live?.lidToPn?.get(j) || null : `${digitsOf(j)}@s.whatsapp.net`;
      const tokens = new Set();
      for (const j of others) {
        tokens.add(digitsOf(j));
        if (pnOf(j)) tokens.add(digitsOf(pnOf(j)));
      }
      const rows = await resolveMentionsForText(
        sess.id,
        [...tokens].map((d) => `@${d}`).join(" "),
        chatId
      ).catch(() => []);
      const rowOf = new Map(rows.map((r) => [r.digits, r]));
      const resolved = others.map((j) => {
        const pn = pnOf(j);
        const own = rowOf.get(digitsOf(j)) || null;
        const viaPhone = pn ? rowOf.get(digitsOf(pn)) || null : null;
        // A LID row usually holds only a push_name; a saved name sits on the
        // phone row, which the bubbles prefer too.
        const phone = (pn && digitsOf(pn)) || onlyDigits(own?.phone);
        return { j, name: viaPhone?.name || own?.name || null, phone, pnJid: phone ? `${phone}@s.whatsapp.net` : null };
      });
      // Their cached profile photo, under the phone or the LID contact row.
      const photoJids = resolved.flatMap((p) => [p.pnJid, p.j.endsWith("@lid") ? p.j : null]).filter(Boolean);
      const { rows: photos } = await pool.query(
        `SELECT jid, avatar_url FROM contacts
          WHERE session_id = $1 AND jid = ANY($2::text[]) AND avatar_url IS NOT NULL`,
        [sess.id, photoJids]
      );
      const photoOf = new Map(photos.map((r) => [r.jid, r.avatar_url]));
      for (const p of resolved) {
        byDigits.set(digitsOf(p.j), {
          name: p.name,
          phone: p.phone,
          pnJid: p.pnJid,
          avatarUrl: (p.pnJid && photoOf.get(p.pnJid)) || photoOf.get(p.j) || null,
        });
      }
    }

    res.json({
      people: jids.map((jid) => {
        if (selfDigits.has(digitsOf(jid))) {
          return { jid, self: true, name: null, phone: null, pnJid: null, avatarUrl: null };
        }
        const p = byDigits.get(digitsOf(jid)) || {};
        return {
          jid,
          self: false,
          name: p.name ?? null,
          phone: p.phone ?? null,
          pnJid: p.pnJid ?? null,
          avatarUrl: p.avatarUrl ?? null,
        };
      }),
    });
  })
);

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

    // Enrich each participant with contact name, phone and avatar
    // (resolution order documented on resolveGroupParticipants).
    const { participants, resolvedLidPn } = await resolveGroupParticipants(sess, groupId, meta);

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

    // Persist anything the Signal store just taught us, so the next open reads
    // it straight from contacts. setContactPhone only fills a MISSING phone —
    // it never overwrites a known one.
    for (const [lid, pn] of resolvedLidPn) {
      const digits = String(pn).split("@")[0].split(":")[0];
      if (digits) setContactPhone(sess.id, lid, digits).catch(() => {});
    }

    // Opening the panel is also the moment to fill the gaps. A privacy-LID
    // participant who has never spoken has no contact row and no avatar, so
    // schedule a profile-picture fetch for anyone still lacking one.
    //
    // Fire-and-forget on purpose: scheduleAvatarFetch is per-session
    // concurrency-gated (3), de-duped in flight, and short-circuits on its own
    // 24h freshness window — which doubles as the cache TTL, so repeat opens do
    // not re-fetch. A member who hides their photo from non-contacts gets
    // `avatar_checked_at` stamped and is not re-probed; nothing is logged as an
    // error, and the UI keeps its initials fallback. A successful fetch emits
    // `avatar:updated`, so the open panel picks the picture up live.
    try {
      const live = sessionManager.get(sess.id);
      if (live?.sock) {
        for (const p of participants) {
          if (p.profilePhotoUrl) continue;
          scheduleAvatarFetch({
            sock: live.sock,
            sessionId: sess.id,
            // A privacy LID has no picture to look up; the phone JID does.
            jid: p.pnJid || p.jid,
            chatJid: groupId,
            io: req.app.get("io"),
          });
        }
      }
    } catch {
      // An avatar refresh must never break the members list.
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

// "Groups in common" for a 1:1 chat's Contact info: which groups this person
// is in, so an agent can tell which client a private message comes from.
// Read-only, every authenticated user (like /info). Group chats and non-phone
// ids get an empty list.
router.get(
  "/contacts/:chatId/groups",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return res.status(503).json({ error: "no company session" });
    const chatId = req.params.chatId;
    if (!/^\d{6,15}@s\.whatsapp\.net$/.test(chatId)) return res.json({ groups: [] });
    res.json({ groups: await getCommonGroups(sess.id, chatId) });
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

// CRM rename (admin + operator since 2026-11-10; it was admin-only while the
// Contact info panel showed Rename to everyone, so employees' renames failed
// silently; PATCH /meta already let operators set the same customName).
// Viewers stay read-only. PUT semantics: replace whatever custom_name is
// currently stored. Empty body / explicit null clears the override. Refuses
// group jids — group subjects are owned by WhatsApp and must remain in
// sync with the upstream metadata; UI hides the menu item for groups but
// this guard is defense-in-depth.
router.put(
  "/contacts/:chatId/name",
  requireAuth(),
  requireRole("admin", "operator"),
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

    // Audit: who renamed whom, for compliance + traceability.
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

// Admin-only rename of a GROUP MEMBER. Sibling of /contacts/:chatId/name but
// for participants inside a group — including "Unknown" members known only by a
// privacy LID. Delegates to the live session's applyMemberCustomName, which
// handles the LID/PN duality (writes the override onto every known JID form and
// arms _cacheLid to carry it onto the phone JID once learned). Emits so the
// member list + open group thread relabel without a manual reload.
router.put(
  "/groups/:groupId/members/:jid/name",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return sendError(res, 503, "no company session paired yet");
    const groupId = req.params.groupId;
    const jid = req.params.jid;
    if (!groupId || !groupId.endsWith("@g.us")) {
      return sendError(res, 400, "not a group");
    }
    if (!jid || jid.endsWith("@g.us")) {
      return sendError(res, 400, "invalid member jid");
    }
    if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) {
      return sendError(res, 400, "unsupported member jid");
    }
    const raw = req.body?.customName;
    const customName =
      raw === null || raw === undefined ? null : String(raw).trim().slice(0, 200);

    const live = sessionManager.get(sess.id);
    if (!live) return sendError(res, 503, "session not live");
    const { forms } = await live.applyMemberCustomName(
      groupId,
      jid,
      customName || null,
      req.user?.id || null
    );

    // Relabel the open group thread + refresh the member list for everyone.
    const io = req.app.get("io");
    if (io) {
      io.to(`wa:${sess.id}`).emit("history_updated", {
        sessionId: sess.id,
        chatId: groupId,
      });
      io.to(`wa:${sess.id}`).emit("group_members_updated", { groupId });
    }

    logger.info(
      {
        sessionId: sess.id,
        groupId,
        jid,
        forms,
        hasCustom: !!customName,
        by: req.user?.id || null,
      },
      "[GROUP_MEMBER_RENAMED]"
    );
    try {
      await recordActivity({
        userId: req.user.id,
        kind: customName ? "wa.member.rename" : "wa.member.rename.clear",
        detail: { sessionId: sess.id, groupId, jid, customName: customName || null },
      });
    } catch (e) {
      logger.error({ err: e?.message }, "member_rename_audit_failed");
    }

    res.json({ ok: true, jid, forms, customName: customName || null });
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

// Open a 1:1 chat with a phone number that may have no chat yet — "Message" /
// "View" on a group member. Creates the bare chat row (no message, no
// WhatsApp traffic) so the thread and Contact info can load, and returns the
// resolved chat. Like WhatsApp, the chat only appears in the list once a
// message exists (getAllChats skips 1:1 rows with last_ts 0).
router.post(
  "/chats/:chatId/open",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return sendError(res, 503, "company WhatsApp not paired");
    const chatId = req.params.chatId;
    if (!/^\d{6,15}@s\.whatsapp\.net$/.test(chatId)) {
      return sendError(res, 400, "a phone-number chat id is required");
    }
    await ensureChat(sess.id, chatId, null);
    // A member's photo is usually already cached on their contact row (Group
    // Info fetches it); the chat row starts without one, and the 24 h avatar
    // window would keep the header on initials. Carry it across.
    await pool.query(
      `UPDATE chats c
          SET avatar_url = ct.avatar_url, avatar_hash = ct.avatar_hash,
              avatar_updated_at = ct.avatar_updated_at, avatar_checked_at = ct.avatar_checked_at
         FROM contacts ct
        WHERE c.session_id = $1 AND c.id = $2 AND c.avatar_url IS NULL
          AND ct.session_id = c.session_id AND ct.jid = c.id AND ct.avatar_url IS NOT NULL`,
      [sess.id, chatId]
    );
    res.json({ chat: await getChatById(sess.id, chatId) });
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

// ---------------- POST /api/wa/company/messages/:chatId/:msgId/react ----------------
//
// Outbound reaction. Sends a Baileys `react` message (empty emoji =
// retract). Updates the local row's reactions JSONB and fan-outs
// message-update via sessionManager.reactToMessage.

router.post(
  "/messages/:chatId/:msgId/react",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const emoji = String(req.body?.emoji ?? "").slice(0, 16);
    const senderProfile = await getSenderProfile(req.user).catch(() => null);
    const r = await sessionManager.reactToMessage(
      sess.id,
      req.params.chatId,
      req.params.msgId,
      emoji,
      senderProfile
    );
    res.json(r);
  })
);

// ---------------- POST /api/wa/company/messages/:chatId/:msgId/edit ----------------
//
// Outbound edit. Sends a Baileys `edit` message so the change ALSO shows on
// WhatsApp (within WhatsApp's ~15-min edit window), then updates the local
// row + fan-outs message-update via sessionManager.editMessage. Same
// middleware stack + role gate as /react.

router.post(
  "/messages/:chatId/:msgId/edit",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    if (!text) {
      const e = new Error("text required");
      e.status = 400;
      throw e;
    }
    // Optional `mentions: [{ jid, name }]` — same contract as the text send.
    // Lets an edited message re-tag participants so WhatsApp shows the mention
    // (name) instead of the raw number. Sanitized to well-formed JIDs.
    const mentions = Array.isArray(req.body?.mentions)
      ? req.body.mentions
          .slice(0, 50)
          .map((m) => ({
            jid: String(m?.jid || "").slice(0, 200),
            name: String(m?.name || "").slice(0, 200),
          }))
          .filter((m) => /@(s\.whatsapp\.net|lid|c\.us)$/.test(m.jid))
      : [];
    const r = await sessionManager.editMessage(
      sess.id,
      req.params.chatId,
      req.params.msgId,
      text,
      mentions.length ? mentions : null,
      req.user?.id ?? null
    );
    res.json(r);
  })
);

// ---------------- POST /api/wa/company/messages/:chatId/:msgId/forward ----------------
//
// Forward a message to N target chats. Body: { targetChatIds: string[] }.
// Each target send is independent — partial failures don't roll the
// others back.

router.post(
  "/messages/:chatId/:msgId/forward",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const targets = Array.isArray(req.body?.targetChatIds)
      ? req.body.targetChatIds.filter((s) => typeof s === "string").slice(0, 20)
      : [];
    if (targets.length === 0) {
      const e = new Error("targetChatIds (1..20) required");
      e.status = 400;
      throw e;
    }
    const senderProfile = await getSenderProfile(req.user).catch(() => null);
    const r = await sessionManager.forwardMessage(
      sess.id,
      req.params.chatId,
      req.params.msgId,
      targets,
      senderProfile
    );
    res.json(r);
  })
);

// ---------------- DELETE /api/wa/company/messages/:chatId/:msgId ----------------
//
// Body: { scope: "me" | "everyone" }.
//   me       — toggles deleted_for_user_ids; only hides the row for THIS
//              user (other agents still see it).
//   everyone — calls Baileys revoke; stamps deleted_for_everyone_at and
//              clears text/preview. Visible to everyone as
//              "This message was deleted".
//
// Only the message author (or admin) may delete-for-everyone; everyone
// can delete-for-me on rows they can see.

router.delete(
  "/messages/:chatId/:msgId",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const scope = String(req.body?.scope || "me");
    if (scope === "me") {
      const next = await setDeletedForMe(
        sess.id,
        req.params.chatId,
        req.params.msgId,
        req.user.id
      );
      // Emit message-update so this user's other tabs hide the row too.
      const io = req.app.get("io");
      if (io) {
        io.to(`user:${req.user.id}`).emit("message-update", {
          id: req.params.msgId,
          chatId: req.params.chatId,
          deletedForUserIds: next,
        });
      }
      return res.json({ ok: true, deletedForUserIds: next });
    }
    if (scope === "everyone") {
      // Shared-inbox model — any non-admin agent can delete-for-everyone
      // any OUTBOUND (from_me=true) message. The company WhatsApp is the
      // single sender for the whole team, so "who in the team typed it"
      // is not a meaningful permission boundary; what matters is that we
      // never try to revoke an inbound row (Baileys' revoke is sender-only
      // by WhatsApp protocol, so an inbound delete would silently no-op
      // remotely and just blank the local row, which is misleading).
      // Admin retains the bypass for the same code reasons as before
      // (their bypass still 404s remotely on inbound msgs, but local DB
      // updates are intentional for the audit path).
      const isAdmin = req.user.role === "admin";
      if (!isAdmin) {
        const { rows } = await pool.query(
          `SELECT from_me FROM messages
            WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
          [sess.id, req.params.chatId, req.params.msgId]
        );
        if (!rows[0]) {
          return res.status(404).json({ error: "message not found" });
        }
        if (!rows[0].from_me) {
          return res.status(403).json({ error: "only_outbound_revocable" });
        }
      }
      const r = await sessionManager.deleteMessageForEveryone(
        sess.id,
        req.params.chatId,
        req.params.msgId
      );
      return res.json(r);
    }
    return res.status(400).json({ error: "scope must be 'me' or 'everyone'" });
  })
);

// ---------------- POST /api/wa/company/messages/:chatId/:msgId/undo-delete ---
//
// Undo a portal-local delete-for-everyone. Recipient phone stays revoked
// (WhatsApp protocol limit); only the portal's row is restored. Same role
// shape as DELETE: admin can undo any row; non-admin can only undo outbound
// rows (from_me=true) because they could only have revoked those in the
// first place.

router.post(
  "/messages/:chatId/:msgId/undo-delete",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const isAdmin = req.user.role === "admin";
    if (!isAdmin) {
      const { rows } = await pool.query(
        `SELECT from_me FROM messages
          WHERE session_id = $1 AND chat_id = $2 AND id = $3`,
        [sess.id, req.params.chatId, req.params.msgId]
      );
      if (!rows[0]) {
        return res.status(404).json({ error: "message not found" });
      }
      if (!rows[0].from_me) {
        return res.status(403).json({ error: "only_outbound_revocable" });
      }
    }
    const r = await sessionManager.undoDeleteForEveryone(
      sess.id,
      req.params.chatId,
      req.params.msgId
    );
    return res.json(r);
  })
);

// ---------------- POST /api/wa/company/send/voice ----------------
//
// Voice note (Phase 3A). Multer-accepts an audio blob from the agent's
// MediaRecorder. Forces ptt=true so WhatsApp renders it as a PTT
// (push-to-talk) bubble instead of a regular audio attachment.

const voiceMimeAllowed = new Set([
  "audio/webm",
  "audio/webm;codecs=opus",
  "audio/ogg",
  "audio/ogg;codecs=opus",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
]);

router.post(
  "/send/voice",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  upload.single("file"),
  async (req, res) => {
    const file = req.file;
    const cleanup = () => {
      if (file) fsp.unlink(file.path).catch(() => {});
    };
    try {
      const { chatId } = req.body || {};
      if (!file) throw Object.assign(new Error("file part required"), { status: 400 });
      if (!chatId) {
        cleanup();
        throw Object.assign(new Error("chatId required"), { status: 400 });
      }
      const mime = (file.mimetype || "").toLowerCase();
      // Strip parameters (`;codecs=opus`) when matching the allow-list.
      const baseMime = mime.split(";")[0].trim() + (mime.includes("opus") ? ";codecs=opus" : "");
      if (!voiceMimeAllowed.has(mime) && !voiceMimeAllowed.has(baseMime)) {
        cleanup();
        throw Object.assign(new Error("unsupported audio mime"), { status: 415 });
      }
      const rawBuffer = await fsp.readFile(file.path);
      // Repackage the browser's WebM/Opus recording into the Ogg/Opus container
      // WhatsApp requires for a native voice note, and derive duration +
      // waveform so the bubble shows the mic icon, real waveform, and time.
      // Falls back to the raw bytes only if transcoding throws (shouldn't, but
      // never drop the send) — the corruption fix is the transcode itself.
      let audioBuffer = rawBuffer;
      let seconds = 0;
      let waveform;
      try {
        const out = await transcodeToWhatsAppVoice(rawBuffer);
        audioBuffer = out.buffer;
        seconds = out.seconds || 0;
        waveform = out.waveform;
      } catch (e) {
        logger.error({ err: e?.message }, "voice_transcode_failed");
      }
      const senderProfile = await getSenderProfile(req.user).catch(() => null);
      const r = await sessionManager.sendMedia(
        req.companySession.id,
        chatId,
        {
          audio: audioBuffer,
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
          // Native voice-note metadata. Baileys forwards `seconds` + `waveform`
          // straight onto the audioMessage; both are optional but make the
          // bubble render exactly like WhatsApp Web.
          ...(seconds ? { seconds } : {}),
          ...(waveform ? { waveform } : {}),
        },
        senderProfile,
        null,
        parseQuotedField(req.body?.quoted, chatId)
      );
      cleanup();
      const ev = await recordActivity({
        userId: req.user.id,
        kind: "message.media.sent",
        detail: { sessionId: req.companySession.id, chatId, kind: "voice", bytes: file.size },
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
      res.json({ ok: true, id: r?.id || null });
    } catch (e) {
      cleanup();
      sendError(req, res, e);
    }
  }
);

// ---------------- POST /api/wa/company/send/contact ----------------
//
// Send a contact-card (vCard) attachment. Body: { chatId, contacts: [{ name,
// phone }] }. Phone is normalized to +<digits> and embedded in a minimal
// vCard 3.0 — the customer's WhatsApp will show the "Add to contacts" CTA.

router.post(
  "/send/contact",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chatId = String(req.body?.chatId || "");
    const contacts = Array.isArray(req.body?.contacts) ? req.body.contacts : [];
    if (!chatId || contacts.length === 0 || contacts.length > 10) {
      const e = new Error("chatId and contacts (1..10) required");
      e.status = 400;
      throw e;
    }
    const senderProfile = await getSenderProfile(req.user).catch(() => null);
    // Build vCard 3.0 per Baileys contactMessage / contactsArrayMessage
    // contract. Newline = CRLF per RFC 6350. Phone normalized to digits;
    // the leading '+' is added back in the TEL field. Name is the display
    // string the customer sees on the contact card.
    const cards = contacts
      .map((c) => {
        const name = String(c?.name || "").trim().slice(0, 100);
        const digits = String(c?.phone || "").replace(/\D/g, "").slice(0, 20);
        if (!name || !digits) return null;
        const vcard =
          "BEGIN:VCARD\r\n" +
          "VERSION:3.0\r\n" +
          `FN:${name}\r\n` +
          `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}\r\n` +
          "END:VCARD";
        return { displayName: name, vcard };
      })
      .filter(Boolean);
    if (cards.length === 0) {
      const e = new Error("no valid contacts (name + phone required)");
      e.status = 400;
      throw e;
    }
    const payload =
      cards.length === 1
        ? { contacts: { displayName: cards[0].displayName, contacts: [{ vcard: cards[0].vcard }] } }
        : {
            contacts: {
              displayName: `${cards.length} contacts`,
              contacts: cards.map((c) => ({ vcard: c.vcard })),
            },
          };
    const r = await sessionManager.sendMedia(sess.id, chatId, payload, senderProfile);
    const ev = await recordActivity({
      userId: req.user.id,
      kind: "message.media.sent",
      detail: { sessionId: sess.id, chatId, kind: "contact", count: cards.length },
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
    res.json({ ok: true, id: r?.id || null, count: cards.length });
  })
);

// ---------------- POST /api/wa/company/send/location ----------------
//
// Send a location pin. Body: { chatId, latitude, longitude, name?, address? }.
// Coords are floats; name/address are optional labels. Baileys renders this
// as a static-map preview the customer can tap to open in their maps app.

router.post(
  "/send/location",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    const chatId = String(req.body?.chatId || "");
    const lat = Number(req.body?.latitude);
    const lng = Number(req.body?.longitude);
    if (!chatId || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      const e = new Error("chatId, latitude, longitude required");
      e.status = 400;
      throw e;
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      const e = new Error("latitude/longitude out of range");
      e.status = 400;
      throw e;
    }
    const senderProfile = await getSenderProfile(req.user).catch(() => null);
    const payload = {
      location: {
        degreesLatitude: lat,
        degreesLongitude: lng,
        name: req.body?.name
          ? String(req.body.name).slice(0, 200)
          : undefined,
        address: req.body?.address
          ? String(req.body.address).slice(0, 500)
          : undefined,
      },
    };
    const r = await sessionManager.sendMedia(sess.id, chatId, payload, senderProfile);
    const ev = await recordActivity({
      userId: req.user.id,
      kind: "message.media.sent",
      detail: { sessionId: sess.id, chatId, kind: "location", lat, lng },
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
    res.json({ ok: true, id: r?.id || null });
  })
);

// ---------------- GET /api/wa/company/search ----------------
//
// Full-text search across all messages in the company session. Backed by
// the messages.search_tsv GIN index (see backend/db.js initSchema).
// Returns enough per-row context to render a result tile in the UI:
// chat name + avatar (joined from chats + contacts), snippet, ts, fromMe.

const searchLimiter = rateLimit({
  capacity: 6,
  refillPerSec: 1,
  scope: "wa-search",
});

router.get(
  "/search",
  requireAuth(),
  loadCompanySession,
  searchLimiter,
  asyncRoute(async (req, res) => {
    const q = String(req.query.q || "").trim().slice(0, 200);
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    if (!q || q.length < 2) {
      return res.json({ q, results: [] });
    }
    const sess = req.companySession;
    // plainto_tsquery handles user-typed queries with no operator syntax.
    // ts_headline returns a snippet with the matches wrapped in <b>/</b>;
    // the frontend renders it as plain text so the markers are visible.
    const { rows } = await pool.query(
      `SELECT m.id, m.chat_id, m.from_me, m.ts, m.type, m.preview, m.text,
              ts_headline(
                'simple',
                COALESCE(m.text, m.filename, ''),
                plainto_tsquery('simple', $2),
                'StartSel=<b>, StopSel=</b>, MaxFragments=1, MaxWords=20, MinWords=5'
              ) AS snippet,
              c.name AS chat_name, c.is_group AS chat_is_group,
              c.avatar_url AS chat_avatar_url,
              COALESCE(ct.custom_name, ct.push_name, ct.name, ct.verified_name, ct.notify, c.name)
                AS display_name
         FROM messages m
         JOIN chats c ON c.session_id = m.session_id AND c.id = m.chat_id
         LEFT JOIN contacts ct ON ct.session_id = c.session_id AND ct.jid = c.id
        WHERE m.session_id = $1
          AND m.search_tsv @@ plainto_tsquery('simple', $2)
        ORDER BY m.ts DESC
        LIMIT $3`,
      [sess.id, q, limit]
    );
    res.json({
      q,
      results: rows.map((r) => ({
        chatId: r.chat_id,
        chatName: r.display_name || r.chat_name || r.chat_id,
        chatAvatarUrl: r.chat_avatar_url || null,
        chatIsGroup: !!r.chat_is_group,
        messageId: r.id,
        ts: Number(r.ts),
        type: r.type,
        fromMe: !!r.from_me,
        snippet: r.snippet || r.preview || r.text || "",
      })),
    });
  })
);

// ------- GET /api/wa/company/chats/:chatId/messages/search -------
//
// WhatsApp-style in-chat search. Scoped to ONE conversation, newest first,
// keyset-paginated.
//
// Matching is a case- and accent-insensitive SUBSTRING match (not the
// word-level tsvector the global /search route uses): the panel searches as
// you type, so "hell" must find "Hello". Accelerated by the pg_trgm indexes in
// db.js; unaccent is applied only when the extension actually installed, so a
// managed Postgres without it degrades to accent-sensitive instead of failing.
//
// Authorization: identical to reading the chat. This is a SHARED company
// inbox, so every authenticated user may read every chat - but chatId is never
// trusted on its own: every query is scoped by the server-resolved
// req.companySession.id, so a forged chatId can only address a chat in the
// caller's own session.

// Is unaccent actually installed? Probed once, lazily, then cached - the answer
// cannot change without a deploy, and probing per keystroke is waste.
let _unaccentReady = null;
async function unaccentAvailable() {
  if (_unaccentReady !== null) return _unaccentReady;
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM pg_extension WHERE extname = 'unaccent'`
    );
    _unaccentReady = rows.length > 0;
  } catch {
    _unaccentReady = false;
  }
  return _unaccentReady;
}

const SNIPPET_CONTEXT = 60; // chars kept either side of the first match

/**
 * Every occurrence of `q` inside `body` as [start, end] pairs, plus a snippet
 * built around the FIRST match with ~SNIPPET_CONTEXT chars of context.
 *
 * Ranges are computed here rather than client-side so the browser only renders
 * what it is told to highlight, and they are re-based onto the snippet's
 * coordinates so the client never reasons about the truncation offset.
 *
 * Offsets are found on a case-folded copy of the SAME length as the original,
 * so indices map back 1:1. Accent folding is deliberately NOT applied to this
 * math - normalising can change string length and would shift every range.
 */
function buildMatch(body, q) {
  const text = String(body || "");
  const needle = String(q || "");
  if (!text || !needle) return { snippet: text, matchRanges: [] };

  const hay = text.toLowerCase();
  const pin = needle.toLowerCase();
  const all = [];
  let at = hay.indexOf(pin);
  while (at !== -1 && all.length < 100) {
    all.push([at, at + pin.length]);
    at = hay.indexOf(pin, at + pin.length);
  }
  if (all.length === 0) return { snippet: text, matchRanges: [] };

  const first = all[0][0];
  let start = Math.max(0, first - SNIPPET_CONTEXT);
  const end = Math.min(text.length, all[0][1] + SNIPPET_CONTEXT);
  // Avoid cutting mid-word at the head when we are not already at the start.
  if (start > 0) {
    const sp = text.indexOf(" ", start);
    if (sp !== -1 && sp < first) start = sp + 1;
  }
  const lead = start > 0 ? "…" : "";
  const tail = end < text.length ? "…" : "";
  const snippet = lead + text.slice(start, end) + tail;
  const shift = lead.length - start;
  const matchRanges = all
    .map(([a, b]) => [a + shift, b + shift])
    .filter(([a, b]) => a >= 0 && b <= snippet.length);
  return { snippet, matchRanges };
}

const chatSearchLimiter = rateLimit({
  capacity: 20,
  refillPerSec: 4,
  scope: "wa-chat-search",
});

router.get(
  "/chats/:chatId/messages/search",
  requireAuth(),
  loadCompanySession,
  chatSearchLimiter,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return sendError(res, 503, "no company session paired yet");

    const chatId = String(req.params.chatId || "");
    if (!chatId) return sendError(res, 400, "missing chatId");

    const q = String(req.query.q || "").trim().slice(0, 200);
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    const senderId = req.query.senderId ? String(req.query.senderId) : null;
    // `before` is an ISO date for the date filter; anything unparseable is
    // ignored rather than rejected, so a half-typed date cannot break the panel.
    let before = null;
    if (req.query.before) {
      const d = new Date(String(req.query.before));
      if (!Number.isNaN(d.getTime())) before = d.getTime();
    }
    // Keyset cursor "<ts>_<id>" - strictly older than the last row returned.
    let curTs = null;
    let curId = null;
    if (req.query.cursor) {
      const parts = String(req.query.cursor).split("_");
      const n = Number(parts[0]);
      if (Number.isFinite(n)) {
        curTs = n;
        curId = parts.slice(1).join("_") || null;
      }
    }

    if (!q) return res.json({ results: [], nextCursor: null, total: 0 });

    const useUnaccent = await unaccentAvailable();
    // ILIKE metacharacters are DATA here, not syntax - a literal "%" must match
    // a "%". Escaped with a backslash, declared via ESCAPE below.
    const like = "%" + q.replace(/([\\%_])/g, "\\$1") + "%";
    const lhs = useUnaccent
      ? "unaccent(COALESCE(m.text, '') || ' ' || COALESCE(m.filename, ''))"
      : "(COALESCE(m.text, '') || ' ' || COALESCE(m.filename, ''))";
    const rhs = useUnaccent ? "unaccent($3)" : "$3";

    const params = [sess.id, chatId, like];
    const where = [
      "m.session_id = $1",
      "m.chat_id = $2",
      lhs + " ILIKE " + rhs + " ESCAPE '\\'",
      // Deleted and system/event rows are never results.
      "m.deleted_for_everyone_at IS NULL",
      "m.type <> 'protocol'",
      // NULLIF is load-bearing: a media row stores text = '' (empty string,
      // not NULL), and COALESCE only skips NULL — so a plain
      // COALESCE(text, filename, '') returned '' and silently excluded EVERY
      // attachment from search results.
      "COALESCE(NULLIF(m.text, ''), NULLIF(m.filename, ''), '') <> ''",
    ];
    if (senderId) {
      params.push(senderId);
      where.push("m.sender = $" + params.length);
    }
    if (before !== null) {
      params.push(before);
      where.push("m.ts < $" + params.length);
    }

    // Total is a separate COUNT so the header can say "N results" while the
    // list itself stays keyset-paginated.
    const countPromise = pool.query(
      "SELECT COUNT(*)::int AS n FROM messages m WHERE " + where.join(" AND "),
      params
    );

    const pageWhere = where.slice();
    const pageParams = params.slice();
    if (curTs !== null) {
      pageParams.push(curTs);
      const tsIdx = pageParams.length;
      if (curId) {
        pageParams.push(curId);
        pageWhere.push(
          "(m.ts < $" +
            tsIdx +
            " OR (m.ts = $" +
            tsIdx +
            " AND m.id < $" +
            pageParams.length +
            "))"
        );
      } else {
        pageWhere.push("m.ts < $" + tsIdx);
      }
    }
    pageParams.push(limit);

    const { rows } = await pool.query(
      `SELECT m.id, m.chat_id, m.sender, m.from_me, m.ts, m.type, m.status,
              m.text, m.filename,
              COALESCE(ct.custom_name, ct.push_name, ct.name, ct.verified_name,
                       ct.notify, m.sender_name) AS sender_display
         FROM messages m
         LEFT JOIN contacts ct
           ON ct.session_id = m.session_id AND ct.jid = m.sender
        WHERE ` +
        pageWhere.join(" AND ") +
        `
        ORDER BY m.ts DESC, m.id DESC
        LIMIT $` +
        pageParams.length,
      pageParams
    );

    const countRows = (await countPromise).rows;
    const total = countRows[0] ? countRows[0].n : 0;

    const results = rows.map((r) => {
      // The row matched on text OR filename; highlight whichever actually
      // contains the query so an attachment result highlights its filename.
      const body =
        r.text && r.text.toLowerCase().includes(q.toLowerCase())
          ? r.text
          : r.filename || r.text || "";
      const built = buildMatch(body, q);
      return {
        messageId: r.id,
        chatId: r.chat_id,
        senderId: r.sender || null,
        senderName: r.sender_display || null,
        direction: r.from_me ? "out" : "in",
        body,
        snippet: built.snippet,
        matchRanges: built.matchRanges,
        timestamp: Number(r.ts),
        status: r.status === null || r.status === undefined ? null : r.status,
        messageType: r.type,
      };
    });

    const last = rows[rows.length - 1];
    const nextCursor =
      rows.length === limit && last ? Number(last.ts) + "_" + last.id : null;

    res.json({ results, nextCursor, total });
  })
);

// ------- GET /api/wa/company/chats/:chatId/messages/at-date -------
//
// Date-jump for the calendar control: the FIRST message on a given calendar
// date, so the panel can scroll the thread there with no text query at all.
router.get(
  "/chats/:chatId/messages/at-date",
  requireAuth(),
  loadCompanySession,
  chatSearchLimiter,
  asyncRoute(async (req, res) => {
    const sess = req.companySession;
    if (!sess) return sendError(res, 503, "no company session paired yet");
    const chatId = String(req.params.chatId || "");
    const d = new Date(String(req.query.date || ""));
    if (!chatId || Number.isNaN(d.getTime())) {
      return sendError(res, 400, "chatId and a valid date are required");
    }
    const start = new Date(d);
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const { rows } = await pool.query(
      `SELECT id, ts FROM messages
        WHERE session_id = $1 AND chat_id = $2 AND ts >= $3 AND ts < $4
        ORDER BY ts ASC, id ASC
        LIMIT 1`,
      [sess.id, chatId, start.getTime(), end.getTime()]
    );
    const hit = rows[0] || null;
    res.json(
      hit ? { messageId: hit.id, timestamp: Number(hit.ts) } : { messageId: null }
    );
  })
);

// ---------------- PUT /api/wa/company/chats/:chatId/prefs ----------------
//
// Per-user-per-chat preferences (mute, pin, archive). The push fan-out in
// notifications/service.js consults muted_until BEFORE delivering a push.
// pin/archive ride the same row for use in Phase 3 list-sort + filter.

router.get(
  "/chats/:chatId/prefs",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const prefs = await getChatUserPrefs(
      req.companySession.id,
      req.params.chatId,
      req.user.id
    );
    res.json(prefs || { mutedUntil: null, pinnedAt: null, archivedAt: null });
  })
);

// Bulk per-chat prefs for the current user — one row per chat that has
// ANY pref set. Used by the inbox to sort pinned chats to the top and
// filter archived chats out of the default list.
router.get(
  "/chats/prefs/all",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT chat_id, muted_until, pinned_at, archived_at
         FROM chat_user_prefs
        WHERE session_id = $1 AND user_id = $2`,
      [req.companySession.id, req.user.id]
    );
    res.json(
      rows.map((r) => ({
        chatId: r.chat_id,
        mutedUntil: r.muted_until ? Number(r.muted_until) : null,
        pinnedAt: r.pinned_at ? Number(r.pinned_at) : null,
        archivedAt: r.archived_at ? Number(r.archived_at) : null,
      }))
    );
  })
);

router.put(
  "/chats/:chatId/prefs",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const body = req.body || {};
    // Accept any subset of these fields. Passing null clears the value
    // (e.g. unmute by PUT { mutedUntil: null }).
    const patch = {};
    if ("mutedUntil" in body) patch.mutedUntil = body.mutedUntil;
    if ("pinnedAt" in body) patch.pinnedAt = body.pinnedAt;
    if ("archivedAt" in body) patch.archivedAt = body.archivedAt;
    const prefs = await setChatUserPrefs(
      req.companySession.id,
      req.params.chatId,
      req.user.id,
      patch
    );
    res.json(prefs || { mutedUntil: null, pinnedAt: null, archivedAt: null });
  })
);

// ---------------- Message pins (WhatsApp) ----------------
//
// A pin is WhatsApp's own: it is sent to the chat (everyone in it, the client
// included, sees it) and pins made on the phone arrive through the pipeline
// (sessionManager._applyInboundPin). Every change emits `chat:pins { chatId }`
// on wa:<sessionId>; clients refetch GET /chats/:chatId/pins.

router.get(
  "/chats/:chatId/pins",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const pins = await listActivePins(req.companySession.id, req.params.chatId);
    res.json({ pins });
  })
);

// Body { duration }: 86400 | 604800 | 2592000 seconds (24 h / 7 d / 30 d).
// The pin is a WhatsApp message, so it spends a `send` token.
router.post(
  "/messages/:chatId/:msgId/pin",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const r = await sessionManager.pinMessage(
      req.companySession.id,
      req.params.chatId,
      req.params.msgId,
      { pinned: true, durationSecs: Number(req.body?.duration), actorUserId: req.user.id }
    );
    res.json(r);
  })
);

router.delete(
  "/messages/:chatId/:msgId/pin",
  requireAuth(),
  requireRole("admin", "operator"),
  sendLimiter,
  requireCsrf(),
  loadCompanySession,
  requireCompanyConnected,
  asyncRoute(async (req, res) => {
    const r = await sessionManager.pinMessage(
      req.companySession.id,
      req.params.chatId,
      req.params.msgId,
      { pinned: false, actorUserId: req.user.id }
    );
    res.json(r);
  })
);

// ---------------- Starred messages (per user) ----------------
//
// Private to each portal user and never sent to WhatsApp. Changes emit
// `stars:changed { chatId, messageId, starred }` to the user's own room so
// their other tabs follow.

router.get(
  "/chats/:chatId/stars",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const ids = await listStarIds(req.companySession.id, req.params.chatId, req.user.id);
    res.json({ ids });
  })
);

// ?chatId= limits the list to one chat; without it, every chat.
router.get(
  "/stars",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const chatId = typeof req.query.chatId === "string" && req.query.chatId ? req.query.chatId : null;
    const items = await listStarred(req.companySession.id, req.user.id, { chatId });
    res.json({ items });
  })
);

// Body { starred: boolean }.
router.put(
  "/messages/:chatId/:msgId/star",
  requireAuth(),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const starred = req.body?.starred === true;
    const { chatId, msgId } = req.params;
    await setStar(req.companySession.id, chatId, msgId, req.user.id, starred);
    req.app
      .get("io")
      ?.to(`user:${req.user.id}`)
      .emit("stars:changed", { chatId, messageId: msgId, starred });
    res.json({ ok: true, starred });
  })
);

export default router;
