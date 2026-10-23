// Dead-letter queue for inbound WhatsApp messages whose persistence to
// PostgreSQL failed (DB down, transient pool exhaustion, schema lock).
//
// Storage: a single append-only JSONL file at $DLQ_DIR/inbound.jsonl.
// JSONL keeps writes cheap (one appendFile syscall per row) and recovery
// is a streaming pass over the file. Single-writer model — there is one
// backend process per VPS, so no need for fsync/flock orchestration.
//
// Lifecycle:
//   * sessionManager._persistIncomingMessage catches any persistence error,
//     calls writeToDlq() with the raw Baileys WAMessage + the error.
//   * Boot phase 4 (server.js) runs replayDlq() once after sessions are
//     online so messages from the down-window flow into the DB.
//   * A setInterval in server.js drives replayDlq() every N minutes for
//     longer outages — covers the case where DB recovers after boot.

import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import { fileURLToPath } from "url";

import { logger } from "../util/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// VPS supplies DLQ_DIR via env. Fall back to backend/dlq/ for dev so a
// fresh checkout doesn't fail.
export const DLQ_DIR = process.env.DLQ_DIR
  ? path.resolve(process.env.DLQ_DIR)
  : path.resolve(__dirname, "../../dlq");

const DLQ_FILE = path.join(DLQ_DIR, "inbound.jsonl");
// Permanently-unreplayable entries (session row gone, or repeated transient
// failures past the retry budget) move here so the live queue cannot grow
// without bound. Archive is append-only and never auto-drained — ops can
// inspect or replay manually.
const DLQ_DEAD_FILE = path.join(DLQ_DIR, "inbound.dead.jsonl");
const DLQ_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.DLQ_MAX_ATTEMPTS) || 50
);
const DLQ_MAX_AGE_MS = Math.max(
  60_000,
  Number(process.env.DLQ_MAX_AGE_MS) || 30 * 24 * 60 * 60 * 1000
);

let initPromise = null;
async function ensureDir() {
  if (!initPromise) initPromise = fsp.mkdir(DLQ_DIR, { recursive: true });
  await initPromise;
}

// Session id -> cutoff (ms). A session's entries written at or before its
// cutoff came from a WhatsApp account that is no longer paired (a DIFFERENT
// number took over the session); replaying them would put the old account's
// messages into the new account's inbox. Checked by replayDlq too, so a replay
// that read the file before discardSessionDlq rewrote it still archives them.
const _discardBefore = new Map();

function writtenBeforeAccountChange(entry) {
  const cutoff = _discardBefore.get(entry.sessionId);
  return cutoff != null && (Number(entry.createdAt) || Number(entry.firstSeenAt) || 0) <= cutoff;
}

/**
 * Append one entry to the DLQ. Never throws back to the caller — DLQ
 * write itself failing is logged as `dlq_write_failed_critical` but the
 * Baileys event handler must not crash.
 *
 * Entry shape (one JSON object per line):
 *   {
 *     sessionId, waMessageId, chatId, timestamp,
 *     error, createdAt, rawMessage
 *   }
 */
export async function writeToDlq({ sessionId, rawMessage, error }) {
  try {
    await ensureDir();
    const now = Date.now();
    const entry = {
      sessionId,
      waMessageId: rawMessage?.key?.id || null,
      chatId: rawMessage?.key?.remoteJid || null,
      timestamp:
        Number(rawMessage?.messageTimestamp) * 1000 || now,
      error: error?.message || String(error || "unknown"),
      createdAt: now,
      // First time this WAMessage entered the DLQ. Preserved across replay
      // re-writes so we can archive entries older than DLQ_MAX_AGE_MS even
      // if they keep failing for fresh reasons each pass.
      firstSeenAt: now,
      // Bumped on every replay that re-enqueues this entry. Entries above
      // DLQ_MAX_ATTEMPTS are archived to inbound.dead.jsonl.
      attemptCount: 0,
      rawMessage,
    };
    await fsp.appendFile(DLQ_FILE, JSON.stringify(entry) + "\n", "utf8");
    logger.warn(
      {
        sessionId,
        waMessageId: entry.waMessageId,
        chatId: entry.chatId,
        err: entry.error,
      },
      "dlq_message_written"
    );
    return true;
  } catch (e) {
    logger.fatal(
      { err: e?.message, sessionId, waMessageId: rawMessage?.key?.id },
      "dlq_write_failed_critical"
    );
    return false;
  }
}

/** Returns the number of un-replayed entries currently in the DLQ. */
export async function pendingDlqCount() {
  try {
    const text = await fsp.readFile(DLQ_FILE, "utf8");
    if (!text) return 0;
    return text.split("\n").filter(Boolean).length;
  } catch (e) {
    if (e.code === "ENOENT") return 0;
    throw e;
  }
}

/**
 * Drain the DLQ by re-running each entry through the live session's
 * persistence pipeline. Atomic-rewrite for the residual file so a crash
 * mid-replay never corrupts the queue.
 *
 * @param {{ get: (id: string) => any }} sessionManager
 * @returns {Promise<{ replayed: number, failed: number, remaining: number }>}
 */
export async function replayDlq(sessionManager) {
  let text;
  try {
    text = await fsp.readFile(DLQ_FILE, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { replayed: 0, failed: 0, remaining: 0 };
    throw e;
  }
  const lines = text.split("\n").filter(Boolean);
  if (lines.length === 0) {
    return { replayed: 0, failed: 0, remaining: 0 };
  }

  let replayed = 0;
  let failed = 0;
  let archived = 0;
  const stillFailed = [];
  const deadLines = [];
  const now = Date.now();

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      logger.warn({ err: e.message }, "dlq_corrupt_line_dropped");
      continue;
    }
    // Backfill new fields for entries written before this version landed.
    if (typeof entry.firstSeenAt !== "number") {
      entry.firstSeenAt = entry.createdAt || now;
    }
    if (typeof entry.attemptCount !== "number") {
      entry.attemptCount = 0;
    }
    if (writtenBeforeAccountChange(entry)) {
      deadLines.push(
        JSON.stringify({ ...entry, archivedAt: now, archivedReason: "account_changed" })
      );
      archived++;
      continue;
    }
    // Retire entries that have either exhausted the retry budget or sat
    // in the DLQ longer than DLQ_MAX_AGE_MS. Both conditions catch the
    // permanently-unreplayable case (session row deleted, message format
    // unsupported by current schema) without dropping data.
    const tooOld = now - entry.firstSeenAt > DLQ_MAX_AGE_MS;
    if (entry.attemptCount >= DLQ_MAX_ATTEMPTS || tooOld) {
      deadLines.push(
        JSON.stringify({
          ...entry,
          archivedAt: now,
          archivedReason: tooOld ? "max_age" : "max_attempts",
        })
      );
      archived++;
      continue;
    }
    const sess = sessionManager.get(entry.sessionId);
    if (!sess || typeof sess._persistIncomingMessage !== "function") {
      // Session not currently running — keep the entry for the next pass
      // but record the attempt so a permanently-absent session eventually
      // archives instead of looping forever.
      entry.attemptCount++;
      stillFailed.push(JSON.stringify(entry));
      continue;
    }
    try {
      const result = await sess._persistIncomingMessage(entry.rawMessage, {
        source: "dlq_replay",
      });
      // _persistIncomingMessage returns null on normalize-skip OR on
      // (caught) DB failure that re-writes to DLQ. Either way we consider
      // the line "handled" — the DLQ-on-failure path will re-append a
      // fresh entry if persistence is still down, so we don't accumulate
      // duplicates of the same WAMessage in the file.
      if (result) replayed++;
      else failed++;
    } catch (e) {
      // Belt-and-braces — wrap of _persistIncomingMessage should already
      // catch, but never crash the replay loop on a stray throw.
      failed++;
      entry.attemptCount++;
      stillFailed.push(JSON.stringify(entry));
      logger.error(
        { err: e.message, waMessageId: entry.waMessageId },
        "dlq_replay_failed"
      );
    }
  }

  // Atomic rewrite. Write residual to tmp, fsync via rename. If the
  // process crashes between writeFile and rename, the original DLQ_FILE
  // is unchanged — at worst we replay the same entries twice (idempotent
  // via the (session_id, chat_id, id) PK on messages).
  const tmp = DLQ_FILE + ".tmp";
  const out = stillFailed.length ? stillFailed.join("\n") + "\n" : "";
  await fsp.writeFile(tmp, out, "utf8");
  await fsp.rename(tmp, DLQ_FILE);

  if (deadLines.length) {
    try {
      await fsp.appendFile(
        DLQ_DEAD_FILE,
        deadLines.join("\n") + "\n",
        "utf8"
      );
      logger.warn({ archived }, "dlq_entries_archived");
    } catch (e) {
      // Archive write fail is non-fatal — better to log loudly than
      // re-insert the dead entries into the live file and risk an infinite
      // loop. They're already removed from inbound.jsonl above.
      logger.error(
        { err: e.message, archived },
        "dlq_archive_write_failed"
      );
    }
  }

  logger.info(
    {
      replayed,
      failed,
      archived,
      remaining: stillFailed.length,
    },
    "dlq_replay_done"
  );
  return {
    replayed,
    failed,
    archived,
    remaining: stillFailed.length,
  };
}

/**
 * Archive every queued entry of `sessionId` to inbound.dead.jsonl (reason
 * "account_changed"). Called when a different phone number pairs onto the
 * session. Never throws; returns how many entries were archived.
 */
export async function discardSessionDlq(sessionId) {
  const now = Date.now();
  _discardBefore.set(sessionId, now);
  try {
    let text;
    try {
      text = await fsp.readFile(DLQ_FILE, "utf8");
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
        keep.push(raw); // replayDlq owns corrupt-line handling
        continue;
      }
      if (entry.sessionId === sessionId && writtenBeforeAccountChange(entry)) dropped.push(entry);
      else keep.push(raw);
    }
    if (!dropped.length) return 0;
    const tmp = DLQ_FILE + ".tmp";
    await fsp.writeFile(tmp, keep.length ? keep.join("\n") + "\n" : "", "utf8");
    await fsp.rename(tmp, DLQ_FILE);
    await fsp.appendFile(
      DLQ_DEAD_FILE,
      dropped
        .map((e) => JSON.stringify({ ...e, archivedAt: now, archivedReason: "account_changed" }))
        .join("\n") + "\n",
      "utf8"
    );
    logger.warn({ sessionId, archived: dropped.length }, "dlq_discarded_account_changed");
    return dropped.length;
  } catch (e) {
    logger.error({ err: e?.message, sessionId }, "dlq_discard_failed");
    return 0;
  }
}
