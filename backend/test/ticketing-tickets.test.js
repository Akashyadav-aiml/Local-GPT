// Tickets opened by hand (the chat menu's Open ticket, New ticket), messages
// attached by hand (Attach to ticket), the SLA job (src/ticketing/sla.js) and
// the ticket API, against a throwaway Postgres database. Messages are inserted
// straight into `messages`, as the WhatsApp pipeline would leave them. Nothing
// opens, closes or links on its own. Needs DATABASE_URL (or TEST_DATABASE_URL) on a
// server where the user may CREATE DATABASE; the real database is never touched.

import { after, before, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("ticketing-tickets tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `ticketing_tk_test_${process.pid}_${Date.now()}`;
const withDb = (name) => {
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  return u.toString();
};

const SID = "company-1";
const TAGGED = "120363000000000001@g.us";
const UNTAGGED = "120363000000000002@g.us";
const T0 = Date.UTC(2026, 9, 30, 9, 0, 0);
const MIN = 60_000;
const NORMAL_SLA = 240 * MIN;

let server;
let base;
let pool;
let runSlaTick;
let closeTicket;
let withTx;
const users = {};
const emitted = [];
const fakeIo = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };

async function call(who, method, p, body, { csrf = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    if (csrf) headers["X-CSRF-Token"] = u.csrf;
  }
  const r = await fetch(`${base}/api/ticketing${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

/** One WhatsApp sender per client letter ("A" → 971555000065@…). */
const clientJid = (c) => `971555000${c.charCodeAt(0)}@s.whatsapp.net`;

let seq = 0;
/**
 * A messages row. `by` = portal user name (a portal reply); omit it for a
 * client message from `client`.
 */
async function msg({ chat = TAGGED, client = "A", text, at, by, phone = false, quoted = null, status = 3, failed = false }) {
  const id = `M${++seq}`;
  const fromMe = !!by || phone;
  await pool.query(
    `INSERT INTO messages (session_id, chat_id, id, from_me, sender, push_name, ts, type, text, preview, status,
                           replied_by_user_id, quoted_message_id, send_failed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'text', $8, $8, $9, $10, $11, $12)`,
    [
      SID,
      chat,
      id,
      fromMe,
      fromMe ? "971500000000@s.whatsapp.net" : clientJid(client),
      fromMe ? null : `Client ${client}`,
      at,
      text,
      status,
      by ? users[by].userId : null,
      quoted,
      failed ? new Date() : null,
    ]
  );
  return id;
}

/** The chat menu's Attach to ticket on a client message of TAGGED, clicked at test time `at`. */
async function attachAt(who, ticketId, messageId, at) {
  mock.timers.enable({ apis: ["Date"], now: at });
  try {
    return await call(who, "POST", `/tickets/${ticketId}/messages`, { chatId: TAGGED, messageId });
  } finally {
    mock.timers.reset();
  }
}
/** The chat menu's Open ticket on a client message, clicked at test time `at`. */
async function openFromChat(who, messageId, at) {
  mock.timers.enable({ apis: ["Date"], now: at });
  try {
    return await call(who, "POST", "/tickets", { chatId: TAGGED, messageId });
  } finally {
    mock.timers.reset();
  }
}
/** Closes a ticket by hand at a test time: the same closeTicket the Close ticket button's PATCH runs. */
const closeByHand = (id, who, at) =>
  withTx(async (db) => {
    const t = (await db.query(`SELECT * FROM tickets WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    await closeTicket(db, t, { userId: users[who].userId, at });
  });
const tickets = async () =>
  (await pool.query(`SELECT * FROM tickets ORDER BY id`)).rows.map((r) => ({
    id: r.id,
    source: r.source_message_id,
    src: r.source,
    status: r.status,
    by: r.opened_by_user_id,
    closedBy: r.closed_by_user_id,
    reason: r.close_reason,
    priority: r.priority,
    subject: r.subject,
    clientName: r.client_name,
    due: Number(r.sla_due_at),
  }));
const ticketOf = async (messageId) => (await tickets()).find((t) => t.source === messageId);
const eventKinds = async (id) =>
  (await pool.query(`SELECT kind FROM ticket_events WHERE ticket_id = $1 ORDER BY id`, [id])).rows.map((r) => r.kind);
const lastEvent = async (id) =>
  (await pool.query(`SELECT kind, user_id, message_id FROM ticket_events WHERE ticket_id = $1 ORDER BY id DESC LIMIT 1`, [id]))
    .rows[0];
const links = async (id) =>
  (await pool.query(`SELECT message_id, role FROM ticket_messages WHERE ticket_id = $1 ORDER BY linked_at, message_id`, [id]))
    .rows.map((r) => [r.message_id, r.role]);

before(async () => {
  const admin = new pg.Client({ connectionString: withDb("postgres") });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = withDb(dbName);
  process.env.SKIP_DB = "";
  process.env.DISABLE_AUTH = "";
  process.env.DAILY_LOCK = ""; // backend/.env may turn it on; these tests don't create its tables
  process.env.AUTH_COOKIE_NAME = "";
  if (!process.env.AUTH_PEPPER || process.env.AUTH_PEPPER.length < 32) {
    process.env.AUTH_PEPPER = crypto.randomBytes(32).toString("hex");
  }

  const express = (await import("express")).default;
  ({ pool } = await import("../db.js"));
  const { initSchema } = await import("../db.js");
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { initHrSchema } = await import("../src/hr/db.js");
  const { initWhatsAppSessionSchema } = await import("../src/whatsapp/db.js");
  const { initTicketingSchema } = await import("../src/ticketing/db.js");
  const { createSession } = await import("../src/auth/sessions.js");
  ({ runSlaTick } = await import("../src/ticketing/sla.js"));
  ({ closeTicket, withTx } = await import("../src/ticketing/tickets.js"));
  const router = (await import("../src/ticketing/routes.js")).default;

  await initAuthSchema();
  await initHrSchema();
  await initWhatsAppSessionSchema();
  await initSchema();
  await initTicketingSchema();
  for (const [name, role, fullName] of [
    ["boss", "admin", "Boss Admin"],
    ["ravi", "operator", "Ravi Kumar"],
    ["priya", "operator", "Priya Shah"],
    ["maya", "operator", "Maya Iyer"],
    ["vik", "viewer", "Vik Viewer"],
  ]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ($1, $1, 'x', $2, $3) RETURNING id`,
      [name, role, T0]
    );
    await pool.query(
      `INSERT INTO hr_employees (user_id, name, email, email_lc, employment_status, created_at, updated_at)
       VALUES ($1, $2, $3, $3, 'active', $4, $4)`,
      [rows[0].id, fullName, `${name}@4xbo.test`, T0]
    );
    users[name] = { userId: rows[0].id, ...(await createSession({ userId: rows[0].id })) };
  }
  await pool.query(
    `INSERT INTO whatsapp_sessions (id, owner_user_id, status, created_at, updated_at, is_company_default)
     VALUES ($1, $2, 'connected', $3, $3, TRUE)`,
    [SID, users.boss.userId, T0]
  );
  for (const [id, name] of [
    [TAGGED, "CentFX Support"],
    [UNTAGGED, "Staff chat"],
  ]) {
    await pool.query(`INSERT INTO chats (session_id, id, name, is_group, last_ts) VALUES ($1, $2, $3, TRUE, $4)`, [
      SID,
      id,
      name,
      T0,
    ]);
  }
  const tag = await pool.query(
    `INSERT INTO ticket_tags (session_id, name, color, created_at, updated_at) VALUES ($1, 'CentFX', 'blue', $2, $2) RETURNING id`,
    [SID, T0]
  );
  await pool.query(
    `INSERT INTO ticket_tag_groups (tag_id, session_id, chat_id, added_at) VALUES ($1, $2, $3, $4)`,
    [tag.rows[0].id, SID, TAGGED, T0 - 60 * MIN]
  );

  const app = express();
  app.use(express.json());
  app.set("io", fakeIo);
  app.use("/api/ticketing", router);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await pool?.end();
  const admin = new pg.Client({ connectionString: withDb("postgres") });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

const ids = {};

describe("opening and linking", () => {
  test("Open ticket in the chat menu opens one ticket, owned by whoever clicked", async () => {
    ids.a1 = await msg({ client: "A", text: "I want an account\nwith 20k deposit", at: T0 + 1 * MIN });
    await msg({ text: "Checking 👍", at: T0 + 2 * MIN, by: "ravi", quoted: ids.a1 });
    await msg({ text: "on it too", at: T0 + 2.5 * MIN, by: "priya", quoted: ids.a1 });
    await msg({ text: "checking", at: T0 + 2.6 * MIN, phone: true, quoted: ids.a1 });
    emitted.length = 0;
    const r = await openFromChat("ravi", ids.a1, T0 + 11 * MIN);
    assert.equal(r.status, 201);
    const [t] = await tickets();
    assert.deepEqual(
      { source: t.source, src: t.src, status: t.status, by: t.by, priority: t.priority, subject: t.subject, client: t.clientName, due: t.due },
      {
        source: ids.a1,
        src: "manual",
        status: "open",
        by: users.ravi.userId,
        priority: "normal",
        subject: "I want an account",
        client: "CentFX",
        due: T0 + 1 * MIN + NORMAL_SLA,
      }
    );
    assert.deepEqual(await eventKinds(t.id), ["opened"]);
    assert.deepEqual(await links(t.id), [[ids.a1, "client"]]);
    assert.deepEqual(emitted, [{ room: `wa:${SID}`, event: "ticketing:changed", payload: { ids: [t.id] } }]);
    ids.tA = t.id;

    const again = await openFromChat("priya", ids.a1, T0 + 12 * MIN);
    assert.deepEqual([again.status, again.json.code], [409, "already_open"]);
    assert.equal((await tickets()).length, 1);
  });

  test("a message attached to someone's open ticket stays theirs; only its owner can split it off", async () => {
    ids.a2 = await msg({ client: "A", text: "any update?", at: T0 + 14 * MIN });
    ids.a3 = await msg({ client: "A", text: "also change my leverage", at: T0 + 14.5 * MIN });
    assert.equal((await attachAt("ravi", ids.tA, ids.a2, T0 + 15 * MIN)).status, 200);
    assert.equal((await attachAt("ravi", ids.tA, ids.a3, T0 + 15.2 * MIN)).status, 200);
    assert.deepEqual(await eventKinds(ids.tA), ["opened", "message_linked", "message_linked"]);
    assert.deepEqual(await lastEvent(ids.tA), { kind: "message_linked", user_id: users.ravi.userId, message_id: ids.a3 });

    // TKT-A is Ravi's: Priya can't open a ticket on its follow-up.
    const menu = await openFromChat("priya", ids.a3, T0 + 16 * MIN);
    assert.deepEqual([menu.status, menu.json.code], [409, "taken_by_other"]);
    assert.match(menu.json.error, new RegExp(`TKT-${ids.tA}, which Ravi Kumar is working on`));

    // Ravi, its owner, can split the second query into its OWN ticket; the message moves off TKT-A.
    const split = await openFromChat("ravi", ids.a3, T0 + 16.5 * MIN);
    assert.equal(split.status, 201);
    const tA3 = await ticketOf(ids.a3);
    assert.deepEqual([tA3.status, tA3.by, tA3.src], ["open", users.ravi.userId, "manual"]);
    const moved = await lastEvent(ids.tA);
    assert.deepEqual([moved.kind, moved.user_id, moved.message_id], ["message_moved", users.ravi.userId, ids.a3]);
    assert.ok(!(await links(ids.tA)).some(([id]) => id === ids.a3), "a3 left TKT-A");
    assert.ok((await links(ids.tA)).some(([id]) => id === ids.a2), "a2 stays on TKT-A");
    assert.deepEqual(await links(tA3.id), [[ids.a3, "client"]]);
  });

  test("opening a ticket takes only its own message: the client's other questions can go to a different employee", async () => {
    const q1 = await msg({ client: "P", text: "Deposit not credited", at: T0 + 18 * MIN });
    const q2 = await msg({ client: "P", text: "Also my withdrawal is pending", at: T0 + 18.1 * MIN });
    await openFromChat("ravi", q1, T0 + 18.5 * MIN);
    const t1 = await ticketOf(q1);
    assert.deepEqual(await links(t1.id), [[q1, "client"]]);
    assert.equal((await openFromChat("priya", q2, T0 + 19.5 * MIN)).status, 201);
    assert.deepEqual([(await ticketOf(q2))?.by, t1.by], [users.priya.userId, users.ravi.userId]);
  });

  test("Close ticket closes it, recording who closed it", async () => {
    ids.c1 = await msg({ client: "C", text: "Bonus not credited", at: T0 + 31 * MIN });
    await openFromChat("priya", ids.c1, T0 + 32 * MIN);
    ids.tC = (await ticketOf(ids.c1)).id;
    // The Close ticket button, here by its owner.
    await closeByHand(ids.tA, "ravi", T0 + 46 * MIN);
    const t = await ticketOf(ids.a1);
    assert.deepEqual([t.status, t.closedBy, t.reason], ["done", users.ravi.userId, "done"]);
  });
});

describe("SLA", () => {
  test("a ticket past its deadline gets one sla_breached event, only once; done tickets never", async () => {
    const notDone = (await tickets()).filter((t) => t.status !== "done").map((t) => t.id);
    const done = (await tickets()).filter((t) => t.status === "done").map((t) => t.id);
    assert.ok(notDone.length >= 2 && done.length >= 1);

    // Before any deadline: nothing.
    assert.deepEqual(await runSlaTick({ io: fakeIo, now: T0 + 60 * MIN }), []);
    emitted.length = 0;
    const first = await runSlaTick({ io: fakeIo, now: T0 + 24 * 60 * MIN });
    assert.deepEqual([...first].sort((a, b) => a - b), notDone);
    assert.deepEqual(emitted.map((e) => e.event), ["ticketing:changed"]);
    assert.deepEqual(await runSlaTick({ io: fakeIo, now: T0 + 25 * 60 * MIN }), []);

    const { rows } = await pool.query(
      `SELECT ticket_id, user_id, COUNT(*) AS n FROM ticket_events WHERE kind = 'sla_breached' GROUP BY ticket_id, user_id`
    );
    assert.deepEqual(rows.map((r) => r.ticket_id).sort((a, b) => a - b), notDone);
    assert.ok(rows.every((r) => Number(r.n) === 1 && r.user_id === null));
    assert.ok(done.every((id) => !rows.some((r) => r.ticket_id === id)));
  });
});

describe("ticket API", () => {
  test("everyone reads; viewers can't change anything", async () => {
    const r = await call("vik", "GET", "/tickets?tab=open");
    assert.equal(r.status, 200);
    assert.ok(r.json.tickets.length >= 2);
    const t = r.json.tickets[0];
    assert.match(t.key, /^TKT-\d+$/);
    assert.equal(t.groupName, "CentFX Support");
    assert.equal(t.tag.name, "CentFX");
    assert.equal((await call("vik", "PATCH", `/tickets/${t.id}`, { status: "done" })).status, 403);
    assert.equal((await call("vik", "POST", "/tickets", { channel: "phone", subject: "x" })).status, 403);
    assert.equal((await call("vik", "PUT", "/settings", { sla: { urgent: 15 } })).status, 403);
    assert.equal((await call("ravi", "PUT", "/settings", { sla: { urgent: 15 } })).status, 403);
    assert.equal((await call("ravi", "GET", "/tickets?tab=nope")).status, 400);
  });

  test("ticket detail: newest event first, linked chat messages oldest first", async () => {
    const r = (await call("ravi", "GET", `/tickets/${ids.tA}`)).json;
    assert.equal(r.events[0].type, "closed");
    assert.equal(r.events.at(-1).type, "opened");
    assert.equal(r.events[0].actorName, "Ravi Kumar");
    assert.deepEqual(r.events[0].toValue, "done");
    assert.deepEqual(
      r.messages.map((m) => [m.id, m.role, m.fromMe, m.senderName]),
      [
        [ids.a1, "client", false, "Client A"],
        [ids.a2, "client", false, "Client A"],
      ]
    );
    assert.equal(r.ticket.replyMs, null, "only tickets from the retired 'checking' engine have one");
    assert.equal(r.ticket.clientMessageAt, T0 + 1 * MIN);
  });

  test("New ticket form: opened by the signed-in user (never the body), validated", async () => {
    const bad = async (body, field) => {
      const r = await call("priya", "POST", "/tickets", body);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(r.json.field, field);
    };
    await bad({ channel: "phone" }, "subject");
    await bad({ channel: "fax", subject: "x" }, "channel");
    await bad({ channel: "phone", subject: "x", mt5Login: "12a4" }, "mt5Login");
    await bad({ channel: "phone", subject: "x", category: "Nope" }, "category");
    await bad({ channel: "phone", subject: "x", priority: "asap" }, "priority");
    await bad({ channel: "tagged_group", subject: "x" }, "chatId");
    await bad({ channel: "tagged_group", subject: "x", chatId: UNTAGGED }, "chatId");

    const r = await call("priya", "POST", "/tickets", {
      channel: "phone",
      clientName: "  Alpha Markets ",
      mt5Login: "204411",
      subject: "Cannot log in to MT5",
      description: "Called at 10:05",
      category: "Trading platform",
      priority: "urgent",
      openedBy: users.boss.userId,
      opened_by_user_id: users.boss.userId,
    });
    assert.equal(r.status, 201);
    const t = r.json.ticket;
    assert.deepEqual(
      [t.source, t.channel, t.clientName, t.mt5Login, t.subject, t.category, t.priority, t.status, t.openedBy.name, t.chatId],
      ["manual", "phone", "Alpha Markets", "204411", "Cannot log in to MT5", "Trading platform", "urgent", "open", "Priya Shah", null]
    );
    assert.equal(t.slaDueAt - t.clientMessageAt, 30 * MIN);
    assert.equal(t.replyMs, null);
    assert.deepEqual(r.json.events.map((e) => e.type), ["opened"]);
    ids.manual = t.id;
  });

  test("a tagged-group ticket can link a client message; one ticket per message", async () => {
    const k1 = await msg({ client: "K", text: "Please call me", at: T0 + 90 * MIN });
    const groups = (await call("priya", "GET", "/picker/groups")).json.groups;
    assert.deepEqual(groups.map((g) => g.chatId), [TAGGED]);
    const picks = (await call("priya", "GET", `/picker/messages?chatId=${encodeURIComponent(TAGGED)}`)).json.messages;
    assert.equal(picks[0].id, k1);
    assert.equal(picks[0].hasTicket, false);
    assert.equal(picks.find((m) => m.id === ids.a1).hasTicket, true, "the message that started TKT-A");
    assert.equal(picks.find((m) => m.id === ids.a2).hasTicket, false, "only linked to TKT-A: can still get its own");

    const r = await call("priya", "POST", "/tickets", { channel: "tagged_group", chatId: TAGGED, messageId: k1, subject: "Call back" });
    assert.equal(r.status, 201);
    assert.deepEqual(
      [r.json.ticket.chatId, r.json.ticket.clientName, r.json.ticket.sourceMessageId, r.json.ticket.clientMessageAt],
      [TAGGED, "CentFX", k1, T0 + 90 * MIN]
    );
    assert.deepEqual(r.json.messages.map((m) => m.id), [k1]);

    // The chat menu's { chatId, messageId } body: refused on a message that started a ticket…
    for (const m of [k1, ids.a1]) {
      const dup = await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: m });
      assert.deepEqual([dup.status, dup.json.code], [409, "already_open"]);
    }
    // …but a message only linked to another ticket gets its own, and moves off the old one.
    const own = await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: ids.a2 });
    assert.equal(own.status, 201);
    assert.deepEqual(own.json.messages.map((m) => m.id), [ids.a2]);
    const old = (await call("ravi", "GET", `/tickets/${ids.tA}`)).json;
    assert.deepEqual([old.events[0].type, old.events[0].toValue], ["message_moved", own.json.ticket.key]);
    assert.ok(!old.messages.some((m) => m.id === ids.a2));
    const reply = (await pool.query(`SELECT id FROM messages WHERE from_me ORDER BY ts DESC LIMIT 1`)).rows[0].id;
    assert.equal((await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: reply })).json.code, "not_a_client_message");
    const dm = await msg({ chat: UNTAGGED, client: "K", text: "x", at: T0 + 90 * MIN });
    assert.equal((await call("ravi", "POST", "/tickets", { chatId: UNTAGGED, messageId: dm })).json.code, "group_not_tagged");
    assert.equal((await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: "nope" })).json.code, "unknown_message");

    // …and on a fresh message: a manual Tagged group ticket with the message's first line as subject.
    const l1 = await msg({ client: "L", text: "Refund my fee\nthanks", at: T0 + 91 * MIN });
    const menu = await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: l1 });
    assert.equal(menu.status, 201);
    assert.deepEqual(
      [menu.json.ticket.source, menu.json.ticket.channel, menu.json.ticket.subject, menu.json.ticket.openedBy.name],
      ["manual", "tagged_group", "Refund my fee", "Ravi Kumar"]
    );
    assert.match(menu.json.ticket.key, /^TKT-\d+$/);
  });

  test("status, priority, category and notes write one event each; any writer may close, reopen only for the owner, the closer or an admin", async () => {
    const id = ids.manual; // Priya's
    const before = new Set((await call("priya", "GET", `/tickets/${id}`)).json.events.map((e) => e.id));

    // Anyone who writes may move it between open and waiting.
    let r = await call("ravi", "PATCH", `/tickets/${id}`, { status: "waiting_client" });
    assert.equal(r.json.ticket.status, "waiting_client");
    // Waiting on finance was removed on 2026-11-10.
    assert.equal((await call("ravi", "PATCH", `/tickets/${id}`, { status: "waiting_finance" })).status, 400);
    r = await call("priya", "PATCH", `/tickets/${id}`, { category: "Deposit" });
    assert.equal(r.json.ticket.category, "Deposit");
    r = await call("priya", "PATCH", `/tickets/${id}`, { priority: "low" });
    r = await call("priya", "POST", `/tickets/${id}/notes`, { body: "  Called the client  " });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json.notes.map((n) => [n.body, n.authorName]), [["Called the client", "Priya Shah"]]);
    assert.equal((await call("priya", "POST", `/tickets/${id}/notes`, { body: " " })).status, 400);
    assert.equal((await call("priya", "PATCH", `/tickets/${id}`, { category: "Nope" })).json.field, "category");
    assert.equal((await call("priya", "PATCH", `/tickets/${id}`, {})).status, 400);

    // Close: any writer may close — even Ravi, who did not open it; the ticket records who closed it.
    r = await call("ravi", "PATCH", `/tickets/${id}`, { status: "done", closeReason: "not_a_ticket" });
    assert.deepEqual(
      [r.json.ticket.status, r.json.ticket.closeReason, r.json.ticket.closedBy.name],
      ["done", "not_a_ticket", "Ravi Kumar"]
    );
    // Reopen: not Maya (403, she neither opened nor closed it); Ravi can undo his own close.
    const reopenByMaya = await call("maya", "PATCH", `/tickets/${id}`, { status: "open" });
    assert.deepEqual([reopenByMaya.status, reopenByMaya.json.code], [403, "not_your_ticket"]);
    assert.match(reopenByMaya.json.error, /Priya Shah, Ravi Kumar or an admin/);
    r = await call("ravi", "PATCH", `/tickets/${id}`, { status: "open" });
    assert.deepEqual(
      [r.json.ticket.id, r.json.ticket.status, r.json.ticket.closedBy, r.json.ticket.reopenCount],
      [id, "open", null, 1]
    );
    // The closer's right goes with the close: once Priya closes it, Ravi can't reopen; an admin can.
    r = await call("priya", "PATCH", `/tickets/${id}`, { status: "done" });
    assert.equal(r.json.ticket.closedBy.name, "Priya Shah");
    // A panel that still showed it open can't silently reopen it with a "waiting" click.
    const stale = await call("boss", "PATCH", `/tickets/${id}`, { status: "waiting_client" });
    assert.deepEqual([stale.status, stale.json.code], [409, "ticket_closed"]);
    const reopenByRavi = await call("ravi", "PATCH", `/tickets/${id}`, { status: "open" });
    assert.deepEqual([reopenByRavi.status, reopenByRavi.json.code], [403, "not_your_ticket"]);
    assert.match(reopenByRavi.json.error, /Only Priya Shah or an admin/);
    r = await call("boss", "PATCH", `/tickets/${id}`, { status: "open" });
    assert.deepEqual([r.json.ticket.status, r.json.ticket.closedBy, r.json.ticket.reopenCount], ["open", null, 2]);
    // Same status again changes nothing.
    r = await call("boss", "PATCH", `/tickets/${id}`, { status: "open" });

    const added = r.json.events.filter((e) => !before.has(e.id)).sort((a, b) => a.id - b.id);
    assert.deepEqual(
      added.map((e) => [e.type, e.fromValue, e.toValue]),
      [
        ["status_changed", "open", "waiting_client"],
        ["category_changed", "Trading platform", "Deposit"],
        ["priority_changed", "urgent", "low"],
        ["note_added", null, null],
        ["closed", "waiting_client", "done"],
        ["reopened", "done", "open"],
        ["closed", "open", "done"],
        ["reopened", "done", "open"],
      ]
    );
    assert.deepEqual(added.filter((e) => e.type === "closed").map((e) => e.note), ["not_a_ticket", "done"]);
    assert.deepEqual(added.filter((e) => e.type === "reopened").map((e) => e.actorName), ["Ravi Kumar", "Boss Admin"]);
  });

  test("a note's @mentions are checked server-side and alert only the tagged teammates", async () => {
    const id = ids.manual;
    const subject = (await call("priya", "GET", `/tickets/${id}`)).json.ticket.subject;
    // Maya's login is disabled: she can't be tagged any more.
    await pool.query(`UPDATE auth_users SET enabled = FALSE WHERE id = $1`, [users.maya.userId]);
    emitted.length = 0;
    try {
      const r = await call("priya", "POST", `/tickets/${id}/notes`, {
        body: "@Ravi Kumar @Vik Viewer please check the settings",
        mentions: [
          { userId: users.ravi.userId, displayName: "Fake label" },
          { userId: users.vik.userId },
          { userId: users.ravi.userId },
          { userId: users.maya.userId },
          { userId: users.priya.userId },
          { userId: 999999 },
          { userId: "x" },
        ],
      });
      assert.equal(r.status, 201);
      assert.deepEqual(r.json.notes.at(-1).mentions, [
        { userId: users.ravi.userId, displayName: "Ravi Kumar" },
        { userId: users.vik.userId, displayName: "Vik Viewer" },
      ]);
      // Ravi and Vik get one alert each, in their own rooms; the writer, who
      // tagged herself, is neither stored nor alerted.
      const alerts = emitted.filter((e) => e.event === "ticket:mention");
      assert.deepEqual(
        alerts.map((e) => e.room),
        [`user:${users.ravi.userId}`, `user:${users.vik.userId}`]
      );
      assert.deepEqual(alerts[0].payload, {
        sessionId: SID,
        ticketId: id,
        ticketNo: `TKT-${id}`,
        subject,
        fromUserId: users.priya.userId,
        fromUserName: "Priya Shah",
        preview: "@Ravi Kumar @Vik Viewer please check the settings",
        ts: alerts[0].payload.ts,
      });

      // A note without mentions alerts nobody and stores none.
      emitted.length = 0;
      const plain = await call("priya", "POST", `/tickets/${id}/notes`, { body: "no tags here" });
      assert.equal(plain.json.notes.at(-1).mentions, null);
      assert.deepEqual(emitted.filter((e) => e.event === "ticket:mention"), []);
      // Viewers still can't write notes at all.
      assert.equal((await call("vik", "POST", `/tickets/${id}/notes`, { body: "hi", mentions: [{ userId: users.ravi.userId }] })).status, 403);

      // "Tagged me" lists the open tickets a note tagged you on, with its count;
      // Maya (not tagged) and Priya (the writer) don't get it.
      const tagged = async (who) => (await call(who, "GET", "/tickets?tab=tagged")).json.tickets.map((t) => t.id);
      assert.deepEqual(await tagged("ravi"), [id]);
      assert.deepEqual(await tagged("vik"), [id]);
      assert.deepEqual(await tagged("priya"), []);
      assert.equal((await call("ravi", "GET", "/tickets/summary")).json.tabs.tagged, 1);
      assert.equal((await call("priya", "GET", "/tickets/summary")).json.tabs.tagged, 0);
    } finally {
      await pool.query(`UPDATE auth_users SET enabled = TRUE WHERE id = $1`, [users.maya.userId]);
    }
  });

  test("a priority change moves the SLA deadline unless the ticket is done", async () => {
    const open = (await call("priya", "GET", `/tickets/${ids.manual}`)).json.ticket;
    let r = await call("priya", "PATCH", `/tickets/${ids.manual}`, { priority: "high" });
    assert.equal(r.json.ticket.slaDueAt, open.clientMessageAt + 60 * MIN);

    const done = (await call("ravi", "GET", `/tickets/${ids.tA}`)).json.ticket;
    r = await call("ravi", "PATCH", `/tickets/${ids.tA}`, { priority: "urgent" });
    assert.deepEqual([r.json.ticket.priority, r.json.ticket.slaDueAt], ["urgent", done.slaDueAt]);
  });

  test("assign: any writer sets or clears who works an open ticket, one event each; only admins/operators, never on a done ticket", async () => {
    const path = `/tickets/${ids.manual}`;
    const assigneeEvents = (detail) => detail.events.filter((e) => e.type === "assignee_changed");

    let r = await call("priya", "PATCH", path, { assigneeUserId: users.ravi.userId });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.ticket.assignee, { id: users.ravi.userId, name: "Ravi Kumar" });
    assert.equal(r.json.ticket.openedBy.id, users.priya.userId, "the opener still owns it");
    let ev = assigneeEvents(r.json);
    assert.deepEqual(
      ev.map((e) => [e.actorName, e.fromValue, e.toValue]),
      [["Priya Shah", null, "Ravi Kumar"]]
    );

    // The same person again changes nothing and logs nothing.
    r = await call("ravi", "PATCH", path, { assigneeUserId: users.ravi.userId });
    assert.equal(assigneeEvents(r.json).length, 1);

    // The list carries it, for viewers too.
    const row = (await call("vik", "GET", "/tickets?tab=open")).json.tickets.find((t) => t.id === ids.manual);
    assert.deepEqual(row.assignee, { id: users.ravi.userId, name: "Ravi Kumar" });

    // A viewer can't assign, nor be assigned; a bad id is refused. Nothing moves.
    assert.equal((await call("vik", "PATCH", path, { assigneeUserId: users.maya.userId })).status, 403);
    r = await call("priya", "PATCH", path, { assigneeUserId: users.vik.userId });
    assert.deepEqual([r.status, r.json.code], [400, "unknown_assignee"]);
    r = await call("priya", "PATCH", path, { assigneeUserId: "abc" });
    assert.equal(r.status, 400);
    await pool.query(`UPDATE auth_users SET enabled = FALSE WHERE id = $1`, [users.maya.userId]);
    try {
      r = await call("priya", "PATCH", path, { assigneeUserId: users.maya.userId });
      assert.deepEqual([r.status, r.json.code], [400, "unknown_assignee"], "a disabled login can't take tickets");
    } finally {
      await pool.query(`UPDATE auth_users SET enabled = TRUE WHERE id = $1`, [users.maya.userId]);
    }

    // Reassign, then unassign: each writes its own from → to.
    r = await call("boss", "PATCH", path, { assigneeUserId: users.maya.userId });
    r = await call("ravi", "PATCH", path, { assigneeUserId: null });
    assert.equal(r.json.ticket.assignee, null);
    ev = assigneeEvents(r.json);
    assert.deepEqual(
      ev.map((e) => [e.actorName, e.fromValue, e.toValue]),
      [
        ["Ravi Kumar", "Maya Iyer", null],
        ["Boss Admin", "Ravi Kumar", "Maya Iyer"],
        ["Priya Shah", null, "Ravi Kumar"],
      ]
    );

    // A done ticket's work is over: reopen it first.
    r = await call("ravi", "PATCH", `/tickets/${ids.tA}`, { assigneeUserId: users.ravi.userId });
    assert.deepEqual([r.status, r.json.code], [409, "ticket_closed"]);
    assert.equal((await call("ravi", "GET", `/tickets/${ids.tA}`)).json.ticket.assignee, null);
  });

  test("the viewer's tickets lead the open tabs (assigned to them or @mentioned in a note); everyone's others follow in the usual order", async () => {
    const rank = { urgent: 0, high: 1, normal: 2, low: 3 };
    const now = Date.now();
    const usual = (a, b) =>
      Number(b.slaDueAt < now) - Number(a.slaDueAt < now) || rank[a.priority] - rank[b.priority] || a.slaDueAt - b.slaDueAt || a.id - b.id;
    const open = async (who) => (await call(who, "GET", "/tickets?tab=open")).json.tickets;
    const isMine = (t) => t.forMe.assigned || t.forMe.mentioned;
    const ids_ = (list) => list.map((t) => t.id);

    const before = await open("maya");
    const free = before.filter((t) => !isMine(t));
    assert.ok(free.length >= 2, "needs two open tickets that aren't Maya's yet");
    const assigned = free[free.length - 1]; // sorts last today
    const mentioned = free[free.length - 2];
    await call("priya", "PATCH", `/tickets/${assigned.id}`, { assigneeUserId: users.maya.userId });
    await call("ravi", "POST", `/tickets/${mentioned.id}/notes`, { body: "Maya please check", mentions: [{ userId: users.maya.userId }] });

    try {
      const list = await open("maya");
      const pinned = list.filter(isMine);
      const rest = list.filter((t) => !isMine(t));
      assert.equal(list.length, before.length, "nothing is hidden");
      assert.deepEqual(ids_(list), ids_([...pinned, ...rest]), "hers come first");
      assert.deepEqual(ids_(pinned), ids_([...pinned].sort(usual)));
      assert.deepEqual(ids_(rest), ids_([...rest].sort(usual)));
      assert.deepEqual(list.find((t) => t.id === assigned.id).forMe, { assigned: true, mentioned: false });
      assert.deepEqual(list.find((t) => t.id === mentioned.id).forMe, { assigned: false, mentioned: true });

      // Someone else sees the same tickets, not flagged as theirs and not pinned for Maya.
      const boss = await open("boss");
      assert.deepEqual(boss.find((t) => t.id === assigned.id).forMe, { assigned: false, mentioned: false });
      assert.deepEqual(ids_(boss.filter((t) => !isMine(t))), ids_(boss.filter((t) => !isMine(t)).sort(usual)));
    } finally {
      await call("priya", "PATCH", `/tickets/${assigned.id}`, { assigneeUserId: null });
    }
  });

  test("tabs: open tabs show every open ticket whatever the dates; Done uses the range", async () => {
    const get = async (qs) => (await call("ravi", "GET", `/tickets?${qs}`)).json;
    const all = (await pool.query(`SELECT id, status, opened_by_user_id, closed_at FROM tickets`)).rows;
    const notDone = all.filter((t) => t.status !== "done");

    const open = await get("tab=open");
    assert.equal(open.tickets.length, notDone.length);
    // A range that matches nothing changes nothing on an open tab.
    const far = `from=${T0 - 10 * 24 * 60 * MIN}&to=${T0 - 9 * 24 * 60 * MIN}`;
    assert.deepEqual((await get(`tab=open&${far}`)).tickets.map((t) => t.id), open.tickets.map((t) => t.id));
    assert.equal((await get(`tab=mine&${far}`)).tickets.length, notDone.filter((t) => t.opened_by_user_id === users.ravi.userId).length);
    assert.equal((await get(`tab=done&${far}`)).tickets.length, 0);
    const done = await get("tab=done");
    assert.equal(done.tickets.length, all.filter((t) => t.status === "done").length);
    assert.equal(done.limited, false);
    // Done in the engine's hour only.
    const hour = await get(`tab=done&from=${T0}&to=${T0 + 60 * MIN}`);
    assert.ok(hour.tickets.length > 0 && hour.tickets.every((t) => t.closedAt >= T0 && t.closedAt < T0 + 60 * MIN));

    // Overdue first, then priority: the fresh manual ticket is not overdue and sorts after the overdue ones.
    // Read as someone none of the tickets are pinned for (the viewer's own lead, see "the viewer's tickets lead …").
    const overdue = await get("tab=overdue");
    assert.ok(!overdue.tickets.some((t) => t.id === ids.manual));
    let plain = null;
    for (const who of ["boss", "vik", "priya", "maya"]) {
      const list = (await call(who, "GET", "/tickets?tab=open")).json.tickets;
      if (!list.some((t) => t.forMe.assigned || t.forMe.mentioned)) plain = list;
      if (plain) break;
    }
    assert.ok(plain, "someone has no pinned tickets");
    const order = plain.map((t) => t.id);
    assert.ok(order.indexOf(ids.manual) > Math.max(...overdue.tickets.map((t) => order.indexOf(t.id))));

    await call("ravi", "PATCH", `/tickets/${ids.tC}`, { status: "waiting_client" });
    assert.deepEqual((await get("tab=waiting")).tickets.map((t) => t.id), [ids.tC]);

    const s = (await call("ravi", "GET", `/tickets/summary?dayStart=${T0}&from=${T0}&to=${T0 + 60 * MIN}`)).json;
    assert.deepEqual(s.tabs, {
      mine: (await get("tab=mine")).tickets.length,
      tagged: (await get("tab=tagged")).tickets.length,
      open: open.tickets.length,
      waiting: 1,
      overdue: overdue.tickets.length,
      done: hour.tickets.length,
    });
    assert.equal(s.mine, s.tabs.mine);
    assert.equal(s.openNow, open.tickets.length);
    assert.equal(s.pastSla, overdue.tickets.length);
    assert.equal(s.waiting, 1);
    // The sidebar badge's call: no parameters at all.
    assert.equal((await call("ravi", "GET", "/tickets/summary")).json.mine, s.mine);
    assert.equal((await call("ravi", "GET", "/tickets/summary?dayStart=abc")).status, 400);
  });

  test("search and filters", async () => {
    const get = async (qs) => (await call("ravi", "GET", `/tickets?tab=open&${qs}`)).json.tickets.map((t) => t.id);
    assert.deepEqual(await get("q=204411"), [ids.manual]);
    assert.deepEqual(await get("q=alpha%20markets"), [ids.manual]);
    assert.deepEqual(await get(`q=TKT-${ids.manual}`), [ids.manual]);
    assert.deepEqual(await get("q=cannot%20log"), [ids.manual]);
    assert.deepEqual(await get("q=%25"), [], "% is a literal, not a wildcard");
    assert.deepEqual(await get("priority=high"), [ids.manual]);
    assert.deepEqual(await get("category=Deposit"), [ids.manual]);
    const priyas = await get(`openedBy=${users.priya.userId}`);
    assert.ok(priyas.includes(ids.manual) && !priyas.includes(ids.tA));
    // Tag (client) and source filters, combinable with the others.
    const all = (await call("ravi", "GET", "/tickets?tab=open")).json.tickets;
    const tagId = all.find((t) => t.tag)?.tag.id;
    assert.deepEqual(await get(`tagId=${tagId}`), all.filter((t) => t.tag?.id === tagId).map((t) => t.id));
    assert.ok(!(await get(`tagId=${tagId}`)).includes(ids.manual), "the phone ticket has no tag");
    assert.deepEqual(await get("source=manual"), all.filter((t) => t.source === "manual").map((t) => t.id));
    assert.deepEqual(await get("source=chat"), all.filter((t) => t.source === "chat").map((t) => t.id));
    assert.deepEqual(await get(`source=manual&tagId=${tagId}&openedBy=${users.priya.userId}`),
      all.filter((t) => t.source === "manual" && t.tag?.id === tagId && t.openedBy?.id === users.priya.userId).map((t) => t.id));
    assert.equal((await call("ravi", "GET", "/tickets?tab=open&source=fax")).status, 400);
    assert.equal((await call("ravi", "GET", "/tickets?tab=open&tagId=abc")).status, 400);

    // Viewers get the filter choices too (the tag routes themselves are admin-only).
    const opts = (await call("vik", "GET", "/tickets/filter-options")).json;
    assert.deepEqual(opts.users.map((u) => u.name), ["Priya Shah", "Ravi Kumar"]);
    assert.deepEqual(opts.tags.map((t) => [t.name, t.color]), [["CentFX", "blue"]]);
  });

  test("SLA minutes are admin settings; bad values are refused", async () => {
    let r = await call("boss", "PUT", "/settings", { sla: { urgent: 15, low: 2880 } });
    assert.deepEqual(r.json.sla, { urgent: 15, high: 60, normal: 240, low: 2880 });
    r = await call("boss", "PUT", "/settings", { sla: { urgent: 0 } });
    assert.deepEqual([r.status, r.json.field], [400, "sla.urgent"]);
    r = await call("boss", "PUT", "/settings", { sla: { asap: 5 } });
    assert.equal(r.status, 400);
    const t = await call("ravi", "POST", "/tickets", { channel: "internal", subject: "Fix report", priority: "urgent" });
    assert.equal(t.json.ticket.slaDueAt - t.json.ticket.clientMessageAt, 15 * MIN);
  });

  test("writes need the CSRF token", async () => {
    assert.equal((await call("priya", "PATCH", `/tickets/${ids.manual}`, { status: "done" }, { csrf: false })).status, 403);
    assert.equal((await call("priya", "POST", "/tickets", { channel: "phone", subject: "x" }, { csrf: false })).status, 403);
  });

  test("per-employee counts: done goes to whoever closed the ticket, pending stays with the opener", async () => {
    const counts = async (qs = "") =>
      new Map((await call("vik", "GET", `/tickets/by-employee${qs}`)).json.counts.map((c) => [c.userId, c]));
    const of = (m, who) => m.get(users[who].userId) ?? { userId: users[who].userId, done: 0, pending: 0 };
    const before = await counts();

    // Priya opened the manual ticket; Ravi closes it.
    const r = await call("ravi", "PATCH", `/tickets/${ids.manual}`, { status: "done" });
    assert.equal(r.json.ticket.closedBy.name, "Ravi Kumar");
    const after = await counts();
    assert.equal(of(after, "ravi").done, of(before, "ravi").done + 1);
    assert.equal(of(after, "ravi").pending, of(before, "ravi").pending);
    assert.equal(of(after, "priya").done, of(before, "priya").done);
    assert.equal(of(after, "priya").pending, of(before, "priya").pending - 1);

    // The Done list behind Ravi's number is exactly the tickets he closed.
    const ravis = (await call("vik", "GET", `/tickets?tab=done&closedBy=${users.ravi.userId}`)).json.tickets;
    assert.ok(ravis.some((t) => t.id === ids.manual));
    assert.ok(ravis.every((t) => t.closedBy?.id === users.ravi.userId));
    assert.equal(ravis.length, of(after, "ravi").done);
    const opts = (await call("vik", "GET", "/tickets/filter-options")).json;
    assert.ok(opts.closers.some((u) => u.id === users.ravi.userId));

    // Done counts by closed time: a range ending at this close leaves it out.
    const until = await counts(`?to=${r.json.ticket.closedAt}`);
    assert.equal(of(until, "ravi").done, of(after, "ravi").done - 1);
  });

  test("attach to ticket: a client message joins an open or done ticket of its client; a done one reopens only by the rule", async () => {
    const at = T0 + 600 * MIN;
    const attach = (who, ticketId, body) => call(who, "POST", `/tickets/${ticketId}/messages`, { chatId: TAGGED, ...body });
    // Priya opens a ticket on a client message from the chat menu; Ravi closes it.
    const first = await msg({ client: "Q", text: "Withdrawal stuck", at });
    let r = await call("priya", "POST", "/tickets", { chatId: TAGGED, messageId: first });
    const tid = r.json.ticket.id;
    r = await call("ravi", "PATCH", `/tickets/${tid}`, { status: "done" });
    assert.equal(r.json.ticket.status, "done");

    // The same thing happens again a day later.
    const again = await msg({ client: "Q", text: "Withdrawal stuck again", at: at + 1440 * MIN });

    // The picker lists the client's tickets, not-done first, with who may reopen each.
    const pick = async (who, qs = "") =>
      (await call(who, "GET", `/picker/tickets?chatId=${encodeURIComponent(TAGGED)}&messageId=${again}${qs}`)).json;
    let p = await pick("maya");
    assert.equal(p.tag.name, "CentFX");
    assert.deepEqual([p.startedTicketId, p.onTicketId], [null, null]);
    assert.deepEqual(
      [p.tickets.find((t) => t.id === tid).status, p.tickets.find((t) => t.id === tid).canReopen],
      ["done", false]
    );
    const firstDone = p.tickets.findIndex((t) => t.status === "done");
    assert.ok(firstDone >= 0 && p.tickets.slice(firstDone).every((t) => t.status === "done"));
    assert.equal((await pick("ravi")).tickets.find((t) => t.id === tid).canReopen, true);
    assert.ok((await pick("maya", `&q=TKT-${tid}`)).tickets.some((t) => t.id === tid));

    // Maya may attach but not reopen: asking for both changes nothing.
    r = await attach("maya", tid, { messageId: again, reopen: true });
    assert.deepEqual([r.status, r.json.code], [403, "not_your_ticket"]);
    assert.deepEqual(await links(tid), [[first, "client"]]);
    r = await attach("maya", tid, { messageId: again });
    assert.equal(r.status, 200);
    assert.equal(r.json.ticket.status, "done");
    assert.deepEqual(r.json.messages.map((m) => m.id), [first, again]);
    const linked = r.json.events.find((e) => e.type === "message_linked");
    assert.deepEqual([linked.actorName, linked.messageId], ["Maya Iyer", again]);
    assert.equal((await pick("maya")).onTicketId, tid);
    r = await attach("maya", tid, { messageId: again });
    assert.deepEqual([r.status, r.json.code], [409, "already_attached"]);

    // Ravi closed it, so he may attach and reopen it: still the same ticket.
    const third = await msg({ client: "Q", text: "Still not received", at: at + 1441 * MIN });
    r = await attach("ravi", tid, { messageId: third, reopen: true });
    assert.deepEqual(
      [r.json.ticket.id, r.json.ticket.status, r.json.ticket.reopenCount, r.json.ticket.closedBy],
      [tid, "open", 1, null]
    );
    assert.equal(r.json.events.find((e) => e.type === "reopened").actorName, "Ravi Kumar");

    // A message linked to one ticket moves to the one it is attached to.
    const fourth = await msg({ client: "Q", text: "Also my deposit", at: at + 1442 * MIN });
    const other = (await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: fourth })).json.ticket.id;
    emitted.length = 0;
    r = await attach("ravi", other, { messageId: third });
    assert.deepEqual(r.json.messages.map((m) => m.id), [third, fourth]);
    assert.deepEqual(await links(tid), [[first, "client"], [again, "client"]]);
    assert.equal((await lastEvent(tid)).kind, "message_moved");
    assert.deepEqual(emitted.at(-1).payload.ids.sort((a, b) => a - b), [tid, other].sort((a, b) => a - b));

    // A message that opened a ticket stays there; own replies and viewers are refused.
    r = await attach("ravi", tid, { messageId: fourth });
    assert.deepEqual([r.status, r.json.code, r.json.error], [409, "message_has_ticket", `TKT-${other} was opened on this message, so it stays there.`]);
    const reply = await msg({ text: "Looking into it", at: at + 1443 * MIN, by: "ravi" });
    assert.equal((await attach("ravi", tid, { messageId: reply })).json.code, "not_a_client_message");
    assert.equal((await attach("ravi", 999999, { messageId: again })).status, 404);
    assert.equal((await attach("vik", tid, { messageId: again })).status, 403);
    assert.equal((await call("vik", "GET", `/picker/tickets?chatId=${encodeURIComponent(TAGGED)}`)).status, 403);

    // Another client's ticket: in a client's group the picker shows only that
    // client (whatever the search or scope asks), and the server refuses it.
    const phone = (await call("ravi", "POST", "/tickets", { channel: "phone", subject: "Call back Rahul" })).json.ticket.id;
    p = await pick("ravi");
    assert.equal(p.scopeTagId, p.tag.id);
    assert.deepEqual(p.tags.map((x) => x.name), ["CentFX"]);
    assert.ok(!p.tickets.some((t) => t.id === phone));
    p = await pick("ravi", "&q=Rahul");
    assert.deepEqual([p.scopeTagId, p.tickets.map((t) => t.id)], [p.tag.id, []]);
    p = await pick("ravi", "&scope=all");
    assert.equal(p.scopeTagId, p.tag.id);
    assert.ok(!p.tickets.some((t) => t.id === phone));
    assert.equal((await call("ravi", "GET", `/picker/tickets?chatId=${encodeURIComponent(TAGGED)}&scope=x`)).status, 400);
    // Search inside the client still matches its tag name (also on the Tickets page).
    assert.ok((await pick("ravi", "&q=centfx")).tickets.some((t) => t.id === tid));
    const fifth = await msg({ client: "Q", text: "Rahul asked me to write", at: at + 1445 * MIN });
    r = await attach("ravi", phone, { messageId: fifth });
    assert.deepEqual([r.status, r.json.code], [409, "other_client"]);
    assert.equal(r.json.error, `TKT-${phone} is another client's ticket. Pick a CentFX ticket.`);
    assert.equal((await attach("ravi", tid, { messageId: fifth })).status, 200);
  });

  test("team chat: any message in the team's own group, an employee's included, can be tagged onto an open ticket", async () => {
    const at = T0 + 4000 * MIN;
    const attach = (who, ticketId, body) => call(who, "POST", `/tickets/${ticketId}/messages`, { chatId: UNTAGGED, ...body });
    const q = await msg({ client: "R", text: "Bonus not added", at });
    const tid = (await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: q })).json.ticket.id;
    const asked = await msg({ chat: UNTAGGED, client: "S", text: "Who is checking the bonus case?", at: at + MIN });
    const mine = await msg({ chat: UNTAGGED, text: "I'll ask finance", at: at + 2 * MIN, by: "priya" });

    // The picker offers every client's open tickets, none done, no Group tag.
    const p = (await call("maya", "GET", `/picker/tickets?chatId=${encodeURIComponent(UNTAGGED)}&messageId=${mine}`)).json;
    assert.deepEqual([p.team, p.tag, p.onTicketId], [true, null, null]);
    assert.ok(p.tickets.some((t) => t.id === tid));
    assert.ok(p.tickets.length > 0 && p.tickets.every((t) => t.status !== "done"));

    let r = await attach("maya", tid, { messageId: asked });
    assert.equal(r.status, 200);
    r = await attach("maya", tid, { messageId: mine });
    assert.equal(r.status, 200);
    const team = r.json.messages.filter((m) => m.role === "internal");
    assert.deepEqual(
      team.map((m) => [m.id, m.chatName, m.fromMe]),
      [
        [asked, "Staff chat", false],
        [mine, "Staff chat", true],
      ]
    );
    assert.equal(team[1].senderName, "Priya Shah");
    const linked = r.json.events.find((e) => e.type === "message_linked");
    assert.deepEqual([linked.actorName, linked.note], ["Maya Iyer", "internal"]);
    assert.deepEqual(await links(tid), [[q, "client"], [asked, "internal"], [mine, "internal"]]);
    r = await attach("maya", tid, { messageId: mine });
    assert.deepEqual([r.status, r.json.code], [409, "already_attached"]);

    // Done tickets refuse; so do one-to-one chats and viewers.
    await call("ravi", "PATCH", `/tickets/${tid}`, { status: "done" });
    const late = await msg({ chat: UNTAGGED, client: "S", text: "Fixed?", at: at + 3 * MIN });
    r = await attach("maya", tid, { messageId: late });
    assert.deepEqual([r.status, r.json.code], [409, "ticket_closed"]);
    r = await attach("maya", tid, { chatId: "919800000000@s.whatsapp.net", messageId: "x" });
    assert.deepEqual([r.status, r.json.code], [400, "not_a_group"]);
    assert.equal((await attach("vik", tid, { messageId: late })).status, 403);
  });

  test("a client's @tag in the ticket comes with its resolved name, like the chat", async () => {
    const lid = "125735922589913";
    await pool.query(`INSERT INTO contacts (session_id, jid, push_name, updated_at) VALUES ($1, $2, 'Dinesh Desk', $3)`, [
      SID,
      `${lid}@lid`,
      T0,
    ]);
    const m = await msg({ client: "M", text: `@${lid} mujhe yaha demo account chahiye`, at: T0 + 3000 * MIN });
    const opened = (await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: m })).json;
    const want = [{ digits: lid, name: "Dinesh Desk" }];
    const pick = (list) => list.map((x) => ({ digits: x.digits, name: x.name }));
    assert.equal(opened.ticket.subject, `@${lid} mujhe yaha demo account chahiye`, "stored as sent");
    assert.deepEqual(pick(opened.ticket.mentions), want, "detail: the ticket");
    assert.deepEqual(pick(opened.messages.find((x) => x.id === m).mentions), want, "detail: its chat message");
    const listed = (await call("ravi", "GET", "/tickets?tab=open")).json.tickets.find((t) => t.id === opened.ticket.id);
    assert.deepEqual(pick(listed.mentions), want, "the list");
    const picked = (await call("ravi", "GET", `/picker/messages?chatId=${encodeURIComponent(TAGGED)}`)).json.messages;
    assert.deepEqual(pick(picked.find((x) => x.id === m).mentions), want, "the New ticket picker");
  });
});

test("nothing under src/ticketing can reach a WhatsApp send path", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "ticketing");
  const banned = /sessionManager|baileys|notifications\/|\/push|fcm|outbox|server\.js/i;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".js"))) {
    const src = fs.readFileSync(path.join(dir, file), "utf8");
    for (const [, spec] of src.matchAll(/(?:import|from)\s*\(?\s*["']([^"']+)["']/g)) {
      assert.doesNotMatch(spec, banned, `${file} imports ${spec}`);
    }
  }
});
