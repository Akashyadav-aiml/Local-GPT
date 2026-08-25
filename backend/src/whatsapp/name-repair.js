// Historical sender-name repair for the shared company inbox.
//
// THE PROBLEM. Incoming/group display names are resolved at READ TIME by
// getMessages (backend/db.js) via:
//   COALESCE(ct.custom_name, ct.push_name, ct.name, ct.verified_name,
//            ct.notify, m.push_name, '+'||phone)
// LEFT JOIN contacts ct ON ct.jid = m.sender AND ct.jid <> m.chat_id.
// "WhatsApp System" / "Unknown" is the FRONTEND fallback when that COALESCE
// returns NULL — it is never stored. For group participants the live fix now
// persists a contacts row keyed by the participant JID, but rows saved BEFORE
// that fix have no such contacts row, so they still render the fallback.
//
// THE REPAIR. We do NOT touch messages rows. Instead we backfill the contacts
// table keyed by the participant `sender` JID (phone OR @lid), harvesting the
// most-recent pushName the participant ever sent. The existing read-time
// COALESCE then resolves ALL of that sender's historical rows at once. This is
// the historical counterpart of the live group-participant persist.
//
// SAFETY. Reuses upsertContactPushName, whose ON CONFLICT touches only
// push_name/phone/updated_at — it never overwrites a saved `name` or an admin
// `custom_name`. Candidate selection also excludes any sender that already has
// a usable contacts name, so a renamed/saved contact is never disturbed.
//
// SCALE. Keyset pagination over distinct `sender` (batchSize per page) under
// autocommit — no LOCK TABLE, no long transaction. The candidate predicate
// (`COALESCE(...) IS NULL`) plus the `sender > cursor` cursor make the job
// self-idempotent: a sender repaired on one page drops out of every later page
// and every later run, so repeated boots converge to zero work.

import { pool, upsertContactPushName } from "../../db.js";
import { logger } from "../util/logger.js";
import { sessionManager } from "./sessionManager.js";

// Session IDs with a repair in flight. Module-level (NOT on the WhatsAppSession
// object) because the repair is a pure DB job that must run even when the WA
// socket is down — e.g. at boot before the session resume completes.
const _running = new Set();

export function isNameRepairRunning(sessionId) {
  return _running.has(sessionId);
}

// Shared WHERE clause defining a repairable candidate: an inbound participant
// (phone or @lid, not the chat itself) that has a harvestable pushName and
// currently resolves to NO name through the same JOIN getMessages uses.
const CANDIDATE_WHERE = `
      m.session_id = $1
  AND m.from_me = FALSE
  AND m.sender IS NOT NULL
  AND m.sender <> m.chat_id
  AND (m.sender LIKE '%@s.whatsapp.net' OR m.sender LIKE '%@lid')
  AND m.push_name IS NOT NULL AND m.push_name <> ''
  AND COALESCE(ct.custom_name, ct.push_name, ct.name, ct.verified_name, ct.notify) IS NULL`;

const JOIN = `
  LEFT JOIN contacts ct
    ON ct.session_id = m.session_id
   AND ct.jid = m.sender
   AND ct.jid <> m.chat_id`;

/**
 * Cheap COUNT of repairable senders. Used as the boot skip-guard and as the
 * progress denominator.
 * @param {string} sessionId
 * @returns {Promise<number>}
 */
export async function countNameRepairCandidates(sessionId) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM (
       SELECT m.sender
         FROM messages m${JOIN}
        WHERE ${CANDIDATE_WHERE}
        GROUP BY m.sender
     ) c`,
    [sessionId]
  );
  return rows[0]?.n ?? 0;
}

/**
 * Backfill contacts rows for every repairable participant in a session.
 *
 * @param {string} sessionId
 * @param {{ onProgress?: (snap: object) => void, batchSize?: number }} [opts]
 * @returns {Promise<{candidates:number, repaired:number, skipped:number, messagesAffected:number}>}
 */
export async function repairHistoricalSenderNames(
  sessionId,
  { onProgress, batchSize = 500 } = {}
) {
  if (_running.has(sessionId)) {
    // Authoritative guard. Callers should pre-check isNameRepairRunning for a
    // fast 409, but this also closes the boot-timer-vs-admin-click race.
    return { candidates: 0, repaired: 0, skipped: 0, messagesAffected: 0 };
  }
  _running.add(sessionId);
  const t0 = Date.now();

  let candidates = 0;
  let repaired = 0;
  let skipped = 0;
  let messagesAffected = 0;

  try {
    candidates = await countNameRepairCandidates(sessionId);
    logger.info(
      { sessionId, candidates, batchSize },
      "[HISTORY_NAME_REPAIR_STARTED]"
    );
    if (candidates === 0) {
      logger.info(
        { sessionId, candidates, repaired, skipped, messagesAffected, ms: Date.now() - t0 },
        "[HISTORY_NAME_REPAIR_COMPLETE]"
      );
      return { candidates, repaired, skipped, messagesAffected };
    }

    // Keyset cursor over the distinct `sender` key. '' sorts before every JID.
    let cursor = "";
    for (;;) {
      const { rows } = await pool.query(
        `SELECT m.sender,
                (ARRAY_AGG(m.push_name ORDER BY m.ts DESC)
                   FILTER (WHERE m.push_name IS NOT NULL AND m.push_name <> ''))[1] AS best_push_name,
                COUNT(*)::int AS msg_count
           FROM messages m${JOIN}
          WHERE ${CANDIDATE_WHERE}
            AND m.sender > $2
          GROUP BY m.sender
          ORDER BY m.sender ASC
          LIMIT $3`,
        [sessionId, cursor, batchSize]
      );
      if (rows.length === 0) break;

      let batchRepaired = 0;
      for (const r of rows) {
        cursor = r.sender; // advance regardless of upsert outcome
        const ok = await upsertContactPushName(sessionId, r.sender, r.best_push_name);
        if (ok) {
          repaired += 1;
          batchRepaired += 1;
          messagesAffected += r.msg_count;
        } else {
          skipped += 1;
          logger.debug({ sessionId, sender: r.sender }, "[HISTORY_NAME_SKIPPED]");
        }
      }

      logger.info(
        { sessionId, batchRepaired, repaired, cursor },
        "[HISTORY_NAME_REPAIRED]"
      );
      if (typeof onProgress === "function") {
        onProgress({ sessionId, active: true, repaired, candidates, messagesAffected });
      }

      if (rows.length < batchSize) break;
    }

    logger.info(
      { sessionId, candidates, repaired, skipped, messagesAffected, ms: Date.now() - t0 },
      "[HISTORY_NAME_REPAIR_COMPLETE]"
    );
    return { candidates, repaired, skipped, messagesAffected };
  } finally {
    _running.delete(sessionId);
  }
}

/**
 * Convenience used by both the boot trigger and the admin route: skip if a
 * repair or a manual history sync is already in flight for this session.
 * @param {string} sessionId
 */
export function nameRepairBlocked(sessionId) {
  if (_running.has(sessionId)) return "name repair already running";
  if (sessionManager.get(sessionId)?._manualSyncRunning) return "sync running";
  return null;
}
