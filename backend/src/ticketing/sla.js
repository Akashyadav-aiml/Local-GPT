// Ticketing — the SLA breach job. Started by ./engine.js startTicketEngine,
// once a minute: every ticket that is not done and is past its sla_due_at gets
// ONE 'sla_breached' event (actor: the system). "Once" is enforced by the
// partial unique index ux_ticket_events_sla, so overlapping runs or a restart
// can never write a second one. A priority change can move the deadline later;
// the breach already recorded stays in the timeline.

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

/** One pass. Returns the ticket ids that breached now. */
export async function runSlaTick({ io = null, now = Date.now() } = {}) {
  const { rows } = await pool.query(
    `INSERT INTO ticket_events (ticket_id, session_id, user_id, kind, to_value, created_at)
     SELECT t.id, t.session_id, NULL, 'sla_breached', t.sla_due_at::text, $1
       FROM tickets t
      WHERE t.status <> 'done' AND t.sla_due_at < $1
        AND NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.kind = 'sla_breached')
     ON CONFLICT (ticket_id) WHERE kind = 'sla_breached' DO NOTHING
     RETURNING ticket_id, session_id`,
    [now]
  );
  if (!rows.length) return [];
  const bySession = new Map();
  for (const r of rows) bySession.set(r.session_id, [...(bySession.get(r.session_id) || []), r.ticket_id]);
  for (const [sessionId, ids] of bySession) {
    io?.to(`wa:${sessionId}`).emit("ticketing:changed", { ids });
  }
  logger.info({ count: rows.length }, "ticket_sla_breached");
  return rows.map((r) => r.ticket_id);
}
