// Slack file storage. Files live under SLACK_MEDIA_DIR (kept OUTSIDE MEDIA_DIR,
// config.js explains why). Downloads need the bot token in an Authorization
// header — url_private is not publicly fetchable. Mirrors telegram/media.js:
// one writer, a traversal guard, relative paths stored in the DB.

import fsp from "node:fs/promises";
import path from "node:path";
import { slackConfig } from "./config.js";

function root() {
  return slackConfig().mediaDir;
}

/** Blocks ".." escapes: the resolved path must stay under the media root. */
export function absMediaPath(rel) {
  const base = root();
  const abs = path.resolve(base, rel);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error("slack media path escapes the media dir");
  }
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

export async function writeMedia(rel, buf) {
  const abs = absMediaPath(rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, buf);
}

/** <yyyy-MM>/<channelId>-<ts>-<fileId>.<ext> for one stored Slack file. */
export function fileMediaRel(channelId, ts, file) {
  const d = new Date();
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  const ext = (file.name && path.extname(file.name).slice(1)) || (file.mime || "").split("/")[1] || "bin";
  const safe = `${channelId}-${String(ts).replace(/[^\d.]/g, "")}-${file.id}`.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${month}/${safe}.${ext.replace(/[^A-Za-z0-9]/g, "")}`;
}

/** Downloads one Slack file (url_private) with the bot token. Returns a Buffer. */
export async function downloadSlackFile(urlPrivate, botToken) {
  const res = await fetch(urlPrivate, { headers: { Authorization: `Bearer ${botToken}` } });
  if (!res.ok) throw new Error(`slack file download ${res.status}`);
  const ct = res.headers.get("content-type") || "";
  // Slack serves an HTML sign-in page (200) when the token can't see the file.
  if (/^text\/html/i.test(ct)) throw new Error("slack file not authorized");
  return Buffer.from(await res.arrayBuffer());
}

export function contentDisposition(name, download) {
  const fallback = String(name || "file").replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(String(name || "file"));
  return `${download ? "attachment" : "inline"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
