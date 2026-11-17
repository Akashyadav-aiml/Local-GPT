// End-to-end tests for the Development board (/api/development) against
// a throwaway Postgres database. Needs DATABASE_URL (or TEST_DATABASE_URL) on a
// server where the user may CREATE DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("development tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `development_test_${process.pid}_${Date.now()}`;
const withPath = (p) => {
  const u = new URL(baseUrl);
  u.pathname = p;
  return u.toString();
};
const adminUrl = withPath("/postgres");
const testUrl = withPath(`/${dbName}`);

let server;
let base;
let pool;
const users = {};

async function call(who, method, path, body, { csrf = true } = {}) {
  const headers = {};
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    if (csrf) headers["X-CSRF-Token"] = u.csrf;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(`${base}/api/development${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, json: isJson && text ? JSON.parse(text) : null };
}

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = testUrl;
  process.env.SKIP_DB = "";
  process.env.DISABLE_AUTH = "";
  process.env.DAILY_LOCK = ""; // backend/.env may turn it on; these tests don't create its tables
  process.env.AUTH_COOKIE_NAME = "";

  const express = (await import("express")).default;
  ({ pool } = await import("../db.js"));
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { initHrSchema } = await import("../src/hr/db.js");
  const { createSession } = await import("../src/auth/sessions.js");
  const { initDevelopmentSchema } = await import("../src/development/db.js");
  const router = (await import("../src/development/routes.js")).default;

  await initAuthSchema();
  await initHrSchema();
  await initDevelopmentSchema();
  for (const [name, role] of [
    ["ana", "operator"],
    ["ben", "operator"],
    ["boss", "admin"],
    ["vic", "viewer"],
  ]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ($1, $1, 'x', $2, $3) RETURNING id`,
      [name, role, Date.now()]
    );
    users[name] = { id: rows[0].id, ...(await createSession({ userId: rows[0].id })) };
  }

  const app = express();
  app.use(express.json());
  app.use("/api/development", router);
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

describe("development board", () => {
  let taskId;

  test("signed out → 401; writes need the CSRF token", async () => {
    assert.equal((await call(undefined, "GET", "")).status, 401);
    assert.equal((await call("ana", "POST", "", { title: "x" }, { csrf: false })).status, 403);
  });

  test("a new task lands in To do, in no project, visible to everyone", async () => {
    const r = await call("ana", "POST", "", { title: "  FCM on Android 14  ", assigneeUserId: users.ben.id });
    assert.equal(r.status, 201);
    const t = r.json.task;
    taskId = t.id;
    assert.equal(t.title, "FCM on Android 14");
    assert.equal(t.status, "todo");
    assert.equal(t.projectId, null);
    assert.equal(t.assigneeName, "ben");
    assert.equal(t.createdByUserId, users.ana.id);
    assert.match(t.ref, /^MOB-\d{4}$/);

    const list = await call("vic", "GET", "");
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.tasks.map((x) => x.id), [taskId]);
    assert.deepEqual(list.json.projects, []);
  });

  test("anyone makes a project; names are unique ignoring case", async () => {
    const r = await call("vic", "POST", "/projects", { name: "  4XBO   App " });
    assert.equal(r.status, 201);
    assert.equal(r.json.project.name, "4XBO App");
    const dup = await call("ana", "POST", "/projects", { name: "4xbo app" });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, "project_exists");
    assert.equal((await call("ana", "POST", "/projects", { name: " " })).status, 400);

    const other = (await call("ana", "POST", "/projects", { name: "MT5 Manager" })).json.project;
    assert.equal((await call("ana", "PATCH", `/projects/${other.id}`, { name: "4XBO APP" })).status, 409);
    const renamed = await call("ana", "PATCH", `/projects/${other.id}`, { name: "MT5 Mobile" });
    assert.equal(renamed.json.project.name, "MT5 Mobile");
    assert.deepEqual(
      (await call("ana", "GET", "")).json.projects.map((p) => p.name),
      ["4XBO App", "MT5 Mobile"]
    );
  });

  test("a task joins a project; a project with a live task can't be deleted", async () => {
    const { projects } = (await call("ana", "GET", "")).json;
    const [app, mt5] = projects;
    const moved = await call("ana", "PATCH", `/${taskId}`, { projectId: app.id });
    assert.equal(moved.json.task.projectId, app.id);
    assert.equal(moved.json.task.projectName, "4XBO App");
    assert.equal((await call("ana", "PATCH", `/${taskId}`, { projectId: 999999 })).json.code, "project_not_found");

    const busy = await call("ana", "DELETE", `/projects/${app.id}`);
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, "project_not_empty");
    assert.equal((await call("ana", "DELETE", `/projects/${mt5.id}`)).status, 204);
    assert.equal((await call("ana", "DELETE", `/projects/${mt5.id}`)).status, 404);
  });

  test("bad input is refused", async () => {
    assert.equal((await call("ana", "POST", "", { title: "   " })).status, 400);
    assert.equal((await call("ana", "POST", "", { title: "x", status: "blocked" })).status, 400);
    assert.equal((await call("ana", "POST", "", { title: "x", assigneeUserId: 999999 })).status, 400);
    assert.equal((await call("ana", "PATCH", `/${taskId}`, {})).status, 400);
    assert.equal((await call("ana", "PATCH", "/999999", { status: "done" })).status, 404);
  });

  test("moving a card changes only its status; null clears the assignee and project", async () => {
    const moved = await call("ben", "PATCH", `/${taskId}`, { status: "testing" });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.task.status, "testing");
    assert.equal(moved.json.task.title, "FCM on Android 14");
    assert.equal(moved.json.task.assigneeUserId, users.ben.id);
    assert.notEqual(moved.json.task.projectId, null);

    const cleared = await call("ben", "PATCH", `/${taskId}`, { assigneeUserId: null, projectId: null });
    assert.equal(cleared.json.task.assigneeUserId, null);
    assert.equal(cleared.json.task.assigneeName, null);
    assert.equal(cleared.json.task.projectId, null);
    assert.equal(cleared.json.task.status, "testing");
  });

  test("only the person who added a task, or an admin, deletes it; a deleted task frees its project", async () => {
    const app = (await call("ana", "GET", "")).json.projects[0];
    await call("ana", "PATCH", `/${taskId}`, { projectId: app.id });
    const r = await call("ben", "DELETE", `/${taskId}`);
    assert.equal(r.status, 403);
    assert.equal((await call("ana", "DELETE", `/${taskId}`)).status, 204);
    assert.equal((await call("ana", "DELETE", `/${taskId}`)).status, 404);
    assert.equal((await call("ana", "PATCH", `/${taskId}`, { status: "done" })).status, 404);
    assert.deepEqual((await call("ana", "GET", "")).json.tasks, []);
    assert.equal((await call("ana", "DELETE", `/projects/${app.id}`)).status, 204);

    const other = (await call("ben", "POST", "", { title: "Release 1.0.5" })).json.task;
    assert.equal((await call("boss", "DELETE", `/${other.id}`)).status, 204);
  });
});
