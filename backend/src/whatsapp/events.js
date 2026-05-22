// Connection-event audit log for WhatsApp sessions.
//
// Every transition on the Baileys `connection.update` stream lands here:
//   - qr_emitted        Baileys yielded a fresh pairing QR
//   - connecting        socket opening
//   - connected         socket open (after a successful auth)
//   - disconnected      socket closed but creds intact (will reconnect)
//   - logged_out        WA server returned 401 / DisconnectReason.loggedOut
//   - long_disconnect   watchdog detected stale > LONG_DISCONNECT_THRESHOLD_MS
//
// Used by:
//   - `/api/wa/company/connection-events` for the admin status page
//   - `wa_alert` socket emit on long disconnects (admin toast / banner)
//   - post-mortems: was the session out for 10min or 2h?
//
// Schema mirrors the existing `CREATE TABLE IF NOT EXISTS` migration pattern
// used elsewhere in the backend so re-runs are idempotent and Phase 2 boot
// can call this alongside the other init*Schema helpers.

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

const SKIP_DB = process.env.SKIP_DB === "1";

// Idempotent migration. Adds an index on (session_id, started_at DESC) so the
// "recent events for a session" query path is O(log n) regardless of table
// growth. No retention job — at one row per state change per session, table
// stays small for the lifetime of the deployment.
export async function initWaEventsSchema() {
  if (SKIP_DB || !pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_connection_events (
      id          SERIAL PRIMARY KEY,
      session_id  TEXT NOT NULL,
      status      VARCHAR(50) NOT NULL,
      reason      TEXT,
      started_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at    TIMESTAMPTZ,
      metadata    JSONB
    );
    CREATE INDEX IF NOT EXISTS idx_wa_conn_events_session_started
      ON wa_connection_events (session_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_wa_conn_events_status
      ON wa_connection_events (status, started_at DESC);
  `);
}

/**
 * Append a connection-state row. Never throws — observability paths must
 * never break a session's lifecycle. Logs at debug on failure.
 *
 * @param {string} sessionId
 * @param {string} status                qr_emitted|connecting|connected|disconnected|logged_out|long_disconnect
 * @param {Object} [opts]
 * @param {string} [opts.reason]         Free-text reason (e.g. DisconnectReason name, error message).
 * @param {Object} [opts.metadata]       Arbitrary JSON-safe payload (statusCode, attempt, idleMs, …).
 * @returns {Promise<{id:number}|null>}
 */
export async function recordConnectionEvent(sessionId, status, opts = {}) {
  if (SKIP_DB || !pool || !sessionId || !status) return null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO wa_connection_events (session_id, status, reason, metadata)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [sessionId, status, opts.reason || null, opts.metadata || null]
    );
    return { id: rows?.[0]?.id || null };
  } catch (e) {
    logger.debug(
      { err: e?.message, sessionId, status },
      "wa_connection_event_insert_failed"
    );
    return null;
  }
}

/**
 * Stamp `ended_at = NOW()` on the most recent still-open row matching the
 * given status. Used to close out a `disconnected` row when the next
 * `connected` row arrives, so the table reads as a sequence of intervals
 * rather than point events.
 */
export async function closeOpenEvent(sessionId, status) {
  if (SKIP_DB || !pool || !sessionId || !status) return;
  try {
    await pool.query(
      `UPDATE wa_connection_events
          SET ended_at = NOW()
        WHERE id = (
          SELECT id FROM wa_connection_events
           WHERE session_id = $1 AND status = $2 AND ended_at IS NULL
           ORDER BY started_at DESC
           LIMIT 1
        )`,
      [sessionId, status]
    );
  } catch (e) {
    logger.debug(
      { err: e?.message, sessionId, status },
      "wa_connection_event_close_failed"
    );
  }
}

/**
 * Recent events for a session, newest first. Bounded by `limit` (clamped
 * to [1, 200]). Returns rows shaped for direct JSON serialization to the
 * admin dashboard.
 */
export async function listRecentConnectionEvents(sessionId, limit = 50) {
  if (SKIP_DB || !pool || !sessionId) return [];
  const cap = Math.min(Math.max(Number(limit) || 50, 1), 200);
  try {
    const { rows } = await pool.query(
      `SELECT id, status, reason,
              started_at AS "startedAt",
              ended_at AS "endedAt",
              metadata
         FROM wa_connection_events
        WHERE session_id = $1
        ORDER BY started_at DESC
        LIMIT $2`,
      [sessionId, cap]
    );
    return rows;
  } catch (e) {
    logger.debug(
      { err: e?.message, sessionId },
      "wa_connection_events_list_failed"
    );
    return [];
  }
}
