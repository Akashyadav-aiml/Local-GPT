// Outbound send queue for company WhatsApp messages whose delivery to the
// Baileys socket could not complete immediately — the session was mid-
// reconnect (no live socket) or `sock.sendMessage` threw (transient XMPP /
// network error). This is the OUTBOUND counterpart to dlq.js (which is
// strictly inbound-persistence failures); the two never share state.
//
// Storage: a single append-only JSONL file at $DLQ_DIR/outbox.jsonl plus a
// durable copy of any queued media buffer under $UPLOAD_DIR/outbox/ so a
// queued media send survives a backend restart (the multer temp file is
// gone by then). Single-writer model — one backend process per VPS — so the
// same fsync-free / atomic-rename discipline dlq.js uses applies here.
//
// Lifecycle:
//   * sessionManager.sendText / sendMedia call enqueueOutbox() instead of
//     throwing when the send can't go out now. The PENDING row (text) is
//     already in PostgreSQL; the outbox entry carries everything needed to
//     re-issue the Baileys send with the SAME message id, so the eventual
//     echo dedups via the (session_id, chat_id, id) PK.
//   * A WhatsApp `connection:open` triggers a drain for that session.
//   * server.js runs drainOutbox() on a short interval as a backstop.
//   * After OUTBOX_MAX_ATTEMPTS connected failures (or OUTBOX_MAX_AGE_MS in
//     the queue) the entry is archived to outbox.dead.jsonl and the message
//     row is stamped failed (send_failed_at) so the UI shows a failed bubble
//     with a retry affordance.

import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import { fileURLToPath } from "url";

import { logger } from "../util/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Reuse DLQ_DIR for the queue index — it is already a validated, persistent
// volume root on prod. Media buffers go under UPLOAD_DIR/outbox (also a
// persistent root) because they can be large (up to UPLOAD_MAX_BYTES).
export const OUTBOX_DIR = process.env.DLQ_DIR
  ? path.resolve(process.env.DLQ_DIR)
  : path.resolve(__dirname, "../../dlq");

const OUTBOX_FILE = path.join(OUTBOX_DIR, "outbox.jsonl");
const OUTBOX_DEAD_FILE = path.join(OUTBOX_DIR, "outbox.dead.jsonl");

const OUTBOX_MEDIA_DIR = (
  process.env.UPLOAD_DIR
    ? path.resolve(process.env.UPLOAD_DIR)
    : path.resolve(__dirname, "../../uploads")
);
const OUTBOX_MEDIA_SUBDIR = path.join(OUTBOX_MEDIA_DIR, "outbox");

const OUTBOX_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.OUTBOX_MAX_ATTEMPTS) || 8
);
const OUTBOX_MAX_AGE_MS = Math.max(
  60_000,
  Number(process.env.OUTBOX_MAX_AGE_MS) || 24 * 60 * 60 * 1000
);
// Exponential backoff for a retry that actually attempted a connected send and
// failed. Mirrors the reconnect backoff idiom (2s → 60s) used in sessionManager.
const OUTBOX_BASE_BACKOFF_MS = Math.max(
  500,
  Number(process.env.OUTBOX_BASE_BACKOFF_MS) || 2_000
);
const OUTBOX_MAX_BACKOFF_MS = Math.max(
  OUTBOX_BASE_BACKOFF_MS,
  Number(process.env.OUTBOX_MAX_BACKOFF_MS) || 60_000
);

export function backoffMs(attempt) {
  const exp = OUTBOX_BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempt));
  const capped = Math.min(OUTBOX_MAX_BACKOFF_MS, exp);
  // ±20% jitter so a burst of queued sends doesn't thunder on the same tick.
  const jitter = capped * 0.2 * (Math.random() - 0.5) * 2;
  return Math.round(capped + jitter);
}

let initPromise = null;
async function ensureDirs() {
  if (!initPromise) {
    initPromise = (async () => {
      await fsp.mkdir(OUTBOX_DIR, { recursive: true });
      await fsp.mkdir(OUTBOX_MEDIA_SUBDIR, { recursive: true });
    })();
  }
  await initPromise;
}

// ---- media durability helpers ----

function sanitizeExt(ext) {
  const clean = String(ext || "bin").replace(/[^a-z0-9]/gi, "").toLowerCase();
  return clean.slice(0, 8) || "bin";
}

/** Deterministic on-disk path for a queued media buffer. */
export function outboxMediaPath(sessionId, msgId, ext) {
  const safeSession = String(sessionId).replace(/[^a-z0-9_-]/gi, "_");
  const safeId = String(msgId).replace(/[^a-z0-9_-]/gi, "_");
  return path.join(OUTBOX_MEDIA_SUBDIR, `${safeSession}-${safeId}.${sanitizeExt(ext)}`);
}

/** Persist a queued media buffer durably so it survives a backend restart. */
export async function writeOutboxMedia(sessionId, msgId, ext, buffer) {
  await ensureDirs();
  const p = outboxMediaPath(sessionId, msgId, ext);
  await fsp.writeFile(p, buffer);
  return p;
}

/** Remove a durable media buffer once its send has succeeded. Never throws. */
export async function removeOutboxMedia(p) {
  if (!p) return;
  try {
    await fsp.unlink(p);
  } catch {
    /* already gone — fine */
  }
}

// Session id -> cutoff (ms). A session's entries queued at or before its
// cutoff belong to a WhatsApp account that is no longer paired: a DIFFERENT
// number took over the session. They must never be sent from the new number.
// Checked by drainOutbox too, so a drain that read the file before
// discardSessionOutbox rewrote it still archives them instead of sending.
const _discardBefore = new Map();

function queuedBeforeAccountChange(entry) {
  const cutoff = _discardBefore.get(entry.sessionId);
  return cutoff != null && (Number(entry.enqueuedAt) || Number(entry.firstSeenAt) || 0) <= cutoff;
}

function archivedLine(entry, reason, now) {
  return JSON.stringify({ ...entry, archivedAt: now, archivedReason: reason });
}

// ---- queue index ----

/**
 * Append one send to the outbox. Never throws back to the caller — a queue
 * write failing must not crash the send route (the PENDING message row is
 * already persisted; worst case the user retries).
 *
 * @param {object} entry  { kind:'text'|'media', id, sessionId, chatId, ts,
 *                          messageBody?, mediaPath?, mediaKind?, mime?,
 *                          filename?, caption?, senderProfile? }
 * @param {number} delayMs initial delay before the entry is first eligible to
 *                          drain (used after an inline connected-send failure
 *                          so we don't immediately re-hit a failing socket).
 */
export async function enqueueOutbox(entry, delayMs = 0) {
  try {
    await ensureDirs();
    const now = Date.now();
    const line = {
      ...entry,
      attemptCount: Number(entry.attemptCount) || 0,
      firstSeenAt: Number(entry.firstSeenAt) || now,
      nextAttemptAt: now + Math.max(0, Number(delayMs) || 0),
      enqueuedAt: now,
    };
    await fsp.appendFile(OUTBOX_FILE, JSON.stringify(line) + "\n", "utf8");
    logger.info(
      { sessionId: entry.sessionId, chatId: entry.chatId, id: entry.id, kind: entry.kind },
      "outbox_enqueued"
    );
    return true;
  } catch (e) {
    logger.error(
      { err: e?.message, sessionId: entry?.sessionId, id: entry?.id },
      "outbox_write_failed_critical"
    );
    return false;
  }
}

/** Number of queued sends currently pending. */
export async function pendingOutboxCount() {
  try {
    const text = await fsp.readFile(OUTBOX_FILE, "utf8");
    if (!text) return 0;
    return text.split("\n").filter(Boolean).length;
  } catch (e) {
    if (e.code === "ENOENT") return 0;
    throw e;
  }
}

/**
 * Drain the outbox. For each due entry whose session is currently connected,
 * re-issue the Baileys send via `manager._executeQueuedSend(entry)`. Entries
 * for a disconnected session are left untouched (no attempt is burned during
 * an outage). Entries past the attempt/age budget are dead-lettered via
 * `manager._failQueuedSend(entry)`.
 *
 * Atomic tmp-rename rewrite of the residual file — a crash mid-drain at worst
 * replays an already-sent message, which the message PK dedups.
 *
 * @returns {Promise<{ sent:number, retried:number, dead:number, remaining:number }>}
 */
export async function drainOutbox(manager) {
  let text;
  try {
    text = await fsp.readFile(OUTBOX_FILE, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { sent: 0, retried: 0, dead: 0, remaining: 0 };
    throw e;
  }
  const lines = text.split("\n").filter(Boolean);
  if (lines.length === 0) return { sent: 0, retried: 0, dead: 0, remaining: 0 };

  let sent = 0;
  let retried = 0;
  let dead = 0;
  const keep = [];
  const deadLines = [];
  const now = Date.now();

  for (const raw of lines) {
    let entry;
    try {
      entry = JSON.parse(raw);
    } catch (e) {
      logger.warn({ err: e.message }, "outbox_corrupt_line_dropped");
      continue;
    }
    if (typeof entry.attemptCount !== "number") entry.attemptCount = 0;
    if (typeof entry.firstSeenAt !== "number") entry.firstSeenAt = now;
    if (queuedBeforeAccountChange(entry)) {
      deadLines.push(archivedLine(entry, "account_changed", now));
      await removeOutboxMedia(entry.mediaPath);
      dead++;
      continue;
    }

    const sess = manager.get(entry.sessionId);
    // Not connected → wait. Do NOT bump the attempt count: a multi-hour
    // reconnect outage must not exhaust the retry budget before a single
    // real send was tried.
    if (!sess || !sess.connected) {
      keep.push(JSON.stringify(entry));
      continue;
    }
    // Backoff gate — only attempt once the entry is due.
    if (entry.nextAttemptAt && now < entry.nextAttemptAt) {
      keep.push(JSON.stringify(entry));
      continue;
    }
    // Budget exhausted (only reachable once connected, i.e. after real
    // attempts) → dead-letter + stamp the row failed.
    const tooOld = now - entry.firstSeenAt > OUTBOX_MAX_AGE_MS;
    if (entry.attemptCount >= OUTBOX_MAX_ATTEMPTS || tooOld) {
      try {
        await manager._failQueuedSend(entry);
      } catch (e) {
        logger.error({ err: e?.message, id: entry.id }, "outbox_fail_mark_failed");
      }
      deadLines.push(
        JSON.stringify({
          ...entry,
          archivedAt: now,
          archivedReason: tooOld ? "max_age" : "max_attempts",
        })
      );
      dead++;
      continue;
    }
    try {
      const ok = await manager._executeQueuedSend(entry);
      if (ok) {
        sent++;
        await removeOutboxMedia(entry.mediaPath);
      } else {
        entry.attemptCount++;
        entry.nextAttemptAt = now + backoffMs(entry.attemptCount);
        retried++;
        keep.push(JSON.stringify(entry));
      }
    } catch (e) {
      entry.attemptCount++;
      entry.nextAttemptAt = now + backoffMs(entry.attemptCount);
      retried++;
      keep.push(JSON.stringify(entry));
      logger.warn(
        { err: e?.message, id: entry.id, attempt: entry.attemptCount },
        "outbox_send_retry"
      );
    }
  }

  const tmp = OUTBOX_FILE + ".tmp";
  const out = keep.length ? keep.join("\n") + "\n" : "";
  await fsp.writeFile(tmp, out, "utf8");
  await fsp.rename(tmp, OUTBOX_FILE);

  if (deadLines.length) {
    try {
      await fsp.appendFile(OUTBOX_DEAD_FILE, deadLines.join("\n") + "\n", "utf8");
    } catch (e) {
      logger.error({ err: e.message, dead }, "outbox_archive_write_failed");
    }
  }

  if (sent || retried || dead) {
    logger.info({ sent, retried, dead, remaining: keep.length }, "outbox_drain_cycle");
  }
  return { sent, retried, dead, remaining: keep.length };
}

/**
 * Archive every queued send of `sessionId` to outbox.dead.jsonl (reason
 * "account_changed") and drop its media buffers. Called when a different
 * phone number pairs onto the session, before the new account's first drain.
 * Never throws; returns how many entries were archived.
 */
export async function discardSessionOutbox(sessionId) {
  const now = Date.now();
  _discardBefore.set(sessionId, now);
  try {
    let text;
    try {
      text = await fsp.readFile(OUTBOX_FILE, "utf8");
    } catch (e) {
      if (e.code === "ENOENT") return 0;
      throw e;
    }
    const keep = [];
    const dropped = [];
    for (const raw of text.split("\n").filter(Boolean)) {
      let entry;
      try {
        entry = JSON.parse(raw);
      } catch {
        keep.push(raw); // drainOutbox owns corrupt-line handling
        continue;
      }
      if (entry.sessionId === sessionId && queuedBeforeAccountChange(entry)) dropped.push(entry);
      else keep.push(raw);
    }
    if (!dropped.length) return 0;
    const tmp = OUTBOX_FILE + ".tmp";
    await fsp.writeFile(tmp, keep.length ? keep.join("\n") + "\n" : "", "utf8");
    await fsp.rename(tmp, OUTBOX_FILE);
    await fsp.appendFile(
      OUTBOX_DEAD_FILE,
      dropped.map((e) => archivedLine(e, "account_changed", now)).join("\n") + "\n",
      "utf8"
    );
    for (const e of dropped) await removeOutboxMedia(e.mediaPath);
    logger.warn({ sessionId, archived: dropped.length }, "outbox_discarded_account_changed");
    return dropped.length;
  } catch (e) {
    logger.error({ err: e?.message, sessionId }, "outbox_discard_failed");
    return 0;
  }
}
