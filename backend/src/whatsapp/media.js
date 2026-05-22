// Shared media download + persistence helper.
//
// Two routes (`/api/wa/sessions/:id/media/:chat/:msg` in server.js and
// `/api/wa/company/media/:chat/:msg` in company-routes.js) used to carry
// near-identical copies of the same Baileys download / filename-sanitize /
// disk-write / DB-mark logic. Plus the eager-download path in sessionManager
// (added for 24x7 persistence) needs the same logic. One module, three
// callers — keep the implementation here so it doesn't drift three ways.
//
// Why eager download exists at all: Baileys media URLs have a TTL (~14 days).
// If an employee is offline for weeks and a client sends a photo during that
// window, the lazy-on-click download will 410 by the time they finally view
// it. Eagerly downloading at ingest closes that hole. Bandwidth/disk cost is
// the trade — bounded by per-session concurrency cap below.

import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import { fileURLToPath } from "url";
import { downloadMediaMessage } from "@whiskeysockets/baileys";

import { getMessageRaw, markMediaDownloaded } from "../../db.js";
import { logger } from "../util/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// VPS supplies MEDIA_DIR via env (e.g. a mounted persistent volume). Dev
// falls back to backend/media/. Resolved to absolute so every downstream
// path.resolve / assertUnderMediaDir compares against a stable root
// regardless of process cwd.
export const MEDIA_DIR = process.env.MEDIA_DIR
  ? path.resolve(process.env.MEDIA_DIR)
  : path.resolve(__dirname, "../../media");

const MEDIA_EXT = {
  image: "jpg",
  video: "mp4",
  audio: "ogg",
  sticker: "webp",
  document: "bin",
};

// Baileys requires a logger object; its own logger logs message bodies, so
// pass a no-op stub. App lifecycle logs go through `logger`.
const baileysLogger = {
  fatal() {}, error() {}, warn() {}, info() {}, debug() {}, trace() {},
  child() { return baileysLogger; },
};

// In-flight dedupe: N concurrent requests for the same (session, chat, msg)
// produce one Baileys download, not N. Promises live until they settle.
const mediaInFlight = new Map();

// Per-session download concurrency cap. A history-sync batch can ingest 200+
// inbound media in a few seconds; without bounding, we'd open 200 parallel
// CDN connections and trip WhatsApp rate limits. 3 is conservative — bumps
// throughput vs. fully-serial without burning the connection.
const SESSION_CONCURRENCY = 3;
const sessionGates = new Map();

function gateFor(sessionId) {
  let g = sessionGates.get(sessionId);
  if (!g) {
    g = { running: 0, queue: [] };
    sessionGates.set(sessionId, g);
  }
  return g;
}

function withGate(sessionId, fn) {
  const g = gateFor(sessionId);
  return new Promise((resolve, reject) => {
    const run = async () => {
      g.running++;
      try {
        resolve(await fn());
      } catch (e) {
        reject(e);
      } finally {
        g.running--;
        const next = g.queue.shift();
        if (next) next();
      }
    };
    if (g.running < SESSION_CONCURRENCY) run();
    else g.queue.push(run);
  });
}

export function mediaExt(type, filename, mimetype) {
  if (type === "document") {
    const fromName = (filename || "").split(".").pop();
    if (fromName && fromName.length <= 5) return fromName;
    if (mimetype && mimetype.includes("/")) return mimetype.split("/").pop();
    return "bin";
  }
  return MEDIA_EXT[type] || "bin";
}

export function safeMediaFilename(sessionId, msgId, ext) {
  const safeSess = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, "");
  const safeMsg = String(msgId).replace(/[^a-zA-Z0-9_-]/g, "");
  const safeExt = String(ext).replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "bin";
  return `${safeSess}-${safeMsg}.${safeExt}`;
}

function yyyyMmFromTs(ts) {
  const n = Number(ts);
  const d = Number.isFinite(n) && n > 0 ? new Date(n) : new Date();
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${yyyy}-${mm}`;
}

// Defense-in-depth: refuse paths that escape MEDIA_DIR. `path.basename` would
// already strip `..` segments from a stored URL but verifying the resolved
// absolute path keeps a future regression from punching a hole in the static
// serve mount.
export function assertUnderMediaDir(absPath) {
  const resolved = path.resolve(absPath);
  const root = path.resolve(MEDIA_DIR);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    const e = new Error("media path escapes MEDIA_DIR");
    e.status = 400;
    throw e;
  }
  return resolved;
}

// Probe both layouts. Older files live flat at `<MEDIA_DIR>/<fname>`; newer
// files written under `<MEDIA_DIR>/<yyyy-MM>/<fname>`. Storing the relative
// URL in `messages.media_url` lets express.static serve from either layout —
// we just need to find the file on disk, regardless of where it was written.
async function findExistingMediaFile(relativeUrl, ts) {
  if (!relativeUrl) return null;
  const stripped = relativeUrl.replace(/^\/media\//, "");
  // If the stored URL already includes a yyyy-MM prefix, prefer that exact
  // path. Otherwise probe flat-root then ts-derived month.
  const candidates = [path.join(MEDIA_DIR, stripped)];
  const fname = path.basename(stripped);
  if (stripped !== fname) {
    // Stored URL had a subdir component — that's the canonical path.
  } else {
    candidates.push(path.join(MEDIA_DIR, yyyyMmFromTs(ts), fname));
  }
  for (const p of candidates) {
    try {
      await fsp.access(p, fs.constants.R_OK);
      return assertUnderMediaDir(p);
    } catch {}
  }
  return null;
}

// New writes always partition by ts-derived year-month. Caller is responsible
// for ensuring the subdir exists; this helper computes the paths only.
function writePathFor(fname, ts) {
  const sub = yyyyMmFromTs(ts);
  const absDir = path.join(MEDIA_DIR, sub);
  return {
    absDir,
    absPath: assertUnderMediaDir(path.join(absDir, fname)),
    relUrl: `/media/${sub}/${fname}`,
  };
}

/**
 * Download (if needed) and persist media for one message. Idempotent across
 * concurrent invocations via `mediaInFlight`. Bounded per session by the
 * concurrency gate so a history-sync burst can't saturate the CDN.
 *
 * Returns one of:
 *   { localPath, mimetype, filename, type }  on success / cache hit
 *   { error, code }                          on failure (404 / 410 / 502)
 * Caller decides how to surface the error. `code: 410` means the Baileys
 * media URL has expired and retrying won't help — the file is gone.
 *
 * @param {Object}   args
 * @param {string}   args.sessionId        WA session id
 * @param {string}   args.chatId           chat JID
 * @param {string}   args.msgId            Baileys WAMessage id
 * @param {Function} [args.reuploadRequest]  Baileys `sock.updateMediaMessage`
 *                                            (already bound to its socket).
 *                                            Used to refresh near-expired
 *                                            media URLs mid-download.
 */
export async function downloadAndPersistMedia({
  sessionId,
  chatId,
  msgId,
  reuploadRequest,
}) {
  const key = `${sessionId}::${chatId}::${msgId}`;
  const pending = mediaInFlight.get(key);
  if (pending) return pending;
  const p = _runDownload({ sessionId, chatId, msgId, reuploadRequest })
    .finally(() => mediaInFlight.delete(key));
  mediaInFlight.set(key, p);
  return p;
}

/**
 * Count downloads currently in-flight across all sessions. Used by
 * /api/system/health to surface a queue-depth signal without exposing
 * internal Map state.
 */
export function pendingMediaCount() {
  return mediaInFlight.size;
}

async function _runDownload({ sessionId, chatId, msgId, reuploadRequest }) {
  const meta = await getMessageRaw(sessionId, chatId, msgId);
  if (!meta) return { error: "not found", code: 404 };

  // Cache hit — file already on disk in some layout. Reuse it.
  if (meta.mediaUrl) {
    const existing = await findExistingMediaFile(meta.mediaUrl, meta.ts);
    if (existing) {
      return {
        localPath: existing,
        mimetype: meta.mimetype,
        filename: meta.filename,
        type: meta.type,
      };
    }
    // mediaDownloaded was true but file missing on disk (manual rm, AV) —
    // fall through to re-download from raw_message if it's still there.
  }

  if (!meta.rawMessage) {
    return { error: "no media payload", code: 410 };
  }

  return withGate(sessionId, async () => {
    try {
      const fakeMsg = {
        key: { remoteJid: chatId, id: msgId, fromMe: !!meta.fromMe },
        message: meta.rawMessage,
      };
      const buf = await downloadMediaMessage(
        fakeMsg,
        "buffer",
        {},
        { logger: baileysLogger, reuploadRequest }
      );
      const ext = mediaExt(meta.type, meta.filename, meta.mimetype);
      const fname = safeMediaFilename(sessionId, msgId, ext);
      const { absDir, absPath, relUrl } = writePathFor(fname, meta.ts);
      await fsp.mkdir(absDir, { recursive: true });
      await fsp.writeFile(absPath, buf);
      await markMediaDownloaded(sessionId, chatId, msgId, relUrl);
      logger.debug(
        { sessionId, chatId, msgId, bytes: buf?.length, relUrl },
        "media_downloaded"
      );
      return {
        localPath: absPath,
        mimetype: meta.mimetype,
        filename: meta.filename,
        type: meta.type,
      };
    } catch (e) {
      const msg = String(e?.message || e || "");
      // Heuristic: TTL expiry surfaces as a 410, an AES/HMAC mismatch from
      // refetching a missing key, or text containing "expired". On those we
      // mark the message as un-downloadable so callers can stop retrying.
      const expired = /expired|410|aes|hmac/i.test(msg);
      const level = expired ? "warn" : "error";
      logger[level](
        { err: msg, sessionId, chatId, msgId, expired },
        "media_download_failed"
      );
      return {
        error: expired ? "media expired" : "media download failed",
        code: expired ? 410 : 502,
      };
    }
  });
}
