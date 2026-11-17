// End-to-end tests for /api/credentials/authenticators against a throwaway
// Postgres database (same harness as credentials-api.test.js). Needs
// DATABASE_URL (or TEST_DATABASE_URL) on a server where the user may CREATE
// DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import pg from "pg";

import { base32Decode, hotp, timeStep } from "../src/credentials/totp.js";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("authenticator API tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `otp_test_${process.pid}_${Date.now()}`;
const withPath = (p) => {
  const u = new URL(baseUrl);
  u.pathname = p;
  return u.toString();
};
const adminUrl = withPath("/postgres");
const testUrl = withPath(`/${dbName}`);

// The website's setup key: must never appear in a response.
const KEY = "JBSWY3DPEHPK3PXPKRSXG5CTMVRXEZLU";
const KEY2 = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

let server;
let base;
let pool;
const users = {};

async function call(who, method, path, body, { csrf = true, prefix = "/api/credentials/authenticators" } = {}) {
  const headers = { "Content-Type": "application/json" };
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
  const text = await r.text();
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, text, json: isJson && text ? JSON.parse(text) : null, headers: r.headers };
}

async function unlock(name) {
  const enroll = await call(name, "POST", "/vault/enroll", undefined, { prefix: "/api/credentials" });
  assert.equal(enroll.status, 200, `enroll ${name}`);
  const secret = base32Decode(enroll.json.secret);
  const verify = await call(
    name,
    "POST",
    "/vault/verify",
    { challengeId: enroll.json.challengeId, code: hotp(secret, timeStep()) },
    { prefix: "/api/credentials" }
  );
  assert.equal(verify.status, 200, `verify ${name}`);
  const raw = verify.headers.getSetCookie().find((c) => c.startsWith("portal_vault="));
  users[name].vault = raw.split(";")[0].slice("portal_vault=".length);
}

/** The code an authenticator app shows for `key` now (either side of a step boundary). */
function codesAround(key, { digits = 6, period = 30, algorithm = "sha1" } = {}) {
  const secret = base32Decode(key);
  const step = Math.floor(Date.now() / 1000 / period);
  return [step - 1, step, step + 1].map((s) => hotp(secret, s, digits, algorithm));
}

async function auditRows(action) {
  const { rows } = await pool.query(
    `SELECT user_id, authenticator_id, detail FROM credential_audit_logs WHERE action = $1 ORDER BY id`,
    [action]
  );
  return rows;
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

  await initAuthSchema();
  await initCredentialsSchema();
  // Twice: boot re-runs the schema on every start.
  await initCredentialsSchema();
  await initVaultSchema();
  for (const [name, role] of [
    ["admin", "admin"],
    ["operator", "operator"],
    ["second", "operator"],
    ["locked", "operator"],
    ["viewer", "viewer"],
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
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  for (const name of ["admin", "operator", "second"]) await unlock(name);
});

after(async () => {
  await new Promise((resolve) => server?.close(resolve));
  await pool?.end();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe("authenticator API", () => {
  let centroidId;
  let linkId;

  test("viewer → 403; no vault session still reaches the Authenticator, but not Credentials", async () => {
    assert.equal((await call("viewer", "GET", "/")).status, 403);
    const r = await call("locked", "GET", "/");
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.json.items) && Array.isArray(r.json.sections), "codes list");
    const creds = await call("locked", "GET", "/projects", undefined, { prefix: "/api/credentials" });
    assert.equal(creds.status, 401);
    assert.equal(creds.json.code, "vault_locked");
  });

  test("adding needs the CSRF token", async () => {
    const r = await call("operator", "POST", "/", { name: "Centroid Bridge", secret: KEY }, { csrf: false });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, "csrf");
  });

  test("any vault user adds a key; it is stored encrypted and never returned", async () => {
    const r = await call("operator", "POST", "/", {
      name: "Centroid Bridge",
      account: "Avora",
      secret: KEY.toLowerCase().replace(/(.{4})/g, "$1 "),
    });
    assert.equal(r.status, 201);
    assert.equal(r.json.name, "Centroid Bridge");
    assert.equal(r.json.account, "Avora");
    assert.ok(!r.text.includes(KEY), "create response leaks the key");
    assert.ok(!("secret" in r.json));
    centroidId = r.json.id;

    const { rows } = await pool.query(
      `SELECT secret_encrypted FROM credential_authenticators WHERE id = $1`,
      [centroidId]
    );
    assert.ok(!rows[0].secret_encrypted.toString("latin1").includes(KEY), "key stored in plain text");
    const created = await auditRows("otp_create");
    assert.deepEqual(created.map((a) => [a.user_id, a.authenticator_id]), [[users.operator.id, centroidId]]);
  });

  test("bad keys and unsupported links are refused with their own codes", async () => {
    for (const [body, code] of [
      [{ name: "x", secret: "not base32!" }, "otp_invalid_secret"],
      [{ name: "x", secret: "JBSWY3DP" }, "otp_invalid_secret"],
      [{ uri: `otpauth://hotp/X?secret=${KEY}&counter=0` }, "otp_hotp_unsupported"],
      [{ uri: "otpauth-migration://offline?data=AA" }, "otp_migration_unsupported"],
      [{ secret: KEY }, "invalid_input"],
    ]) {
      const r = await call("operator", "POST", "/", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.json.code, code, JSON.stringify(body));
    }
  });

  test("a pasted otpauth link sets name, account and code settings", async () => {
    const r = await call("second", "POST", "/", {
      uri: `otpauth://totp/4XBO%20Credentials:admin?secret=${KEY2}&issuer=4XBO%20Credentials&algorithm=SHA256&digits=8&period=60`,
    });
    assert.equal(r.status, 201);
    assert.deepEqual(
      [r.json.name, r.json.account, r.json.issuer, r.json.algorithm, r.json.digits, r.json.period],
      ["4XBO Credentials", "admin", "4XBO Credentials", "SHA256", 8, 60]
    );
    linkId = r.json.id;
  });

  test("every vault user sees every entry with the right live codes; the key never leaves", async () => {
    const r = await call("admin", "GET", "/");
    assert.equal(r.status, 200);
    assert.ok(!r.text.includes(KEY) && !r.text.includes(KEY2), "codes response leaks a key");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.deepEqual(r.json.items.map((i) => i.name), ["4XBO Credentials", "Centroid Bridge"]);

    const c = r.json.items.find((i) => i.id === centroidId);
    assert.ok(codesAround(KEY).includes(c.code), "SHA1 code");
    assert.ok(codesAround(KEY).includes(c.next), "SHA1 next code");
    assert.notEqual(c.code, c.next);
    assert.equal(c.expiresAt % 30_000, 0);
    assert.ok(c.expiresAt > r.json.now && c.expiresAt - r.json.now <= 30_000);

    const l = r.json.items.find((i) => i.id === linkId);
    assert.equal(l.code.length, 8);
    assert.ok(codesAround(KEY2, { digits: 8, period: 60, algorithm: "sha256" }).includes(l.code), "SHA256 code");
  });

  test("viewing codes is audited, once per user per 10 minutes", async () => {
    const before = (await auditRows("otp_view")).filter((a) => a.user_id === users.operator.id).length;
    assert.equal((await call("operator", "GET", "/")).status, 200);
    assert.equal((await call("operator", "GET", "/")).status, 200);
    const rows = (await auditRows("otp_view")).filter((a) => a.user_id === users.operator.id);
    assert.equal(rows.length - before, 1);
    assert.equal(rows[rows.length - 1].detail.count, 2);
  });

  test("rename keeps the key; a new key changes the codes", async () => {
    const before = (await call("operator", "GET", "/")).json.items.find((i) => i.id === centroidId);
    const r = await call("second", "PATCH", `/${centroidId}`, { name: "Centroid", account: "" });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.name, r.json.account], ["Centroid", ""]);
    const renamed = (await call("operator", "GET", "/")).json.items.find((i) => i.id === centroidId);
    assert.ok([before.code, before.next].includes(renamed.code));

    assert.equal((await call("second", "PATCH", `/${centroidId}`, { secret: KEY2 })).status, 200);
    const rekeyed = (await call("operator", "GET", "/")).json.items.find((i) => i.id === centroidId);
    assert.ok(codesAround(KEY2).includes(rekeyed.code));
    assert.equal(rekeyed.name, "Centroid", "a new key keeps the name");

    const updates = await auditRows("otp_update");
    assert.deepEqual(updates.map((u) => u.detail.changes), [["name", "account"], ["key"]]);
    assert.equal((await call("second", "PATCH", "/999999", { name: "x" })).status, 404);
  });

  test("copies are reported for live entries only", async () => {
    assert.equal((await call("operator", "POST", `/${centroidId}/audit`, { action: "copy" })).status, 204);
    assert.equal((await call("operator", "POST", `/${centroidId}/audit`, { action: "reveal" })).status, 400);
    assert.equal((await call("operator", "POST", "/999999/audit", { action: "copy" })).status, 404);
    assert.equal((await auditRows("otp_copy")).length, 1);
  });

  test("share returns the key as an otpauth link + QR for a phone app, audited every time", async () => {
    assert.equal((await call("viewer", "POST", `/${linkId}/share`)).status, 403, "viewers can't");
    const noCsrf = await call("operator", "POST", `/${linkId}/share`, undefined, { csrf: false });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.json.code, "csrf");
    assert.equal((await auditRows("otp_share")).length, 0, "a refused share writes nothing");

    // No vault session needed, like the rest of the page.
    const r = await call("locked", "POST", `/${linkId}/share`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.equal(r.json.secret, KEY2);
    assert.match(r.json.qr, /^data:image\/png;base64,/);
    // The phone must make the same codes as the portal: SHA256, 8 digits, 60 s.
    const u = new URL(r.json.uri);
    assert.equal(u.protocol, "otpauth:");
    assert.equal(decodeURIComponent(u.pathname.replace(/^\/+/, "")), "4XBO Credentials:admin");
    assert.deepEqual(
      ["secret", "issuer", "algorithm", "digits", "period"].map((k) => u.searchParams.get(k)),
      [KEY2, "4XBO Credentials", "SHA256", "8", "60"]
    );
    assert.ok(!r.json.uri.includes("+"), "spaces are %20, never +");
    const listed = (await call("operator", "GET", "/")).json.items.find((i) => i.id === linkId);
    assert.ok(codesAround(KEY2, { digits: 8, period: 60, algorithm: "sha256" }).includes(listed.code));

    // No account: the label is the name alone, without a repeated issuer.
    const bare = (await call("operator", "POST", `/${centroidId}/share`)).json;
    assert.equal(bare.uri.split("?")[0], "otpauth://totp/Centroid");
    assert.equal(new URL(bare.uri).searchParams.get("issuer"), null);

    assert.equal((await call("operator", "POST", "/999999/share")).status, 404);
    const shares = await auditRows("otp_share");
    assert.deepEqual(
      shares.map((a) => [a.user_id, a.authenticator_id, a.detail.name]),
      [
        [users.locked.id, linkId, "4XBO Credentials"],
        [users.operator.id, centroidId, "Centroid"],
      ]
    );
    for (const a of shares) assert.ok(!JSON.stringify(a.detail).includes(KEY2), "the audit row holds no key");
  });

  test("an unreadable key is refused, not shared", async () => {
    await pool.query(`UPDATE credential_authenticators SET secret_tag = $2 WHERE id = $1`, [
      centroidId,
      crypto.randomBytes(16),
    ]);
    try {
      const r = await call("operator", "POST", `/${centroidId}/share`);
      assert.equal(r.status, 409);
      assert.equal(r.json.code, "otp_key_unreadable");
      assert.equal((await auditRows("otp_share")).length, 2, "nothing left, nothing audited");
    } finally {
      // Later tests use this entry's codes: put a readable key back.
      assert.equal((await call("operator", "PATCH", `/${centroidId}`, { secret: KEY2 })).status, 200);
    }
  });

  test("any vault user deletes; nothing lists or restores it, Activity records it", async () => {
    assert.equal((await call("operator", "DELETE", `/${linkId}`)).status, 204);
    assert.equal((await call("operator", "DELETE", `/${linkId}`)).status, 404, "already deleted");
    const live = await call("second", "GET", "/");
    assert.deepEqual(live.json.items.map((i) => i.id), [centroidId]);
    assert.equal((await call("operator", "POST", `/${linkId}/audit`, { action: "copy" })).status, 404);

    assert.equal((await call("admin", "GET", "/deleted")).status, 404, "no deleted list");
    assert.equal((await call("admin", "POST", `/${linkId}/restore`)).status, 404, "no restore");
    const deletes = await auditRows("otp_delete");
    assert.deepEqual(
      deletes.map((a) => [a.user_id, a.authenticator_id, a.detail.name]),
      [[users.operator.id, linkId, "4XBO Credentials"]]
    );
  });

  test("the Activity feed names the key", async () => {
    const r = await call("admin", "GET", "/activity?action=otp_delete", undefined, { prefix: "/api/credentials" });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.items.map((i) => i.authenticator), [{ id: linkId, name: "4XBO Credentials" }]);
  });

  test("credential routes still work beside it", async () => {
    const r = await call("operator", "GET", "/projects", undefined, { prefix: "/api/credentials" });
    assert.equal(r.status, 200);
    assert.equal((await call("operator", "GET", "/999999", undefined, { prefix: "/api/credentials" })).status, 404);
  });

  test("sections: create, unique names, file accounts, move, rename, delete only when empty", async () => {
    const tfb = await call("operator", "POST", "/sections", { name: "TFB" });
    assert.equal(tfb.status, 201);
    assert.equal((await call("second", "POST", "/sections", { name: " tfb " })).status, 409, "names are unique, any case");
    assert.equal((await call("second", "POST", "/sections", { name: "  " })).status, 400);
    const internal = (await call("second", "POST", "/sections", { name: "Internal" })).json;

    const inTfb = await call("operator", "POST", "/", { name: "TFB Manager", account: "ops", secret: KEY, sectionId: tfb.json.id });
    assert.equal(inTfb.status, 201);
    assert.equal(inTfb.json.sectionId, tfb.json.id);
    const bad = await call("operator", "POST", "/", { name: "X", secret: KEY, sectionId: 999999 });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, "section_not_found");

    const list = (await call("admin", "GET", "/")).json;
    assert.deepEqual(list.sections.map((s) => s.name), ["Internal", "TFB"]);
    assert.equal(list.items.find((i) => i.id === inTfb.json.id).sectionId, tfb.json.id);
    assert.equal(list.items.find((i) => i.id === centroidId).sectionId, null, "older accounts have no section");

    const busy = await call("second", "DELETE", `/sections/${tfb.json.id}`);
    assert.equal(busy.status, 409);
    assert.equal(busy.json.code, "section_not_empty");

    const moved = await call("second", "PATCH", `/${inTfb.json.id}`, { sectionId: internal.id });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.sectionId, internal.id);
    assert.equal((await call("second", "PATCH", `/sections/${tfb.json.id}`, { name: "TFB Live" })).json.name, "TFB Live");
    assert.equal((await call("second", "DELETE", `/sections/${tfb.json.id}`)).status, 204);
    assert.equal((await call("second", "DELETE", `/sections/${tfb.json.id}`)).status, 404);

    assert.equal((await call("second", "PATCH", `/${inTfb.json.id}`, { sectionId: null })).json.sectionId, null);
    assert.deepEqual(
      (await auditRows("otp_section_delete")).map((a) => a.detail.name),
      ["TFB Live"],
      "the delete is audited by name"
    );
  });
});
