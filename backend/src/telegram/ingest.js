// persistTelegramMessage(): THE persistence pipeline for Telegram messages.
// Live updates, the connect-time sync, history paging, portal sends and DLQ
// replays all end here, so dedupe, unread counts and socket emits behave the
// same whichever way a message arrives.
//
// Input is an already-normalized row (normalize.js messageRow). A DB failure
// goes to the DLQ (never swallowed) and returns null.

import {
  ensurePeer,
  upsertMessage,
  touchPeerLast,
  bumpUnread,
  getChat,
  mapMessage,
} from "./db.js";
import { emitInbox } from "./realtime.js";
import { writeTelegramDlq } from "./dlq.js";
import { logger } from "../util/logger.js";

/**
 * @param row     normalized message (+ optional clientId / sentByUserId)
 * @param opts.live  a new message as it happens: counts toward unread
 * @param opts.emit  push socket events (false during bulk sync; the caller emits once)
 * @param opts.kind  peer kind for a chat not seen before
 * @returns {Promise<{ row, inserted, changed } | null>}
 */
export async function persistTelegramMessage(row, { live = false, emit = true, kind = null } = {}) {
  let r;
  try {
    await ensurePeer(row.accountId, row.peerId, kind || guessKind(row.peerId));
    r = await upsertMessage(row);
    if (r.changed) await touchPeerLast(row.accountId, row.peerId, row.msgId, row.ts);
    if (r.inserted && live && !row.fromMe && row.type !== "service") await bumpUnread(row.accountId, row.peerId);
  } catch (e) {
    logger.error({ err: e?.message, peerId: row.peerId, msgId: row.msgId }, "tg_persist_failed");
    await writeTelegramDlq(row, e);
    return null;
  }
  if (r.changed) {
    logger.debug({ peerId: row.peerId, msgId: row.msgId, inserted: r.inserted }, "tg_message_persisted");
    if (emit) {
      emitInbox(r.inserted ? "tg:message" : "tg:message-update", { message: mapMessage(r.row) });
      const chat = await getChat(row.accountId, row.peerId).catch(() => null);
      if (chat) emitInbox("tg:chats", { chats: [chat] });
    }
  }
  return r;
}

/** Marked ids: users > 0, basic groups -1…-999999999999, channels/supergroups ≤ -1000000000000. */
export function guessKind(peerId) {
  const n = BigInt(String(peerId));
  if (n > 0n) return "user";
  return n <= -1000000000000n ? "channel" : "group";
}
