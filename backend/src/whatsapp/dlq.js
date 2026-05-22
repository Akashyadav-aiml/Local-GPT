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

let initPromise = null;
async function ensureDir() {
  if (!initPromise) initPromise = fsp.mkdir(DLQ_DIR, { recursive: true });
  await initPromise;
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
    const entry = {
      sessionId,
      waMessageId: rawMessage?.key?.id || null,
      chatId: rawMessage?.key?.remoteJid || null,
      timestamp:
        Number(rawMessage?.messageTimestamp) * 1000 || Date.now(),
      error: error?.message || String(error || "unknown"),
      createdAt: Date.now(),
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
  const stillFailed = [];

  for (const line of lines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (e) {
      logger.warn({ err: e.message }, "dlq_corrupt_line_dropped");
      continue;
    }
    const sess = sessionManager.get(entry.sessionId);
    if (!sess || typeof sess._persistIncomingMessage !== "function") {
      // Session not currently running — keep the entry for the next pass.
      stillFailed.push(line);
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
      stillFailed.push(line);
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

  logger.info(
    { replayed, failed, remaining: stillFailed.length },
    "dlq_replay_done"
  );
  return { replayed, failed, remaining: stillFailed.length };
}
