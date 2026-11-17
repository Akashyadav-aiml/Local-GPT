// End-to-end tests for the daily Face unlock gate (/api/face, requireAuth,
// /api/auth/me) against a throwaway Postgres database and the real face
// models. Needs DATABASE_URL (or TEST_DATABASE_URL) on a server where the
// user may CREATE DATABASE; the real database is never touched.

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import sharp from "sharp";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("face lock tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `face_test_${process.pid}_${Date.now()}`;
const withPath = (p) => {
  const u = new URL(baseUrl);
  u.pathname = p;
  return u.toString();
};
const adminUrl = withPath("/postgres");
const testUrl = withPath(`/${dbName}`);
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "face");
const PASSWORD = "Correct-Horse-42";

let server;
let base;
let pool;
let face; // { store, gate, engine, day, config }
let cacheInvalidate;
const users = {};

async function call(who, method, url, body) {
  const headers = {};
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    headers["X-CSRF-Token"] = u.csrf;
  }
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const r = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, json: isJson && text ? JSON.parse(text) : null };
}

const DAY = 24 * 3_600_000;

/** Makes a session look as if it was signed in `msAgo` ago, with no unlocks. */
async function ageSession(who, msAgo = 3 * DAY) {
  const sid = users[who].sid;
  await pool.query(`UPDATE auth_sessions SET created_at = $2 WHERE sid = $1`, [sid, Date.now() - msAgo]);
  await pool.query(`DELETE FROM face_session_unlocks WHERE sid = $1`, [sid]);
  cacheInvalidate(sid);
  face.store._resetFaceCaches();
}

function todayKey(now = Date.now()) {
  return face.day.dayKey(now, face.config.faceConfig());
}

function randomEmbedding() {
  const v = new Float32Array(128).map(() => Math.random() - 0.5);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

async function embeddingOf(file) {
  const r = await face.engine.analyzeFrame(fs.readFileSync(path.join(FIXTURES, file)));
  assert.equal(r.faces, 1, `${file} should hold one face`);
  return r.embedding;
}

async function frame(step, file, { mirror = false } = {}) {
  let buf = fs.readFileSync(path.join(FIXTURES, file));
  if (mirror) buf = await sharp(buf).flop().jpeg({ quality: 88 }).toBuffer();
  return { step, image: `data:image/jpeg;base64,${buf.toString("base64")}` };
}

/** One frame per challenge step: Obama turned left/right per the step. */
async function obamaFrames(steps, { center = "obama-frontal.jpg" } = {}) {
  const out = [];
  for (const s of steps) {
    if (s === "center") out.push(await frame(s, center));
    else if (s === "left") out.push(await frame(s, "obama-turned.jpg"));
    else if (s === "right") out.push(await frame(s, "obama-turned.jpg", { mirror: true }));
    else out.push(await frame(s, "obama-2009.jpg"));
  }
  return out;
}

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = testUrl;
  process.env.SKIP_DB = "";
  process.env.DISABLE_AUTH = "";
  process.env.AUTH_COOKIE_NAME = "";
  if (!process.env.AUTH_PEPPER || process.env.AUTH_PEPPER.length < 32) {
    process.env.AUTH_PEPPER = crypto.randomBytes(32).toString("hex");
  }
  process.env.DAILY_LOCK = "face";
  process.env.FACE_ENC_KEY = crypto.randomBytes(32).toString("base64");
  for (const k of ["FACE_DAY_RESET_HOUR", "FACE_TIME_ZONE", "FACE_MATCH_THRESHOLD", "FACE_LIVE_THRESHOLD", "FACE_IDLE_GRACE_MS"]) {
    delete process.env[k];
  }

  const express = (await import("express")).default;
  ({ pool } = await import("../db.js"));
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { initHrSchema } = await import("../src/hr/db.js");
  const { createSession } = await import("../src/auth/sessions.js");
  const { hashPassword } = await import("../src/auth/password.js");
  const { requireAuth } = await import("../src/middleware/requireAuth.js");
  ({ cacheInvalidate } = await import("../src/auth/sessionCache.js"));
  face = {
    store: await import("../src/face/store.js"),
    gate: await import("../src/face/gate.js"),
    engine: await import("../src/face/engine.js"),
    day: await import("../src/face/day.js"),
    config: await import("../src/face/config.js"),
  };
  const authRouter = (await import("../src/routes/auth.js")).default;
  const faceRouter = (await import("../src/face/routes.js")).default;

  await initAuthSchema();
  await initHrSchema();
  await face.store.initFaceSchema();
  const hash = await hashPassword(PASSWORD);
  for (const [name, role] of [
    ["boss", "admin"],
    ["ana", "operator"],
    ["ben", "operator"],
    ["cara", "operator"],
    ["dev", "operator"],
    ["eve", "operator"],
  ]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ($1, $1, $2, $3, $4) RETURNING id`,
      [name, hash, role, Date.now()]
    );
    users[name] = { id: rows[0].id, ...(await createSession({ userId: rows[0].id })) };
  }

  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/auth", authRouter);
  app.use("/api/face", faceRouter);
  app.get("/api/probe", requireAuth(), (_req, res) => res.json({ ok: true }));
  app.get("/media/x.jpg", requireAuth(), (_req, res) => res.json({ ok: true }));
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

// Password unlocks share the login rate limit (5 a minute per IP); every test
// here comes from 127.0.0.1, so start each one with a clean slate.
beforeEach(async () => {
  face?.store._resetFaceCaches();
  await pool?.query(`DELETE FROM auth_login_attempts`);
});

describe("gate", () => {
  test("feature off: no gate, faceLock.enabled false, face routes 503", async () => {
    process.env.DAILY_LOCK = "";
    try {
      await face.store.saveTemplate(users.eve.id, [randomEmbedding()]).catch(() => {});
      await ageSession("eve");
      assert.equal((await call("eve", "GET", "/api/probe")).status, 200);
      const me = await call("eve", "GET", "/api/auth/me");
      assert.equal(me.json.user.faceLock.enabled, false);
      assert.equal(me.json.user.faceLock.locked, false);
      assert.equal((await call("eve", "POST", "/api/face/challenge", { purpose: "verify" })).json.code, "face_disabled");
    } finally {
      process.env.DAILY_LOCK = "face";
      await face.store.deleteTemplate(users.eve.id);
    }
  });

  test("not set up and not required: never locked", async () => {
    await ageSession("ben");
    assert.equal((await call("ben", "GET", "/api/probe")).status, 200);
    const me = await call("ben", "GET", "/api/auth/me");
    assert.deepEqual(
      { enabled: me.json.user.faceLock.enabled, enrolled: me.json.user.faceLock.enrolled, locked: me.json.user.faceLock.locked },
      { enabled: true, enrolled: false, locked: false }
    );
  });

  test("set up, old session, no check today: 403 face_required except the lock screen's routes", async () => {
    await face.store.saveTemplate(users.ana.id, [randomEmbedding()]);
    await ageSession("ana");

    const blocked = await call("ana", "GET", "/api/probe");
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, "face_required");
    assert.equal((await call("ana", "GET", "/media/x.jpg")).status, 403);
    assert.equal((await call("ana", "DELETE", "/api/face/me", { password: PASSWORD })).json.code, "face_required");

    const me = await call("ana", "GET", "/api/auth/me");
    assert.equal(me.status, 200);
    assert.equal(me.json.user.faceLock.locked, true);
    assert.equal(me.json.user.faceLock.reason, "verify");
    assert.equal((await call("ana", "GET", "/api/face/status")).status, 200);
    assert.equal(await face.gate.socketLocked({ sid: users.ana.sid, user: { id: users.ana.id, sessionStartedAt: Date.now() - 3 * DAY } }), true);
  });

  test("password unlock: wrong password refused (not 401), right one unlocks this session for today", async () => {
    await ageSession("ana");
    const wrong = await call("ana", "POST", "/api/face/unlock-password", { password: "nope" });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.json.code, "bad_password");
    assert.equal((await call("ana", "GET", "/api/probe")).status, 403);

    const ok = await call("ana", "POST", "/api/face/unlock-password", { password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.faceLock.locked, false);
    assert.equal(ok.json.faceLock.unlockMethod, "password");
    assert.equal((await call("ana", "GET", "/api/probe")).status, 200);
  });

  test("a new sign-in asks for the face once set up; without Face unlock the sign-in counts", async () => {
    // A session signed in at the start of today (the face was scanned on another, older session).
    const signedInToday = async (who) => {
      await ageSession(who);
      const start = face.day.dayStart(Date.now(), face.config.faceConfig());
      await pool.query(`UPDATE auth_sessions SET created_at = $2 WHERE sid = $1`, [users[who].sid, start + 1000]);
      cacheInvalidate(users[who].sid);
    };

    await signedInToday("ana"); // enrolled
    const me = await call("ana", "GET", "/api/auth/me");
    assert.equal(me.json.user.faceLock.locked, true);
    assert.equal(me.json.user.faceLock.reason, "verify");
    face.gate.forgetPushDecision(users.ana.id);
    assert.equal(await face.gate.hidePushContentFor(users.ana.id), true, "a fresh sign-in doesn't reveal push text");

    await face.store.deleteTemplate(users.cara.id);
    await pool.query(`UPDATE face_settings SET required_for_all = TRUE WHERE id = 1`);
    face.store._resetFaceCaches();
    try {
      await signedInToday("cara"); // required, not set up yet: nothing to scan
      const cara = await call("cara", "GET", "/api/auth/me");
      assert.equal(cara.json.user.faceLock.locked, false);
      assert.equal(cara.json.user.faceLock.unlockMethod, "login");
    } finally {
      await pool.query(`UPDATE face_settings SET required_for_all = FALSE WHERE id = 1`);
      face.store._resetFaceCaches();
    }
  });

  test("working across the reset hour carries over until 30 min idle; yesterday's carry-over doesn't carry again", async () => {
    const cfg = face.config.faceConfig();
    const yesterday = face.day.previousDayKey(Date.now(), cfg);
    const put = async (method, lastActiveAgo) => {
      await ageSession("ana");
      await pool.query(
        `INSERT INTO face_session_unlocks (sid, unlock_day, user_id, method, unlocked_at, last_active_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [users.ana.sid, yesterday, users.ana.id, method, Date.now() - DAY, Date.now() - lastActiveAgo]
      );
      face.store._resetFaceCaches();
    };

    await put("face", 5 * 60_000);
    assert.equal((await call("ana", "GET", "/api/probe")).status, 200);
    assert.equal((await call("ana", "GET", "/api/auth/me")).json.user.faceLock.unlockMethod, "carryover");

    // Same carried-over session after 40 min without use: locked.
    await pool.query(
      `UPDATE face_session_unlocks SET last_active_at = $3 WHERE sid = $1 AND unlock_day = $2`,
      [users.ana.sid, todayKey(), Date.now() - 40 * 60_000]
    );
    face.store._resetFaceCaches();
    assert.equal((await call("ana", "GET", "/api/probe")).json?.code, "face_required");

    await put("face", 40 * 60_000);
    assert.equal((await call("ana", "GET", "/api/probe")).status, 403);

    await put("carryover", 60_000);
    assert.equal((await call("ana", "GET", "/api/probe")).status, 403);
  });

  test("admin switch: unenrolled users get the setup lock; admin-only and needs an unlocked session", async () => {
    await ageSession("cara");
    assert.equal((await call("cara", "PUT", "/api/face/admin/settings", { requiredForAll: true })).status, 403);
    const on = await call("boss", "PUT", "/api/face/admin/settings", { requiredForAll: true });
    assert.equal(on.status, 200);
    try {
      const me = await call("cara", "GET", "/api/auth/me");
      assert.equal(me.json.user.faceLock.locked, true);
      assert.equal(me.json.user.faceLock.reason, "setup");
      assert.equal((await call("cara", "GET", "/api/probe")).status, 403);

      // The admin's own old session is locked too, so admin routes refuse it.
      await ageSession("boss");
      assert.equal((await call("boss", "GET", "/api/face/admin/users")).json.code, "face_required");
    } finally {
      await pool.query(`UPDATE face_settings SET required_for_all = FALSE WHERE id = 1`);
      face.store._resetFaceCaches();
    }
  });

  test("push text is hidden only while every session of the user is locked", async () => {
    await face.store.saveTemplate(users.dev.id, [randomEmbedding()]);
    await ageSession("dev");
    face.gate.forgetPushDecision(users.dev.id);
    assert.equal(await face.gate.hidePushContentFor(users.dev.id), true);
    await call("dev", "POST", "/api/face/unlock-password", { password: PASSWORD });
    face.gate.forgetPushDecision(users.dev.id);
    assert.equal(await face.gate.hidePushContentFor(users.dev.id), false);
    face.gate.forgetPushDecision(users.ben.id);
    assert.equal(await face.gate.hidePushContentFor(users.ben.id), false, "not set up: never hidden");
  });
});

describe("password-only mode (DAILY_LOCK=password)", () => {
  before(() => {
    process.env.DAILY_LOCK = "password";
  });
  after(() => {
    process.env.DAILY_LOCK = "face";
  });

  test("applies to everyone: an old session is locked until the password unlocks it; no face routes", async () => {
    await ageSession("ben"); // never set up Face unlock
    const blocked = await call("ben", "GET", "/api/probe");
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.code, "face_required");
    const lock = (await call("ben", "GET", "/api/auth/me")).json.user.faceLock;
    assert.deepEqual(
      { enabled: lock.enabled, method: lock.method, available: lock.available, locked: lock.locked, reason: lock.reason },
      { enabled: true, method: "password", available: false, locked: true, reason: "password" }
    );
    assert.equal((await call("ben", "POST", "/api/face/challenge", { purpose: "verify" })).json.code, "face_disabled");

    const ok = await call("ben", "POST", "/api/face/unlock-password", { password: PASSWORD });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.faceLock.unlockMethod, "password");
    assert.equal((await call("ben", "GET", "/api/probe")).status, 200);
    // Unlocked, but Face unlock's own routes stay off.
    assert.equal((await call("boss", "GET", "/api/face/status")).status, 200);
    await ageSession("boss");
    await call("boss", "POST", "/api/face/unlock-password", { password: PASSWORD });
    assert.equal((await call("boss", "PUT", "/api/face/admin/settings", { requiredForAll: true })).json.code, "face_disabled");
  });

  test("a password sign-in today is the day's check, even for someone with a face template", async () => {
    await face.store.saveTemplate(users.eve.id, [randomEmbedding()]);
    try {
      await ageSession("eve");
      const start = face.day.dayStart(Date.now(), face.config.faceConfig());
      await pool.query(`UPDATE auth_sessions SET created_at = $2 WHERE sid = $1`, [users.eve.sid, start + 1000]);
      cacheInvalidate(users.eve.sid);
      const lock = (await call("eve", "GET", "/api/auth/me")).json.user.faceLock;
      assert.equal(lock.locked, false);
      assert.equal(lock.enrolled, false, "the face template is ignored");
      assert.equal(lock.unlockMethod, "login");
      assert.equal((await call("eve", "GET", "/api/probe")).status, 200);
    } finally {
      await face.store.deleteTemplate(users.eve.id);
    }
  });

  test("push text is hidden for anyone whose every session is locked", async () => {
    await ageSession("cara");
    face.gate.forgetPushDecision(users.cara.id);
    assert.equal(await face.gate.hidePushContentFor(users.cara.id), true);
    await call("cara", "POST", "/api/face/unlock-password", { password: PASSWORD });
    face.gate.forgetPushDecision(users.cara.id);
    assert.equal(await face.gate.hidePushContentFor(users.cara.id), false);
  });
});

describe("enroll and admin reset", () => {
  test("setup checks the password before any camera step; a locked enrolled user can't set up", async () => {
    await ageSession("ana");
    const blocked = await call("ana", "POST", "/api/face/enroll/confirm-password", { password: PASSWORD });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.code, "already_enrolled");

    await face.store.deleteTemplate(users.cara.id);
    await ageSession("cara");
    // No camera challenge until the password is confirmed.
    const early = await call("cara", "POST", "/api/face/challenge", { purpose: "enroll" });
    assert.equal(early.status, 403);
    assert.equal(early.json.code, "password_required");
    const badPw = await call("cara", "POST", "/api/face/enroll/confirm-password", { password: "nope" });
    assert.equal(badPw.status, 403);
    assert.equal(badPw.json.code, "bad_password");
    assert.equal((await call("cara", "POST", "/api/face/challenge", { purpose: "enroll" })).json.code, "password_required");

    const ok = await call("cara", "POST", "/api/face/enroll/confirm-password", { password: PASSWORD });
    assert.equal(ok.status, 200);
    const ch = await call("cara", "POST", "/api/face/challenge", { purpose: "enroll" });
    assert.equal(ch.status, 200);
    assert.deepEqual(ch.json.steps, ["center", "left", "right", "up", "down", "blink"]);
    const garbage = await call("cara", "POST", "/api/face/frame", { challengeId: ch.json.challengeId, step: "center", image: "nope" });
    assert.equal(garbage.status, 422);
    assert.equal(garbage.json.code, "bad_frames");
    const unfinished = await call("cara", "POST", "/api/face/enroll", { challengeId: ch.json.challengeId });
    assert.equal(unfinished.json.code, "bad_frames", "can't finish setup before every step is accepted");
    const stranger = await call("dev", "POST", "/api/face/frame", { challengeId: ch.json.challengeId, step: "center", image: "nope" });
    assert.equal(stranger.json.code, "challenge_expired", "a challenge belongs to its own session");

    // The confirmation belongs to this session only.
    assert.equal((await call("dev", "POST", "/api/face/challenge", { purpose: "enroll" })).json.code, "password_required");
  });

  test("admin reset removes the template, is audited, and needs the admin role", async () => {
    await face.store.saveTemplate(users.ben.id, [randomEmbedding()]);
    await call("boss", "POST", "/api/face/unlock-password", { password: PASSWORD });
    assert.equal((await call("cara", "POST", `/api/face/admin/users/${users.ben.id}/reset`)).status, 403);

    const list = await call("boss", "GET", "/api/face/admin/users");
    assert.equal(list.json.users.find((u) => u.id === users.ben.id).enrolled, true);
    const r = await call("boss", "POST", `/api/face/admin/users/${users.ben.id}/reset`);
    assert.equal(r.status, 200);
    assert.equal((await face.store.enrollmentOf(users.ben.id)).enrolled, false);
    const { rows } = await pool.query(
      `SELECT actor_user_id FROM audit_log WHERE event_type = 'face.admin_reset' AND target_user_id = $1`,
      [users.ben.id]
    );
    assert.equal(rows[0].actor_user_id, users.boss.id);
    assert.equal((await call("boss", "POST", "/api/face/admin/users/999999/reset")).status, 404);
  });
});

describe("verify with the real models", () => {
  before(async () => {
    assert.ok(face.engine.modelsPresent(), "backend/models/face must hold the models");
    await face.store.saveTemplate(users.ana.id, [await embeddingOf("obama-2012.jpg")]);
    await face.store.saveTemplate(users.eve.id, [await embeddingOf("biden.jpg")]);
  });

  /** Sends each step's frame as the app does, stopping at the first refusal, then finishes. */
  async function run(who, purpose, framesFor, extra = {}) {
    const ch = await call(who, "POST", "/api/face/challenge", { purpose });
    assert.equal(ch.status, 200, JSON.stringify(ch.json));
    for (const f of await framesFor(ch.json.steps)) {
      const r = await call(who, "POST", "/api/face/frame", { challengeId: ch.json.challengeId, ...f });
      if (r.status !== 200) return r;
    }
    return call(who, "POST", `/api/face/${purpose}`, { challengeId: ch.json.challengeId, ...extra });
  }
  const verify = (who, framesFor) => run(who, "verify", framesFor);

  test("the enrolled person unlocks with a different photo set; responses carry no scores", async () => {
    await ageSession("ana");
    const r = await verify("ana", (steps) => obamaFrames(steps));
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.faceLock.unlockMethod, "face");
    assert.equal(JSON.stringify(r.json).includes("score"), false);
    assert.equal((await call("ana", "GET", "/api/probe")).status, 200);
  });

  test("a refused step is retaken alone: accepted steps are never asked again", async () => {
    await ageSession("ana");
    const ch = await call("ana", "POST", "/api/face/challenge", { purpose: "verify" });
    const id = ch.json.challengeId;
    const [center, turn, blink] = await obamaFrames(ch.json.steps);
    assert.equal((await call("ana", "POST", "/api/face/frame", { challengeId: id, ...center })).status, 200);
    // Turned the wrong way: only this step is refused.
    const wrong = await frame(turn.step, "obama-turned.jpg", { mirror: turn.step === "left" });
    const refused = await call("ana", "POST", "/api/face/frame", { challengeId: id, ...wrong });
    assert.equal(refused.status, 422);
    assert.equal(refused.json.code, "pose_mismatch");
    assert.equal(refused.json.step, turn.step);
    // Finishing early is refused, but doesn't throw away the accepted centre frame.
    assert.equal((await call("ana", "POST", "/api/face/verify", { challengeId: id })).json.code, "bad_frames");
    // Retake just the turn, then the blink: no centre frame again.
    assert.equal((await call("ana", "POST", "/api/face/frame", { challengeId: id, ...turn })).json.done, false);
    assert.equal((await call("ana", "POST", "/api/face/frame", { challengeId: id, ...blink })).json.done, true);
    const ok = await call("ana", "POST", "/api/face/verify", { challengeId: id });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    // A step can't be skipped or sent out of order.
    const ch3 = await call("ana", "POST", "/api/face/challenge", { purpose: "verify" });
    const f3 = await obamaFrames(ch3.json.steps);
    assert.equal((await call("ana", "POST", "/api/face/frame", { challengeId: ch3.json.challengeId, ...f3[1] })).json.code, "bad_frames");
  });

  test("a printed photo is not live", async () => {
    await ageSession("ana");
    const r = await verify("ana", (steps) => obamaFrames(steps, { center: "spoof-print.jpg" }));
    assert.equal(r.status, 422);
    assert.equal(r.json.code, "not_live");
  });

  test("someone else's face is refused at the first frame, and three refusals leave only the password", async () => {
    await ageSession("eve");
    let r;
    for (let i = 0; i < 3; i++) {
      r = await verify("eve", (steps) => obamaFrames(steps));
      assert.equal(r.status, 422);
      assert.equal(r.json.code, "face_mismatch");
      assert.equal(r.json.step, "center");
    }
    assert.equal(r.json.attemptsLeft, 0);
    const locked = await call("eve", "POST", "/api/face/challenge", { purpose: "verify" });
    assert.equal(locked.status, 429);
    assert.equal(locked.json.code, "face_attempts_exceeded");
    assert.equal((await call("eve", "GET", "/api/probe")).status, 403);
  });

  test("setup end to end: six steps saved, up/down never refuse a clear live frame, the new face then unlocks", async () => {
    await face.store.deleteTemplate(users.ben.id);
    await ageSession("ben");
    assert.equal((await call("ben", "POST", "/api/face/enroll/confirm-password", { password: PASSWORD })).status, 200);
    const r = await run("ben", "enroll", async (steps) => {
      const out = [];
      for (const s of steps) {
        if (s === "up") out.push(await frame(s, "obama-2009.jpg"));
        else if (s === "down") out.push(await frame(s, "obama-2012.jpg"));
        else out.push(...(await obamaFrames([s])));
      }
      return out;
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.faceLock.unlockMethod, "enroll");
    assert.equal((await face.store.loadTemplate(users.ben.id)).length, 6);
    await ageSession("ben");
    const v = await verify("ben", (steps) => obamaFrames(steps));
    assert.equal(v.status, 200, JSON.stringify(v.json));
  });

  test("a stored template can't be read back without the key it was written with", async () => {
    const original = process.env.FACE_ENC_KEY;
    process.env.FACE_ENC_KEY = crypto.randomBytes(32).toString("base64");
    try {
      await assert.rejects(face.store.loadTemplate(users.ana.id));
    } finally {
      process.env.FACE_ENC_KEY = original;
    }
  });
});
