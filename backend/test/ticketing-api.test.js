// End-to-end tests for /api/ticketing — Group tags — against a throwaway
// Postgres database: admin only (operators see config but nothing else), one
// tag per group, tag names unique in any case, groups limited to the company
// session's WhatsApp groups, CSRF on every write. Needs DATABASE_URL (or
// TEST_DATABASE_URL) on a server where the user may CREATE DATABASE; the real
// database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("ticketing-api tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `ticketing_test_${process.pid}_${Date.now()}`;
const withDb = (name) => {
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  return u.toString();
};

const SID = "company-1";
const OTHER_SID = "other-1";
const G = {
  support: "120363000000000001@g.us",
  dealing: "120363000000000002@g.us",
  tech: "120363000000000003@g.us",
  alpha: "120363000000000004@g.us",
  other: "120363000000000009@g.us",
};
const DM = "971500000001@s.whatsapp.net";

let server;
let base;
let pool;
const users = {};

async function call(who, method, path, body, { csrf = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    if (csrf) headers["X-CSRF-Token"] = u.csrf;
  }
  const r = await fetch(`${base}/api/ticketing${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, json: text ? JSON.parse(text) : null };
}

const newTag = (name, extra = {}) => call("boss", "POST", "/tags", { name, ...extra });
const addGroups = (tagId, chatIds) => call("boss", "POST", `/tags/${tagId}/groups`, { chatIds });
const available = async () => (await call("boss", "GET", "/groups/available")).json.groups.map((g) => g.chatId);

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
  const router = (await import("../src/ticketing/routes.js")).default;

  await initAuthSchema();
  await initHrSchema();
  await initWhatsAppSessionSchema();
  await initSchema();
  await initTicketingSchema();
  for (const [name, role] of [
    ["boss", "admin"],
    ["ravi", "operator"],
  ]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ($1, $1, 'x', $2, $3) RETURNING id`,
      [name, role, Date.now()]
    );
    users[name] = { userId: rows[0].id, ...(await createSession({ userId: rows[0].id })) };
  }

  const now = Date.now();
  for (const [id, isDefault] of [
    [SID, true],
    [OTHER_SID, false],
  ]) {
    await pool.query(
      `INSERT INTO whatsapp_sessions (id, owner_user_id, status, created_at, updated_at, is_company_default)
       VALUES ($1, $2, 'connected', $3, $3, $4)`,
      [id, users.boss.userId, now, isDefault]
    );
  }
  for (const [sid, id, name, isGroup] of [
    [SID, G.support, "CentFX Support", true],
    [SID, G.dealing, "CentFX Dealing", true],
    [SID, G.tech, "", true], // no chat name: the metadata subject is used
    [SID, G.alpha, "Alpha Clients", true],
    [SID, DM, "Ravi Client", false],
    [OTHER_SID, G.other, "Someone else's group", true],
  ]) {
    await pool.query(
      `INSERT INTO chats (session_id, id, name, is_group, last_ts) VALUES ($1, $2, $3, $4, $5)`,
      [sid, id, name, isGroup, now]
    );
  }
  await pool.query(
    `INSERT INTO group_metadata (session_id, group_id, name, updated_at) VALUES ($1, $2, 'CentFX Tech', $3)`,
    [SID, G.tech, now]
  );

  const app = express();
  app.use(express.json());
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

describe("access", () => {
  test("operators get the config but no tag route; signed out gets nothing", async () => {
    assert.deepEqual((await call("ravi", "GET", "/config")).json, { enabled: true, canAdmin: false, canWrite: true });
    assert.deepEqual((await call("boss", "GET", "/config")).json, { enabled: true, canAdmin: true, canWrite: true });
    assert.equal((await call("ravi", "GET", "/tags")).status, 403);
    assert.equal((await call("ravi", "GET", "/groups/available")).status, 403);
    assert.equal((await call("ravi", "POST", "/tags", { name: "Sneaky" })).status, 403);
    assert.equal((await call(null, "GET", "/config")).status, 401);
    assert.equal((await call(null, "GET", "/tags")).status, 401);
  });

  test("a write without the CSRF token changes nothing", async () => {
    const r = await call("boss", "POST", "/tags", { name: "No token" }, { csrf: false });
    assert.equal(r.status, 403);
    assert.deepEqual((await call("boss", "GET", "/tags")).json.tags, []);
  });
});

describe("tags", () => {
  test("create: trimmed name, grey by default, optional description; names unique in any case", async () => {
    const r = await newTag("  CentFX  ", { description: "  All CentFX groups " });
    assert.equal(r.status, 201);
    assert.equal(r.json.tag.name, "CentFX");
    assert.equal(r.json.tag.color, "gray");
    assert.equal(r.json.tag.description, "All CentFX groups");
    assert.deepEqual(r.json.tag.groups, []);

    const dup = await newTag("centfx");
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, "tag_name_taken");
    assert.equal(dup.json.field, "name");
  });

  test("bad input is refused with the field to fix", async () => {
    for (const [body, field] of [
      [{ name: "   " }, "name"],
      [{ name: "x".repeat(61) }, "name"],
      [{ name: "Colourful", color: "teal" }, "color"],
      [{ name: "Wordy", description: "y".repeat(201) }, "description"],
    ]) {
      const r = await call("boss", "POST", "/tags", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.field, field);
    }
  });

  test("edit name, colour and description (blank clears it); a taken name is refused", async () => {
    const alpha = (await newTag("Alpha", { color: "blue" })).json.tag;
    const r = await call("boss", "PATCH", `/tags/${alpha.id}`, { name: "Alpha Markets", color: "green", description: "" });
    assert.equal(r.status, 200);
    assert.equal(r.json.tag.name, "Alpha Markets");
    assert.equal(r.json.tag.color, "green");
    assert.equal(r.json.tag.description, null);

    const taken = await call("boss", "PATCH", `/tags/${alpha.id}`, { name: "CENTFX" });
    assert.equal(taken.status, 409);
    assert.equal((await call("boss", "PATCH", `/tags/${alpha.id}`, {})).status, 400);
    assert.equal((await call("boss", "PATCH", "/tags/99999", { name: "Ghost" })).status, 404);
    assert.equal((await call("boss", "PATCH", "/tags/abc", { name: "Ghost" })).status, 400);

    const names = (await call("boss", "GET", "/tags")).json.tags.map((t) => t.name);
    assert.deepEqual(names, ["Alpha Markets", "CentFX"]);
  });
});

describe("groups", () => {
  const tagId = async (name) => (await call("boss", "GET", "/tags")).json.tags.find((t) => t.name === name).id;

  test("only the company session's groups are offered, without DMs", async () => {
    assert.deepEqual(await available(), [G.alpha, G.dealing, G.support, G.tech]);
    const groups = (await call("boss", "GET", "/groups/available")).json.groups;
    assert.equal(groups.find((g) => g.chatId === G.tech).name, "CentFX Tech");
  });

  test("a client's groups go in its tag, and leave the available list", async () => {
    const centfx = await tagId("CentFX");
    const r = await addGroups(centfx, [G.support, G.dealing, G.tech, G.support]);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.json.tag.groups.map((g) => g.name),
      ["CentFX Dealing", "CentFX Support", "CentFX Tech"]
    );
    assert.deepEqual(await available(), [G.alpha]);

    // Adding one that is already there is a no-op.
    const again = await addGroups(centfx, [G.support]);
    assert.equal(again.status, 200);
    assert.equal(again.json.tag.groups.length, 3);
  });

  test("a group is in one tag only: the whole request is refused, nothing moves", async () => {
    const alpha = await tagId("Alpha Markets");
    const r = await addGroups(alpha, [G.alpha, G.support]);
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "group_in_other_tag");
    assert.match(r.json.error, /CentFX Support.*CentFX/);
    const tags = (await call("boss", "GET", "/tags")).json.tags;
    assert.deepEqual(tags.find((t) => t.id === alpha).groups, []);
    assert.equal(tags.find((t) => t.name === "CentFX").groups.length, 3);
  });

  test("DMs, another session's groups and empty picks are refused", async () => {
    const alpha = await tagId("Alpha Markets");
    assert.equal((await addGroups(alpha, [DM])).json.code, "not_a_group");
    const other = await addGroups(alpha, [G.other]);
    assert.equal(other.status, 400);
    assert.equal(other.json.code, "unknown_group");
    assert.equal((await addGroups(alpha, [])).status, 400);
    assert.equal((await call("boss", "POST", `/tags/${alpha}/groups`, {})).status, 400);
    assert.equal((await addGroups(99999, [G.alpha])).status, 404);
  });

  test("a group taken out of a tag can go in another one", async () => {
    const centfx = await tagId("CentFX");
    const alpha = await tagId("Alpha Markets");
    const path = `/tags/${centfx}/groups/${encodeURIComponent(G.tech)}`;
    assert.equal((await call("boss", "DELETE", path)).status, 200);
    assert.equal((await call("boss", "DELETE", path)).status, 404);
    assert.deepEqual(await available(), [G.alpha, G.tech]);
    const r = await addGroups(alpha, [G.alpha, G.tech]);
    assert.deepEqual(r.json.tag.groups.map((g) => g.chatId), [G.alpha, G.tech]);
  });

  test("deleting a tag frees its groups; nothing else changes", async () => {
    const centfx = await tagId("CentFX");
    assert.equal((await call("boss", "DELETE", `/tags/${centfx}`, undefined, { csrf: false })).status, 403);
    assert.equal((await call("boss", "DELETE", `/tags/${centfx}`)).status, 200);
    assert.equal((await call("boss", "DELETE", `/tags/${centfx}`)).status, 404);
    assert.deepEqual(await available(), [G.dealing, G.support]);
    assert.deepEqual((await call("boss", "GET", "/tags")).json.tags.map((t) => t.name), ["Alpha Markets"]);
  });

  test("without a paired company number every tag route answers 503", async () => {
    await pool.query(`UPDATE whatsapp_sessions SET is_company_default = FALSE`);
    const r = await call("boss", "GET", "/tags");
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "no_company_session");
    await pool.query(`UPDATE whatsapp_sessions SET is_company_default = TRUE WHERE id = $1`, [SID]);
  });
});
