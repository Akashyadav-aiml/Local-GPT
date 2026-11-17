// End-to-end tests for the admin employee edit (incl. password reset) and the
// custom employee roles under /api/employees, against a throwaway Postgres
// database. Needs DATABASE_URL (or TEST_DATABASE_URL) pointing at a server
// where the user may CREATE DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("employees-api tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `emp_test_${process.pid}_${Date.now()}`;
const adminUrl = (() => {
  const u = new URL(baseUrl);
  u.pathname = "/postgres";
  return u.toString();
})();
const testUrl = (() => {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
})();

const NEW_PASSWORD = "Fresh-Pass-2026";
let server;
let base;
let pool;
let verifyPassword;
const users = {};

async function call(who, method, path, body, { csrf = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    if (csrf) headers["X-CSRF-Token"] = u.csrf;
  }
  const r = await fetch(`${base}/api/employees${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, text, json: isJson && text ? JSON.parse(text) : null };
}

async function addEmployee(username, role, { email = `${username}@4xbo.test` } = {}) {
  const now = Date.now();
  const { rows } = await pool.query(
    `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
     VALUES ($1, $1, 'x', $2, $3) RETURNING id`,
    [username, role, now]
  );
  const userId = rows[0].id;
  const emp = await pool.query(
    `INSERT INTO hr_employees (user_id, name, email, email_lc, employment_status, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'active', $5, $5) RETURNING id`,
    [userId, username, email, email.toLowerCase(), now]
  );
  return { userId, employeeId: emp.rows[0].id };
}

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = testUrl;
  process.env.SKIP_DB = "";
  process.env.DISABLE_AUTH = "";
  process.env.DAILY_LOCK = ""; // the gate is covered by face-lock-api.test.js
  process.env.AUTH_COOKIE_NAME = "";
  if (!process.env.AUTH_PEPPER || process.env.AUTH_PEPPER.length < 32) {
    process.env.AUTH_PEPPER = crypto.randomBytes(32).toString("hex");
  }

  const express = (await import("express")).default;
  ({ pool } = await import("../db.js"));
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { initHrSchema } = await import("../src/hr/db.js");
  const { initFaceSchema } = await import("../src/face/store.js");
  const { createSession } = await import("../src/auth/sessions.js");
  ({ verifyPassword } = await import("../src/auth/password.js"));
  const router = (await import("../src/hr/routes/employees.js")).default;

  await initAuthSchema();
  await initHrSchema();
  // Deleting a terminated employee also deletes their face template.
  await initFaceSchema();
  for (const [name, role] of [
    ["boss", "admin"],
    ["agent", "operator"],
    ["watcher", "viewer"],
    ["target", "operator"],
    ["other", "operator"],
  ]) {
    const ids = await addEmployee(name, role);
    users[name] = { ...ids, ...(await createSession({ userId: ids.userId })) };
  }

  const app = express();
  app.use(express.json());
  app.use("/api/employees", router);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await pool?.end();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe("employee edit", () => {
  test("only admins can edit or reset a password", async () => {
    const id = users.target.employeeId;
    for (const who of ["agent", "watcher", "target"]) {
      const r = await call(who, "PATCH", `/${id}`, { job_title: "Hacker", password: NEW_PASSWORD });
      assert.equal(r.status, 403, who);
    }
    assert.equal((await call(null, "PATCH", `/${id}`, { job_title: "x" })).status, 401);
    assert.equal((await call("boss", "PATCH", `/${id}`, { job_title: "x" }, { csrf: false })).status, 403);
    const { rows } = await pool.query(`SELECT job_title FROM hr_employees WHERE id = $1`, [id]);
    assert.equal(rows[0].job_title, null);
  });

  test("a password that breaks the policy is rejected on the password field and nothing changes", async () => {
    const id = users.target.employeeId;
    for (const bad of ["short1A!", "alllowercaseletters", "a".repeat(30) + "A1!"]) {
      const r = await call("boss", "PATCH", `/${id}`, { job_title: "Lead", password: bad });
      assert.equal(r.status, 400, bad);
      assert.equal(r.json.field, "password");
      assert.ok(!r.text.includes(bad), "the response never echoes the password");
    }
    const { rows } = await pool.query(
      `SELECT e.job_title, u.password_hash FROM hr_employees e JOIN auth_users u ON u.id = e.user_id WHERE e.id = $1`,
      [id]
    );
    assert.equal(rows[0].job_title, null, "profile fields are not saved when the password fails");
    assert.equal(rows[0].password_hash, "x");
  });

  test("a blank password leaves the password and sessions alone", async () => {
    const r = await call("boss", "PATCH", `/${users.target.employeeId}`, { job_title: "Lead", password: "" });
    assert.equal(r.status, 200);
    assert.equal(r.json.job_title, "Lead");
    const { rows } = await pool.query(`SELECT password_hash FROM auth_users WHERE id = $1`, [users.target.userId]);
    assert.equal(rows[0].password_hash, "x");
    assert.equal((await call("target", "GET", "/me")).status, 200, "target is still signed in");
  });

  test("a valid password is hashed, revokes the employee's sessions and is never stored or audited in plain text", async () => {
    const r = await call("boss", "PATCH", `/${users.target.employeeId}`, { password: NEW_PASSWORD });
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(NEW_PASSWORD));

    const { rows } = await pool.query(`SELECT password_hash FROM auth_users WHERE id = $1`, [users.target.userId]);
    assert.notEqual(rows[0].password_hash, NEW_PASSWORD);
    assert.equal(await verifyPassword(NEW_PASSWORD, rows[0].password_hash), true);

    assert.equal((await call("target", "GET", "/me")).status, 401, "old session is revoked");
    assert.equal((await call("boss", "GET", "/me")).status, 200, "the admin's own session is untouched");

    const audit = await pool.query(
      `SELECT event_type, detail_json FROM audit_log WHERE target_user_id = $1 ORDER BY id`,
      [users.target.userId]
    );
    assert.ok(audit.rows.some((a) => a.event_type === "user.password_reset"));
    assert.ok(audit.rows.every((a) => !JSON.stringify(a.detail_json ?? null).includes(NEW_PASSWORD)));
  });

  test("the audit entry lists only the fields that changed", async () => {
    const before = await call("boss", "GET", `/${users.other.employeeId}`);
    const { name, email } = before.json;
    const r = await call("boss", "PATCH", `/${users.other.employeeId}`, { name, email, job_title: "Analyst" });
    assert.equal(r.status, 200);
    const { rows } = await pool.query(
      `SELECT actor_user_id, detail_json FROM audit_log
        WHERE event_type = 'employee.updated' AND target_user_id = $1 ORDER BY id DESC LIMIT 1`,
      [users.other.userId]
    );
    assert.equal(rows[0].actor_user_id, users.boss.userId);
    assert.deepEqual(rows[0].detail_json.changed, ["job_title"]);
  });

  test("email stays unique among active employees", async () => {
    const r = await call("boss", "PATCH", `/${users.other.employeeId}`, { email: "AGENT@4xbo.test" });
    assert.equal(r.status, 409);
    assert.equal(r.json.field, "email");
  });
});

describe("employee roles", () => {
  let leadId;

  test("only admins create, rename or delete roles; anyone signed in can list them", async () => {
    assert.equal((await call("agent", "POST", "/roles", { name: "Sneaky" })).status, 403);
    assert.equal((await call("watcher", "PATCH", "/roles/1", { name: "x" })).status, 403);
    assert.equal((await call("agent", "DELETE", "/roles/1")).status, 403);
    assert.equal((await call(null, "GET", "/roles")).status, 401);
    assert.equal((await call("agent", "GET", "/roles")).status, 200);
  });

  test("names are trimmed and unique regardless of case", async () => {
    const r = await call("boss", "POST", "/roles", { name: "  Team Lead  ", color: "blue", description: "Leads a shift" });
    assert.equal(r.status, 201);
    assert.equal(r.json.name, "Team Lead");
    assert.equal(r.json.color, "blue");
    assert.equal(r.json.employee_count, 0);
    leadId = r.json.id;

    for (const dupe of ["team lead", "TEAM LEAD ", " Team Lead"]) {
      const d = await call("boss", "POST", "/roles", { name: dupe });
      assert.equal(d.status, 409, dupe);
      assert.equal(d.json.field, "name");
    }
    const agentRole = await call("boss", "POST", "/roles", { name: "Support Agent" });
    assert.equal(agentRole.status, 201);
    const rename = await call("boss", "PATCH", `/roles/${agentRole.json.id}`, { name: "team LEAD" });
    assert.equal(rename.status, 409, "renaming onto an existing name is refused too");

    assert.equal((await call("boss", "POST", "/roles", { name: "   " })).json.field, "name");
    assert.equal((await call("boss", "POST", "/roles", { name: "Odd", color: "#ff0000" })).json.field, "color");
  });

  test("roles are assigned through create/edit, shown, filtered and searchable", async () => {
    const r = await call("boss", "PATCH", `/${users.agent.employeeId}`, { role_id: leadId });
    assert.equal(r.status, 200);
    assert.equal(r.json.role_name, "Team Lead");
    assert.equal(r.json.role_color, "blue");
    assert.equal((await call("boss", "PATCH", `/${users.other.employeeId}`, { role_id: leadId })).status, 200);
    assert.equal((await call("boss", "PATCH", `/${users.other.employeeId}`, { role_id: 999999 })).json.field, "role_id");

    const byRole = await call("boss", "GET", `/?role_id=${leadId}`);
    assert.deepEqual(byRole.json.items.map((e) => e.name).sort(), ["agent", "other"]);
    const unassigned = await call("boss", "GET", `/?role_id=none`);
    assert.ok(unassigned.json.items.every((e) => e.role_id === null));
    const search = await call("boss", "GET", `/?q=team%20le`);
    assert.deepEqual(search.json.items.map((e) => e.name).sort(), ["agent", "other"]);
    assert.equal(search.json.total, 2);
  });

  test("deleting a role unassigns its employees and keeps them", async () => {
    const list = await call("boss", "GET", "/roles");
    assert.equal(list.json.find((x) => x.id === leadId).employee_count, 2);

    const d = await call("boss", "DELETE", `/roles/${leadId}`);
    assert.equal(d.status, 200);
    assert.equal(d.json.unassigned, 2);

    const { rows } = await pool.query(
      `SELECT role_id FROM hr_employees WHERE id = ANY($1)`,
      [[users.agent.employeeId, users.other.employeeId]]
    );
    assert.equal(rows.length, 2, "employees still exist");
    assert.ok(rows.every((x) => x.role_id === null));
    assert.equal((await call("boss", "GET", "/roles")).json.some((x) => x.id === leadId), false);
    assert.equal((await call("boss", "DELETE", `/roles/${leadId}`)).status, 404);
  });
});

describe("role members", () => {
  const roleOf = async (employeeId) =>
    (await pool.query(`SELECT role_id FROM hr_employees WHERE id = $1`, [employeeId])).rows[0].role_id;

  test("a new role can be created with existing employees in it", async () => {
    const r = await call("boss", "POST", "/roles", {
      name: "Day Shift",
      employee_ids: [users.agent.employeeId, users.other.employeeId],
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.employee_count, 2);
    assert.equal(await roleOf(users.agent.employeeId), r.json.id);
    assert.equal(await roleOf(users.other.employeeId), r.json.id);
  });

  test("setting members adds, moves people from their old role, and removes the unticked", async () => {
    const day = (await call("boss", "GET", "/roles")).json.find((x) => x.name === "Day Shift");
    const night = (await call("boss", "POST", "/roles", { name: "Night Shift" })).json;

    const put = await call("boss", "PUT", `/roles/${night.id}/members`, {
      employee_ids: [users.other.employeeId, users.watcher.employeeId],
    });
    assert.equal(put.status, 200);
    assert.equal(put.json.employee_count, 2);
    assert.equal(put.json.added, 2);
    assert.equal(await roleOf(users.other.employeeId), night.id, "moved out of Day Shift");
    assert.equal((await call("boss", "GET", "/roles")).json.find((x) => x.id === day.id).employee_count, 1);

    const clear = await call("boss", "PUT", `/roles/${day.id}/members`, { employee_ids: [] });
    assert.equal(clear.json.removed, 1);
    assert.equal(await roleOf(users.agent.employeeId), null);
  });

  test("members must be current employees, and only admins set them", async () => {
    const night = (await call("boss", "GET", "/roles")).json.find((x) => x.name === "Night Shift");
    const bad = await call("boss", "PUT", `/roles/${night.id}/members`, { employee_ids: [999999] });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.field, "employee_ids");
    assert.equal(night.employee_count, 2, "a refused request changes nothing");
    assert.equal((await call("boss", "PUT", `/roles/${night.id}/members`, { employee_ids: "1" })).status, 400);
    assert.equal((await call("boss", "PUT", `/roles/999999/members`, { employee_ids: [] })).status, 404);
    assert.equal(
      (await call("agent", "PUT", `/roles/${night.id}/members`, { employee_ids: [users.agent.employeeId] })).status,
      403
    );
    assert.equal(
      (await call("boss", "GET", "/roles")).json.find((x) => x.id === night.id).employee_count,
      2
    );
  });
});
