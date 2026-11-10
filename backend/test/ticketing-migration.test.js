// Ticketing v1 → v2 upgrade (src/ticketing/schema.js) on a throwaway database
// that starts with the v1 ticket tables and data, as production has them.
// Needs DATABASE_URL (or TEST_DATABASE_URL) on a server where the user may
// CREATE DATABASE; the real database is never touched.

import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("ticketing-migration tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `ticketing_mig_test_${process.pid}_${Date.now()}`;
const withDb = (name) => {
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  return u.toString();
};

const SID = "company-1";
const GROUP = "120363000000000001@g.us";
const T0 = Date.UTC(2026, 9, 20, 9, 0, 0);
const MIN = 60_000;

let pool;
let initTicketingSchema;
const uid = {};

before(async () => {
  const admin = new pg.Client({ connectionString: withDb("postgres") });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = withDb(dbName);
  process.env.SKIP_DB = "";
  if (!process.env.AUTH_PEPPER || process.env.AUTH_PEPPER.length < 32) {
    process.env.AUTH_PEPPER = crypto.randomBytes(32).toString("hex");
  }
  ({ pool } = await import("../db.js"));
  const { initSchema } = await import("../db.js");
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { initHrSchema } = await import("../src/hr/db.js");
  const { initWhatsAppSessionSchema } = await import("../src/whatsapp/db.js");
  ({ initTicketingSchema } = await import("../src/ticketing/db.js"));
  await initAuthSchema();
  await initHrSchema();
  await initWhatsAppSessionSchema();
  await initSchema();

  for (const [name, role] of [
    ["ravi", "operator"],
    ["priya", "operator"],
  ]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at) VALUES ($1, $1, 'x', $2, $3) RETURNING id`,
      [name, role, T0]
    );
    uid[name] = rows[0].id;
  }

  // ---- the v1 schema, exactly as v1 created it
  await pool.query(`
    CREATE TABLE ticket_tags (
      id SERIAL PRIMARY KEY, session_id TEXT NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT 'gray',
      description TEXT, created_by_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX ux_ticket_tags_name ON ticket_tags (session_id, lower(name));
    CREATE TABLE ticket_tag_groups (
      tag_id INTEGER NOT NULL REFERENCES ticket_tags(id) ON DELETE CASCADE, session_id TEXT NOT NULL,
      chat_id TEXT NOT NULL, added_by_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      added_at BIGINT NOT NULL, PRIMARY KEY (tag_id, chat_id),
      CONSTRAINT ticket_tag_groups_one_tag UNIQUE (session_id, chat_id)
    );
    CREATE TABLE tickets (
      id SERIAL PRIMARY KEY, session_id TEXT NOT NULL,
      tag_id INTEGER REFERENCES ticket_tags(id) ON DELETE SET NULL,
      chat_id TEXT NOT NULL, source_message_id TEXT NOT NULL, source_sender TEXT, source_sender_name TEXT,
      source_text TEXT, source_ts BIGINT, status TEXT NOT NULL DEFAULT 'open', source TEXT NOT NULL, category TEXT,
      opened_by_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL, opened_message_id TEXT,
      opened_at BIGINT NOT NULL, closed_by_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL,
      closed_message_id TEXT, close_reason TEXT, closed_at BIGINT, updated_at BIGINT NOT NULL,
      CONSTRAINT tickets_status_chk CHECK (status IN ('open','closed')),
      CONSTRAINT tickets_source_chk CHECK (source IN ('auto','manual')),
      CONSTRAINT tickets_close_reason_chk CHECK (close_reason IS NULL OR close_reason IN ('done','not_a_ticket'))
    );
    CREATE UNIQUE INDEX ux_tickets_open_source ON tickets (session_id, chat_id, source_message_id) WHERE status = 'open';
    CREATE TABLE ticket_events (
      id BIGSERIAL PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL, user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL, user_name TEXT,
      kind TEXT NOT NULL, message_id TEXT, detail JSONB, created_at BIGINT NOT NULL
    );
    CREATE TABLE ticket_notes (
      id SERIAL PRIMARY KEY, ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
      author_user_id INTEGER REFERENCES auth_users(id) ON DELETE SET NULL, body TEXT NOT NULL, created_at BIGINT NOT NULL
    );
    CREATE TABLE ticket_keywords (kind TEXT NOT NULL, phrase TEXT NOT NULL, PRIMARY KEY (kind, phrase));
    CREATE TABLE ticket_categories (name TEXT PRIMARY KEY);
    INSERT INTO ticket_keywords VALUES ('open', 'dekh raha');
    INSERT INTO ticket_categories VALUES ('Deposit');
  `);
  const tag = await pool.query(
    `INSERT INTO ticket_tags (session_id, name, color, created_at, updated_at) VALUES ($1, 'Sanorah', 'yellow', $2, $2) RETURNING id`,
    [SID, T0]
  );
  const tagId = tag.rows[0].id;
  const ticket = async (row) =>
    (
      await pool.query(
        `INSERT INTO tickets (session_id, tag_id, chat_id, source_message_id, source_sender, source_sender_name, source_text,
                              source_ts, status, source, category, opened_by_user_id, opened_message_id, opened_at,
                              closed_by_user_id, closed_message_id, close_reason, closed_at, updated_at)
         VALUES ($1, $2, $3, $4, '971555@s.whatsapp.net', 'Rishi', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $12)
         RETURNING id`,
        [SID, tagId, GROUP, row.msg, row.text, row.ts, row.status, row.source, row.category ?? null, row.by,
         row.reply ?? null, row.openedAt, row.closedBy ?? null, row.closeMsg ?? null, row.reason ?? null, row.closedAt ?? null]
      )
    ).rows[0].id;
  const ev = (ticketId, userId, kind, at, { messageId = null, detail = null } = {}) =>
    pool.query(
      `INSERT INTO ticket_events (ticket_id, session_id, user_id, user_name, kind, message_id, detail, created_at)
       VALUES ($1, $2, $3, 'x', $4, $5, $6, $7)`,
      [ticketId, SID, userId, kind, messageId, detail, at]
    );

  // 1: open auto ticket, a second employee joined.
  uid.t1 = await ticket({ msg: "C1", text: "make it close 3902.9 14:55", ts: T0, status: "open", source: "auto", by: uid.ravi, reply: "R1", openedAt: T0 + 2 * MIN });
  await ev(uid.t1, uid.ravi, "opened", T0 + 2 * MIN, { messageId: "R1", detail: { source: "auto" } });
  await ev(uid.t1, uid.priya, "joined", T0 + 3 * MIN, { messageId: "R2" });
  // 2: closed manual ticket with a category and a note.
  uid.t2 = await ticket({ msg: "C2", text: "\n  Create a Sell 0.5\nand close", ts: T0 + 10 * MIN, status: "closed", source: "manual", category: "Deposit", by: uid.priya, openedAt: T0 + 11 * MIN, closedBy: uid.priya, closeMsg: "R3", reason: "done", closedAt: T0 + 20 * MIN });
  await ev(uid.t2, uid.priya, "opened", T0 + 11 * MIN, { detail: { source: "manual" } });
  await ev(uid.t2, uid.priya, "category", T0 + 12 * MIN, { detail: { category: "Deposit" } });
  await ev(uid.t2, uid.priya, "note", T0 + 13 * MIN);
  await ev(uid.t2, uid.priya, "closed", T0 + 20 * MIN, { messageId: "R3", detail: { reason: "done" } });
  // 3 + 4: v1 allowed a second ticket on C3 after the first closed. 3 has no events at all.
  uid.t3 = await ticket({ msg: "C3", text: "", ts: T0 + 30 * MIN, status: "closed", source: "auto", by: uid.ravi, openedAt: T0 + 31 * MIN, closedBy: uid.ravi, reason: "not_a_ticket", closedAt: T0 + 32 * MIN });
  uid.t4 = await ticket({ msg: "C3", text: "", ts: T0 + 30 * MIN, status: "open", source: "auto", by: uid.ravi, openedAt: T0 + 40 * MIN });
  await ev(uid.t4, uid.ravi, "opened", T0 + 40 * MIN);
});

after(async () => {
  await pool?.end();
  const admin = new pg.Client({ connectionString: withDb("postgres") });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

const all = async () => (await pool.query(`SELECT * FROM tickets ORDER BY id`)).rows;
const kinds = async (id) =>
  (await pool.query(`SELECT kind, from_value, to_value, note FROM ticket_events WHERE ticket_id = $1 ORDER BY created_at, id`, [id]))
    .rows.map((r) => [r.kind, r.from_value, r.to_value, r.note]);

test("v1 tickets are backfilled to v2, and a second run changes nothing", async () => {
  await initTicketingSchema();
  const rows = await all();
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  const t1 = by[uid.t1];
  const t2 = by[uid.t2];

  assert.deepEqual(
    rows.map((r) => [r.ticket_no, r.source, r.channel, r.status, r.priority, r.reopen_count, r.client_name]),
    [
      [`TKT-${uid.t1}`, "chat", null, "open", "normal", 0, "Sanorah"],
      // v1 "manual" = opened by hand on a tagged group's message.
      [`TKT-${uid.t2}`, "manual", "tagged_group", "done", "normal", 0, "Sanorah"],
      [`TKT-${uid.t3}`, "chat", null, "done", "normal", 0, "Sanorah"],
      [`TKT-${uid.t4}`, "chat", null, "open", "normal", 0, "Sanorah"],
    ]
  );
  assert.equal(t1.subject, "make it close 3902.9 14:55");
  assert.equal(t2.subject, "Create a Sell 0.5", "first non-blank line");
  assert.equal(by[uid.t3].subject, "(no text)");
  assert.equal(Number(t1.sla_due_at), T0 + 240 * MIN);
  assert.equal(Number(t1.created_at), T0 + 2 * MIN);
  assert.equal(t1.opened_by_user_id, uid.ravi, "the owner is whoever replied checking");

  // One ticket per client message: the older C3 ticket gives the message up.
  assert.equal(by[uid.t3].source_message_id, null);
  assert.equal(by[uid.t4].source_message_id, "C3");

  // Every ticket has its opened event; done ones a closed event; v1 kinds renamed.
  assert.deepEqual(await kinds(uid.t1), [
    ["opened", null, "open", null],
    ["message_linked", null, null, null],
  ]);
  assert.deepEqual(await kinds(uid.t2), [
    ["opened", null, "open", null],
    ["category_changed", null, "Deposit", null],
    ["note_added", null, null, null],
    ["closed", null, "done", "done"],
  ]);
  assert.deepEqual(await kinds(uid.t3), [
    ["opened", null, "open", "chat"],
    ["closed", "open", "done", "not_a_ticket"],
  ]);

  const links = (await pool.query(`SELECT ticket_id, message_id, role FROM ticket_messages ORDER BY ticket_id, message_id`)).rows
    .map((r) => [r.ticket_id, r.message_id, r.role]);
  assert.deepEqual(links, [
    [uid.t1, "C1", "client"],
    [uid.t1, "R1", "reply"],
    [uid.t1, "R2", "reply"],
    [uid.t2, "C2", "client"],
    [uid.t2, "R3", "reply"],
    [uid.t4, "C3", "client"],
  ]);
  assert.deepEqual(
    (await pool.query(`SELECT priority, minutes FROM ticket_sla ORDER BY minutes`)).rows.map((r) => [r.priority, r.minutes]),
    [["urgent", 30], ["high", 60], ["normal", 240], ["low", 1440]]
  );
  // Admin data survives; no reseeding over it. The retired phrase table is left as it was.
  assert.deepEqual((await pool.query(`SELECT phrase FROM ticket_keywords`)).rows.map((r) => r.phrase), ["dekh raha"]);
  assert.deepEqual((await pool.query(`SELECT name FROM ticket_categories`)).rows.map((r) => r.name), ["Deposit"]);

  const snapshot = async () =>
    JSON.stringify([
      await all(),
      (await pool.query(`SELECT * FROM ticket_events ORDER BY id`)).rows,
      (await pool.query(`SELECT * FROM ticket_messages ORDER BY message_id`)).rows,
    ]);
  const once = await snapshot();
  await initTicketingSchema();
  assert.equal(await snapshot(), once);

  // The v2 rules hold in the database itself.
  await assert.rejects(pool.query(`UPDATE tickets SET status = 'closed' WHERE id = $1`, [uid.t1]), /tickets_status_chk/);
  await assert.rejects(
    pool.query(`UPDATE tickets SET source_message_id = 'C1' WHERE id = $1`, [uid.t2]),
    /ux_tickets_chat_message/
  );
  await pool.query(
    `INSERT INTO ticket_events (ticket_id, session_id, kind, created_at) VALUES ($1, $2, 'sla_breached', 1)`,
    [uid.t1, SID]
  );
  await assert.rejects(
    pool.query(`INSERT INTO ticket_events (ticket_id, session_id, kind, created_at) VALUES ($1, $2, 'sla_breached', 2)`, [uid.t1, SID]),
    /ux_ticket_events_sla/
  );
});

test("a ticket left in Waiting on finance goes back to open on boot, with a system event", async () => {
  // As a database written before 2026-11-10 can hold it.
  await pool.query(`ALTER TABLE tickets DROP CONSTRAINT tickets_status_chk`);
  await pool.query(`UPDATE tickets SET status = 'waiting_finance' WHERE id = $1`, [uid.t1]);

  await initTicketingSchema();
  assert.equal((await all()).find((r) => r.id === uid.t1).status, "open");
  assert.deepEqual((await kinds(uid.t1)).at(-1), ["status_changed", "waiting_finance", "open", "status_retired"]);
  const actor = await pool.query(`SELECT user_id FROM ticket_events WHERE ticket_id = $1 AND note = 'status_retired'`, [uid.t1]);
  assert.deepEqual(actor.rows, [{ user_id: null }]);

  // A second boot adds nothing, and the database no longer accepts the status.
  await initTicketingSchema();
  assert.equal((await kinds(uid.t1)).filter((k) => k[3] === "status_retired").length, 1);
  await assert.rejects(pool.query(`UPDATE tickets SET status = 'waiting_finance' WHERE id = $1`, [uid.t1]), /tickets_status_chk/);
});
