// Per-agent SLA aggregation (Phase 2C).
//
// Scheduled daily by server.js. Computes per-(user_id, date) metrics from
// the messages + chats + agent_activity tables and upserts into
// agent_sla_daily. Idempotent — re-running for an already-computed date
// overwrites the row.
//
// Metrics:
//   first_response_avg_ms — for chats the agent first replied to that day,
//     the avg gap between the customer's first message of the day and
//     the agent's reply.
//   resolution_avg_ms — for chats the agent marked status=resolved that day,
//     the avg gap from chat creation (or first message) to resolution.
//   chats_claimed — distinct chats the agent claimed that day.
//   chats_resolved — distinct chats the agent resolved that day.
//   messages_sent — total outbound messages sent by the agent that day.
//
// Reading the result: /api/admin/agent-performance returns rows joined to
// auth_users + hr_employees so the dashboard can render leaderboards.

import { pool } from "../../db.js";

const DAY_MS = 24 * 60 * 60_000;

function dayStart(d) {
  const dt = new Date(d);
  dt.setHours(0, 0, 0, 0);
  return dt.getTime();
}

/**
 * Recompute SLA rows for a given calendar date (server local tz). Default
 * = yesterday so the nightly job runs after midnight and still captures
 * the previous day's complete data.
 */
export async function computeAgentSlaDaily(dateMs) {
  const targetDay = dayStart(dateMs || Date.now() - DAY_MS);
  const dayEnd = targetDay + DAY_MS;
  const isoDate = new Date(targetDay).toISOString().slice(0, 10);
  const now = Date.now();

  // 1) Per-agent message_sent count from messages.replied_by_user_id.
  // 2) Per-agent first-response: for each chat, find the FIRST agent reply
  //    (from_me=true AND replied_by_user_id NOT NULL) of the day, and pair
  //    it with the most recent inbound BEFORE that agent reply (so it's
  //    "time between customer's last incoming and our first reply").
  // 3) Per-agent resolutions: chats with resolved_at in the window grouped
  //    by resolved_by_user_id; resolution time = resolved_at - chats.created_at
  //    (chats has no created_at column today — fall back to MIN(ts) of the
  //    chat's messages).
  // 4) Per-agent claimed: chats whose claimed_by_user_id == agent AND
  //    claimed_at is in the window.

  // Pre-aggregate so we do ONE upsert per agent.
  const { rows: msgRows } = await pool.query(
    `SELECT replied_by_user_id AS user_id, COUNT(*)::int AS messages_sent
       FROM messages
      WHERE from_me = TRUE AND replied_by_user_id IS NOT NULL
        AND ts >= $1 AND ts < $2
      GROUP BY replied_by_user_id`,
    [targetDay, dayEnd]
  );

  const { rows: firstRespRows } = await pool.query(
    `WITH first_reply AS (
       SELECT m.session_id, m.chat_id, m.replied_by_user_id AS user_id,
              MIN(m.ts) AS reply_ts
         FROM messages m
        WHERE m.from_me = TRUE AND m.replied_by_user_id IS NOT NULL
          AND m.ts >= $1 AND m.ts < $2
        GROUP BY m.session_id, m.chat_id, m.replied_by_user_id
     ),
     paired AS (
       SELECT fr.user_id, fr.reply_ts -
              (
                SELECT MAX(m2.ts) FROM messages m2
                 WHERE m2.session_id = fr.session_id
                   AND m2.chat_id    = fr.chat_id
                   AND m2.from_me    = FALSE
                   AND m2.ts         < fr.reply_ts
              ) AS gap_ms
         FROM first_reply fr
     )
     SELECT user_id, AVG(gap_ms)::bigint AS first_response_avg_ms
       FROM paired
      WHERE gap_ms IS NOT NULL AND gap_ms > 0
      GROUP BY user_id`,
    [targetDay, dayEnd]
  );

  const { rows: resRows } = await pool.query(
    `WITH chat_starts AS (
       SELECT c.session_id, c.id, c.resolved_by_user_id, c.resolved_at,
              COALESCE(
                (SELECT MIN(ts) FROM messages m
                  WHERE m.session_id = c.session_id AND m.chat_id = c.id),
                c.resolved_at
              ) AS started_at
         FROM chats c
        WHERE c.resolved_at IS NOT NULL
          AND c.resolved_at >= $1 AND c.resolved_at < $2
          AND c.resolved_by_user_id IS NOT NULL
     )
     SELECT resolved_by_user_id AS user_id,
            COUNT(*)::int AS chats_resolved,
            AVG(resolved_at - started_at)::bigint AS resolution_avg_ms
       FROM chat_starts
      GROUP BY resolved_by_user_id`,
    [targetDay, dayEnd]
  );

  const { rows: claimedRows } = await pool.query(
    `SELECT claimed_by_user_id AS user_id, COUNT(*)::int AS chats_claimed
       FROM chats
      WHERE claimed_by_user_id IS NOT NULL
        AND claimed_at IS NOT NULL
        AND claimed_at >= $1 AND claimed_at < $2
      GROUP BY claimed_by_user_id`,
    [targetDay, dayEnd]
  );

  // Merge per-user.
  const byUser = new Map();
  function get(uid) {
    let row = byUser.get(uid);
    if (!row) {
      row = {
        userId: uid,
        firstResponseAvgMs: null,
        resolutionAvgMs: null,
        chatsClaimed: 0,
        chatsResolved: 0,
        messagesSent: 0,
      };
      byUser.set(uid, row);
    }
    return row;
  }
  for (const r of msgRows) get(r.user_id).messagesSent = Number(r.messages_sent);
  for (const r of firstRespRows) get(r.user_id).firstResponseAvgMs = Number(r.first_response_avg_ms);
  for (const r of resRows) {
    const x = get(r.user_id);
    x.chatsResolved = Number(r.chats_resolved);
    x.resolutionAvgMs = Number(r.resolution_avg_ms);
  }
  for (const r of claimedRows) get(r.user_id).chatsClaimed = Number(r.chats_claimed);

  // Upsert.
  let written = 0;
  for (const row of byUser.values()) {
    await pool.query(
      `INSERT INTO agent_sla_daily
         (user_id, date, first_response_avg_ms, resolution_avg_ms,
          chats_claimed, chats_resolved, messages_sent, updated_at)
       VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (user_id, date) DO UPDATE SET
         first_response_avg_ms = EXCLUDED.first_response_avg_ms,
         resolution_avg_ms     = EXCLUDED.resolution_avg_ms,
         chats_claimed         = EXCLUDED.chats_claimed,
         chats_resolved        = EXCLUDED.chats_resolved,
         messages_sent         = EXCLUDED.messages_sent,
         updated_at            = EXCLUDED.updated_at`,
      [
        row.userId,
        isoDate,
        row.firstResponseAvgMs,
        row.resolutionAvgMs,
        row.chatsClaimed,
        row.chatsResolved,
        row.messagesSent,
        now,
      ]
    );
    written++;
  }
  return { date: isoDate, agents: written };
}

/**
 * Read SLA rows for a date range. Includes auth_users + hr_employees joins
 * so the dashboard can render real names. fromMs / toMs are millisecond
 * timestamps; both inclusive at the day boundary.
 */
export async function getAgentSla(fromMs, toMs) {
  const fromIso = new Date(dayStart(fromMs)).toISOString().slice(0, 10);
  const toIso = new Date(dayStart(toMs)).toISOString().slice(0, 10);
  const { rows } = await pool.query(
    `SELECT s.user_id, s.date,
            s.first_response_avg_ms, s.resolution_avg_ms,
            s.chats_claimed, s.chats_resolved, s.messages_sent,
            COALESCE(he.name, au.username) AS user_name,
            au.role
       FROM agent_sla_daily s
       LEFT JOIN auth_users au ON au.id = s.user_id
       LEFT JOIN hr_employees he ON he.user_id = s.user_id
      WHERE s.date >= $1::date AND s.date <= $2::date
      ORDER BY s.date ASC, s.user_id ASC`,
    [fromIso, toIso]
  );
  return rows.map((r) => ({
    userId: r.user_id,
    userName: r.user_name || null,
    role: r.role || null,
    date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date),
    firstResponseAvgMs: r.first_response_avg_ms ? Number(r.first_response_avg_ms) : null,
    resolutionAvgMs: r.resolution_avg_ms ? Number(r.resolution_avg_ms) : null,
    chatsClaimed: Number(r.chats_claimed) || 0,
    chatsResolved: Number(r.chats_resolved) || 0,
    messagesSent: Number(r.messages_sent) || 0,
  }));
}
