// End-to-end tests for the custom notification sound
// (/api/notification-settings/sound) against a throwaway Postgres database.
// Needs DATABASE_URL (or TEST_DATABASE_URL) on a server where the user may
// CREATE DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("notification-sound tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `sound_test_${process.pid}_${Date.now()}`;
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

let server;
let base;
let pool;
let sniffAudioMime;
let cleanSoundName;
const users = {};

// A tiny but real WAV: RIFF/WAVE header + 100 ms of silence.
function wav() {
  const samples = Buffer.alloc(800 * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "latin1");
  h.writeUInt32LE(36 + samples.length, 4);
  h.write("WAVE", 8, "latin1");
  h.write("fmt ", 12, "latin1");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8000, 24);
  h.writeUInt32LE(16000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "latin1");
  h.writeUInt32LE(samples.length, 40);
  return Buffer.concat([h, samples]);
}

async function call(who, method, path, { body, form, csrf = true } = {}) {
  const headers = {};
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    if (csrf) headers["X-CSRF-Token"] = u.csrf;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(`${base}/api/notification-settings${path}`, {
    method,
    headers,
    body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
  });
  const buf = Buffer.from(await r.arrayBuffer());
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, buf, json: isJson && buf.length ? JSON.parse(buf.toString("utf8")) : null, headers: r.headers };
}

function upload(who, bytes, name, opts = {}) {
  const form = new FormData();
  form.append("sound", new Blob([bytes], { type: opts.type || "audio/wav" }), name);
  return call(who, "POST", "/sound", { form, csrf: opts.csrf });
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
  const { createSession } = await import("../src/auth/sessions.js");
  const notifDb = await import("../src/notifications/db.js");
  ({ sniffAudioMime, cleanSoundName } = notifDb);
  const router = (await import("../src/notifications/routes.js")).default;

  await initAuthSchema();
  await notifDb.initNotificationSchema();
  for (const name of ["ana", "ben"]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ($1, $1, 'x', 'operator', $2) RETURNING id`,
      [name, Date.now()]
    );
    users[name] = { id: rows[0].id, ...(await createSession({ userId: rows[0].id })) };
  }

  const app = express();
  app.use(express.json());
  app.use("/api/notification-settings", router);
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

describe("custom notification sound", () => {
  test("no upload means the default chime", async () => {
    const r = await call("ana", "GET", "");
    assert.equal(r.status, 200);
    assert.equal(r.json.customSound, null);
    assert.equal((await call("ana", "GET", "/sound")).status, 404);
  });

  test("an uploaded audio file becomes the user's chime, served only to them", async () => {
    const bytes = wav();
    const up = await upload("ana", bytes, "C:\\fakepath\\ding.wav");
    assert.equal(up.status, 200);
    assert.equal(up.json.customSound.name, "ding.wav", "the folder is dropped");
    assert.equal(cleanSoundName("a\u0007b\u007f.wav"), "ab.wav", "control characters are dropped");
    assert.equal(cleanSoundName("   "), "Custom sound");
    assert.ok(up.json.customSound.updatedAt > 0);

    const got = await call("ana", "GET", "/sound");
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "audio/wav");
    assert.ok(got.buf.equals(bytes));
    assert.equal((await call("ben", "GET", "/sound")).status, 404, "another user never gets it");
    assert.equal((await call(null, "GET", "/sound")).status, 401);
  });

  test("the type comes from the file's bytes, not its name or Content-Type", async () => {
    const fake = Buffer.from("<script>alert(1)</script> not really audio at all");
    const r = await upload("ana", fake, "song.mp3", { type: "audio/mpeg" });
    assert.equal(r.status, 415);
    assert.equal(r.json.field, "sound");
    assert.equal((await call("ana", "GET", "")).json.customSound.name, "ding.wav", "the old sound stays");

    assert.equal(sniffAudioMime(Buffer.concat([Buffer.from("ID3"), Buffer.alloc(20)])), "audio/mpeg");
    assert.equal(sniffAudioMime(Buffer.concat([Buffer.from("OggS"), Buffer.alloc(20)])), "audio/ogg");
    assert.equal(sniffAudioMime(Buffer.concat([Buffer.alloc(4), Buffer.from("ftypM4A "), Buffer.alloc(8)])), "audio/mp4");
    assert.equal(sniffAudioMime(Buffer.from("GIF89a-not-audio")), null);
  });

  test("files over 1 MB, missing files and uploads without the CSRF token are refused", async () => {
    const big = Buffer.concat([wav(), Buffer.alloc(1024 * 1024)]);
    const tooBig = await upload("ana", big, "long.wav");
    assert.equal(tooBig.status, 413);
    assert.equal(tooBig.json.field, "sound");

    const none = await call("ana", "POST", "/sound", { form: new FormData() });
    assert.equal(none.status, 400);

    assert.equal((await upload("ben", wav(), "x.wav", { csrf: false })).status, 403);
    assert.equal((await call("ben", "GET", "")).json.customSound, null);
  });

  test("use default removes the upload", async () => {
    assert.equal((await call("ana", "DELETE", "/sound", { csrf: false })).status, 403);
    const r = await call("ana", "DELETE", "/sound");
    assert.equal(r.status, 200);
    assert.equal(r.json.customSound, null);
    assert.equal((await call("ana", "GET", "/sound")).status, 404);
  });
});
