// Short-lived download links, for the Android app.
//
// The Android app's WebView can't save a file the page builds itself, and
// Android's DownloadManager, which saves every other download, can only GET a
// URL. So a POST that produces a file (chat CSV export, Credentials PDF) can,
// when the client sends `X-Download-Ticket: 1`, park the bytes here and answer
// `{ url, filename }` instead of the file. The page opens that GET link and
// the app saves it like any other download.
//
// A link is random (256 bits), only works for the user who made it, and
// expires after TTL_MS. It is NOT single-use: the WebView fetches the URL once
// to see that it is a download, then DownloadManager fetches it again.
// Bytes live in memory only and are never logged.

import crypto from "node:crypto";

const TTL_MS = 2 * 60_000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

/** token → { userId, body, contentType, filename, timer } */
const tickets = new Map();
let totalBytes = 0;

function drop(token) {
  const t = tickets.get(token);
  if (!t) return;
  clearTimeout(t.timer);
  tickets.delete(token);
  totalBytes -= t.body.length;
}

/** True when the client asked for a download link instead of the file. */
export function wantsDownloadTicket(req) {
  return req.get("X-Download-Ticket") === "1";
}

/**
 * Park `body` (a Buffer) for `userId` and return its GET path.
 * `filename` must already be a plain ASCII name (it goes into a header).
 */
export function createDownloadTicket({ userId, body, contentType, filename }) {
  if (body.length > MAX_FILE_BYTES) {
    const e = new Error("This file is too large to save in the app. Download it from a browser.");
    e.status = 413;
    e.code = "download_too_large";
    throw e;
  }
  if (totalBytes + body.length > MAX_TOTAL_BYTES) {
    const e = new Error("Too many downloads at once. Try again in a minute.");
    e.status = 503;
    e.code = "download_busy";
    throw e;
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const timer = setTimeout(() => drop(token), TTL_MS);
  timer.unref?.();
  tickets.set(token, { userId, body, contentType, filename, timer });
  totalBytes += body.length;
  return `/api/downloads/${token}`;
}

/** The parked file, or null when the link is unknown, expired or someone else's. */
export function getDownloadTicket(token, userId) {
  const t = tickets.get(token);
  if (!t || t.userId !== userId) return null;
  return t;
}
