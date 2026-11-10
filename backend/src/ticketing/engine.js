// Ticketing background jobs. Tickets open and close ONLY by hand (Open ticket
// in the chat menu, New ticket, Close ticket); since 2026-11-09 no chat reply
// opens or closes anything. What still runs on its own:
//
//   every TICKET_ENGINE_TICK_MS (10 s)  a client's messages sent AFTER they got
//       a not-done ticket in that group are linked to it (the newest one), so
//       its Message tab lists them. Questions sent before the ticket opened stay
//       free, so another employee can open their own ticket on each.
//   every minute (./sla.js)             tickets past their deadline get one
//       sla_breached event.
//
// Why a poll and not a hook: the message pipeline (_persistIncomingMessage) is
// off limits, and Postgres is the truth.
//
// Boundary: reads messages / ticket_tag_groups, writes only ticket tables,
// sends nothing to WhatsApp. One socket event: `ticketing:changed { ids }` to
// the company session's room.

import { pool } from "../../db.js";
import { getCompanySession } from "../whatsapp/db.js";
import { logger } from "../util/logger.js";
import { runSlaTick } from "./sla.js";
import { addEvent, linkMessage, withTx } from "./tickets.js";

const TICK_MS = Number(process.env.TICKET_ENGINE_TICK_MS) || 10_000;
const SLA_TICK_MS = 60_000;
const LOOKBACK_MS = 48 * 3600_000;
const BATCH = 500;

/**
 * Links new client messages to that client's not-done ticket in the group.
 * Returns the changed ticket ids.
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
        await db.query(`UPDATE tickets SET updated_at = GREATEST(updated_at, $2) WHERE id = $1`, [r.ticket_id, at]);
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
  if (!sess) return { changed: [] };
  const sessionId = sess.id;

  // Messages from before the first run (history, reconnect backfills) are never linked.
  await pool.query(
    `INSERT INTO ticket_engine_state (session_id, enabled_at) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [sessionId, now]
  );
  const state = await pool.query(`SELECT enabled_at FROM ticket_engine_state WHERE session_id = $1`, [sessionId]);
  const since = Math.max(Number(state.rows[0].enabled_at), now - LOOKBACK_MS);

  const changed = [...(await linkClientMessages(sessionId, since))];
  if (changed.length && io) io.to(`wa:${sessionId}`).emit("ticketing:changed", { ids: changed });
  if (changed.length) logger.debug({ changed: changed.length }, "ticket_engine_tick");
  return { changed };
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
