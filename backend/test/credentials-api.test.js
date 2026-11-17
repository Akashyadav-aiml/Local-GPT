// End-to-end tests for /api/credentials against a throwaway Postgres
// database. Needs DATABASE_URL (or TEST_DATABASE_URL) pointing at a server
// where the user may CREATE DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";

import { base32Decode, hotp, timeStep } from "../src/credentials/totp.js";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("credentials-api tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `cred_test_${process.pid}_${Date.now()}`;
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

const SECRET = "MasterPass!9f3c-never-in-lists";
let server;
let base;
let pool;
let mod;
const users = {};

async function call(who, method, path, body, { csrf = true, headers: extra = {}, prefix = "/api/credentials" } = {}) {
  const headers = { "Content-Type": "application/json", ...extra };
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}${u.vault ? `; portal_vault=${u.vault}` : ""}`;
    if (csrf) headers["X-CSRF-Token"] = u.csrf;
  }
  const r = await fetch(`${base}${prefix}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString("utf8");
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, text, buf, json: isJson && text ? JSON.parse(text) : null, headers: r.headers };
}

function vaultCookie(headers) {
  const raw = headers.getSetCookie().find((c) => c.startsWith("portal_vault="));
  return raw ? raw.split(";")[0].slice("portal_vault=".length) : null;
}

/** First use: QR setup (enroll + verify). After that: code-only unlock. */
async function unlock(name, { stepOffset = 0 } = {}) {
  let verify;
  if (!users[name].totp) {
    const enroll = await call(name, "POST", "/vault/enroll");
    if (enroll.status !== 200) return { enroll };
    users[name].totp = base32Decode(enroll.json.secret);
    const code = hotp(users[name].totp, timeStep() + stepOffset);
    verify = await call(name, "POST", "/vault/verify", { challengeId: enroll.json.challengeId, code });
  } else {
    verify = await call(name, "POST", "/vault/unlock", { code: hotp(users[name].totp, timeStep() + stepOffset) });
  }
  const token = vaultCookie(verify.headers);
  if (token) users[name].vault = token;
  return { verify, token };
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
  process.env.CREDENTIALS_ENC_KEY = crypto.randomBytes(32).toString("base64");

  const express = (await import("express")).default;
  ({ pool } = await import("../db.js"));
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { createSession } = await import("../src/auth/sessions.js");
  const { initCredentialsSchema } = await import("../src/credentials/db.js");
  const { initVaultSchema } = await import("../src/credentials/vault.js");
  const router = (await import("../src/credentials/routes.js")).default;
  const downloadsRouter = (await import("../src/routes/downloads.js")).default;
  mod = { initCredentialsSchema, initVaultSchema };

  await initAuthSchema();
  await initCredentialsSchema();
  await initVaultSchema();
  for (const [name, role] of [
    ["admin", "admin"],
    ["operator", "operator"],
    ["viewer", "viewer"],
    ["walker", "operator"],
    ["fresh", "operator"],
    ["locker", "operator"],
    ["newhire", "operator"],
    ["exporter", "operator"],
    ["fumbler", "operator"],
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
  app.use("/api/credentials", router);
  app.use("/api/downloads", downloadsRouter);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;

  // No vault logins are created by hand: every admin/operator has one.
  for (const name of ["admin", "operator", "walker", "exporter", "fumbler"]) {
    assert.equal((await unlock(name)).verify.status, 200, `unlock ${name}`);
  }
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await pool?.end();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe("credentials API", () => {
  let projectId;
  let credentialId;

  test("no session → 401, viewer → 403 on every route", async () => {
    assert.equal((await call(null, "GET", "/projects")).status, 401);
    for (const [method, path, body] of [
      ["GET", "/projects"],
      ["POST", "/projects", { name: "X" }],
      ["GET", "/projects/1"],
      ["POST", "/projects/1", { summary: "x", fields: [{ name: "a", value: "b" }] }],
      ["GET", "/1"],
      ["PUT", "/1", { summary: "x", fields: [{ name: "a", value: "b" }] }],
      ["DELETE", "/1"],
      ["POST", "/1/audit", { action: "copy" }],
    ]) {
      const r = await call("viewer", method, path, body);
      assert.equal(r.status, 403, `${method} ${path}`);
    }
  });

  test("any vault user creates projects; names are unique", async () => {
    const r = await call("operator", "POST", "/projects", { name: "CentFX" });
    assert.equal(r.status, 201);
    assert.deepEqual(r.json, {
      id: r.json.id,
      name: "CentFX",
      status: "active",
      tags: [],
      credentialCount: 0,
    });
    projectId = r.json.id;
    assert.equal((await call("admin", "POST", "/projects", { name: "centfx" })).status, 409);
  });

  test("writes need the CSRF token", async () => {
    const r = await call(
      "operator",
      "POST",
      `/projects/${projectId}`,
      { summary: "Elvan RDP", fields: [{ name: "Password", value: SECRET }] },
      { csrf: false }
    );
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "csrf");
  });

  test("operator creates a credential; values are encrypted at rest", async () => {
    const r = await call("operator", "POST", `/projects/${projectId}`, {
      summary: "Elvan RDP",
      fields: [
        { name: "Username", value: "elvan" },
        { name: "Password", value: SECRET },
        { name: "", value: "" },
      ],
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.fieldCount, 2);
    credentialId = r.json.id;

    const { rows } = await pool.query(
      `SELECT name, value_encrypted, is_secret FROM credential_fields WHERE credential_id = $1 ORDER BY sort_order`,
      [credentialId]
    );
    assert.deepEqual(
      rows.map((x) => [x.name, x.is_secret]),
      [["Username", false], ["Password", true]]
    );
    for (const x of rows) assert.equal(x.value_encrypted.includes(Buffer.from(SECRET)), false);
  });

  test("list endpoints carry counts and summaries, never values", async () => {
    const projects = await call("operator", "GET", "/projects");
    assert.equal(projects.status, 200);
    assert.equal(projects.headers.get("cache-control"), "no-store");
    assert.deepEqual(projects.json, [
      { id: projectId, name: "CentFX", status: "active", tags: [], credentialCount: 1 },
    ]);

    const detail = await call("operator", "GET", `/projects/${projectId}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.credentials[0].fieldCount, 2);
    for (const body of [projects.text, detail.text]) {
      assert.equal(body.includes(SECRET), false);
      assert.equal(body.includes("elvan"), false);
    }
  });

  test("single fetch decrypts and is audited as a view", async () => {
    const r = await call("operator", "GET", `/${credentialId}`);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.json.fields.map((f) => [f.name, f.value, f.isSecret]),
      [["Username", "elvan", false], ["Password", SECRET, true]]
    );
    const { rows } = await pool.query(
      `SELECT action, user_id FROM credential_audit_logs WHERE credential_id = $1 AND action = 'view'`,
      [credentialId]
    );
    assert.deepEqual(rows, [{ action: "view", user_id: users.operator.id }]);
  });

  test("browser-reported reveal/copy are recorded; other actions refused", async () => {
    assert.equal((await call("operator", "POST", `/${credentialId}/audit`, { action: "reveal", fieldName: "Password" })).status, 204);
    assert.equal((await call("operator", "POST", `/${credentialId}/audit`, { action: "copy" })).status, 204);
    assert.equal((await call("operator", "POST", `/${credentialId}/audit`, { action: "delete" })).status, 400);
    const { rows } = await pool.query(
      `SELECT action, detail FROM credential_audit_logs WHERE credential_id = $1 AND action IN ('reveal','copy') ORDER BY id`,
      [credentialId]
    );
    assert.deepEqual(rows, [
      { action: "reveal", detail: { fieldName: "Password" } },
      { action: "copy", detail: { allFields: true } },
    ]);
  });

  test("update replaces fields; validation errors never echo values", async () => {
    const bad = await call("operator", "PUT", `/${credentialId}`, {
      summary: "Elvan RDP",
      fields: [{ name: "Password", value: SECRET }, { name: "password", value: SECRET }],
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.text.includes(SECRET), false);

    const ok = await call("operator", "PUT", `/${credentialId}`, {
      summary: "Elvan RDP (new)",
      fields: [{ name: "Password", value: "rotated" }],
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.fieldCount, 1);
    const fetched = await call("admin", "GET", `/${credentialId}`);
    assert.deepEqual(fetched.json.fields.map((f) => f.value), ["rotated"]);
  });

  test("an update keeps the previous version; reading it decrypts and is audited", async () => {
    // The update above replaced "Elvan RDP" (Username + Password) with "Elvan RDP (new)".
    const list = await call("operator", "GET", `/${credentialId}/versions`);
    assert.equal(list.status, 200);
    assert.deepEqual(
      list.json.map((v) => [v.summary, v.fieldCount, v.savedBy, v.replacedBy]),
      [["Elvan RDP", 2, "operator", "operator"]]
    );
    assert.equal(list.text.includes(SECRET), false, "the list carries no values");
    const detail = await call("operator", "GET", `/projects/${projectId}`);
    assert.equal(detail.json.credentials[0].versionCount, 1);

    const { rows: stored } = await pool.query(
      `SELECT f.value_encrypted FROM credential_version_fields f
         JOIN credential_versions v ON v.id = f.version_id WHERE v.credential_id = $1`,
      [credentialId]
    );
    for (const x of stored) assert.equal(x.value_encrypted.includes(Buffer.from(SECRET)), false, "still encrypted at rest");

    const versionId = list.json[0].id;
    const old = await call("operator", "GET", `/${credentialId}/versions/${versionId}`);
    assert.equal(old.status, 200);
    assert.equal(old.json.summary, "Elvan RDP");
    assert.deepEqual(
      old.json.fields.map((f) => [f.name, f.value, f.isSecret]),
      [["Username", "elvan", false], ["Password", SECRET, true]]
    );
    const { rows } = await pool.query(
      `SELECT user_id, detail FROM credential_audit_logs WHERE credential_id = $1 AND action = 'view_version'`,
      [credentialId]
    );
    assert.deepEqual(rows.map((r) => [r.user_id, r.detail.versionId]), [[users.operator.id, versionId]]);

    assert.equal((await call("operator", "GET", `/${credentialId}/versions/999999`)).status, 404);
    assert.equal((await call("viewer", "GET", `/${credentialId}/versions`)).status, 403);

    // A copy from the History dialog names the version; another credential's version is refused.
    const copy = await call("operator", "POST", `/${credentialId}/audit`, { action: "copy", fieldName: "Password", versionId });
    assert.equal(copy.status, 204);
    const { rows: copies } = await pool.query(
      `SELECT detail FROM credential_audit_logs WHERE credential_id = $1 AND action = 'copy' ORDER BY id DESC LIMIT 1`,
      [credentialId]
    );
    assert.deepEqual(copies[0].detail, { fieldName: "Password", versionId });
    assert.equal(
      (await call("operator", "POST", `/${credentialId}/audit`, { action: "copy", versionId: 999999 })).status,
      404
    );
  });

  test("only the newest versions are kept", async () => {
    // Own project, removed at the end, so later tests see the data they expect.
    const pid = (await call("operator", "POST", "/projects", { name: "History Churn" })).json.id;
    const id = (
      await call("operator", "POST", `/projects/${pid}`, { summary: "Churn", fields: [{ name: "Pin", value: "0" }] })
    ).json.id;
    try {
      for (let i = 1; i <= 22; i++) {
        await call("operator", "PUT", `/${id}`, { summary: "Churn", fields: [{ name: "Pin", value: String(i) }] });
      }
      const { MAX_VERSIONS } = await import("../src/credentials/db.js");
      const list = await call("operator", "GET", `/${id}/versions`);
      assert.equal(list.json.length, MAX_VERSIONS);
      const newest = await call("operator", "GET", `/${id}/versions/${list.json[0].id}`);
      assert.equal(newest.json.fields[0].value, "21", "the value replaced by the last update");
      assert.equal((await call("admin", "DELETE", `/${id}`)).status, 204);
      assert.equal((await call("operator", "GET", `/${id}/versions`)).status, 404, "a deleted credential hides its history");
    } finally {
      await pool.query(`DELETE FROM credential_projects WHERE id = $1`, [pid]);
    }
  });

  test("only admins delete; delete is soft and only admins restore", async () => {
    assert.equal((await call("operator", "GET", "/vault/status")).json.role, "user");
    const refused = await call("operator", "DELETE", `/${credentialId}`);
    assert.equal(refused.status, 403, "a vault user cannot delete a credential");
    assert.equal((await call("operator", "GET", `/${credentialId}`)).status, 200, "still there");
    assert.equal((await call("admin", "DELETE", `/${credentialId}`)).status, 204);
    assert.equal((await call("admin", "DELETE", `/${credentialId}`)).status, 404, "already deleted");
    assert.equal((await call("operator", "GET", `/${credentialId}`)).status, 404);
    assert.equal((await call("operator", "GET", "/projects")).json[0].credentialCount, 0);

    assert.equal((await call("operator", "GET", `/projects/${projectId}/deleted`)).status, 403);
    const deleted = await call("admin", "GET", `/projects/${projectId}/deleted`);
    assert.deepEqual(deleted.json.map((d) => [d.id, d.deletedBy]), [[credentialId, "admin"]]);

    const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM credential_fields WHERE credential_id = $1`, [credentialId]);
    assert.equal(rows[0].n, 1, "fields survive a soft delete");

    assert.equal((await call("operator", "POST", `/${credentialId}/restore`)).status, 403);
    assert.equal((await call("admin", "POST", `/${credentialId}/restore`)).status, 200);
    assert.equal((await call("operator", "GET", "/projects")).json[0].credentialCount, 1);
  });

  test("users edit project details; unsent fields are kept", async () => {
    const r = await call("operator", "PATCH", `/projects/${projectId}`, {
      name: "CentFX Ltd",
      tags: ["Meta Management", " Bridge ", "bridge"],
    });
    assert.deepEqual(r.json, {
      id: projectId,
      name: "CentFX Ltd",
      status: "active",
      tags: ["Meta Management", "Bridge"],
    });
    const deactivated = await call("operator", "PATCH", `/projects/${projectId}`, { status: "inactive" });
    assert.deepEqual([deactivated.json.status, deactivated.json.tags], ["inactive", ["Meta Management", "Bridge"]]);

    const created = await call("admin", "POST", "/projects", { name: "PitX", tags: ["RMS"] });
    assert.deepEqual([created.json.tags, created.json.status], [["RMS"], "active"]);
  });

  test("only a Credentials admin with a fresh authenticator code deletes a project; admins restore it", async () => {
    const id = (await call("operator", "POST", "/projects", { name: "Short Lived" })).json.id;
    const credId = (
      await call("operator", "POST", `/projects/${id}`, {
        summary: "Temp RDP",
        fields: [{ name: "Password", value: SECRET }],
      })
    ).json.id;
    const freshCode = async (name) => {
      // A code already used to sign in can't be replayed: start from a clean step.
      await pool.query(`UPDATE credential_vault_accounts SET totp_last_step = -1 WHERE user_id = $1`, [users[name].id]);
      return hotp(users[name].totp, timeStep());
    };

    assert.equal(
      (await call("operator", "DELETE", `/projects/${id}`, { code: await freshCode("operator") })).status,
      403,
      "a vault user cannot delete"
    );
    assert.equal((await call("admin", "DELETE", `/projects/${id}`, {})).status, 400, "the code is required");
    const right = await freshCode("admin");
    const wrong = await call("admin", "DELETE", `/projects/${id}`, { code: right === "000000" ? "111111" : "000000" });
    assert.deepEqual([wrong.status, wrong.json.code], [401, "invalid_code"]);
    assert.equal((await call("operator", "GET", "/projects")).json.some((p) => p.id === id), true, "still there");
    const { rows: failed } = await pool.query(
      `SELECT detail FROM credential_audit_logs WHERE user_id = $1 AND action = 'vault_failed' ORDER BY id DESC LIMIT 1`,
      [users.admin.id]
    );
    assert.equal(failed[0].detail.stage, "delete_code");
    await pool.query(`UPDATE credential_vault_accounts SET failed_attempts = 0 WHERE user_id = $1`, [users.admin.id]);

    const code = await freshCode("admin");
    assert.equal((await call("admin", "DELETE", `/projects/999999`, { code })).status, 404);
    assert.equal((await call("admin", "DELETE", `/projects/${id}`, { code })).status, 204);
    assert.equal((await call("admin", "DELETE", `/projects/${id}`, { code: await freshCode("admin") })).status, 404, "already deleted");
    const { rows: audit } = await pool.query(
      `SELECT user_id, detail FROM credential_audit_logs WHERE project_id = $1 AND action = 'project_delete'`,
      [id]
    );
    assert.deepEqual(audit.map((r) => [r.user_id, r.detail]), [[users.admin.id, { name: "Short Lived", credentialCount: 1 }]]);

    const markDeleted = (projectId) =>
      pool.query(`UPDATE credential_projects SET deleted_at = $2, deleted_by_user_id = $3 WHERE id = $1`, [
        projectId,
        Date.now(),
        users.operator.id,
      ]);
    assert.equal((await call("operator", "GET", "/projects")).json.some((p) => p.id === id), false);
    for (const [method, path, body] of [
      ["GET", `/projects/${id}`],
      ["PATCH", `/projects/${id}`, { name: "Back" }],
      ["POST", `/projects/${id}`, { summary: "x", fields: [{ name: "a", value: "b" }] }],
      ["GET", `/${credId}`],
      ["PUT", `/${credId}`, { summary: "x", fields: [{ name: "a", value: "b" }] }],
      ["POST", `/${credId}/audit`, { action: "copy" }],
    ]) {
      assert.equal((await call("operator", method, path, body)).status, 404, `${method} ${path}`);
    }
    assert.equal((await call("admin", "DELETE", `/${credId}`)).status, 404, "DELETE on a deleted project's credential");

    assert.equal((await call("operator", "GET", "/projects/deleted")).status, 403);
    assert.equal((await call("operator", "POST", `/projects/${id}/restore`)).status, 403);
    const deleted = await call("admin", "GET", "/projects/deleted");
    assert.deepEqual(
      deleted.json.map((d) => [d.id, d.name, d.credentialCount, d.deletedBy]),
      [[id, "Short Lived", 1, "admin"]]
    );

    // The name is free again, so restoring the original clashes until that one goes.
    const reuse = await call("operator", "POST", "/projects", { name: "short lived" });
    assert.equal(reuse.status, 201);
    assert.equal((await call("admin", "POST", `/projects/${id}/restore`)).status, 409);
    await markDeleted(reuse.json.id);

    const restored = await call("admin", "POST", `/projects/${id}/restore`);
    assert.equal(restored.status, 200);
    assert.equal((await call("operator", "GET", `/${credId}`)).status, 200, "its credentials come back");
    // Left deleted: the export tests below expect only their own active project.
    await markDeleted(id);
  });

  test("reveal endpoint is rate-limited per user", async () => {
    const statuses = [];
    for (let i = 0; i < 31; i++) statuses.push((await call("walker", "GET", `/${credentialId}`)).status);
    assert.deepEqual(statuses.slice(0, 30), Array(30).fill(200));
    assert.equal(statuses[30], 429);
  });

  test("answers 503 while no key is configured", async () => {
    const key = process.env.CREDENTIALS_ENC_KEY;
    process.env.CREDENTIALS_ENC_KEY = "";
    try {
      const r = await call("admin", "GET", "/projects");
      assert.equal(r.status, 503);
      assert.equal(r.json.code, "credentials_not_configured");
    } finally {
      process.env.CREDENTIALS_ENC_KEY = key;
    }
  });

  test("schema init is idempotent", async () => {
    await mod.initCredentialsSchema();
    await mod.initVaultSchema();
  });
});

describe("credentials vault", () => {
  test("data routes need an unlocked vault; /vault does not", async () => {
    const r = await call("fresh", "GET", "/projects");
    assert.equal(r.status, 401);
    assert.equal(r.json.code, "vault_locked");
    const status = await call("fresh", "GET", "/vault/status");
    assert.deepEqual(
      [status.json.hasAccount, status.json.role, status.json.enrolled, status.json.unlocked],
      [true, "user", false, false],
      "an operator has a login without anyone creating it"
    );
    assert.equal((await call("admin", "GET", "/vault/status")).json.role, "admin", "portal admins start as Credentials admins");
  });

  test("first visit sets up an authenticator via QR; after that only the code is asked", async () => {
    const enroll = await call("fresh", "POST", "/vault/enroll");
    assert.equal(enroll.status, 200);
    assert.match(enroll.json.qr, /^data:image\/png;base64,/);
    assert.match(enroll.json.secret, /^[A-Z2-7]{32}$/);
    assert.equal(enroll.json.account, "fresh", "authenticator label is the portal username");
    assert.equal(
      (await call("fresh", "POST", "/vault/unlock", { code: "123456" })).json.code,
      "enroll_required",
      "no code-only unlock before setup"
    );

    const wrong = await call("fresh", "POST", "/vault/verify", { challengeId: enroll.json.challengeId, code: "000000" });
    assert.equal(wrong.json.code, "invalid_code");
    const secret = base32Decode(enroll.json.secret);
    const ok = await call("fresh", "POST", "/vault/verify", {
      challengeId: enroll.json.challengeId,
      code: hotp(secret, timeStep()),
    });
    assert.equal(ok.status, 200);
    const setCookie = ok.headers.getSetCookie().find((c) => c.startsWith("portal_vault="));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Path=\/api\/credentials/);
    users.fresh.vault = vaultCookie(ok.headers);
    users.fresh.totp = secret;
    assert.ok(ok.json.expiresAt - Date.now() > 59 * 60_000, "about an hour");
    assert.equal((await call("fresh", "GET", "/projects")).status, 200);

    const { rows } = await pool.query(`SELECT totp_secret, enrolled_at FROM credential_vault_accounts WHERE user_id = $1`, [users.fresh.id]);
    assert.ok(rows[0].enrolled_at);
    assert.equal(rows[0].totp_secret.includes(Buffer.from(enroll.json.secret)), false, "secret encrypted at rest");

    assert.equal((await call("fresh", "POST", "/vault/enroll")).json.code, "already_enrolled", "setup can't be redone");
    const reuse = await call("fresh", "POST", "/vault/verify", { challengeId: enroll.json.challengeId, code: hotp(secret, timeStep()) });
    assert.equal(reuse.status, 401, "a used setup can't be replayed");
    const replay = await call("fresh", "POST", "/vault/unlock", { code: hotp(secret, timeStep()) });
    assert.equal(replay.json.code, "invalid_code", "a code works once");
  });

  test("the session is bound to the portal session and expires", async () => {
    const { createSession } = await import("../src/auth/sessions.js");
    const other = await createSession({ userId: users.fresh.id });
    const r = await fetch(`${base}/api/credentials/projects`, {
      headers: { Cookie: `portal_session=${other.sid}; portal_vault=${users.fresh.vault}` },
    });
    assert.equal(r.status, 401, "vault cookie from another portal session");

    await pool.query(`UPDATE credential_vault_sessions SET expires_at = $2 WHERE user_id = $1`, [users.fresh.id, Date.now() - 1]);
    assert.equal((await call("fresh", "GET", "/projects")).json.code, "vault_locked");
    const status = await call("fresh", "GET", "/vault/status");
    assert.equal(status.json.unlocked, false);
  });

  test("lock ends the session", async () => {
    const { verify } = await unlock("fresh", { stepOffset: 1 });
    assert.equal(verify.status, 200);
    assert.equal((await call("fresh", "GET", "/projects")).status, 200);
    assert.equal((await call("fresh", "POST", "/vault/lock")).status, 204);
    assert.equal((await call("fresh", "GET", "/projects")).status, 401);
  });

  test("five failures lock the login until an admin unlocks it", async () => {
    const enroll = await call("locker", "POST", "/vault/enroll");
    const codes = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await call("locker", "POST", "/vault/verify", { challengeId: enroll.json.challengeId, code: "000000" })).status);
    }
    assert.deepEqual(codes, [401, 401, 401, 401, 423]);

    assert.equal((await call("admin", "PATCH", `/vault/accounts/${users.locker.id}`, { unlock: true })).status, 200);
    assert.equal((await unlock("locker")).verify.status, 200);
  });

  test("admin reset/disable revoke sessions; reset forces a new QR", async () => {
    assert.equal((await call("locker", "GET", "/projects")).status, 200);
    await call("admin", "PATCH", `/vault/accounts/${users.locker.id}`, { resetAuthenticator: true });
    assert.equal((await call("locker", "GET", "/projects")).status, 401);
    await pool.query(`UPDATE credential_vault_accounts SET totp_last_step = -1 WHERE user_id = $1`, [users.locker.id]);
    assert.equal(
      (await call("locker", "POST", "/vault/unlock", { code: hotp(users.locker.totp, timeStep()) })).json.code,
      "enroll_required",
      "the old authenticator no longer works"
    );
    await call("admin", "PATCH", `/vault/accounts/${users.locker.id}`, { disabled: true });
    assert.equal((await call("locker", "POST", "/vault/enroll")).json.code, "vault_disabled");
  });

  test("only admins manage vault logins; every admin and operator is listed without being added", async () => {
    assert.equal((await call("operator", "GET", "/vault/accounts")).status, 403);
    assert.equal((await call("operator", "PATCH", `/vault/accounts/${users.newhire.id}`, { canExport: true })).status, 403);
    assert.equal((await call("admin", "POST", "/vault/accounts", { userId: users.newhire.id })).status, 404, "no manual create");
    assert.equal((await call("admin", "DELETE", `/vault/accounts/${users.newhire.id}`)).status, 404, "no manual remove");
    assert.equal(
      (await call("admin", "PATCH", `/vault/accounts/${users.viewer.id}`, { canExport: true })).status,
      404,
      "viewers have no login"
    );

    // An employee added just now is listed before they ever open Credentials.
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ('hired', 'hired', 'x', 'operator', $1) RETURNING id`,
      [Date.now()]
    );
    const list = await call("admin", "GET", "/vault/accounts");
    const byName = Object.fromEntries(list.json.map((r) => [r.portalUsername, r]));
    assert.equal(byName.viewer, undefined, "viewers aren't listed");
    assert.deepEqual(
      [byName.hired.userId, byName.hired.vault.enrolled, byName.hired.vault.role],
      [rows[0].id, false, "user"]
    );
    assert.equal(byName.admin.vault.role, "admin");
    assert.deepEqual([byName.fresh.vault.enrolled, byName.locker.vault.disabled], [true, true]);
  });

  test("after setup, unlocking needs only the authenticator code", async () => {
    // fresh set up its authenticator earlier; its session was locked since.
    const status = await call("fresh", "GET", "/vault/status");
    assert.deepEqual([status.json.enrolled, status.json.unlocked], [true, false]);
    await pool.query(`UPDATE credential_vault_accounts SET totp_last_step = -1 WHERE user_id = $1`, [users.fresh.id]);
    assert.equal((await call("fresh", "POST", "/vault/unlock", { code: "000000" })).json.code, "invalid_code");
    const ok = await call("fresh", "POST", "/vault/unlock", { code: hotp(users.fresh.totp, timeStep()) });
    assert.equal(ok.status, 200);
    users.fresh.vault = vaultCookie(ok.headers);
    assert.equal((await call("fresh", "GET", "/projects")).status, 200);

    // A new employee sets up their authenticator first.
    assert.equal((await call("newhire", "POST", "/vault/unlock", { code: "123456" })).json.code, "enroll_required");
  });

  test("logins made under the old email + password sign-in unlock with the code alone", async () => {
    await pool.query(
      `UPDATE credential_vault_accounts SET username = 'operator@vault.test', password_hash = 'x', needs_password = TRUE,
              totp_last_step = -1
        WHERE user_id = $1`,
      [users.operator.id]
    );
    await pool.query(`DELETE FROM credential_vault_sessions WHERE user_id = $1`, [users.operator.id]);
    assert.equal((await call("operator", "GET", "/projects")).status, 401);
    const ok = await call("operator", "POST", "/vault/unlock", { code: hotp(users.operator.totp, timeStep()) });
    assert.equal(ok.status, 200);
    users.operator.vault = vaultCookie(ok.headers);
    assert.equal((await call("operator", "GET", "/projects")).status, 200);
  });

  test("the Credentials role, not the portal role, decides admin features", async () => {
    // An operator promoted to Credentials admin.
    await call("admin", "PATCH", `/vault/accounts/${users.walker.id}`, { role: "admin" });
    assert.equal((await call("walker", "GET", "/vault/status")).json.canManageAccess, true);
    assert.equal((await call("walker", "GET", "/activity")).status, 200);
    assert.equal((await call("walker", "GET", "/vault/accounts")).status, 200);
    // Without an unlocked vault, a non-portal-admin can't manage logins.
    const { createSession } = await import("../src/auth/sessions.js");
    const bare = await createSession({ userId: users.walker.id });
    const r = await fetch(`${base}/api/credentials/vault/accounts`, { headers: { Cookie: `portal_session=${bare.sid}` } });
    assert.equal(r.status, 403);
    // A portal admin manages logins even with no vault login of their own.
    const s = await createSession({ userId: users.admin.id });
    const r2 = await fetch(`${base}/api/credentials/vault/accounts`, { headers: { Cookie: `portal_session=${s.sid}` } });
    assert.equal(r2.status, 200);
    // Back to user: admin features close at once, no sign-out needed.
    await call("admin", "PATCH", `/vault/accounts/${users.walker.id}`, { role: "user" });
    assert.equal((await call("walker", "GET", "/activity")).status, 403);
    assert.equal((await call("admin", "PATCH", `/vault/accounts/${users.walker.id}`, { role: "owner" })).json.field, "role");
  });

  test("activity is admin-only, behind the vault, and shows who did what", async () => {
    assert.equal((await call("operator", "GET", "/activity")).status, 403);
    const page = await call("admin", "GET", "/activity?limit=500");
    assert.equal(page.status, 200);
    const actions = new Set(page.json.items.map((i) => i.action));
    for (const a of ["view", "reveal", "copy", "create", "vault_unlock", "vault_enroll", "vault_failed", "vault_lock"]) {
      assert.ok(actions.has(a), `has ${a}`);
    }
    const copy = page.json.items.find((i) => i.action === "copy");
    assert.equal(copy.user.username, "operator");
    assert.ok(copy.credential.summary);
    assert.equal(page.text.includes(SECRET), false);

    const filtered = await call("admin", "GET", `/activity?action=vault_failed&userId=${users.locker.id}`);
    assert.ok(filtered.json.items.length >= 5);
    assert.ok(filtered.json.items.every((i) => i.action === "vault_failed" && i.user.id === users.locker.id));

    const first = await call("admin", "GET", "/activity?limit=2");
    const second = await call("admin", "GET", `/activity?limit=2&before=${first.json.nextBefore}`);
    assert.ok(second.json.items[0].id < first.json.items[1].id, "older page continues below the cursor");
    assert.equal(new Set([...first.json.items, ...second.json.items].map((i) => i.id)).size, 4);

    const activityUsers = await call("admin", "GET", "/activity/users");
    assert.ok(activityUsers.json.some((u) => u.username === "locker"));

    const { createSession } = await import("../src/auth/sessions.js");
    const s = await createSession({ userId: users.admin.id });
    const locked = await fetch(`${base}/api/credentials/activity`, { headers: { Cookie: `portal_session=${s.sid}` } });
    assert.equal(locked.status, 401, "admin without a vault session");
  });
});

describe("credentials PDF export", () => {
  const EXPORT_PW = "Open-This-PDF-1";
  let activeId;
  // Each export spends a fresh authenticator step; tests rewind the replay
  // guard instead of waiting 30 s between them.
  const rewind = (name) =>
    pool.query(`UPDATE credential_vault_accounts SET totp_last_step = -1 WHERE user_id = $1`, [users[name].id]);
  const exportAs = (name, body, step = timeStep()) =>
    call(name, "POST", "/export", { pdfPassword: EXPORT_PW, code: hotp(users[name].totp, step), ...body });

  test("needs the admin-granted permission", async () => {
    const p = await call("admin", "POST", "/projects", { name: "Export Active" });
    activeId = p.json.id;
    await call("operator", "POST", `/projects/${activeId}`, {
      summary: "Export RDP",
      fields: [{ name: "Password", value: SECRET }],
    });

    const denied = await exportAs("operator", { scope: "all" });
    assert.equal(denied.status, 403);
    assert.equal(denied.json.code, "export_not_allowed");
    assert.equal((await call("exporter", "GET", "/vault/status")).json.canExport, false);

    assert.equal((await call("operator", "PATCH", `/vault/accounts/${users.exporter.id}`, { canExport: true })).status, 403);
    assert.equal((await call("admin", "PATCH", `/vault/accounts/${users.exporter.id}`, { canExport: true })).status, 200);
    assert.equal((await call("exporter", "GET", "/vault/status")).json.canExport, true);
    const row = (await call("admin", "GET", "/vault/accounts")).json.find((r) => r.userId === users.exporter.id);
    assert.equal(row.vault.canExport, true);
  });

  test("needs a fresh authenticator code and a real PDF password", async () => {
    await call("admin", "PATCH", `/vault/accounts/${users.fumbler.id}`, { canExport: true });
    await rewind("fumbler");
    assert.equal((await exportAs("fumbler", { scope: "all", code: "000000" })).json.code, "invalid_code");
    const weak = await exportAs("fumbler", { scope: "all", pdfPassword: "short" });
    assert.equal(weak.status, 400);
    assert.equal(weak.json.field, "pdfPassword");
    const { rows } = await pool.query(
      `SELECT detail FROM credential_audit_logs WHERE action = 'vault_failed' AND user_id = $1`,
      [users.fumbler.id]
    );
    assert.deepEqual(rows.map((r) => r.detail.stage), ["export_code"], "a wrong code counts toward lockout");
  });

  test("returns an encrypted PDF of active projects and records it", async () => {
    await rewind("exporter");
    const r = await call("exporter", "POST", "/export", {
      scope: "all",
      code: hotp(users.exporter.totp, timeStep()),
      pdfPassword: EXPORT_PW,
    });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "application/pdf");
    assert.match(r.headers.get("content-disposition"), /^attachment; filename="credentials-all-\d{4}-\d{2}-\d{2}\.pdf"$/);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const raw = r.buf.toString("latin1");
    assert.ok(raw.startsWith("%PDF-1.7"));
    assert.ok(/\/Encrypt/.test(raw) && /\/V 5/.test(raw), "AES-256 encrypted");
    assert.equal(r.buf.includes(Buffer.from(SECRET)), false, "no plaintext secret in the file");

    const { rows } = await pool.query(
      `SELECT detail FROM credential_audit_logs WHERE action = 'export' AND user_id = $1 ORDER BY id DESC LIMIT 1`,
      [users.exporter.id]
    );
    // Active projects with credentials: only "Export Active" (CentFX Ltd is inactive, PitX is empty).
    assert.deepEqual(rows[0].detail, { scope: "all", includeInactive: false, projectCount: 1, credentialCount: 1 });

    const replay = await call("exporter", "POST", "/export", {
      scope: "all",
      code: hotp(users.exporter.totp, timeStep()),
      pdfPassword: EXPORT_PW,
    });
    assert.equal(replay.json.code, "invalid_code", "the same code can't export twice");
  });

  test("one project, or everything including inactive", async () => {
    await rewind("exporter");
    const one = await exportAs("exporter", { scope: "project", projectId: activeId });
    assert.equal(one.status, 200);
    assert.match(one.headers.get("content-disposition"), /credentials-export-active-/);

    await rewind("exporter");
    const all = await exportAs("exporter", { scope: "all", includeInactive: true });
    assert.equal(all.status, 200);
    const { rows } = await pool.query(
      `SELECT detail FROM credential_audit_logs WHERE action = 'export' AND user_id = $1 ORDER BY id DESC LIMIT 2`,
      [users.exporter.id]
    );
    assert.deepEqual(
      rows.map((r) => [r.detail.scope, r.detail.projectCount]),
      [["all", 2], ["project", 1]]
    );
  });

  test("the Android app gets a short-lived link only the exporter can open", async () => {
    await rewind("exporter");
    const r = await call(
      "exporter",
      "POST",
      "/export",
      { scope: "all", code: hotp(users.exporter.totp, timeStep()), pdfPassword: EXPORT_PW },
      { headers: { "X-Download-Ticket": "1" } }
    );
    assert.equal(r.status, 200);
    assert.match(r.json.filename, /^credentials-all-\d{4}-\d{2}-\d{2}\.pdf$/);
    assert.match(r.json.url, /^\/api\/downloads\/[A-Za-z0-9_-]{43}$/);
    const token = r.json.url.slice("/api/downloads".length);

    // The WebView fetches the link once, then Android's DownloadManager again.
    for (let i = 0; i < 2; i++) {
      const file = await call("exporter", "GET", token, undefined, { prefix: "/api/downloads" });
      assert.equal(file.status, 200);
      assert.equal(file.headers.get("content-type"), "application/pdf");
      assert.equal(file.headers.get("content-disposition"), `attachment; filename="${r.json.filename}"`);
      assert.ok(file.buf.toString("latin1").startsWith("%PDF-1.7"));
      assert.equal(file.buf.includes(Buffer.from(SECRET)), false, "no plaintext secret in the file");
    }

    const other = await call("admin", "GET", token, undefined, { prefix: "/api/downloads" });
    assert.equal(other.status, 404, "someone else's link");
    assert.equal((await call(null, "GET", token, undefined, { prefix: "/api/downloads" })).status, 401);
  });

  test("exports are rate-limited (5, then 1 per minute)", async () => {
    await rewind("exporter");
    // Five exports above fill the bucket.
    assert.equal((await exportAs("exporter", { scope: "all" })).status, 429);
  });
});
