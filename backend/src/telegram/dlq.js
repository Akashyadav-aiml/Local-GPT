// Dead-letter queue for Telegram messages that failed to persist (DB down,
// constraint surprise). Same rule as WhatsApp: a persistence error is never
// swallowed. Rows are already normalized (normalize.js messageRow), so a
// replay needs no Telegram connection. Own file in the shared DLQ_DIR:
// $DLQ_DIR/telegram.jsonl, poison rows after MAX_ATTEMPTS go to
// telegram.dead.jsonl for a human to look at.

import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../util/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAX_ATTEMPTS = 20;

function dir() {
  return process.env.DLQ_DIR ? path.resolve(process.env.DLQ_DIR) : path.resolve(__dirname, "../../dlq");
}
const file = () => path.join(dir(), "telegram.jsonl");
const deadFile = () => path.join(dir(), "telegram.dead.jsonl");

let chain = Promise.resolve();
/** Serializes file access within this process (append vs. replay rewrite). */
function locked(fn) {
  const next = chain.then(fn, fn);
  chain = next.catch(() => {});
  return next;
}

/** Never throws: a DLQ that can't be written is logged loudly instead. */
export function writeTelegramDlq(row, err) {
  return locked(async () => {
    try {
      await fsp.mkdir(dir(), { recursive: true });
      const line = JSON.stringify({ at: Date.now(), attempts: 0, err: String(err?.message || err).slice(0, 300), row });
      await fsp.appendFile(file(), line + "\n");
      logger.warn({ peerId: row?.peerId, msgId: row?.msgId, err: err?.message }, "tg_dlq_written");
    } catch (e) {
      logger.error({ err: e?.message, peerId: row?.peerId, msgId: row?.msgId }, "tg_dlq_write_failed_critical");
    }
  });
}

export async function pendingTelegramDlq() {
  try {
    const text = await fsp.readFile(file(), "utf8");
    return text.split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** Replays every queued row through `persist(row)`; keeps the failures. */
export function replayTelegramDlq(persist) {
  return locked(async () => {
    let text;
    try {
      text = await fsp.readFile(file(), "utf8");
    } catch {
      return { replayed: 0, failed: 0, dead: 0 };
    }
    const keep = [];
    const dead = [];
    let replayed = 0;
    for (const line of text.split("\n").filter(Boolean)) {
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      try {
        await persist(entry.row);
        replayed++;
      } catch (e) {
        entry.attempts = (entry.attempts || 0) + 1;
        entry.err = String(e?.message || e).slice(0, 300);
        (entry.attempts >= MAX_ATTEMPTS ? dead : keep).push(entry);
      }
    }
    const tmp = `${file()}.tmp`;
    await fsp.writeFile(tmp, keep.map((e) => JSON.stringify(e) + "\n").join(""));
    await fsp.rename(tmp, file());
    if (dead.length) await fsp.appendFile(deadFile(), dead.map((e) => JSON.stringify(e) + "\n").join(""));
    return { replayed, failed: keep.length, dead: dead.length };
  });
}
