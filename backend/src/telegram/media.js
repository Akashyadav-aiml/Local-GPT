// Telegram media files on disk (TELEGRAM_MEDIA_DIR). The single place that
// builds, checks and writes those paths; downloads themselves happen in
// service.js (they need the live connection), always ending here.
//
// Layout: <yyyy-MM>/<accountId>_<peerId>_<msgId>.<ext>, avatars in avatars/.
// Every path is resolved and checked to stay under the media dir.

import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import { telegramConfig } from "./config.js";

const MIME_EXT = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/wav": "wav",
  "application/pdf": "pdf",
  "application/zip": "zip",
};

export function mediaRoot() {
  return telegramConfig().mediaDir;
}

/** Resolves a stored relative path; throws 400 if it would leave the media dir. */
export function absMediaPath(rel) {
  const root = path.resolve(mediaRoot());
  const resolved = path.resolve(root, String(rel || ""));
  if (!rel || (resolved !== root && !resolved.startsWith(root + path.sep)) || resolved === root) {
    const e = new Error("media path escapes TELEGRAM_MEDIA_DIR");
    e.status = 400;
    throw e;
  }
  return resolved;
}

function safePart(s) {
  return String(s).replace(/[^0-9A-Za-z_-]/g, "_");
}

export function extFor(mime, name) {
  const fromName = /\.([A-Za-z0-9]{1,8})$/.exec(name || "")?.[1];
  if (fromName) return fromName.toLowerCase();
  return MIME_EXT[(mime || "").split(";")[0].trim().toLowerCase()] || "bin";
}

/** Relative path for a message's file (stored in tg_messages.media_path). */
export function messageMediaRel(row, ts = row.ts) {
  const d = new Date(Number(ts) || Date.now());
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const ext = extFor(row.media_mime ?? row.media?.mime, row.media_name ?? row.media?.name);
  return path.posix.join(month, `${safePart(row.account_id ?? row.accountId)}_${safePart(row.peer_id ?? row.peerId)}_${safePart(row.msg_id ?? row.msgId)}.${ext}`);
}

export function avatarRel(accountId, peerId) {
  return path.posix.join("avatars", `${safePart(accountId)}_${safePart(peerId)}.jpg`);
}

/** Writes atomically (tmp + rename) so a reader never sees half a file. */
export async function writeMedia(rel, buffer) {
  const abs = absMediaPath(rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fsp.writeFile(tmp, buffer);
  await fsp.rename(tmp, abs);
  return abs;
}

export async function mediaExists(rel) {
  try {
    await fsp.access(absMediaPath(rel));
    return true;
  } catch {
    return false;
  }
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, args, { windowsHide: true });
    const err = [];
    proc.stderr.on("data", (d) => err.push(d));
    proc.on("error", reject);
    proc.on("close", (code) => {
      const stderr = Buffer.concat(err).toString();
      if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg exited ${code}: ${stderr.slice(-300)}`));
    });
  });
}

/**
 * A browser recording (WebM/Opus or anything ffmpeg reads) → an Ogg/Opus voice
 * note, the format Telegram plays as a voice message. Returns the duration
 * (seconds) parsed from ffmpeg's progress output.
 */
export async function toVoiceOgg(input) {
  const id = crypto.randomBytes(8).toString("hex");
  const inPath = path.join(os.tmpdir(), `tg-voice-${id}.in`);
  const outPath = path.join(os.tmpdir(), `tg-voice-${id}.ogg`);
  try {
    await fsp.writeFile(inPath, input);
    const stderr = await runFfmpeg([
      "-hide_banner", "-y", "-i", inPath, "-vn",
      "-c:a", "libopus", "-ac", "1", "-b:a", "32k", "-application", "voip",
      "-f", "ogg", outPath,
    ]);
    const times = [...stderr.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
    const last = times[times.length - 1];
    const seconds = last ? Math.round(+last[1] * 3600 + +last[2] * 60 + +last[3]) : 0;
    return { buffer: await fsp.readFile(outPath), seconds };
  } finally {
    await fsp.rm(inPath, { force: true }).catch(() => {});
    await fsp.rm(outPath, { force: true }).catch(() => {});
  }
}

/** RFC 5987 Content-Disposition for a download. */
export function contentDisposition(name, attachment) {
  const base = String(name || "file").replace(/[\r\n"]/g, "_");
  const ascii = base.replace(/[^\x20-\x7e]/g, "_");
  return `${attachment ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(base)}`;
}
