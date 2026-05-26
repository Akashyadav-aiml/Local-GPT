// Customer profile (Phase 2B).
//
// Per-(session,jid) CRM record that survives WhatsApp's address-book
// resets. Lets any agent see who the customer is, their company, custom
// fields, and the first interaction date — context that's lost when only
// relying on the contact's WhatsApp profile name.
//
//   GET   /api/wa/company/profiles/:jid    — read (or {} if not yet set)
//   PUT   /api/wa/company/profiles/:jid    — upsert (admin+operator)
//   DELETE /api/wa/company/profiles/:jid   — admin only

import express from "express";

import { requireAuth } from "../middleware/requireAuth.js";
import { requireCsrf } from "../middleware/requireCsrf.js";
import { requireRole } from "../middleware/requireRole.js";
import { asyncRoute } from "../util/httpError.js";

import { pool } from "../../db.js";
import { getCompanySession } from "./db.js";

const router = express.Router();

async function loadCompanySession(req, res, next) {
  try {
    const sess = await getCompanySession();
    if (!sess) return res.status(503).json({ error: "company WhatsApp not paired" });
    req.companySession = sess;
    next();
  } catch (e) {
    next(e);
  }
}

function rowToApi(r) {
  if (!r) return null;
  return {
    jid: r.jid,
    displayName: r.display_name || null,
    company: r.company || null,
    email: r.email || null,
    customFields:
      r.custom_fields && typeof r.custom_fields === "object" ? r.custom_fields : {},
    firstSeenAt: r.first_seen_at ? Number(r.first_seen_at) : null,
    updatedBy: r.updated_by ?? null,
    updatedAt: r.updated_at ? Number(r.updated_at) : null,
  };
}

router.get(
  "/:jid",
  requireAuth(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const { rows } = await pool.query(
      `SELECT * FROM customer_profiles WHERE session_id = $1 AND jid = $2`,
      [req.companySession.id, req.params.jid]
    );
    res.json(rowToApi(rows[0]) || {});
  })
);

router.put(
  "/:jid",
  requireAuth(),
  requireRole("admin", "operator"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    const body = req.body || {};
    const jid = String(req.params.jid).slice(0, 200);
    // Lookup first_seen_at from messages table on first write so the
    // profile carries the date of the customer's very first message.
    let firstSeen = null;
    try {
      const r = await pool.query(
        `SELECT COALESCE(MIN(ts), 0)::bigint AS m
           FROM messages WHERE session_id = $1 AND chat_id = $2`,
        [req.companySession.id, jid]
      );
      firstSeen = Number(r.rows[0]?.m) || null;
    } catch {}
    const now = Date.now();
    const customFields =
      typeof body.customFields === "object" && body.customFields !== null
        ? body.customFields
        : {};
    const { rows } = await pool.query(
      `INSERT INTO customer_profiles
         (session_id, jid, display_name, company, email, custom_fields,
          first_seen_at, updated_by, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       ON CONFLICT (session_id, jid) DO UPDATE SET
         display_name  = COALESCE(EXCLUDED.display_name, customer_profiles.display_name),
         company       = EXCLUDED.company,
         email         = EXCLUDED.email,
         custom_fields = EXCLUDED.custom_fields,
         first_seen_at = COALESCE(customer_profiles.first_seen_at, EXCLUDED.first_seen_at),
         updated_by    = EXCLUDED.updated_by,
         updated_at    = EXCLUDED.updated_at
       RETURNING *`,
      [
        req.companySession.id,
        jid,
        body.displayName ? String(body.displayName).slice(0, 200) : null,
        body.company ? String(body.company).slice(0, 200) : null,
        body.email ? String(body.email).slice(0, 200) : null,
        JSON.stringify(customFields),
        firstSeen,
        req.user.id,
        now,
      ]
    );
    res.json(rowToApi(rows[0]));
  })
);

router.delete(
  "/:jid",
  requireAuth(),
  requireRole("admin"),
  requireCsrf(),
  loadCompanySession,
  asyncRoute(async (req, res) => {
    await pool.query(
      `DELETE FROM customer_profiles WHERE session_id = $1 AND jid = $2`,
      [req.companySession.id, req.params.jid]
    );
    res.json({ ok: true });
  })
);

export default router;
