// persistSlackMessage(): THE persistence pipeline for Slack messages. Live
// events, the connect-time sync, history paging, portal sends and DLQ replays
// all end here, so dedupe, unread counts and socket emits behave the same
// whichever way a message arrives (mirrors telegram/ingest.js).
//
// Input is an already-normalized row (normalize.js messageRow). A DB failure
// goes to the DLQ (never swallowed) and returns null.

import { ensureChannel, upsertMessage, touchChannelLast, bumpUnread, getChat, mapMessage } from "./db.js";
import { channelKindFromId } from "./normalize.js";
import { emitInbox } from "./realtime.js";
import { writeSlackDlq } from "./dlq.js";
import { logger } from "../util/logger.js";

/**
 * @param row     normalized message (+ optional clientId / sentByUserId / workspaceId)
 * @param opts.live  a new message as it happens: counts toward unread
 * @param opts.emit  push socket events (false during bulk sync; caller emits once)
 * @param opts.kind  channel kind for a chat not seen before
 * @returns {Promise<{ row, inserted, changed } | null>}
 */
export async function persistSlackMessage(row, { live = false, emit = true, kind = null } = {}) {
  let r;
  try {
    await ensureChannel(row.workspaceId, row.channelId, kind || channelKindFromId(row.channelId));
    r = await upsertMessage(row);
    if (r.changed) await touchChannelLast(row.workspaceId, row.channelId, row.ts, row.tsMs);
    if (r.inserted && live && !row.fromMe && row.type !== "service") await bumpUnread(row.workspaceId, row.channelId);
  } catch (e) {
    logger.error({ err: e?.message, channelId: row.channelId, ts: row.ts }, "slack_persist_failed");
    await writeSlackDlq(row, e);
    return null;
  }
  if (r.changed) {
    logger.debug({ channelId: row.channelId, ts: row.ts, inserted: r.inserted }, "slack_message_persisted");
    if (emit) {
      emitInbox(r.inserted ? "slack:message" : "slack:message-update", { message: mapMessage(r.row) });
      const chat = await getChat(row.workspaceId, row.channelId).catch(() => null);
      if (chat) emitInbox("slack:chats", { chats: [chat] });
    }
  }
  return r;
}
