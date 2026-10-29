import { getPool } from "../auth/db.js";

const VALID_STATUSES = new Set(["online", "away", "offline"]);

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS user_presence (
  user_id    INTEGER PRIMARY KEY REFERENCES auth_users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('online','away','offline')),
  since      BIGINT NOT NULL,
  last_seen  BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_user_presence_status_since
  ON user_presence (status, since DESC);

CREATE TABLE IF NOT EXISTS user_presence_log (
  id         BIGSERIAL PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  status     TEXT NOT NULL CHECK (status IN ('online','away','offline')),
  started_at BIGINT NOT NULL,
  ended_at   BIGINT,
  source     TEXT
);
CREATE INDEX IF NOT EXISTS ix_user_presence_log_user_started
  ON user_presence_log (user_id, started_at DESC);
CREATE INDEX IF NOT EXISTS ix_user_presence_log_open
  ON user_presence_log (user_id) WHERE ended_at IS NULL;
`;

export function isValidStatus(s) {
  return VALID_STATUSES.has(s);
}

export async function initPresenceSchema() {
  const p = getPool();
  await p.query(SCHEMA_SQL);
  // Close any log rows left open by a previous crash/restart.
  const now = Date.now();
  await p.query(
    `UPDATE user_presence_log
        SET ended_at = $1, source = COALESCE(source, '') || ':server-restart'
      WHERE ended_at IS NULL`,
    [now]
  );
  // Force every presence row to offline at boot — sockets will flip back to online on reconnect.
  await p.query(
    `UPDATE user_presence
        SET status = 'offline', since = $1, updated_at = $1
      WHERE status <> 'offline'`,
    [now]
  );
}

/**
 * Transition a user's presence.
 * - Closes the currently-open log row.
 * - Inserts a fresh log row.
 * - Upserts the user_presence summary.
 * Returns the new presence row.
 */
export async function setStatus(userId, status, source = null) {
  if (!isValidStatus(status)) throw new Error(`invalid status: ${status}`);
  const p = getPool();
  const now = Date.now();
  const client = await p.connect();
  try {
    await client.query("BEGIN");

    // Look at current state to avoid no-op churn.
    const cur = await client.query(
      `SELECT status, since FROM user_presence WHERE user_id = $1 FOR UPDATE`,
      [userId]
    );
    const same = cur.rows[0]?.status === status;

    if (!same) {
      await client.query(
        `UPDATE user_presence_log
            SET ended_at = $1
          WHERE user_id = $2 AND ended_at IS NULL`,
        [now, userId]
      );
      await client.query(
        `INSERT INTO user_presence_log (user_id, status, started_at, source)
         VALUES ($1, $2, $3, $4)`,
        [userId, status, now, source]
      );
    }

    await client.query(
      `INSERT INTO user_presence (user_id, status, since, last_seen, updated_at)
       VALUES ($1, $2, $3, $3, $3)
       ON CONFLICT (user_id) DO UPDATE
         SET status     = EXCLUDED.status,
             since      = CASE WHEN user_presence.status = EXCLUDED.status
                               THEN user_presence.since
                               ELSE EXCLUDED.since
                          END,
             last_seen  = EXCLUDED.last_seen,
             updated_at = EXCLUDED.updated_at`,
      [userId, status, now]
    );

    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }

  return getMyPresence(userId);
}

/** Set last_seen to `at` (default now), e.g. an idle user's last input. */
export async function touchLastSeen(userId, at = Date.now()) {
  await getPool().query(
    `UPDATE user_presence SET last_seen = $1, updated_at = $3 WHERE user_id = $2`,
    [at, userId, Date.now()]
  );
}

export async function getMyPresence(userId) {
  const { rows } = await getPool().query(
    `SELECT user_id, status, since, last_seen, updated_at
       FROM user_presence WHERE user_id = $1`,
    [userId]
  );
  // The deliberate Online/Offline choice (toggle only) — drives the toggle
  // button's displayed state and the notification gate, independent of the
  // socket-driven `status` above. null when the user has never toggled.
  const manual_status = await getManualStatus(userId);
  const r = rows[0];
  if (!r) {
    return {
      user_id: userId,
      status: "offline",
      manual_status,
      since: null,
      last_seen: null,
      updated_at: null,
    };
  }
  return {
    user_id: r.user_id,
    status: r.status,
    manual_status,
    since: Number(r.since),
    last_seen: Number(r.last_seen),
    updated_at: Number(r.updated_at),
  };
}

/**
 * The user's last MANUAL Online/Offline choice — the toggle button only
 * (`POST /api/presence/me` → setStatus(…, "manual")). Read from the audit log
 * so it is completely independent of automatic socket-connect / socket-disconnect
 * presence churn: those events update `user_presence.status` for the IM-style
 * "who's connected" display, but they must NOT influence notification delivery.
 *
 * `source LIKE '%manual%'` is the exact predicate already used by getAllPresence's
 * `last_manual` CTE (it also matches a 'manual:server-restart'-suffixed row left
 * by a boot, so a restart never erases the choice).
 *
 *   returns "online" | "offline" | "away"  — the latest manual toggle status
 *   returns null                           — the user has never toggled
 *
 * @param {number} userId
 * @returns {Promise<"online"|"offline"|"away"|null>}
 */
export async function getManualStatus(userId) {
  if (!userId) return null;
  try {
    const { rows } = await getPool().query(
      `SELECT status FROM user_presence_log
        WHERE user_id = $1 AND source LIKE '%manual%'
        ORDER BY started_at DESC
        LIMIT 1`,
      [userId]
    );
    return rows[0]?.status || null;
  } catch {
    return null;
  }
}

/**
 * Notification-eligibility gate — the single decision point for "is this user
 * allowed to receive ANY notification right now?".
 *
 * Driven ONLY by the employee's manual Online/Offline toggle (via
 * getManualStatus). Socket-connect / socket-disconnect are ignored entirely, so:
 *   • an employee who toggled "online" receives FCM + Web Push even when the
 *     app is fully closed (a socket-disconnect can't silence them), and
 *   • an employee who toggled "offline" receives nothing regardless of app
 *     state (a socket reconnect can't re-enable them).
 *
 *   manual "offline"            → false  (block FCM, Web Push, in-app alert)
 *   manual "online"/"away"      → true
 *   never toggled (null)        → true   (eligible by default — online)
 *
 * No caching: reads the live log so a toggle takes effect on the very next
 * message. Fails OPEN (returns true) on a DB error — a transient blip must
 * never silently swallow a real alert (degraded > silent), matching the rest
 * of the notification fan-out.
 *
 * @param {number} userId
 * @returns {Promise<boolean>}
 */
export async function canReceiveNotifications(userId) {
  if (!userId) return false;
  const manual = await getManualStatus(userId);
  return manual !== "offline"; // null (never toggled) or online/away → eligible
}

/**
 * Admin overview: every auth user joined with their (optional) presence + HR info.
 * Each row carries the user's online-time totals for today and the rolling 7-day
 * window so the admin presence table can show "how active they were".
 */
export async function getAllPresence() {
  const now = Date.now();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const dayMs = startOfDay.getTime();
  const weekMs = now - 7 * 24 * 60 * 60 * 1000;

  const { rows } = await getPool().query(
    `WITH today_online AS (
       SELECT user_id,
              SUM(
                LEAST(COALESCE(ended_at, $1::bigint), $1::bigint)
                - GREATEST(started_at, $2::bigint)
              )::bigint AS ms
         FROM user_presence_log
        WHERE status = 'online'
          AND COALESCE(ended_at, $1::bigint) >= $2::bigint
        GROUP BY user_id
     ),
     week_online AS (
       SELECT user_id,
              SUM(
                LEAST(COALESCE(ended_at, $1::bigint), $1::bigint)
                - GREATEST(started_at, $3::bigint)
              )::bigint AS ms
         FROM user_presence_log
        WHERE status = 'online'
          AND COALESCE(ended_at, $1::bigint) >= $3::bigint
        GROUP BY user_id
     ),
     last_manual AS (
       SELECT DISTINCT ON (user_id)
              user_id,
              status      AS toggle_status,
              started_at  AS toggle_at
         FROM user_presence_log
        WHERE source LIKE '%manual%'
        ORDER BY user_id, started_at DESC
     )
     SELECT
        u.id           AS user_id,
        u.username,
        u.role,
        u.enabled,
        e.name         AS employee_name,
        e.job_title,
        e.department_id,
        d.name         AS department_name,
        e.photo_url,
        COALESCE(p.status, 'offline')                      AS status,
        p.since,
        p.last_seen,
        p.updated_at,
        COALESCE(t.ms, 0)::bigint                          AS online_ms_today,
        COALESCE(w.ms, 0)::bigint                          AS online_ms_week,
        lm.toggle_status                                   AS last_toggle_status,
        lm.toggle_at                                       AS last_toggle_at
       FROM auth_users u
       LEFT JOIN user_presence p ON p.user_id = u.id
       LEFT JOIN hr_employees  e ON e.user_id = u.id
       LEFT JOIN hr_departments d ON d.id = e.department_id
       LEFT JOIN today_online  t ON t.user_id = u.id
       LEFT JOIN week_online   w ON w.user_id = u.id
       LEFT JOIN last_manual   lm ON lm.user_id = u.id
      WHERE u.deleted_at IS NULL
      ORDER BY (COALESCE(p.status, 'offline') = 'online') DESC,
               (COALESCE(p.status, 'offline') = 'away')   DESC,
               u.username ASC`,
    [now, dayMs, weekMs]
  );

  // Add the user's still-open online segment (Postgres only knows about
  // closed log rows + the segment that started before this query). Add
  // (now - max(started_at, dayMs)) for users currently online whose row
  // is still open in user_presence_log.
  // Simpler: trust the SQL when ended_at IS NULL — we already coalesce to
  // $now above, so the open segment is included. No extra work needed.

  return rows.map((r) => {
    const todayMs = Number(r.online_ms_today) || 0;
    const weekMs = Number(r.online_ms_week) || 0;
    return {
      user_id: r.user_id,
      username: r.username,
      role: r.role,
      enabled: r.enabled,
      employee_name: r.employee_name,
      job_title: r.job_title,
      department_id: r.department_id,
      department_name: r.department_name,
      photo_url: r.photo_url,
      status: r.status,
      since: r.since != null ? Number(r.since) : null,
      last_seen: r.last_seen != null ? Number(r.last_seen) : null,
      updated_at: r.updated_at != null ? Number(r.updated_at) : null,
      online_minutes_today: Math.round(todayMs / 60000),
      online_minutes_week: Math.round(weekMs / 60000),
      last_toggle_status: r.last_toggle_status || null,
      last_toggle_at: r.last_toggle_at != null ? Number(r.last_toggle_at) : null,
    };
  });
}

export async function getPresenceLog(userId, { from, to, limit } = {}) {
  const params = [userId];
  const where = [`user_id = $1`];
  if (from) {
    params.push(from);
    where.push(`started_at >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    where.push(`started_at <= $${params.length}`);
  }
  const lim = Math.min(Number(limit) || 200, 1000);
  const { rows } = await getPool().query(
    `SELECT id, user_id, status, started_at, ended_at, source
       FROM user_presence_log
      WHERE ${where.join(" AND ")}
      ORDER BY started_at DESC
      LIMIT ${lim}`,
    params
  );
  return rows.map((r) => ({
    id: Number(r.id),
    user_id: r.user_id,
    status: r.status,
    started_at: Number(r.started_at),
    ended_at: r.ended_at != null ? Number(r.ended_at) : null,
    source: r.source,
  }));
}

/**
 * Delete log rows whose started_at is older than (now - ageMs).
 * Returns the row count purged.
 */
export async function pruneOlderThan(ageMs) {
  const cutoff = Date.now() - ageMs;
  const { rowCount } = await getPool().query(
    `DELETE FROM user_presence_log WHERE started_at < $1 AND ended_at IS NOT NULL`,
    [cutoff]
  );
  return rowCount;
}
