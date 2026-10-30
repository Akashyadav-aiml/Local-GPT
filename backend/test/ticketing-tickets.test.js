// Tickets from employees' portal replies (src/ticketing/engine.js) and the
// ticket API, against a throwaway Postgres database. Messages are inserted
// straight into `messages`, as the WhatsApp pipeline would leave them, then
// one engine tick runs. Needs DATABASE_URL (or TEST_DATABASE_URL) on a server
// where the user may CREATE DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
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

let server;
let base;
let pool;
let runTicketTick;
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

let seq = 0;
/** A messages row. `by` = portal user name (a portal reply); omit for a client message. */
async function msg({ chat = TAGGED, text, at, by, phone = false, quoted = null, status = 3, failed = false }) {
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
      fromMe ? "971500000000@s.whatsapp.net" : "971555555555@s.whatsapp.net",
      fromMe ? null : "Client Co",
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

const tick = (now) => runTicketTick({ io: fakeIo, now });
const tickets = async () =>
  (await pool.query(`SELECT * FROM tickets ORDER BY id`)).rows.map((r) => ({
    id: r.id,
    source: r.source_message_id,
    status: r.status,
    by: r.opened_by_user_id,
    closedBy: r.closed_by_user_id,
    reason: r.close_reason,
  }));
const eventKinds = async (id) =>
  (await pool.query(`SELECT kind FROM ticket_events WHERE ticket_id = $1 ORDER BY id`, [id])).rows.map((r) => r.kind);

before(async () => {
  const admin = new pg.Client({ connectionString: withDb("postgres") });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = withDb(dbName);
  process.env.SKIP_DB = "";
  process.env.DISABLE_AUTH = "";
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
  ({ runTicketTick } = await import("../src/ticketing/engine.js"));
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

describe("engine", () => {
  const ids = {};

  test("replies from before the engine first ran never open tickets", async () => {
    const old = await msg({ text: "I need an account", at: T0 - 30 * MIN });
    await msg({ text: "checking", at: T0 - 29 * MIN, by: "ravi", quoted: old });
    await tick(T0);
    assert.deepEqual(await tickets(), []);
  });

  test("a portal reply 'checking' to a client message opens one ticket for that employee", async () => {
    ids.c1 = await msg({ text: "I want an account with 20k deposit", at: T0 + 1 * MIN });
    ids.r1 = await msg({ text: "Checking 👍", at: T0 + 2 * MIN, by: "ravi", quoted: ids.c1 });
    emitted.length = 0;
    const out = await tick(T0 + 10 * MIN);
    const [t] = await tickets();
    assert.deepEqual(
      { source: t.source, status: t.status, by: t.by },
      { source: ids.c1, status: "open", by: users.ravi.userId }
    );
    assert.deepEqual(await eventKinds(t.id), ["opened"]);
    assert.deepEqual(out.changed, [t.id]);
    assert.deepEqual(emitted, [{ room: `wa:${SID}`, event: "ticketing:changed", payload: { ids: [t.id] } }]);
    ids.t1 = t.id;

    // The same message is never handled twice.
    await tick(T0 + 11 * MIN);
    assert.equal((await tickets()).length, 1);
  });

  test("a second employee on the same client message joins it; no second ticket", async () => {
    await msg({ text: "on it too", at: T0 + 12 * MIN, by: "priya", quoted: ids.c1 });
    await tick(T0 + 20 * MIN);
    assert.equal((await tickets()).length, 1);
    assert.deepEqual(await eventKinds(ids.t1), ["opened", "joined"]);
  });

  test("asks, phone replies, failed sends, untagged groups and plain chat open nothing", async () => {
    const c2 = await msg({ text: "Withdrawal pending", at: T0 + 21 * MIN });
    await msg({ text: "Checking, please share your MT5 ID", at: T0 + 22 * MIN, by: "ravi", quoted: c2 });
    await msg({ text: "checking", at: T0 + 22 * MIN, phone: true, quoted: c2 });
    await msg({ text: "checking", at: T0 + 22 * MIN, by: "ravi", quoted: c2, failed: true, status: 0 });
    await msg({ text: "thanks", at: T0 + 22 * MIN, by: "ravi", quoted: c2 });
    await msg({ text: "checking", at: T0 + 22 * MIN, by: "priya" }); // not a reply
    const c3 = await msg({ chat: UNTAGGED, text: "hi", at: T0 + 21 * MIN });
    await msg({ chat: UNTAGGED, text: "checking", at: T0 + 22 * MIN, by: "ravi", quoted: c3 });
    await tick(T0 + 30 * MIN);
    assert.equal((await tickets()).length, 1);
  });

  test("an unacknowledged send waits, then counts", async () => {
    const c4 = await msg({ text: "Bonus not credited", at: T0 + 31 * MIN });
    await msg({ text: "checking", at: T0 + 32 * MIN, by: "priya", quoted: c4, status: 0 });
    await tick(T0 + 33 * MIN);
    assert.equal((await tickets()).length, 1);
    await tick(T0 + 35 * MIN);
    const all = await tickets();
    assert.equal(all.length, 2);
    assert.equal(all[1].by, users.priya.userId);
    ids.t2 = all[1].id;
  });

  test("'done' as a reply closes exactly that ticket, but only for whoever opened it", async () => {
    // Priya didn't open Ravi's ticket: her "done" on it changes nothing.
    await msg({ text: "done", at: T0 + 39 * MIN, by: "priya", quoted: ids.r1 });
    await tick(T0 + 39.5 * MIN);
    assert.equal((await tickets())[0].status, "open");

    await msg({ text: "Done ✅", at: T0 + 40 * MIN, by: "ravi", quoted: ids.r1 });
    await tick(T0 + 45 * MIN);
    const all = await tickets();
    assert.deepEqual(
      { status: all[0].status, closedBy: all[0].closedBy, reason: all[0].reason },
      { status: "closed", closedBy: users.ravi.userId, reason: "done" }
    );
    assert.equal(all[1].status, "open");
    assert.deepEqual(await eventKinds(ids.t1), ["opened", "joined", "closed"]);
  });

  test("a loose 'done' closes only that employee's newest open ticket in the group", async () => {
    const c5 = await msg({ text: "Change my leverage", at: T0 + 50 * MIN });
    await msg({ text: "let me check", at: T0 + 51 * MIN, by: "ravi", quoted: c5 });
    await tick(T0 + 55 * MIN);
    await msg({ text: "done", at: T0 + 56 * MIN, by: "ravi" });
    await tick(T0 + 60 * MIN);
    const all = await tickets();
    assert.equal(all.find((t) => t.source === c5).status, "closed");
    assert.equal(all.find((t) => t.id === ids.t2).status, "open", "Priya's ticket is untouched");
  });

  test("the client coming back on an old message opens a new ticket; the old one stays closed", async () => {
    await msg({ text: "checking again", at: T0 + 61 * MIN, by: "ravi", quoted: ids.c1 });
    await tick(T0 + 65 * MIN);
    const onC1 = (await tickets()).filter((t) => t.source === ids.c1);
    assert.deepEqual(onC1.map((t) => t.status), ["closed", "open"]);
  });

  test("the engine never changes a chat message", async () => {
    const snapshot = async () =>
      (await pool.query(`SELECT md5(string_agg(m::text, '|' ORDER BY id)) AS h FROM messages m`)).rows[0].h;
    const before = await snapshot();
    const c6 = await msg({ text: "KYC stuck", at: T0 + 70 * MIN });
    await msg({ text: "checking", at: T0 + 71 * MIN, by: "priya", quoted: c6 });
    const withNew = await snapshot();
    await tick(T0 + 75 * MIN);
    assert.equal(await snapshot(), withNew);
    assert.notEqual(before, withNew);
  });

  test("an admin's 'done' closes anyone's ticket", async () => {
    const c8 = await msg({ text: "Swap free request", at: T0 + 86 * MIN });
    await msg({ text: "checking", at: T0 + 86.5 * MIN, by: "priya", quoted: c8 });
    await msg({ text: "done", at: T0 + 87 * MIN, by: "boss", quoted: c8 });
    await tick(T0 + 88 * MIN);
    const t = (await tickets()).find((x) => x.source === c8);
    assert.deepEqual([t.status, t.by, t.closedBy], ["closed", users.priya.userId, users.boss.userId]);
  });

  test("admin-edited phrases take effect on the next tick", async () => {
    const r = await call("boss", "PUT", "/settings", { open: ["dekh raha"] });
    assert.deepEqual(r.json.open, ["dekh raha"]);
    const c7 = await msg({ text: "Account blocked", at: T0 + 80 * MIN });
    await msg({ text: "Dekh raha hu", at: T0 + 81 * MIN, by: "ravi", quoted: c7 });
    await tick(T0 + 85 * MIN);
    assert.ok((await tickets()).some((t) => t.source === c7 && t.status === "open"));
  });
});

describe("ticket API", () => {
  test("everyone reads; viewers can't change anything", async () => {
    const r = await call("vik", "GET", "/tickets?view=open");
    assert.equal(r.status, 200);
    assert.ok(r.json.tickets.length >= 2);
    const t = r.json.tickets[0];
    assert.match(t.key, /^TKT-\d+$/);
    assert.equal(t.groupName, "CentFX Support");
    assert.equal(t.tag.name, "CentFX");
    assert.equal((await call("vik", "POST", `/tickets/${t.id}/close`, {})).status, 403);
    assert.equal((await call("vik", "PUT", "/settings", { open: [] })).status, 403);
    assert.equal((await call("ravi", "PUT", "/settings", { open: [] })).status, 403);
  });

  test("Mine shows only my open tickets; counts match", async () => {
    const mine = (await call("ravi", "GET", "/tickets?view=mine")).json.tickets;
    assert.ok(mine.length > 0);
    assert.ok(mine.every((t) => t.openedBy.id === users.ravi.userId && t.status === "open"));
    assert.ok(mine.every((t) => t.openedBy.name === "Ravi Kumar"));
    const all = (await call("ravi", "GET", "/tickets?view=open")).json.tickets;
    const closedAll = (await call("ravi", "GET", "/tickets?view=closed")).json.tickets;
    assert.deepEqual((await call("ravi", "GET", "/tickets/counts")).json, {
      open: all.length,
      mine: mine.length,
      closed: closedAll.length,
      openBefore: 0,
    });
    assert.ok(closedAll.every((t) => t.status === "closed" && t.closedBy.name));
  });

  test("a date range filters open tabs by when tickets opened and Done by when they closed", async () => {
    const q = (from, to) => `from=${T0 + from * MIN}&to=${T0 + to * MIN}`;
    // Open: opened at +32 (Priya), +61 (Ravi), +71 (Priya), +81 (Ravi). Closed at +40, +56 and +87 (admin).
    const late = q(60, 90);
    assert.equal((await call("ravi", "GET", `/tickets?view=open&${late}`)).json.tickets.length, 3);
    assert.equal((await call("ravi", "GET", `/tickets?view=mine&${late}`)).json.tickets.length, 2);
    assert.deepEqual((await call("ravi", "GET", `/tickets/counts?${late}`)).json, { open: 3, mine: 2, closed: 1, openBefore: 1 });

    const early = q(30, 60);
    assert.deepEqual((await call("ravi", "GET", `/tickets/counts?${early}`)).json, { open: 1, mine: 0, closed: 2, openBefore: 0 });
    const done = (await call("ravi", "GET", `/tickets?view=closed&${q(50, 60)}`)).json.tickets;
    assert.equal(done.length, 1);
    assert.ok(done[0].closedAt >= T0 + 50 * MIN && done[0].closedAt < T0 + 60 * MIN);

    assert.equal((await call("ravi", "GET", `/tickets?view=open&from=abc`)).status, 400);
    assert.equal((await call("ravi", "GET", `/tickets/counts?${q(60, 30)}`)).status, 400);
  });

  test("New ticket by hand: client messages of tagged groups only, one open per message", async () => {
    const c = await msg({ text: "Please call me", at: T0 + 90 * MIN });
    const groups = (await call("priya", "GET", "/picker/groups")).json.groups;
    assert.deepEqual(groups.map((g) => g.chatId), [TAGGED]);
    const picks = (await call("priya", "GET", `/picker/messages?chatId=${encodeURIComponent(TAGGED)}`)).json.messages;
    assert.equal(picks[0].id, c);
    assert.ok(picks.every((m) => m.senderName === "Client Co"));

    const r = await call("priya", "POST", "/tickets", { chatId: TAGGED, messageId: c });
    assert.equal(r.status, 201);
    assert.equal(r.json.ticket.source, "manual");
    assert.equal(r.json.ticket.openedBy.name, "Priya Shah");
    assert.deepEqual(r.json.events.map((e) => e.kind), ["opened"]);

    assert.equal((await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: c })).json.code, "already_open");
    const reply = (await pool.query(`SELECT id FROM messages WHERE from_me ORDER BY ts DESC LIMIT 1`)).rows[0].id;
    assert.equal((await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: reply })).json.code, "not_a_client_message");
    const dm = await msg({ chat: UNTAGGED, text: "x", at: T0 + 90 * MIN });
    assert.equal((await call("ravi", "POST", "/tickets", { chatId: UNTAGGED, messageId: dm })).json.code, "group_not_tagged");
    assert.equal((await call("ravi", "POST", "/tickets", { chatId: TAGGED, messageId: "nope" })).json.code, "unknown_message");
  });

  test("close, not a ticket, reopen, category and notes each leave one timeline row", async () => {
    const t = (await call("ravi", "GET", "/tickets?view=mine")).json.tickets[0];
    const before = new Set((await call("ravi", "GET", `/tickets/${t.id}`)).json.events.map((e) => e.id));

    assert.equal((await call("ravi", "PATCH", `/tickets/${t.id}`, { category: "Nope" })).json.field, "category");
    let r = await call("ravi", "PATCH", `/tickets/${t.id}`, { category: "Deposit" });
    assert.equal(r.json.ticket.category, "Deposit");
    r = await call("ravi", "POST", `/tickets/${t.id}/notes`, { body: "  Called the client  " });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json.notes.map((n) => [n.body, n.authorName]), [["Called the client", "Ravi Kumar"]]);
    assert.equal((await call("ravi", "POST", `/tickets/${t.id}/notes`, { body: " " })).status, 400);

    // Only the owner (Ravi) or an admin may close or reopen.
    r = await call("priya", "POST", `/tickets/${t.id}/close`, { reason: "not_a_ticket" });
    assert.deepEqual([r.status, r.json.code], [403, "not_your_ticket"]);
    assert.match(r.json.error, /Ravi Kumar/);
    r = await call("ravi", "POST", `/tickets/${t.id}/close`, { reason: "not_a_ticket" });
    assert.deepEqual([r.json.ticket.status, r.json.ticket.closeReason, r.json.ticket.closedBy.name], ["closed", "not_a_ticket", "Ravi Kumar"]);
    assert.equal((await call("ravi", "POST", `/tickets/${t.id}/close`, {})).json.code, "not_open");
    assert.equal((await call("priya", "POST", `/tickets/${t.id}/reopen`)).json.code, "not_your_ticket");
    r = await call("boss", "POST", `/tickets/${t.id}/reopen`);
    assert.deepEqual([r.json.ticket.status, r.json.ticket.closedBy], ["open", null]);
    assert.equal((await call("ravi", "POST", `/tickets/${t.id}/reopen`)).json.code, "not_closed");

    // The test clock and the server clock differ, so compare by row, not by time.
    const added = r.json.events.filter((e) => !before.has(e.id)).sort((a, b) => a.id - b.id);
    assert.deepEqual(added.map((e) => e.kind), ["category", "note", "closed", "reopened"]);
  });

  test("reopening is refused while the same client message has another open ticket", async () => {
    const c1Tickets = (await pool.query(
      `SELECT id, status FROM tickets WHERE source_message_id = (SELECT source_message_id FROM tickets ORDER BY id LIMIT 1) ORDER BY id`
    )).rows;
    assert.deepEqual(c1Tickets.map((t) => t.status), ["closed", "open"]);
    const r = await call("ravi", "POST", `/tickets/${c1Tickets[0].id}/reopen`);
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "already_open");
  });

  test("writes need the CSRF token", async () => {
    const t = (await call("ravi", "GET", "/tickets?view=open")).json.tickets[0];
    assert.equal((await call("ravi", "POST", `/tickets/${t.id}/close`, {}, { csrf: false })).status, 403);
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
