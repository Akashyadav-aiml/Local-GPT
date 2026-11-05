// Ticketing engine — turns employees' portal replies into tickets.
//
// Every TICKET_ENGINE_TICK_MS (10 s) it reads, from Postgres, the messages an
// employee sent FROM THE PORTAL (from_me + replied_by_user_id) in groups that
// are in a Group tag, newer than both the tag membership and the engine's first
// run (so history and reconnect backfills never open tickets). Each message is
// handled once (ticket_engine_seen, in the same transaction as its effect):
//
//   reply to a client message, "open" phrase
//     → a ticket was already opened on that message   nothing (no duplicates)
//     → the message is a follow-up linked to ANOTHER  nothing: that query is
//       employee's not-done ticket                    theirs ('ticket_open_taken')
//     → otherwise                                     open a ticket (source chat);
//       if the message was linked to the replier's own open ticket (a
//       follow-up sent while it was open), it moves to the new one
//       ('message_moved'), so they can split a separate query off
//   "close" phrase ("done")       → nothing: closing is manual (Close ticket on
//                                   the Tickets page); the phrase only stops a
//                                   reply such as "done, noted" from opening one
//   "ask" phrase or ending in "?" → nothing (asking for information)
//
// The same pass links new client messages to that client's not-done ticket in
// the group (so its Chat tab shows them), and every minute ./sla.js marks
// tickets past their deadline. Several queries sent at once each still get
// their own ticket as soon as someone replies "checking" to them, unless a
// query is already part of another employee's open ticket.
//
// Why a poll and not a hook: the message pipeline (_persistIncomingMessage) is
// off limits, and Postgres is the truth. Messages typed on the company phone
// (no replied_by_user_id) never count. Failed sends never count; a send that
// has no server ack yet waits up to SETTLE_MS.
//
// Boundary: reads messages / ticket_tag_groups, writes only ticket tables,
// sends nothing to WhatsApp. One socket event: `ticketing:changed { ids }` to
// the company session's room.

import { pool } from "../../db.js";
import { getCompanySession } from "../whatsapp/db.js";
import { logger } from "../util/logger.js";
import { classifyReply } from "./rules.js";
import { runSlaTick } from "./sla.js";
import {
  MESSAGE_BY_ID,
  addEvent,
  insertTicket,
  keywordLists,
  linkMessage,
  subjectFrom,
  taggedGroup,
  heldByAnotherEmployee,
  ticketStartedBy,
  withTx,
} from "./tickets.js";

const TICK_MS = Number(process.env.TICKET_ENGINE_TICK_MS) || 10_000;
const SLA_TICK_MS = 60_000;
const LOOKBACK_MS = 48 * 3600_000;
const SETTLE_MS = 2 * 60_000;
const SEEN_KEEP_MS = 7 * 24 * 3600_000;
const BATCH = 500;
const SERVER_ACK = 2;

async function touch(db, id, at) {
  await db.query(`UPDATE tickets SET updated_at = GREATEST(updated_at, $2) WHERE id = $1`, [id, at]);
}

/** "checking" on a client message. Returns the changed ticket id, or null. */
async function onOpenReply(db, sessionId, m, at) {
  if (!m.quoted_message_id) return null;
  const client = (await db.query(MESSAGE_BY_ID, [sessionId, m.chat_id, m.quoted_message_id])).rows[0];
  if (!client || client.from_me) return null;
  if (await ticketStartedBy(db, sessionId, m.chat_id, client.id)) return null;

  const userId = m.replied_by_user_id;
  // A follow-up linked to another employee's open ticket is their query: no second ticket.
  const held = await heldByAnotherEmployee(db, sessionId, m.chat_id, client.id, userId);
  if (held) {
    logger.info({ ticketId: held.id, userId, messageId: client.id }, "ticket_open_taken");
    return null;
  }

  const group = await taggedGroup(db, sessionId, m.chat_id);
  const id = await insertTicket(db, {
    sessionId,
    tagId: m.tag_id,
    chatId: m.chat_id,
    msg: client,
    source: "chat",
    clientName: group?.tagName ?? client.sender_display ?? null,
    subject: subjectFrom(client.text || client.preview),
    userId,
    openedMessageId: m.id,
    at,
  });
  if (!id) return null;
  await linkMessage(db, { sessionId, chatId: m.chat_id, messageId: m.id, ticketId: id, role: "reply", at });
  logger.info({ ticketId: id, userId }, "ticket_auto_opened");
  return id;
}

/** Handles one portal message inside a transaction. Returns the changed ticket id, or null. */
async function handleMessage(db, sessionId, m, lists, now) {
  const seen = await db.query(
    `INSERT INTO ticket_engine_seen (session_id, chat_id, message_id, seen_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING 1`,
    [sessionId, m.chat_id, m.id, now]
  );
  if (!seen.rowCount) return null;

  const kind = classifyReply(m.text, lists);
  const at = Number(m.ts);
  // "close" (e.g. "done") and "ask" replies change nothing: tickets close by hand.
  return kind === "open" ? onOpenReply(db, sessionId, m, at) : null;
}

/**
 * Client messages a client sends AFTER they have a not-done ticket in that
 * group (sent once it was opened, not merely after their first question) get
 * linked to it (the newest one). Questions sent before anyone replied stay
 * free, so another employee can take each one. Returns the changed ticket ids.
 */
async function linkClientMessages(sessionId, since) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (m.chat_id, m.id) m.id, m.chat_id, m.ts, t.id AS ticket_id
       FROM tickets t
       JOIN ticket_tag_groups g ON g.session_id = t.session_id AND g.chat_id = t.chat_id
       JOIN messages m ON m.session_id = t.session_id AND m.chat_id = t.chat_id AND m.sender = t.source_sender
      WHERE t.session_id = $1 AND t.status <> 'done' AND t.source_sender IS NOT NULL
        AND m.from_me = FALSE AND m.ts > t.opened_at AND m.ts >= $2
        AND NOT EXISTS (SELECT 1 FROM ticket_messages tm
                         WHERE tm.session_id = m.session_id AND tm.chat_id = m.chat_id AND tm.message_id = m.id)
        AND NOT EXISTS (SELECT 1 FROM tickets t2
                         WHERE t2.session_id = m.session_id AND t2.chat_id = m.chat_id AND t2.source_message_id = m.id)
      ORDER BY m.chat_id, m.id, t.opened_at DESC, t.id DESC
      LIMIT ${BATCH}`,
    [sessionId, since]
  );
  const changed = new Set();
  for (const r of rows) {
    try {
      const linked = await withTx(async (db) => {
        const at = Number(r.ts);
        // Picked outside this transaction: the ticket may have been closed since.
        const t = await db.query(`SELECT status FROM tickets WHERE id = $1 FOR UPDATE`, [r.ticket_id]);
        if (!t.rows[0] || t.rows[0].status === "done") return false;
        if (!(await linkMessage(db, { sessionId, chatId: r.chat_id, messageId: r.id, ticketId: r.ticket_id, role: "client", at }))) {
          return false;
        }
        await addEvent(db, { ticketId: r.ticket_id, sessionId, type: "message_linked", messageId: r.id, at });
        await touch(db, r.ticket_id, at);
        return true;
      });
      if (linked) changed.add(r.ticket_id);
    } catch (e) {
      logger.warn({ err: e?.message, messageId: r.id, chatId: r.chat_id }, "ticket_link_failed");
    }
  }
  return changed;
}

/** One pass. Never throws for a single bad message; that one is retried next tick. */
export async function runTicketTick({ io = null, now = Date.now() } = {}) {
  const sess = await getCompanySession();
  if (!sess) return { scanned: 0, changed: [] };
  const sessionId = sess.id;

  await pool.query(
    `INSERT INTO ticket_engine_state (session_id, enabled_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [sessionId, now]
  );
  const state = await pool.query(`SELECT enabled_at FROM ticket_engine_state WHERE session_id = $1`, [sessionId]);
  const since = Math.max(Number(state.rows[0].enabled_at), now - LOOKBACK_MS);
  const lists = await keywordLists();

  const { rows } = await pool.query(
    `SELECT m.id, m.chat_id, m.ts, COALESCE(m.text, '') AS text, m.quoted_message_id, m.replied_by_user_id, g.tag_id
       FROM ticket_tag_groups g
       JOIN messages m ON m.session_id = g.session_id AND m.chat_id = g.chat_id
      WHERE g.session_id = $1
        AND m.from_me = TRUE AND m.replied_by_user_id IS NOT NULL
        AND m.ts >= $2 AND m.ts >= g.added_at
        AND m.send_failed_at IS NULL
        AND (COALESCE(m.status, 0) >= ${SERVER_ACK} OR m.ts <= $3)
        AND NOT EXISTS (
          SELECT 1 FROM ticket_engine_seen s
           WHERE s.session_id = m.session_id AND s.chat_id = m.chat_id AND s.message_id = m.id
        )
      ORDER BY m.ts ASC, m.id ASC
      LIMIT ${BATCH}`,
    [sessionId, since, now - SETTLE_MS]
  );

  const changed = new Set();
  for (const m of rows) {
    try {
      const id = await withTx((db) => handleMessage(db, sessionId, m, lists, now));
      if (id) changed.add(id);
    } catch (e) {
      logger.warn({ err: e?.message, messageId: m.id, chatId: m.chat_id }, "ticket_engine_message_failed");
    }
  }
  for (const id of await linkClientMessages(sessionId, since)) changed.add(id);

  await pool.query(`DELETE FROM ticket_engine_seen WHERE seen_at < $1`, [now - SEEN_KEEP_MS]);
  if (changed.size && io) io.to(`wa:${sessionId}`).emit("ticketing:changed", { ids: [...changed] });
  if (rows.length) logger.debug({ scanned: rows.length, changed: changed.size }, "ticket_engine_tick");
  return { scanned: rows.length, changed: [...changed] };
}

/** Runs `fn` every `ms`, never overlapping itself; errors are logged under `failKey`. */
function every(ms, firstDelayMs, fn, failKey) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      logger.error({ err: e?.message }, failKey);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, firstDelayMs).unref?.();
  setInterval(tick, ms).unref?.();
}

export function startTicketEngine({ io }) {
  every(TICK_MS, 15_000, () => runTicketTick({ io }), "ticket_engine_tick_failed");
  every(SLA_TICK_MS, 20_000, () => runSlaTick({ io }), "ticket_sla_tick_failed");
  logger.info({ tickMs: TICK_MS, slaTickMs: SLA_TICK_MS }, "ticket_engine_started");
}
