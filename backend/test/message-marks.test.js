// Message pins (WhatsApp) and per-user stars (message-marks.js) against a
// throwaway Postgres database. Needs DATABASE_URL (or TEST_DATABASE_URL) on a
// server where the user may CREATE DATABASE; the real database is never touched.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("message-marks tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `marks_test_${process.pid}_${Date.now()}`;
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

const S = "sess-1";
const GROUP = "120363000000000001@g.us";
const DM = "919800000001@s.whatsapp.net";
const DAY = 86_400;

let pool;
let marks;
const users = {};

async function addMessage(chatId, id, text, ts) {
  await pool.query(
    `INSERT INTO messages (session_id, chat_id, id, ts, type, text, from_me)
     VALUES ($1, $2, $3, $4, 'text', $5, false)`,
    [S, chatId, id, ts, text]
  );
}

const pinnedIds = async (chatId) => (await marks.listActivePins(S, chatId)).map((p) => p.messageId);

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  process.env.DATABASE_URL = testUrl;
  process.env.SKIP_DB = "";

  ({ pool } = await import("../db.js"));
  const { initAuthSchema } = await import("../src/auth/db.js");
  marks = await import("../src/whatsapp/message-marks.js");

  await initAuthSchema();
  // Only the columns message-marks reads; the real tables are created by
  // db.js / whatsapp/db.js at boot.
  await pool.query(`
    CREATE TABLE whatsapp_sessions (id TEXT PRIMARY KEY);
    INSERT INTO whatsapp_sessions VALUES ('${S}');
    CREATE TABLE chats (session_id TEXT, id TEXT, name TEXT, is_group BOOLEAN, PRIMARY KEY (session_id, id));
    CREATE TABLE contacts (session_id TEXT, jid TEXT, custom_name TEXT, push_name TEXT, name TEXT,
                           verified_name TEXT, notify TEXT, PRIMARY KEY (session_id, jid));
    CREATE TABLE messages (
      session_id TEXT, chat_id TEXT, id TEXT, ts BIGINT, type TEXT, text TEXT, preview TEXT,
      filename TEXT, from_me BOOLEAN, sender TEXT, push_name TEXT, sender_name TEXT,
      deleted_for_everyone_at BIGINT, raw_message JSONB,
      PRIMARY KEY (session_id, chat_id, id)
    );
  `);
  await marks.initMessageMarksSchema();
  await pool.query(
    `INSERT INTO chats VALUES ($1, $2, 'Ops group', true), ($1, $3, 'Client', false)`,
    [S, GROUP, DM]
  );
  for (const name of ["ana", "ben"]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at)
       VALUES ($1, $1, 'x', 'operator', $2) RETURNING id`,
      [name, Date.now()]
    );
    users[name] = rows[0].id;
  }
  for (let i = 1; i <= 5; i++) await addMessage(GROUP, `g${i}`, `group message ${i}`, 1000 + i);
  await addMessage(DM, "d1", "client message", 2000);
});

after(async () => {
  await pool?.end();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
});

describe("message pins", () => {
  test("an older pin action replayed later never undoes a newer one", async () => {
    const now = Date.now();
    await marks.applyPinAction(S, GROUP, "g1", { pinned: true, actionTs: now, durationSecs: DAY });
    // History sync delivers an unpin from before the pin.
    const changed = await marks.applyPinAction(S, GROUP, "g1", { pinned: false, actionTs: now - 60_000 });
    assert.equal(changed, false);
    assert.deepEqual(await pinnedIds(GROUP), ["g1"]);
    // A genuinely newer unpin wins.
    assert.equal(await marks.applyPinAction(S, GROUP, "g1", { pinned: false, actionTs: now + 1 }), true);
    assert.deepEqual(await pinnedIds(GROUP), []);
  });

  test("a fourth pin unpins the oldest; the banner lists newest first", async () => {
    const now = Date.now();
    for (const [i, id] of ["g2", "g3", "g4", "g5"].entries()) {
      await marks.applyPinAction(S, GROUP, id, { pinned: true, actionTs: now + 10 + i, durationSecs: DAY });
    }
    assert.deepEqual(await pinnedIds(GROUP), ["g5", "g4", "g3"]);
    assert.equal(await marks.isPinned(S, GROUP, "g2"), false);
  });

  test("a pin past its end is no longer listed", async () => {
    const past = Date.now() - 2 * DAY * 1000;
    await marks.applyPinAction(S, DM, "d1", { pinned: true, actionTs: past, durationSecs: DAY });
    assert.deepEqual(await pinnedIds(DM), []);
    assert.equal(await marks.isPinned(S, DM, "d1"), false);
  });

  test("WhatsApp's echo of a portal pin keeps who pinned it", async () => {
    const now = Date.now() + 1000;
    await marks.applyPinAction(S, DM, "d1", {
      pinned: true,
      actionTs: now,
      durationSecs: DAY,
      actorUserId: users.ana,
    });
    await marks.applyPinAction(S, DM, "d1", { pinned: true, actionTs: now + 5, durationSecs: DAY });
    const [pin] = await marks.listActivePins(S, DM);
    assert.equal(pin.pinnedBy, "ana");
    assert.equal(pin.text, "client message");
    assert.equal(pin.expiresAt, now + 5 + DAY * 1000);
  });

  test("a pin naming a message we never stored still shows as a pin", async () => {
    await marks.applyPinAction(S, DM, "unknown-id", { pinned: true, actionTs: Date.now() + 2000, durationSecs: DAY });
    const pins = await marks.listActivePins(S, DM);
    const ghost = pins.find((p) => p.messageId === "unknown-id");
    assert.ok(ghost);
    assert.equal(ghost.found, false);
  });
});

describe("message stars", () => {
  test("stars are private to each user", async () => {
    assert.equal(await marks.setStar(S, GROUP, "g1", users.ana, true), true);
    assert.equal(await marks.setStar(S, GROUP, "g1", users.ana, true), false);
    assert.deepEqual(await marks.listStarIds(S, GROUP, users.ana), ["g1"]);
    assert.deepEqual(await marks.listStarIds(S, GROUP, users.ben), []);
  });

  test("the list covers one chat or every chat, newest star first, with the chat's name", async () => {
    await new Promise((r) => setTimeout(r, 5)); // a later starred_at than g1's
    await marks.setStar(S, DM, "d1", users.ana, true);
    const all = await marks.listStarred(S, users.ana);
    assert.deepEqual(
      all.map((x) => [x.chatId, x.messageId]),
      [
        [DM, "d1"],
        [GROUP, "g1"],
      ]
    );
    assert.equal(all[0].chatName, "Client");
    const one = await marks.listStarred(S, users.ana, { chatId: GROUP });
    assert.deepEqual(one.map((x) => x.messageId), ["g1"]);
  });

  test("unstarring removes it; starring an unknown message is a 404", async () => {
    assert.equal(await marks.setStar(S, GROUP, "g1", users.ana, false), true);
    assert.deepEqual(await marks.listStarIds(S, GROUP, users.ana), []);
    await assert.rejects(marks.setStar(S, GROUP, "nope", users.ana, true), (e) => e.status === 404);
  });
});
