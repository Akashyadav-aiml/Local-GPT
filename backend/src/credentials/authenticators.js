// Authenticator: shared TOTP setup keys (the 2FA codes of company accounts),
// shown as live codes on the Credentials → Authenticator page.
//
// The base32 key is AES-256-GCM encrypted (AAD `authenticator:<id>`). Two
// paths decrypt it, and like the vault's other decrypting paths
// (getCredential, getCredentialVersion, loadCredentialsForExport) each writes
// its audit row before anything is returned (fail closed):
//   - getAuthenticatorCodes() computes the current and next code; the page
//     polls about once a period, so `otp_view` is written at most once per
//     user every VIEW_AUDIT_EVERY_MS instead of on every poll.
//   - shareAuthenticator() is the only path that returns the key itself (as
//     an otpauth:// link, its QR code and text) so someone can add the account
//     to the authenticator app on their phone. `otp_share` on every call.

import QRCode from "qrcode";

import { pool } from "../../db.js";
import { decryptValue, encryptValue } from "./crypto.js";
import { recordAudit } from "./db.js";
import { base32Decode, totpCodes } from "./totp.js";

export const VIEW_AUDIT_EVERY_MS = 10 * 60 * 1000;

const aad = (id) => Buffer.from(`authenticator:${id}`, "utf8");

const SUMMARY_COLS = `a.id, a.name, a.account, a.issuer, a.algorithm, a.digits, a.period, a.section_id, a.updated_at`;

function toSummary(r) {
  return {
    id: r.id,
    name: r.name,
    account: r.account,
    issuer: r.issuer,
    algorithm: r.algorithm,
    digits: Number(r.digits),
    period: Number(r.period),
    sectionId: r.section_id ?? null,
    updatedAt: Number(r.updated_at),
  };
}

function httpError(status, message, code) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/** A section id from a request must name an existing section (row-locked so a delete can't race it). */
async function assertSection(db, sectionId) {
  if (sectionId == null) return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM credential_authenticator_sections WHERE id = $1 FOR SHARE`,
    [sectionId]
  );
  if (!rowCount) throw httpError(400, "That section no longer exists", "section_not_found");
}

async function inTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/**
 * Every live entry with its current code, the next one and when the current
 * one expires (server clock; `now` lets the browser correct its own).
 * An entry whose key can't be decrypted comes back with `code: null`.
 */
export async function getAuthenticatorCodes(actor, ip, { nowMs = Date.now() } = {}) {
  const { rows } = await pool.query(
    `SELECT ${SUMMARY_COLS}, a.secret_encrypted, a.secret_iv, a.secret_tag
       FROM credential_authenticators a
      WHERE a.deleted_at IS NULL
      ORDER BY lower(a.name), lower(a.account), a.id`
  );
  if (rows.length) {
    const { rowCount: seen } = await pool.query(
      `SELECT 1 FROM credential_audit_logs
        WHERE user_id = $1 AND action = 'otp_view' AND created_at > $2
        LIMIT 1`,
      [actor.id, nowMs - VIEW_AUDIT_EVERY_MS]
    );
    if (!seen) {
      await recordAudit(pool, { actor, ip, action: "otp_view", detail: { count: rows.length } });
    }
  }
  const items = rows.map((r) => {
    const base = toSummary(r);
    try {
      const secret = base32Decode(
        decryptValue({ ciphertext: r.secret_encrypted, iv: r.secret_iv, tag: r.secret_tag }, aad(r.id))
      );
      return { ...base, ...totpCodes(secret, { nowMs, period: base.period, digits: base.digits, algorithm: base.algorithm }) };
    } catch {
      return { ...base, code: null, next: null, expiresAt: null };
    }
  });
  const { rows: sections } = await pool.query(
    `SELECT id, name FROM credential_authenticator_sections ORDER BY lower(name)`
  );
  return { now: nowMs, sections, items };
}

/** A label part for an otpauth link: a ':' there would split issuer from account. */
const labelPart = (s) => String(s ?? "").replace(/:/g, " ").replace(/\s+/g, " ").trim();

/**
 * The otpauth:// link an authenticator app reads from a setup QR code. The
 * phone shows the entry under its portal name (the page's "Issuer"), with
 * the account below it when there is one. Each part is percent-encoded
 * (never `+` for a space, which some apps show literally), and the key's own
 * algorithm, digits and period go along, or the phone would make other codes.
 */
export function shareUri({ name, account, algorithm, digits, period }, secret) {
  const title = labelPart(name) || "Account";
  const who = labelPart(account);
  const label = who ? `${encodeURIComponent(title)}:${encodeURIComponent(who)}` : encodeURIComponent(title);
  const params = [
    ["secret", secret],
    // Without an account the label is the title alone; repeating it as the
    // issuer would show "Title (Title)" in Google Authenticator.
    ...(who ? [["issuer", title]] : []),
    ["algorithm", algorithm],
    ["digits", String(digits)],
    ["period", String(period)],
  ];
  return `otpauth://totp/${label}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

/**
 * Share: the live entry's setup key as an otpauth:// link, a QR code of it
 * (PNG data URL) and the base32 text, so someone can add the account to the
 * authenticator app on their own phone. The only path that returns a key:
 * the `otp_share` audit row is written after the key is read and before
 * anything is returned, and a failed insert fails the request.
 * @returns {Promise<null | object>} null when there is no live entry
 */
export async function shareAuthenticator(actor, ip, id) {
  const { rows } = await pool.query(
    `SELECT ${SUMMARY_COLS}, a.secret_encrypted, a.secret_iv, a.secret_tag
       FROM credential_authenticators a
      WHERE a.id = $1 AND a.deleted_at IS NULL`,
    [id]
  );
  const r = rows[0];
  if (!r) return null;
  const entry = toSummary(r);
  let secret;
  try {
    secret = decryptValue({ ciphertext: r.secret_encrypted, iv: r.secret_iv, tag: r.secret_tag }, aad(r.id));
    base32Decode(secret); // throws on a key the codes path couldn't use either
  } catch {
    throw httpError(409, "This account’s key can’t be read. Edit it and enter the key again.", "otp_key_unreadable");
  }
  await recordAudit(pool, { actor, ip, action: "otp_share", authenticatorId: entry.id, detail: { name: entry.name } });
  const uri = shareUri(entry, secret);
  const qr = await QRCode.toDataURL(uri, { margin: 1, width: 240, errorCorrectionLevel: "M" });
  return { ...entry, secret, uri, qr };
}

function sealed(id, secret) {
  const box = encryptValue(secret, aad(id));
  return [box.ciphertext, box.iv, box.tag];
}

/** @param {{ name: string, account: string, sectionId: number | null, key: { secret: string, issuer: string, algorithm: string, digits: number, period: number } }} input */
export async function createAuthenticator(actor, ip, input) {
  return inTransaction(async (db) => {
    // The AAD binds the ciphertext to the row id, so take the id first.
    const { rows: seq } = await db.query(
      `SELECT nextval(pg_get_serial_sequence('credential_authenticators', 'id'))::int AS id`
    );
    const id = seq[0].id;
    const now = Date.now();
    const { key } = input;
    await assertSection(db, input.sectionId);
    const { rows } = await db.query(
      `INSERT INTO credential_authenticators AS a
         (id, name, account, issuer, secret_encrypted, secret_iv, secret_tag, algorithm, digits, period,
          section_id, created_by_user_id, updated_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $13, $13)
       RETURNING ${SUMMARY_COLS}`,
      [
        id,
        input.name,
        input.account,
        key.issuer,
        ...sealed(id, key.secret),
        key.algorithm,
        key.digits,
        key.period,
        input.sectionId ?? null,
        actor.id,
        now,
      ]
    );
    await recordAudit(db, { actor, ip, action: "otp_create", authenticatorId: id, detail: { name: input.name } });
    return toSummary(rows[0]);
  });
}

/** Rename / change the account or section; `key` replaces the setup key and its settings. */
export async function updateAuthenticator(actor, ip, id, input) {
  return inTransaction(async (db) => {
    const { rows: cur } = await db.query(
      `SELECT id FROM credential_authenticators WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [id]
    );
    if (!cur[0]) return null;
    const sets = [];
    const params = [id];
    const set = (col, v) => {
      params.push(v);
      sets.push(`${col} = $${params.length}`);
    };
    const changes = [];
    if (input.name !== undefined) {
      set("name", input.name);
      changes.push("name");
    }
    if (input.account !== undefined) {
      set("account", input.account);
      changes.push("account");
    }
    if (input.sectionId !== undefined) {
      await assertSection(db, input.sectionId);
      set("section_id", input.sectionId);
      changes.push("section");
    }
    if (input.key) {
      const [c, iv, tag] = sealed(id, input.key.secret);
      set("secret_encrypted", c);
      set("secret_iv", iv);
      set("secret_tag", tag);
      set("issuer", input.key.issuer);
      set("algorithm", input.key.algorithm);
      set("digits", input.key.digits);
      set("period", input.key.period);
      changes.push("key");
    }
    set("updated_at", Date.now());
    set("updated_by_user_id", actor.id);
    const { rows } = await db.query(
      `UPDATE credential_authenticators a SET ${sets.join(", ")} WHERE a.id = $1 RETURNING ${SUMMARY_COLS}`,
      params
    );
    await recordAudit(db, { actor, ip, action: "otp_update", authenticatorId: id, detail: { changes } });
    return toSummary(rows[0]);
  });
}

/**
 * Soft delete: the row stays (Activity keeps showing its name) but nothing in
 * the UI lists or restores it; the `otp_delete` audit row records who and when.
 */
export async function deleteAuthenticator(actor, ip, id) {
  return inTransaction(async (db) => {
    const { rows } = await db.query(
      `UPDATE credential_authenticators SET deleted_at = $2, deleted_by_user_id = $3
        WHERE id = $1 AND deleted_at IS NULL RETURNING id, name`,
      [id, Date.now(), actor.id]
    );
    if (!rows[0]) return null;
    await recordAudit(db, { actor, ip, action: "otp_delete", authenticatorId: id, detail: { name: rows[0].name } });
    return { id };
  });
}

/** For browser-reported copies: the entry must be live. */
export async function authenticatorIsLive(id) {
  const { rowCount } = await pool.query(
    `SELECT 1 FROM credential_authenticators WHERE id = $1 AND deleted_at IS NULL`,
    [id]
  );
  return rowCount > 0;
}

// ---------- sections (TFB, Centroid, Internal…) ----------

function sectionExists(e) {
  return e?.code === "23505" ? httpError(409, "A section with that name already exists", "section_exists") : e;
}

export async function createSection(actor, ip, { name }) {
  try {
    return await inTransaction(async (db) => {
      const now = Date.now();
      const { rows } = await db.query(
        `INSERT INTO credential_authenticator_sections (name, created_by_user_id, created_at, updated_at)
         VALUES ($1, $2, $3, $3) RETURNING id, name`,
        [name, actor.id, now]
      );
      await recordAudit(db, { actor, ip, action: "otp_section_create", detail: { sectionId: rows[0].id, name } });
      return rows[0];
    });
  } catch (e) {
    throw sectionExists(e);
  }
}

export async function renameSection(actor, ip, id, { name }) {
  try {
    return await inTransaction(async (db) => {
      const { rows: before } = await db.query(
        `SELECT name FROM credential_authenticator_sections WHERE id = $1 FOR UPDATE`,
        [id]
      );
      if (!before[0]) return null;
      const { rows } = await db.query(
        `UPDATE credential_authenticator_sections SET name = $2, updated_at = $3 WHERE id = $1 RETURNING id, name`,
        [id, name, Date.now()]
      );
      await recordAudit(db, {
        actor,
        ip,
        action: "otp_section_update",
        detail: { sectionId: id, name, previousName: before[0].name },
      });
      return rows[0];
    });
  } catch (e) {
    throw sectionExists(e);
  }
}

/** Only an empty section goes (deleted accounts in it just lose their section). */
export async function deleteSection(actor, ip, id) {
  return inTransaction(async (db) => {
    const { rows } = await db.query(
      `SELECT name FROM credential_authenticator_sections WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (!rows[0]) return null;
    const { rows: live } = await db.query(
      `SELECT count(*)::int AS n FROM credential_authenticators WHERE section_id = $1 AND deleted_at IS NULL`,
      [id]
    );
    if (live[0].n > 0) {
      throw httpError(409, "Move or delete the accounts in this section first", "section_not_empty");
    }
    await db.query(`DELETE FROM credential_authenticator_sections WHERE id = $1`, [id]);
    await recordAudit(db, { actor, ip, action: "otp_section_delete", detail: { sectionId: id, name: rows[0].name } });
    return { id };
  });
}
