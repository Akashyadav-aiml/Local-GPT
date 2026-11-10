// One-off repair: 1:1 contacts whose WhatsApp name was overwritten with the
// COMPANY's own profile name.
//
// Until 2026-11-10, every live message in a one-to-one chat copied its
// pushName onto that chat's contact (contacts.push_name) and chat name
// (chats.name), including messages the company sent from its phone. Those
// carry the company's own profile name, so customers the company wrote to
// were renamed after the company (e.g. "New") in the chat list. The write is
// fixed in sessionManager.js; this restores the names already overwritten.
//
// A contact is repaired when its push_name equals a name the company's own
// sent messages carry in that session AND none of the contact's own messages
// carry it (so a customer really called the same thing is left alone). The
// new push_name is the name on the contact's latest own message, or NULL when
// they never wrote (the chat list then falls back to the saved name / phone).
// The chat's name gets the same value, or its id (= "no name") when NULL.
//
// Usage, from backend/:  node scripts/repair-self-pushname.mjs           (dry run: lists rows)
//                        node scripts/repair-self-pushname.mjs --apply   (writes, one transaction)
// Safe to run again: a repaired contact no longer matches.

import "dotenv/config";
import pg from "pg";

const apply = process.argv.includes("--apply");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const FIND = `
  WITH own AS (
    SELECT DISTINCT session_id, push_name
      FROM messages
     WHERE from_me AND push_name IS NOT NULL AND push_name <> ''
  )
  SELECT c.session_id, c.jid, c.push_name AS wrong_name, ch.name AS chat_name,
         (SELECT m.push_name
            FROM messages m
           WHERE m.session_id = c.session_id AND m.chat_id = c.jid AND NOT m.from_me
             AND m.push_name IS NOT NULL AND m.push_name <> ''
           ORDER BY m.ts DESC
           LIMIT 1) AS own_name
    FROM contacts c
    JOIN own o ON o.session_id = c.session_id AND o.push_name = c.push_name
    LEFT JOIN chats ch ON ch.session_id = c.session_id AND ch.id = c.jid
   WHERE c.jid LIKE '%@s.whatsapp.net'
     AND NOT EXISTS (
       SELECT 1 FROM messages m
        WHERE m.session_id = c.session_id AND m.chat_id = c.jid AND NOT m.from_me
          AND m.push_name = c.push_name)
   ORDER BY c.session_id, c.jid`;

const client = await pool.connect();
try {
  await client.query("BEGIN");
  const { rows } = await client.query(FIND);
  for (const r of rows) {
    console.log(`${r.session_id}  ${r.jid}  "${r.wrong_name}" -> ${r.own_name ? `"${r.own_name}"` : "(none)"}`);
  }
  if (!apply) {
    console.log(`${rows.length} contact(s) to repair. Dry run: nothing written (pass --apply).`);
    await client.query("ROLLBACK");
  } else {
    const now = Date.now();
    for (const r of rows) {
      await client.query(
        `UPDATE contacts SET push_name = $3, updated_at = $4 WHERE session_id = $1 AND jid = $2`,
        [r.session_id, r.jid, r.own_name, now]
      );
      // Only a chat name that is the wrong one; a group subject or saved name is never here (1:1 only).
      await client.query(
        `UPDATE chats SET name = COALESCE($3, id) WHERE session_id = $1 AND id = $2 AND name = $4`,
        [r.session_id, r.jid, r.own_name, r.wrong_name]
      );
    }
    await client.query("COMMIT");
    console.log(`${rows.length} contact(s) repaired.`);
  }
} catch (e) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(e.message);
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
