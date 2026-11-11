// Ticketing background job. Tickets open and close ONLY by hand (Open ticket
// in the chat menu, New ticket, Close ticket), and chat messages join a ticket
// ONLY by hand (Attach to ticket). Since 2026-11-10 nothing links a client's
// later messages on its own; the follow-up linker that did is gone. What still
// runs on its own:
//
//   every minute (./sla.js)  tickets past their deadline get one sla_breached
//       event.
//
// Boundary: writes only ticket tables, sends nothing to WhatsApp.

import { logger } from "../util/logger.js";
import { runSlaTick } from "./sla.js";

const SLA_TICK_MS = 60_000;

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
  every(SLA_TICK_MS, 20_000, () => runSlaTick({ io }), "ticket_sla_tick_failed");
  logger.info({ slaTickMs: SLA_TICK_MS }, "ticket_engine_started");
}
