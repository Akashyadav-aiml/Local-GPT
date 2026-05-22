import { getPool } from "./db.js";

const WINDOW_MS = 15 * 60 * 1000;
const THRESHOLD = 10;
const COOLOFF_MS = 15 * 60 * 1000;

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 5;

export async function recordAttempt({ usernameLc, sourceIp, success }) {
  await getPool().query(
    `INSERT INTO auth_login_attempts (username_lc, source_ip, success, attempted_at)
     VALUES ($1,$2,$3,$4)`,
    [usernameLc, sourceIp || null, !!success, Date.now()]
  );
}

export async function isLockedOut(usernameLc) {
  const since = Date.now() - WINDOW_MS;
  const { rows } = await getPool().query(
    `SELECT COUNT(*)::int AS n
       FROM auth_login_attempts
      WHERE username_lc = $1
        AND success = FALSE
        AND attempted_at > $2`,
    [usernameLc, since]
  );
  const fails = rows[0]?.n || 0;
  if (fails < THRESHOLD) return false;
  const { rows: recent } = await getPool().query(
    `SELECT attempted_at FROM auth_login_attempts
      WHERE username_lc = $1 AND success = FALSE
      ORDER BY attempted_at DESC LIMIT 1`,
    [usernameLc]
  );
  const last = Number(recent[0]?.attempted_at || 0);
  return Date.now() - last < COOLOFF_MS;
}

export async function isRateLimited({ usernameLc, sourceIp }) {
  const since = Date.now() - RATE_WINDOW_MS;
  const p = getPool();
  const [byUser, byIp] = await Promise.all([
    p.query(
      `SELECT COUNT(*)::int AS n FROM auth_login_attempts
        WHERE username_lc = $1 AND attempted_at > $2`,
      [usernameLc, since]
    ),
    sourceIp
      ? p.query(
          `SELECT COUNT(*)::int AS n FROM auth_login_attempts
            WHERE source_ip = $1 AND attempted_at > $2`,
          [sourceIp, since]
        )
      : Promise.resolve({ rows: [{ n: 0 }] }),
  ]);
  return (byUser.rows[0]?.n || 0) >= RATE_MAX || (byIp.rows[0]?.n || 0) >= RATE_MAX;
}
