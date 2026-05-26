// One-shot historical backfill for group messages where `messages.sender`
// is still a LID alias (`<digits>@lid`) — because Baileys never delivered
// `key.participantPn` at ingest time AND the in-memory `lidToPn` cache was
// cold (every process restart). The render-time COALESCE at
// `backend/db.js:957-972` can never resolve a name/phone for those rows
// because the contacts JOIN matches the LID JID, which has no phone column
// populated. Result: group bubbles render with no header (or a +<lid-digits>
// fallback) even though we DO know the participant's real phone — it's
// sitting in `group_metadata.participants[]` JSONB from prior
// `groupMetadata()` calls.
//
// THE REPAIR. For every group, read the durable `group_metadata.participants[]`
// roster. For each `{jid: <lid>@lid, pn: <phone>@s.whatsapp.net, name, ...}`
// triple, run a single CTE UPDATE that flips every matching `messages.sender`
// from the LID to the PN. Then upsert TWO contact rows per participant:
//   * PN-keyed row with phone column populated so the read-time COALESCE
//     resolves `'+' || split_part(m.sender,'@',1)` and the saved/push name.
//   * LID-keyed row with the same name/notify/verified so any rows we
//     COULDN'T flip (because `participants[].pn` was null) still resolve a
//     name through the contacts JOIN keyed by the LID itself.
//
// SAFETY. Contacts upserts use COALESCE(contacts.X, EXCLUDED.X) so admin
// `custom_name`, saved `name`, and any prior push_name are NEVER overwritten.
// `messages.sender` is UPDATEd only where it currently equals the LID — so
// any row already flipped (live ingest with the new A2 fallback) is a no-op.
// Audit log emitted at info for every row update: `[GROUP_LID_BACKFILL_ROW]`.
// Re-running is idempotent: the UPDATE matches zero rows the second time.
//
// DRY-RUN. `DRY_RUN_GROUP_LID_BACKFILL=1` env gates the writes for staging
// validation. Logs proposed updates without executing the UPDATE / upserts
// and DOES NOT mark `app_migrations` so ops can re-run after un-setting the
// flag.

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

const _running = new Set();

export function isGroupLidBackfillRunning(sessionId) {
  return _running.has(sessionId);
}

function dryRun() {
  return String(process.env.DRY_RUN_GROUP_LID_BACKFILL || "") === "1";
}

/**
 * Backfill group LID → PN for every group in a session.
 *
 * @param {string} sessionId
 * @param {{ batchSize?: number }} [opts]  batchSize unused at chat level
 *   (single CTE per group), accepted for shape-parity with name-repair.js.
 * @returns {Promise<{
 *   sessionId: string,
 *   dryRun: boolean,
 *   groupsScanned: number,
 *   messagesUpdated: number,
 *   contactsUpserted: number,
 *   ms: number,
 * }>}
 */
export async function backfillGroupParticipantPn(sessionId, _opts = {}) {
  if (_running.has(sessionId)) {
    return {
      sessionId,
      dryRun: dryRun(),
      groupsScanned: 0,
      messagesUpdated: 0,
      contactsUpserted: 0,
      ms: 0,
    };
  }
  _running.add(sessionId);
  const t0 = Date.now();
  const isDry = dryRun();

  let groupsScanned = 0;
  let messagesUpdated = 0;
  let contactsUpserted = 0;

  try {
    logger.info({ sessionId, dryRun: isDry }, "[GROUP_LID_BACKFILL_STARTED]");

    // 1. Find every group_id that currently has at least one LID-keyed
    //    inbound row. Groups with no LID rows are skipped entirely — the
    //    backfill is forward-progress and never touches already-clean data.
    const { rows: groups } = await pool.query(
      `SELECT DISTINCT m.chat_id
         FROM messages m
        WHERE m.session_id = $1
          AND m.chat_id LIKE '%@g.us'
          AND m.sender  LIKE '%@lid'`,
      [sessionId]
    );

    for (const { chat_id: chatId } of groups) {
      groupsScanned++;

      // 2. Per-group CTE UPDATE. Walks group_metadata.participants[] for THIS
      //    group, joins on `messages.sender = participant.jid` (the LID),
      //    UPDATEs the row to the PN.  RETURNING gives us per-row audit data.
      //    Single statement, single round-trip per group.
      const updateSql = `
        WITH parts AS (
          SELECT elem->>'jid'           AS lid,
                 elem->>'pn'            AS pn,
                 elem->>'name'          AS pname,
                 elem->>'notify'        AS pnotify,
                 elem->>'verifiedName'  AS pverified
            FROM group_metadata gm,
                 jsonb_array_elements(gm.participants) AS elem
           WHERE gm.session_id = $1
             AND gm.group_id   = $2
             AND elem->>'jid'  LIKE '%@lid'
             AND elem->>'pn'   LIKE '%@s.whatsapp.net'
        )
        UPDATE messages m
           SET sender = p.pn
          FROM parts p
         WHERE m.session_id = $1
           AND m.chat_id    = $2
           AND m.sender     = p.lid
        RETURNING m.id AS msg_id, p.lid AS old_lid, p.pn AS new_pn,
                  p.pname AS p_name, p.pnotify AS p_notify, p.pverified AS p_verified
      `;

      let updates;
      if (isDry) {
        // Dry-run: simulate the UPDATE by selecting what would match, without
        // mutating. Same WITH clause; the SELECT below mirrors the UPDATE's
        // WHERE/JOIN exactly so the count + log lines are accurate.
        const sim = await pool.query(
          `WITH parts AS (
             SELECT elem->>'jid' AS lid, elem->>'pn' AS pn,
                    elem->>'name' AS pname, elem->>'notify' AS pnotify,
                    elem->>'verifiedName' AS pverified
               FROM group_metadata gm,
                    jsonb_array_elements(gm.participants) AS elem
              WHERE gm.session_id = $1 AND gm.group_id = $2
                AND elem->>'jid' LIKE '%@lid'
                AND elem->>'pn'  LIKE '%@s.whatsapp.net'
           )
           SELECT m.id AS msg_id, p.lid AS old_lid, p.pn AS new_pn,
                  p.pname AS p_name, p.pnotify AS p_notify, p.pverified AS p_verified
             FROM messages m JOIN parts p ON m.sender = p.lid
            WHERE m.session_id = $1 AND m.chat_id = $2`,
          [sessionId, chatId]
        );
        updates = sim.rows;
      } else {
        const exec = await pool.query(updateSql, [sessionId, chatId]);
        updates = exec.rows;
      }

      messagesUpdated += updates.length;

      // 3. Per-row audit log. This IS the rollback record (no schema
      //    change for an original-LID backup column).
      for (const u of updates) {
        logger.info(
          {
            sessionId,
            chatId,
            msgId: u.msg_id,
            oldLid: u.old_lid,
            newPn: u.new_pn,
            dryRun: isDry,
          },
          "[GROUP_LID_BACKFILL_ROW]"
        );
      }

      // 4. Distinct (lid, pn, name, notify, verified) triples we just
      //    learned about. Used to upsert TWO contact rows each.
      const triples = new Map(); // key = `${lid}|${pn}` -> { lid, pn, name, notify, verified }
      for (const u of updates) {
        const k = `${u.old_lid}|${u.new_pn}`;
        if (!triples.has(k)) {
          triples.set(k, {
            lid: u.old_lid,
            pn: u.new_pn,
            name: u.p_name || null,
            notify: u.p_notify || null,
            verified: u.p_verified || null,
          });
        }
      }
      // Also harvest triples for participants who currently have ZERO LID
      // messages in this group (the UPDATE-RETURNING above didn't surface
      // them) — these are still worth seeding into contacts so future first-
      // messages resolve on insert. Cheap one-shot SELECT.
      const { rows: rosterRows } = await pool.query(
        `SELECT elem->>'jid'          AS lid,
                elem->>'pn'           AS pn,
                elem->>'name'         AS p_name,
                elem->>'notify'       AS p_notify,
                elem->>'verifiedName' AS p_verified
           FROM group_metadata gm,
                jsonb_array_elements(gm.participants) AS elem
          WHERE gm.session_id = $1
            AND gm.group_id   = $2
            AND elem->>'jid'  LIKE '%@lid'
            AND elem->>'pn'   LIKE '%@s.whatsapp.net'`,
        [sessionId, chatId]
      );
      for (const r of rosterRows) {
        const k = `${r.lid}|${r.pn}`;
        if (!triples.has(k)) {
          triples.set(k, {
            lid: r.lid,
            pn: r.pn,
            name: r.p_name || null,
            notify: r.p_notify || null,
            verified: r.p_verified || null,
          });
        }
      }

      if (isDry) {
        contactsUpserted += triples.size * 2; // PN row + LID mirror row
        continue;
      }

      const now = Date.now();
      for (const t of triples.values()) {
        const phone = t.pn.split("@")[0];
        // PN-keyed row. `phone` populated so the read-time CASE in
        // `backend/db.js:967-971` (`'+' || split_part(m.sender,'@',1)`)
        // surfaces it. Existing fields preserved via COALESCE.
        await pool.query(
          `INSERT INTO contacts
             (session_id, jid, name, notify, verified_name, phone, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (session_id, jid) DO UPDATE SET
             name          = COALESCE(contacts.name, EXCLUDED.name),
             notify        = COALESCE(contacts.notify, EXCLUDED.notify),
             verified_name = COALESCE(contacts.verified_name, EXCLUDED.verified_name),
             phone         = COALESCE(contacts.phone, EXCLUDED.phone),
             updated_at    = EXCLUDED.updated_at`,
          [sessionId, t.pn, t.name, t.notify, t.verified, phone, now]
        );
        contactsUpserted++;

        // LID-keyed mirror row — no phone column populated (LIDs are not
        // phones). Lets rows that we COULDN'T flip (no `participants[].pn`)
        // still resolve a name through the contacts JOIN.
        await pool.query(
          `INSERT INTO contacts
             (session_id, jid, name, notify, verified_name, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (session_id, jid) DO UPDATE SET
             name          = COALESCE(contacts.name, EXCLUDED.name),
             notify        = COALESCE(contacts.notify, EXCLUDED.notify),
             verified_name = COALESCE(contacts.verified_name, EXCLUDED.verified_name),
             updated_at    = EXCLUDED.updated_at`,
          [sessionId, t.lid, t.name, t.notify, t.verified, now]
        );
        contactsUpserted++;
      }
    }

    const summary = {
      sessionId,
      dryRun: isDry,
      groupsScanned,
      messagesUpdated,
      contactsUpserted,
      ms: Date.now() - t0,
    };
    logger.info(summary, "[GROUP_LID_BACKFILL_COMPLETE]");
    return summary;
  } finally {
    _running.delete(sessionId);
  }
}
