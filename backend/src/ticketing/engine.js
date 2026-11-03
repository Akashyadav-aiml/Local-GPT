// Ticketing engine — turns employees' portal replies into tickets.
//
// Every TICKET_ENGINE_TICK_MS (10 s) it reads, from Postgres, the messages an
// employee sent FROM THE PORTAL (from_me + replied_by_user_id) in groups that
// are in a Group tag, newer than both the tag membership and the engine's first
// run (so history and reconnect backfills never open tickets). Each message is
// handled once (ticket_engine_seen, in the same transaction as its effect):
//
//   reply to a client message, "open" phrase
//     → that message already belongs to a ticket       nothing
//     → the same client (sender) has a not-done ticket
//       in this group                                  link the message to it
//     → otherwise                                      open a ticket (source chat)
//   "close" phrase, as a reply   → the not-done ticket whose client message,
//                                  opening reply or a linked/later message was
//                                  quoted
//   "close" phrase, not a reply  → this employee's newest not-done ticket here
//     either way: closed when the sender opened it or is an admin, otherwise
//     a 'done_ignored' event; no ticket → nothing
//   "ask" phrase or ending in "?" → nothing (asking for information)
//
// The same pass links new client messages to that client's not-done ticket in
// the group, and every minute ./sla.js marks tickets past their deadline.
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
  closeTicket,
  insertTicket,
  isAdmin,
  keywordLists,
  linkMessage,
  subjectFrom,
  taggedGroup,
  ticketOfMessage,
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
  if (await ticketOfMessage(db, sessionId, m.chat_id, client.id)) return null;

  const userId = m.replied_by_user_id;
  if (client.sender) {
    const same = await db.query(
      `SELECT id FROM tickets
        WHERE session_id = $1 AND chat_id = $2 AND source_sender = $3 AND status <> 'done'
        ORDER BY opened_at DESC, id DESC LIMIT 1
        FOR UPDATE`,
      [sessionId, m.chat_id, client.sender]
    );
    const id = same.rows[0]?.id;
    if (id) {
      if (!(await linkMessage(db, { sessionId, chatId: m.chat_id, messageId: client.id, ticketId: id, role: "client", at }))) {
        return null;
      }
      await linkMessage(db, { sessionId, chatId: m.chat_id, messageId: m.id, ticketId: id, role: "reply", at });
      await addEvent(db, { ticketId: id, sessionId, userId, type: "message_linked", messageId: client.id, at });
      await touch(db, id, at);
      logger.info({ ticketId: id, userId }, "ticket_message_linked");
      return id;
    }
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

/** "done". Returns the changed ticket id, or null. */
async function onCloseReply(db, sessionId, m, at) {
  const userId = m.replied_by_user_id;
  const q = m.quoted_message_id;
  const { rows } = q
    ? await db.query(
        `SELECT * FROM tickets t
          WHERE t.session_id = $1 AND t.chat_id = $2 AND t.status <> 'done'
            AND (t.source_message_id = $3 OR t.opened_message_id = $3
                 OR t.id IN (SELECT ticket_id FROM ticket_messages WHERE session_id = $1 AND chat_id = $2 AND message_id = $3)
                 OR t.id IN (SELECT ticket_id FROM ticket_events WHERE session_id = $1 AND message_id = $3))
          ORDER BY t.opened_at DESC, t.id DESC LIMIT 1
          FOR UPDATE`,
        [sessionId, m.chat_id, q]
      )
    : await db.query(
        `SELECT * FROM tickets
          WHERE session_id = $1 AND chat_id = $2 AND status <> 'done' AND opened_by_user_id = $3
          ORDER BY opened_at DESC, id DESC LIMIT 1
          FOR UPDATE`,
        [sessionId, m.chat_id, userId]
      );
  const t = rows[0];
  if (!t) return null;

  if (t.opened_by_user_id === userId || (await isAdmin(db, userId))) {
    await closeTicket(db, t, { userId, reason: "done", messageId: m.id, at });
    await linkMessage(db, { sessionId, chatId: m.chat_id, messageId: m.id, ticketId: t.id, role: "reply", at });
    logger.info({ ticketId: t.id, userId }, "ticket_auto_closed");
  } else {
    await addEvent(db, {
      ticketId: t.id,
      sessionId,
      userId,
      type: "done_ignored",
      note: "not_owner",
      messageId: m.id,
      at,
    });
    await touch(db, t.id, at);
    logger.info({ ticketId: t.id, userId }, "ticket_done_ignored");
  }
  return t.id;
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
  if (kind === "open") return onOpenReply(db, sessionId, m, at);
  if (kind === "close") return onCloseReply(db, sessionId, m, at);
  return null;
}

/**
 * New client messages from a client who has a not-done ticket in that group
 * get linked to it (the newest one). Returns the changed ticket ids.
 */
async function linkClientMessages(sessionId, since) {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (m.chat_id, m.id) m.id, m.chat_id, m.ts, t.id AS ticket_id
       FROM tickets t
       JOIN ticket_tag_groups g ON g.session_id = t.session_id AND g.chat_id = t.chat_id
       JOIN messages m ON m.session_id = t.session_id AND m.chat_id = t.chat_id AND m.sender = t.source_sender
      WHERE t.session_id = $1 AND t.status <> 'done' AND t.source_sender IS NOT NULL
        AND m.from_me = FALSE AND m.ts > t.source_ts AND m.ts >= $2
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
