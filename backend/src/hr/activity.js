import { getPool } from "../auth/db.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hr_activity_log (
  id        BIGSERIAL PRIMARY KEY,
  user_id   INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  ts        BIGINT NOT NULL,
  kind      TEXT NOT NULL,
  detail    JSONB
);
CREATE INDEX IF NOT EXISTS ix_hr_activity_user_ts
  ON hr_activity_log (user_id, ts DESC);
CREATE INDEX IF NOT EXISTS ix_hr_activity_kind_ts
  ON hr_activity_log (kind, ts DESC);
`;

export async function initActivitySchema() {
  await getPool().query(SCHEMA_SQL);
}

/**
 * Record a WhatsApp send / employee work event.
 * kind examples: "message.text.sent", "message.media.sent".
 * detail is JSON-serializable.
 * Best-effort: errors logged, never thrown into the caller's path.
 */
export async function recordActivity({ userId, kind, detail = null, ts = Date.now() }) {
  try {
    const { rows } = await getPool().query(
      `INSERT INTO hr_activity_log (user_id, ts, kind, detail)
       VALUES ($1, $2, $3, $4)
       RETURNING id, user_id, ts, kind, detail`,
      [userId, ts, kind, detail ? JSON.stringify(detail) : null]
    );
    const r = rows[0];
    return {
      id: Number(r.id),
      user_id: r.user_id,
      ts: Number(r.ts),
      kind: r.kind,
      detail: r.detail || null,
    };
  } catch (e) {
    console.error("recordActivity fail:", e.message);
    return null;
  }
}

export async function listForUser(userId, { sinceMs, limit = 200 } = {}) {
  const params = [userId];
  const where = [`user_id = $1`];
  if (sinceMs) {
    params.push(sinceMs);
    where.push(`ts >= $${params.length}`);
  }
  const lim = Math.min(Number(limit) || 200, 1000);
  const { rows } = await getPool().query(
    `SELECT id, user_id, ts, kind, detail
       FROM hr_activity_log
      WHERE ${where.join(" AND ")}
      ORDER BY ts DESC
      LIMIT ${lim}`,
    params
  );
  return rows.map((r) => ({
    id: Number(r.id),
    user_id: r.user_id,
    ts: Number(r.ts),
    kind: r.kind,
    detail: r.detail || null,
  }));
}

/**
 * Aggregates for a single user:
 *   messagesSentToday, messagesSentWeek (text + media)
 *   bySource: { text, media } counts in last 7 days
 *   eventsLast7Days (count from hr_activity_log)
 *   lastSendAt (BIGINT or null)
 */
export async function aggregatesForUser(userId) {
  const p = getPool();
  const now = Date.now();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const dayMs = startOfDay.getTime();
  const weekMs = now - 7 * 24 * 60 * 60 * 1000;

  const messageKinds = ["message.text.sent", "message.media.sent"];

  const [today, week, bySource, last, total7] = await Promise.all([
    p.query(
      `SELECT COUNT(*)::int AS n FROM hr_activity_log
        WHERE user_id = $1 AND kind = ANY($2) AND ts >= $3`,
      [userId, messageKinds, dayMs]
    ),
    p.query(
      `SELECT COUNT(*)::int AS n FROM hr_activity_log
        WHERE user_id = $1 AND kind = ANY($2) AND ts >= $3`,
      [userId, messageKinds, weekMs]
    ),
    p.query(
      `SELECT kind, COUNT(*)::int AS n FROM hr_activity_log
        WHERE user_id = $1 AND kind = ANY($2) AND ts >= $3
        GROUP BY kind`,
      [userId, messageKinds, weekMs]
    ),
    p.query(
      `SELECT MAX(ts) AS ts FROM hr_activity_log
        WHERE user_id = $1 AND kind = ANY($2)`,
      [userId, messageKinds]
    ),
    p.query(
      `SELECT COUNT(*)::int AS n FROM hr_activity_log
        WHERE user_id = $1 AND ts >= $2`,
      [userId, weekMs]
    ),
  ]);

  const sourceCounts = { text: 0, media: 0 };
  for (const r of bySource.rows) {
    if (r.kind === "message.text.sent") sourceCounts.text = r.n;
    if (r.kind === "message.media.sent") sourceCounts.media = r.n;
  }

  return {
    messagesSentToday: today.rows[0]?.n || 0,
    messagesSentWeek: week.rows[0]?.n || 0,
    bySource: sourceCounts,
    eventsLast7Days: total7.rows[0]?.n || 0,
    lastSendAt: last.rows[0]?.ts ? Number(last.rows[0].ts) : null,
  };
}

/**
 * Online minutes today derived from user_presence_log.
 * Sums (ended_at − started_at) for status='online' rows that overlap [startOfDay, now].
 * Open rows (ended_at IS NULL) use now as the end.
 */
export async function onlineMinutesToday(userId) {
  const now = Date.now();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const dayMs = startOfDay.getTime();
  const { rows } = await getPool().query(
    `SELECT started_at, COALESCE(ended_at, $3::bigint) AS ended_at
       FROM user_presence_log
      WHERE user_id = $1
        AND status  = 'online'
        AND COALESCE(ended_at, $3::bigint) >= $2`,
    [userId, dayMs, now]
  );
  let ms = 0;
  for (const r of rows) {
    const s = Math.max(Number(r.started_at), dayMs);
    const e = Math.min(Number(r.ended_at), now);
    if (e > s) ms += e - s;
  }
  return Math.round(ms / 60000);
}
