import { getPool } from "./db.js";
import { clientIp } from "../util/clientIp.js";
import { logger } from "../util/logger.js";

export async function audit({
  eventType,
  actorUserId = null,
  actorUsername = null,
  targetUserId = null,
  targetUsername = null,
  sourceIp = null,
  outcome = "success",
  detail = null,
}) {
  try {
    await getPool().query(
      `INSERT INTO audit_log
         (ts, event_type, actor_user_id, actor_username, target_user_id, target_username,
          source_ip, outcome, detail_json)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        Date.now(),
        eventType,
        actorUserId,
        actorUsername,
        targetUserId,
        targetUsername,
        sourceIp,
        outcome,
        detail ? JSON.stringify(detail) : null,
      ]
    );
  } catch (e) {
    logger.error({ event: eventType, err: e?.message }, "audit_write_failed");
  }
}

export function ipOf(req) {
  return clientIp(req);
}
