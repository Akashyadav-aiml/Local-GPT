// Ticketing engine — turns employees' portal replies into tickets.
//
// Every TICKET_ENGINE_TICK_MS (10 s) it reads, from Postgres, the messages an
// employee sent FROM THE PORTAL (from_me + replied_by_user_id) in groups that
// are in a Group tag, newer than both the tag membership and the engine's first
// run (so history and reconnect backfills never open tickets). Each message is
// handled once (ticket_engine_seen, in the same transaction as its effect):
//
//   reply to a client message, "open" phrase   → open a ticket on that client
//                                                message (or, if one is already
//                                                open, add "joined" to it)
//   "close" phrase, as a reply                 → close the open ticket whose
//                                                client message, opening reply
//                                                or a later reply was quoted —
//                                                only if the sender opened it
//                                                or is an admin
//   "close" phrase, not a reply                → close this employee's newest
//                                                open ticket in that group
//   "ask" phrase or ending in "?"              → nothing (asking for info)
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
import { MESSAGE_BY_ID, addEvent, closeTicket, keywordLists, openTicket, withTx } from "./tickets.js";

const TICK_MS = Number(process.env.TICKET_ENGINE_TICK_MS) || 10_000;
const LOOKBACK_MS = 48 * 3600_000;
const SETTLE_MS = 2 * 60_000;
const SEEN_KEEP_MS = 7 * 24 * 3600_000;
const BATCH = 500;
const SERVER_ACK = 2;

/** Handles one portal message inside a transaction. Returns the changed ticket id, or null. */
async function handleMessage(db, sessionId, m, lists, now) {
  const seen = await db.query(
    `INSERT INTO ticket_engine_seen (session_id, chat_id, message_id, seen_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT DO NOTHING RETURNING 1`,
    [sessionId, m.chat_id, m.id, now]
  );
  if (!seen.rowCount) return null;

  const kind = classifyReply(m.text, lists);
  const userId = m.replied_by_user_id;
  const at = Number(m.ts);

  if (kind === "open") {
    if (!m.quoted_message_id) return null;
    const q = await db.query(MESSAGE_BY_ID, [
      sessionId,
      m.chat_id,
      m.quoted_message_id,
    ]);
    const client = q.rows[0];
    if (!client || client.from_me) return null;
    const out = await openTicket(db, {
      sessionId,
      tagId: m.tag_id,
      msg: client,
      userId,
      source: "auto",
      openedMessageId: m.id,
      at,
    });
    if (!out.created) {
      await addEvent(db, { ticketId: out.id, sessionId, userId, kind: "joined", messageId: m.id, at });
    }
    logger.info({ ticketId: out.id, created: out.created, userId }, "ticket_auto_opened");
    return out.id;
  }

  if (kind === "close") {
    // Only the employee who opened a ticket, or an admin, closes it.
    const target = m.quoted_message_id
      ? await db.query(
          `SELECT id FROM tickets
            WHERE session_id = $1 AND chat_id = $2 AND status = 'open'
              AND (source_message_id = $3 OR opened_message_id = $3
                   OR id IN (SELECT ticket_id FROM ticket_events WHERE session_id = $1 AND message_id = $3))
              AND (opened_by_user_id = $4 OR EXISTS (SELECT 1 FROM auth_users WHERE id = $4 AND role = 'admin'))
            ORDER BY opened_at DESC LIMIT 1`,
          [sessionId, m.chat_id, m.quoted_message_id, userId]
        )
      : await db.query(
          `SELECT id FROM tickets
            WHERE session_id = $1 AND chat_id = $2 AND status = 'open' AND opened_by_user_id = $3
            ORDER BY opened_at DESC LIMIT 1`,
          [sessionId, m.chat_id, userId]
        );
    const id = target.rows[0]?.id;
    if (!id) return null;
    await closeTicket(db, { sessionId, id, userId, reason: "done", messageId: m.id, at });
    logger.info({ ticketId: id, userId }, "ticket_auto_closed");
    return id;
  }

  return null;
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

  await pool.query(`DELETE FROM ticket_engine_seen WHERE seen_at < $1`, [now - SEEN_KEEP_MS]);
  if (changed.size && io) io.to(`wa:${sessionId}`).emit("ticketing:changed", { ids: [...changed] });
  if (rows.length) logger.debug({ scanned: rows.length, changed: changed.size }, "ticket_engine_tick");
  return { scanned: rows.length, changed: [...changed] };
}

export function startTicketEngine({ io }) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runTicketTick({ io });
    } catch (e) {
      logger.error({ err: e?.message }, "ticket_engine_tick_failed");
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 15_000).unref?.();
  setInterval(tick, TICK_MS).unref?.();
  logger.info({ tickMs: TICK_MS }, "ticket_engine_started");
}
