import crypto from "crypto";
import { pool } from "../../db.js";

const SKIP_DB = !pool;

/**
 * Session storage for multi-tenant WhatsApp pairings.
 *
 *   - One row per WhatsApp account paired to a portal user.
 *   - id is a 22-char URL-safe random string (nanoid-equivalent). It's the
 *     namespace for everything chat/message/contact-shaped that this account
 *     owns, and the suffix on the on-disk Baileys auth directory.
 *   - Multiple sessions per user are allowed (one user can pair two phones).
 *     The UI picks an "active" session per browser; the server doesn't enforce
 *     a single-active rule because nothing breaks if two are connected at once.
 */

function newSessionId() {
  // 16 random bytes → 22 base64url chars. Avoids the +/= triplet so the value
  // is safe in URLs, log lines, and filesystem paths without escaping.
  return crypto.randomBytes(16).toString("base64url");
}

export async function initWhatsAppSessionSchema() {
  if (SKIP_DB) return;
  // Users table is `auth_users` in this codebase (defined in
  // src/auth/db.js#SCHEMA_SQL). FK target uses the actual table name —
  // a previous version of this migration referenced `users(id)` and crashed
  // on first boot with `relation "users" does not exist`.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS whatsapp_sessions (
      id                TEXT PRIMARY KEY,
      owner_user_id     INTEGER NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      label             TEXT,
      status            TEXT NOT NULL DEFAULT 'pending',
      phone_number      TEXT,
      created_at        BIGINT NOT NULL,
      updated_at        BIGINT NOT NULL,
      last_connected_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS idx_wa_sessions_owner
      ON whatsapp_sessions (owner_user_id);
    CREATE INDEX IF NOT EXISTS idx_wa_sessions_status
      ON whatsapp_sessions (status);
  `);
  // Company-default flag — exactly one row may carry this. Enforced by a
  // partial unique index so concurrent INSERTs cannot race-create two
  // company sessions; the second attempt fails and the caller falls back
  // to reading the existing row.
  await pool.query(
    `ALTER TABLE whatsapp_sessions
       ADD COLUMN IF NOT EXISTS is_company_default BOOLEAN NOT NULL DEFAULT FALSE`
  );
  // Device display name — Baileys exposes `sock.user.name` (the WhatsApp
  // profile name of the paired account) after handshake. We mirror it
  // here so the inbox header can render the actual person/business name
  // instead of the user-typeable `label` ("Company WhatsApp" default).
  await pool.query(
    `ALTER TABLE whatsapp_sessions
       ADD COLUMN IF NOT EXISTS device_name TEXT`
  );
  await pool.query(
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_wa_sessions_company_default
       ON whatsapp_sessions ((CASE WHEN is_company_default THEN 1 END))`
  );

  // Group metadata cache. Mirrors Baileys' in-memory NodeCache to disk so a
  // backend restart doesn't lose the participant roster + admin flags. The
  // frontend Group Info drawer reads from here as the source of truth;
  // sessionManager refreshes on every `groups.update` and on-demand when
  // the drawer opens.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS group_metadata (
      session_id    TEXT NOT NULL,
      group_id      TEXT NOT NULL,
      name          TEXT,
      description   TEXT,
      owner         TEXT,
      creation_time BIGINT,
      participants  JSONB DEFAULT '[]'::jsonb,
      updated_at    BIGINT NOT NULL,
      PRIMARY KEY (session_id, group_id)
    );
    CREATE INDEX IF NOT EXISTS idx_group_metadata_session
      ON group_metadata (session_id);
  `);
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'group_metadata_session_fk'
      ) THEN
        ALTER TABLE group_metadata
          ADD CONSTRAINT group_metadata_session_fk
          FOREIGN KEY (session_id) REFERENCES whatsapp_sessions(id) ON DELETE CASCADE;
      END IF;
    END $$;
  `);

  // Persistent audit trail of every history-sync run. The volatile syncState
  // on the in-memory WhatsAppSession is lost on server restart; this table
  // gives us a durable record (when, why, how much), surfaced via /sync route.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wa_sync_logs (
      id              SERIAL PRIMARY KEY,
      session_id      TEXT NOT NULL REFERENCES whatsapp_sessions(id) ON DELETE CASCADE,
      trigger         TEXT NOT NULL,
      started_at      BIGINT NOT NULL,
      ended_at        BIGINT,
      chats_added     INTEGER NOT NULL DEFAULT 0,
      messages_added  INTEGER NOT NULL DEFAULT 0,
      contacts_added  INTEGER NOT NULL DEFAULT 0,
      status          TEXT NOT NULL DEFAULT 'running',
      error           TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_wa_sync_logs_session_started
      ON wa_sync_logs(session_id, started_at DESC);
  `);
}

/**
 * Normalize a Baileys groupMetadata() payload into the shape we store on
 * disk. Strips device-suffixes on participant JIDs so the same human
 * doesn't appear twice when paired from multiple devices.
 */
function normalizeGroupMeta(raw) {
  if (!raw) return null;
  const stripDevice = (jid) => {
    const s = String(jid || "");
    const at = s.indexOf("@");
    if (at < 0) return s;
    const local = s.slice(0, at).split(":")[0];
    return `${local}@${s.slice(at + 1)}`;
  };
  const participants = Array.isArray(raw.participants)
    ? raw.participants
        .filter((p) => p && p.id)
        .map((p) => {
          // The member's phone-number JID. Baileys 7 reports it as
          // `phoneNumber` when the group addresses members by privacy LID
          // (`p.id` = `<lid>@lid`), and as `p.id` itself in phone-addressed
          // groups. This used to read `p.jid`, a field Baileys 7 never sets,
          // so every LID member was stored without a phone: Group Info showed
          // "WhatsApp user ####" with no number, saved name or photo. `p.jid`
          // stays as the last fallback for older payloads.
          const pn = [p.phoneNumber, p.id, p.jid].find(
            (j) => typeof j === "string" && j.endsWith("@s.whatsapp.net")
          );
          return {
            jid: stripDevice(p.id),
            pn: pn ? stripDevice(pn) : null,
            name: p.name || null,
            notify: p.notify || null,
            verifiedName: p.verifiedName || null,
            isAdmin: p.admin === "admin" || p.admin === "superadmin",
            isSuperAdmin: p.admin === "superadmin",
          };
        })
    : [];
  return {
    groupId: raw.id || null,
    name: raw.subject || null,
    description: raw.desc || raw.description || null,
    owner: raw.owner ? stripDevice(raw.owner) : null,
    creationTime: raw.creation
      ? Number(raw.creation) * (Number(raw.creation) < 1e12 ? 1000 : 1)
      : null,
    participants,
  };
}

export async function upsertGroupMetadata(sessionId, raw) {
  if (SKIP_DB || !sessionId || !raw?.id) return null;
  const meta = normalizeGroupMeta(raw);
  if (!meta) return null;
  const now = Date.now();
  await pool.query(
    `INSERT INTO group_metadata
       (session_id, group_id, name, description, owner, creation_time, participants, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (session_id, group_id) DO UPDATE SET
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       owner = EXCLUDED.owner,
       creation_time = COALESCE(EXCLUDED.creation_time, group_metadata.creation_time),
       participants = EXCLUDED.participants,
       updated_at = EXCLUDED.updated_at`,
    [
      sessionId,
      meta.groupId,
      meta.name,
      meta.description,
      meta.owner,
      meta.creationTime,
      JSON.stringify(meta.participants),
      now,
    ]
  );
  return { ...meta, updatedAt: now };
}

export async function getGroupMetadata(sessionId, groupId) {
  if (SKIP_DB || !sessionId || !groupId) return null;
  const { rows } = await pool.query(
    `SELECT group_id, name, description, owner, creation_time, participants, updated_at
       FROM group_metadata
      WHERE session_id = $1 AND group_id = $2`,
    [sessionId, groupId]
  );
  const r = rows[0];
  if (!r) return null;
  return {
    groupId: r.group_id,
    name: r.name,
    description: r.description,
    owner: r.owner,
    creationTime: r.creation_time ? Number(r.creation_time) : null,
    participants: Array.isArray(r.participants) ? r.participants : [],
    updatedAt: Number(r.updated_at),
  };
}

/**
 * Groups a person shares with the company account ("Groups in common" in a
 * 1:1 chat's Contact info). Matches the person's phone JID against each
 * stored roster entry's `pn` / `jid`, plus every privacy LID whose contact row
 * carries the same phone (setContactPhone), so LID-addressed members without
 * a `pn` still count. Only groups that have a chat row are returned, so every
 * row opens. Reads Postgres only; no WhatsApp traffic.
 */
export async function getCommonGroups(sessionId, pnJid) {
  if (SKIP_DB || !sessionId || !pnJid) return [];
  const digits = String(pnJid).split("@")[0].replace(/\D/g, "");
  if (!digits) return [];
  const { rows } = await pool.query(
    `WITH me AS (
       SELECT $2::text AS jid
       UNION
       SELECT jid FROM contacts
        WHERE session_id = $1 AND jid LIKE '%@lid'
          AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') = $3
     )
     SELECT gm.group_id,
            COALESCE(NULLIF(c.name, ''), gm.name) AS name,
            c.avatar_url,
            jsonb_array_length(gm.participants) AS member_count,
            EXISTS (
              SELECT 1 FROM jsonb_array_elements(gm.participants) p
               WHERE (p->>'pn' IN (SELECT jid FROM me) OR p->>'jid' IN (SELECT jid FROM me))
                 AND COALESCE((p->>'isAdmin')::boolean, false)
            ) AS is_admin
       FROM group_metadata gm
       JOIN chats c ON c.session_id = gm.session_id AND c.id = gm.group_id
      WHERE gm.session_id = $1
        AND EXISTS (
              SELECT 1 FROM jsonb_array_elements(gm.participants) p
               WHERE p->>'pn' IN (SELECT jid FROM me) OR p->>'jid' IN (SELECT jid FROM me)
            )
      ORDER BY c.last_ts DESC NULLS LAST, 2`,
    [sessionId, pnJid, digits]
  );
  return rows.map((r) => ({
    groupId: r.group_id,
    name: r.name || null,
    avatarUrl: r.avatar_url || null,
    memberCount: Number(r.member_count) || 0,
    isAdmin: r.is_admin === true,
  }));
}

export async function startSyncLog(sessionId, trigger) {
  if (SKIP_DB || !sessionId) return null;
  const { rows } = await pool.query(
    `INSERT INTO wa_sync_logs (session_id, trigger, started_at)
     VALUES ($1, $2, $3) RETURNING id`,
    [sessionId, trigger || "manual", Date.now()]
  );
  return rows[0]?.id || null;
}

export async function finishSyncLog(logId, { status, chatsAdded, messagesAdded, contactsAdded, error } = {}) {
  if (SKIP_DB || !logId) return;
  await pool.query(
    `UPDATE wa_sync_logs
        SET ended_at = $2,
            status = $3,
            chats_added = COALESCE($4, chats_added),
            messages_added = COALESCE($5, messages_added),
            contacts_added = COALESCE($6, contacts_added),
            error = $7
      WHERE id = $1`,
    [
      logId,
      Date.now(),
      status || "success",
      chatsAdded ?? null,
      messagesAdded ?? null,
      contactsAdded ?? null,
      error || null,
    ]
  );
}

export async function recentSyncLogs(sessionId, limit = 10) {
  if (SKIP_DB || !sessionId) return [];
  const { rows } = await pool.query(
    `SELECT id, trigger, started_at, ended_at, chats_added, messages_added,
            contacts_added, status, error
       FROM wa_sync_logs
      WHERE session_id = $1
      ORDER BY started_at DESC
      LIMIT $2`,
    [sessionId, Math.min(Math.max(limit, 1), 100)]
  );
  return rows.map((r) => ({
    id: r.id,
    trigger: r.trigger,
    startedAt: Number(r.started_at),
    endedAt: r.ended_at ? Number(r.ended_at) : null,
    chatsAdded: r.chats_added,
    messagesAdded: r.messages_added,
    contactsAdded: r.contacts_added,
    status: r.status,
    error: r.error,
  }));
}

/**
 * Hard-overwrite the stored phone for a session (bypasses COALESCE behavior
 * in updateSessionStatus). Used by the identity-change purge path so the
 * row reflects the freshly paired phone.
 */
export async function setSessionPhone(sessionId, phoneNumber) {
  if (SKIP_DB || !sessionId) return;
  await pool.query(
    `UPDATE whatsapp_sessions
        SET phone_number = $2, updated_at = $3
      WHERE id = $1`,
    [sessionId, phoneNumber || null, Date.now()]
  );
}

/**
 * Persist the connected device's WhatsApp profile name (sock.user.name).
 * Surfaced in the inbox header so users see the actual account name
 * instead of just the phone digits.
 */
export async function setSessionDeviceName(sessionId, deviceName) {
  if (SKIP_DB || !sessionId) return;
  await pool.query(
    `UPDATE whatsapp_sessions
        SET device_name = $2, updated_at = $3
      WHERE id = $1`,
    [sessionId, deviceName || null, Date.now()]
  );
}

/**
 * Clear the per-chat technical state a previous WhatsApp account left on this
 * session: group member lists, message secrets (edit decryption keys), chat
 * locks, per-user pin/archive/mute rows and custom chat lists. Run only when a DIFFERENT phone
 * pairs onto the session, alongside purgeSessionData (chats/messages/contacts).
 * Business data — internal notes, chat tags, customer profiles, Forex News
 * targets — is deliberately kept. Each table is cleared independently so one
 * failure cannot leave the others behind; returns the tables that failed so the
 * caller can log them.
 */
export async function purgePriorAccountState(sessionId) {
  if (SKIP_DB || !sessionId) return [];
  const failed = [];
  for (const table of [
    "group_metadata",
    "wa_message_secrets",
    "conversation_locks",
    "chat_user_prefs",
    "chat_lists",
  ]) {
    try {
      await pool.query(`DELETE FROM ${table} WHERE session_id = $1`, [sessionId]);
    } catch (e) {
      failed.push({ table, err: e?.message });
    }
  }
  return failed;
}

/**
 * Return the company default session, creating one owned by the given
 * admin if no row carries the flag yet. Caller passes `null` when the
 * acting user is not an admin — in that case we return the existing
 * row or null (we never auto-create on behalf of a non-admin).
 */
export async function getOrCreateCompanySession(adminUserId) {
  if (SKIP_DB) {
    return {
      id: "company-skip-db",
      ownerUserId: adminUserId || 0,
      label: "Company WhatsApp",
      status: "pending",
      phoneNumber: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastConnectedAt: null,
      isCompanyDefault: true,
    };
  }
  const existing = await pool.query(
    `SELECT id, owner_user_id, label, status, phone_number, device_name,
            created_at, updated_at, last_connected_at, is_company_default
     FROM whatsapp_sessions
     WHERE is_company_default = TRUE
     LIMIT 1`
  );
  if (existing.rows[0]) return rowToSession(existing.rows[0]);
  if (!adminUserId) return null;

  const id = "company-" + Date.now().toString(36);
  const now = Date.now();
  try {
    await pool.query(
      `INSERT INTO whatsapp_sessions
         (id, owner_user_id, label, status, created_at, updated_at, is_company_default)
       VALUES ($1, $2, 'Company WhatsApp', 'pending', $3, $3, TRUE)`,
      [id, adminUserId, now]
    );
  } catch {
    // Race: another request inserted concurrently. Re-read and return.
    const retry = await pool.query(
      `SELECT id, owner_user_id, label, status, phone_number, device_name,
              created_at, updated_at, last_connected_at, is_company_default
       FROM whatsapp_sessions WHERE is_company_default = TRUE LIMIT 1`
    );
    if (retry.rows[0]) return rowToSession(retry.rows[0]);
    throw new Error("could not create company session");
  }
  const created = await pool.query(
    `SELECT id, owner_user_id, label, status, phone_number,
            created_at, updated_at, last_connected_at, is_company_default
     FROM whatsapp_sessions WHERE id = $1`,
    [id]
  );
  return rowToSession(created.rows[0]);
}

export async function getCompanySession() {
  if (SKIP_DB) return null;
  const { rows } = await pool.query(
    `SELECT id, owner_user_id, label, status, phone_number, device_name,
            created_at, updated_at, last_connected_at, is_company_default
     FROM whatsapp_sessions WHERE is_company_default = TRUE LIMIT 1`
  );
  return rows[0] ? rowToSession(rows[0]) : null;
}

export async function listSessionsForUser(userId) {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `SELECT id, owner_user_id, label, status, phone_number, device_name,
            created_at, updated_at, last_connected_at
     FROM whatsapp_sessions
     WHERE owner_user_id = $1
     ORDER BY created_at ASC`,
    [userId]
  );
  return rows.map(rowToSession);
}

export async function listAllSessions() {
  if (SKIP_DB) return [];
  const { rows } = await pool.query(
    `SELECT id, owner_user_id, label, status, phone_number, device_name,
            created_at, updated_at, last_connected_at
     FROM whatsapp_sessions
     ORDER BY created_at ASC`
  );
  return rows.map(rowToSession);
}

export async function getSession(sessionId) {
  if (SKIP_DB || !sessionId) return null;
  const { rows } = await pool.query(
    `SELECT id, owner_user_id, label, status, phone_number, device_name,
            created_at, updated_at, last_connected_at
     FROM whatsapp_sessions
     WHERE id = $1`,
    [sessionId]
  );
  return rows[0] ? rowToSession(rows[0]) : null;
}

export async function createSession({ userId, label }) {
  const id = newSessionId();
  const now = Date.now();
  if (SKIP_DB) {
    return {
      id,
      ownerUserId: userId,
      label: label || null,
      status: "pending",
      phoneNumber: null,
      createdAt: now,
      updatedAt: now,
      lastConnectedAt: null,
    };
  }
  await pool.query(
    `INSERT INTO whatsapp_sessions (id, owner_user_id, label, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'pending', $4, $4)`,
    [id, userId, label || null, now]
  );
  return getSession(id);
}

export async function updateSessionStatus(sessionId, status, extras = {}) {
  if (SKIP_DB || !sessionId) return null;
  const now = Date.now();
  const lastConnected = status === "connected" ? now : null;
  const { rows } = await pool.query(
    `UPDATE whatsapp_sessions
       SET status = $2,
           phone_number = COALESCE($3, phone_number),
           last_connected_at = COALESCE($4, last_connected_at),
           updated_at = $5
     WHERE id = $1
     RETURNING id, owner_user_id, label, status, phone_number, device_name,
               created_at, updated_at, last_connected_at`,
    [sessionId, status, extras.phoneNumber || null, lastConnected, now]
  );
  return rows[0] ? rowToSession(rows[0]) : null;
}

export async function deleteSession(sessionId) {
  if (SKIP_DB || !sessionId) return false;
  // ON DELETE CASCADE on chats.session_id / messages.session_id wipes all
  // related data atomically — no orphan rows.
  const { rowCount } = await pool.query(
    `DELETE FROM whatsapp_sessions WHERE id = $1`,
    [sessionId]
  );
  return rowCount > 0;
}

export async function isSessionOwner(sessionId, userId) {
  if (!sessionId || !userId) return false;
  if (SKIP_DB) return true;
  const { rows } = await pool.query(
    `SELECT owner_user_id FROM whatsapp_sessions WHERE id = $1`,
    [sessionId]
  );
  if (!rows.length) return false;
  return rows[0].owner_user_id === userId;
}

function rowToSession(r) {
  return {
    id: r.id,
    ownerUserId: r.owner_user_id,
    label: r.label || null,
    status: r.status,
    phoneNumber: r.phone_number || null,
    deviceName: r.device_name || null,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    lastConnectedAt: r.last_connected_at ? Number(r.last_connected_at) : null,
    isCompanyDefault: !!r.is_company_default,
  };
}

// Admin custom-name override for a GROUP MEMBER, keyed by the participant's
// own JID — either their phone JID (@s.whatsapp.net) OR their privacy LID
// (@lid). Additive sibling of setContactCustomName (backend/db.js), which only
// accepts phone JIDs; group members frequently exist ONLY as a LID (no resolved
// phone) until they message, and the admin needs to label them before that.
// Rejects @g.us (group subjects are WhatsApp-owned). The member list and chat
// bubbles both lead their COALESCE with custom_name, so the label surfaces in
// both. Strips control chars only — full Unicode (Hindi, emoji) is preserved
// (this deployment's DB is UTF8). Mirrors setContactCustomName's insert shape.
export async function setMemberCustomName(sessionId, jid, customName, updatedBy) {
  if (SKIP_DB || !sessionId) return false;
  if (!jid || typeof jid !== "string") return false;
  if (jid.endsWith("@g.us")) return false;
  if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) return false;
  const cleaned =
    typeof customName === "string"
      ? customName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200)
      : "";
  const value = cleaned === "" ? null : cleaned;
  const phone = jid.endsWith("@s.whatsapp.net") ? jid.split("@")[0] : null;
  await pool.query(
    `INSERT INTO contacts (session_id, jid, custom_name, updated_by, phone, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (session_id, jid) DO UPDATE SET
       custom_name = EXCLUDED.custom_name,
       updated_by  = EXCLUDED.updated_by,
       phone       = COALESCE(contacts.phone, EXCLUDED.phone),
       updated_at  = EXCLUDED.updated_at`,
    [sessionId, jid, value, updatedBy || null, phone, Date.now()]
  );
  return true;
}

// Boot-load helper: every admin custom_name for this session (phone-JID AND
// LID rows) so a session can re-seed its in-memory _customNames map after a
// restart — keeping the LIVE socket sender name in sync with the REST read
// (which leads its COALESCE with custom_name). Bounded by renamed members.
export async function getAllCustomNames(sessionId) {
  if (SKIP_DB || !sessionId) return [];
  const { rows } = await pool.query(
    `SELECT jid, custom_name FROM contacts
      WHERE session_id = $1
        AND custom_name IS NOT NULL AND custom_name <> ''`,
    [sessionId]
  );
  return rows.map((r) => ({ jid: r.jid, customName: r.custom_name }));
}

/**
 * Every contact that has a REAL saved identity (address-book name, verified
 * name, or notify) — the same columns the read path's COALESCE uses, minus
 * custom_name which getAllCustomNames already covers.
 *
 * Exists because the live message path resolves sender names from in-memory
 * maps that were only ever filled by Baileys `contacts.*` events. After a
 * restart those maps are empty until WhatsApp happens to re-emit a contact, so
 * a live message rendered as "+phone ~pushName" while a REST refetch of the
 * same row showed the saved name. Boot-loading this closes that gap.
 */
export async function getAllSavedNames(sessionId) {
  if (SKIP_DB || !sessionId) return [];
  const { rows } = await pool.query(
    `SELECT jid,
            COALESCE(NULLIF(name, ''), NULLIF(verified_name, ''), NULLIF(notify, '')) AS saved_name
       FROM contacts
      WHERE session_id = $1
        AND COALESCE(NULLIF(name, ''), NULLIF(verified_name, ''), NULLIF(notify, '')) IS NOT NULL`,
    [sessionId]
  );
  return rows.map((r) => ({ jid: r.jid, savedName: r.saved_name }));
}

// Durably record a participant's phone on their contact row. Used to backfill
// the phone for privacy-LID group members once their LID->PN mapping is learned
// from a live message, so the member list keeps showing the number across
// restarts even when WhatsApp's group metadata omits it (see sessionManager
// _cacheLid). Only fills a MISSING phone — never overwrites a known one — and
// no-ops when the contact row does not exist yet.
export async function setContactPhone(sessionId, jid, phone) {
  if (SKIP_DB || !sessionId || !jid || !phone) return false;
  const digits = String(phone).replace(/\D/g, "");
  if (!digits) return false;
  const res = await pool.query(
    `UPDATE contacts SET phone = $3, updated_at = $4
      WHERE session_id = $1 AND jid = $2 AND (phone IS NULL OR phone = '')`,
    [sessionId, jid, digits, Date.now()]
  );
  return (res.rowCount || 0) > 0;
}
