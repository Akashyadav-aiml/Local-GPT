// End-to-end tests for the Telegram inbox (/api/telegram) against a throwaway
// Postgres database. GramJS is replaced at the client factory by a fake that
// answers with real TL objects, so pairing, ingest, sends and the HTTP layer
// run for real; only the network to Telegram is fake.

import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import bigInt from "big-integer";
import { Api } from "telegram";

const baseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!baseUrl) throw new Error("telegram tests need DATABASE_URL or TEST_DATABASE_URL");

const dbName = `tg_test_${process.pid}_${Date.now()}`;
const withPath = (p) => {
  const u = new URL(baseUrl);
  u.pathname = p;
  return u.toString();
};
const adminUrl = withPath("/postgres");
const testUrl = withPath(`/${dbName}`);
const PASSWORD = "Correct-Horse-42";
const SESSION_SECRET = "1BQANOTREALSESSIONSTRING-must-never-leave-the-server";
const TG_PASSWORD = "cloud-password-7";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tg-test-"));

let server;
let base;
let pool;
let tg; // { service, pairing, db, realtime, client, media, dlq }
const users = {};
const emitted = []; // { room, event, payload }
let fake = null; // the FakeClient the service currently uses

// ── Fake GramJS client ───────────────────────────────────────────────────

const ME = new Api.User({ id: bigInt(424242), accessHash: bigInt(1), firstName: "Company", lastName: "Support", username: "company_support", phone: "919000000001" });
const ANA = new Api.User({ id: bigInt(1001), accessHash: bigInt("7777777777"), firstName: "Ana", username: "ana", photo: new Api.UserProfilePhotoEmpty() });
const CHANNEL_ID = bigInt("1987654321");
const GROUP = new Api.Channel({ id: CHANNEL_ID, accessHash: bigInt(55), title: "Clients Group", megagroup: true, photo: new Api.ChatPhotoEmpty(), date: 0 });

class FakeClient {
  constructor() {
    this.handlers = [];
    this.calls = [];
    this.nextId = 5000;
    this.passwordNeeded = false;
    this.scanned = false;
    this.session = { save: () => SESSION_SECRET };
  }
  async connect() {}
  async destroy() {
    this.destroyed = true;
  }
  async checkAuthorization() {
    return true;
  }
  async getMe() {
    return ME;
  }
  addEventHandler(fn, builder) {
    this.handlers.push({ fn, builder });
  }
  /** Delivers an update to the handlers registered with that builder class ("Raw" = no builder). */
  async emit(builderName, payload) {
    for (const h of this.handlers) {
      const name = h.builder?.constructor?.name ?? "Raw";
      if (name !== builderName) continue;
      if (h.builder?.types && !h.builder.types.some((t) => payload instanceof t)) continue;
      await h.fn(payload);
    }
  }
  async invoke(req) {
    this.calls.push(req.className);
    if (req instanceof Api.auth.ExportLoginToken && req.apiId === 999) {
      // Telegram refuses an unknown app on this call (not on help.getNearestDc).
      throw Object.assign(new Error("API_ID_INVALID"), { errorMessage: "API_ID_INVALID" });
    }
    if (req instanceof Api.auth.ExportLoginToken) {
      if (!this.scanned) return new Api.auth.LoginToken({ expires: Math.floor(Date.now() / 1000) + 30, token: crypto.randomBytes(16) });
      if (this.passwordNeeded) throw Object.assign(new Error("SESSION_PASSWORD_NEEDED"), { errorMessage: "SESSION_PASSWORD_NEEDED" });
      return new Api.auth.LoginTokenSuccess({ authorization: new Api.auth.Authorization({ user: ME }) });
    }
    if (req instanceof Api.account.GetPassword) return { hint: "pet's name" };
    if (req instanceof Api.updates.GetState) return {};
    if (req instanceof Api.auth.LogOut) return true;
    return true;
  }
  async signInWithPassword(_creds, { password, onError }) {
    const pw = await password("pet's name");
    if (pw !== TG_PASSWORD) {
      await onError(Object.assign(new Error("PASSWORD_HASH_INVALID"), { errorMessage: "PASSWORD_HASH_INVALID" }));
      throw new Error("AUTH_USER_CANCEL");
    }
    return ME;
  }
  async getDialogs() {
    return [];
  }
  async getInputEntity() {
    throw new Error("Could not find the input entity");
  }
  _peerOf(input) {
    if (input instanceof Api.InputPeerUser) return new Api.PeerUser({ userId: input.userId });
    if (input instanceof Api.InputPeerChannel) return new Api.PeerChannel({ channelId: input.channelId });
    return new Api.PeerChat({ chatId: input.chatId });
  }
  async sendMessage(input, { message, replyTo }) {
    this.calls.push("sendMessage");
    const m = new Api.Message({
      id: ++this.nextId,
      peerId: this._peerOf(input),
      date: Math.floor(Date.now() / 1000),
      message,
      out: true,
      replyTo: replyTo ? new Api.MessageReplyHeader({ replyToMsgId: replyTo }) : undefined,
    });
    return m;
  }
  async sendFile(input, opts) {
    this.calls.push("sendFile");
    return new Api.Message({
      id: ++this.nextId,
      peerId: this._peerOf(input),
      date: Math.floor(Date.now() / 1000),
      message: opts.caption || "",
      out: true,
      media: new Api.MessageMediaDocument({
        document: new Api.Document({
          id: bigInt(9), accessHash: bigInt(9), fileReference: Buffer.alloc(0), date: 0, dcId: 1,
          mimeType: "application/pdf", size: bigInt(opts.file.size),
          attributes: [new Api.DocumentAttributeFilename({ fileName: opts.file.name })],
        }),
      }),
    });
  }
  async editMessage(input, { message, text }) {
    return new Api.Message({ id: message, peerId: this._peerOf(input), date: Math.floor(Date.now() / 1000) - 60, editDate: Math.floor(Date.now() / 1000), message: text, out: true });
  }
  async deleteMessages() {
    this.calls.push("deleteMessages");
  }
  async getMessages(_input, { ids }) {
    this.calls.push("getMessages");
    return (ids || []).map((id) => new Api.Message({ id, peerId: new Api.PeerUser({ userId: ANA.id }), date: 1, message: "", media: new Api.MessageMediaPhoto({}) }));
  }
  async downloadMedia() {
    this.calls.push("downloadMedia");
    return Buffer.from("fake-jpeg-bytes");
  }
  async downloadProfilePhoto() {
    return Buffer.alloc(0);
  }
}

/** An incoming Telegram message as GramJS hands it to a NewMessage handler. */
function incoming({ id, from = ANA, chat = ANA, text = "hi", peer = new Api.PeerUser({ userId: ANA.id }), media, date }) {
  const m = new Api.Message({ id, peerId: peer, fromId: chat === from ? undefined : new Api.PeerUser({ userId: from.id }), date: date ?? Math.floor(Date.now() / 1000), message: text, out: false, media });
  m._chat = chat;
  m._sender = from;
  return { message: m };
}

// ── HTTP helpers ─────────────────────────────────────────────────────────

async function call(who, method, url, body, { form } = {}) {
  const headers = {};
  const u = users[who];
  if (u) {
    headers.Cookie = `portal_session=${u.sid}; portal_csrf=${u.csrf}`;
    headers["X-CSRF-Token"] = u.csrf;
  }
  let payload;
  if (form) payload = form;
  else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${base}/api/telegram${url}`, { method, headers, body: payload });
  const text = await r.text();
  const isJson = (r.headers.get("content-type") || "").includes("json");
  return { status: r.status, json: isJson && text ? JSON.parse(text) : null, text, headers: r.headers };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(20);
  }
  throw new Error("condition not met in time");
}

const eventsTo = (room, event) => emitted.filter((e) => e.room === room && e.event === event);

/** Pairs the fake account by QR (no 2FA) and waits until the service runs it. */
async function pair() {
  const start = await call("boss", "POST", "/account/qr/start");
  assert.equal(start.json.state, "qr");
  fake.scanned = true;
  await fake.emit("Raw", new Api.UpdateLoginToken());
  await until(() => tg.service.connected());
}

// ── Setup ────────────────────────────────────────────────────────────────

before(async () => {
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName} WITH ENCODING 'UTF8' TEMPLATE template0`);
  await admin.end();

  Object.assign(process.env, {
    DATABASE_URL: testUrl,
    SKIP_DB: "",
    DISABLE_AUTH: "",
    DAILY_LOCK: "",
    AUTH_COOKIE_NAME: "",
    TELEGRAM_ENABLED: "1",
    TELEGRAM_API_ID: "12345",
    TELEGRAM_API_HASH: "0123456789abcdef0123456789abcdef",
    TELEGRAM_ENC_KEY: crypto.randomBytes(32).toString("base64"),
    TELEGRAM_MEDIA_DIR: path.join(tmp, "media"),
    TELEGRAM_PAIRING_TIMEOUT_MS: "1500",
    DLQ_DIR: path.join(tmp, "dlq"),
  });
  if (!process.env.AUTH_PEPPER || process.env.AUTH_PEPPER.length < 32) {
    process.env.AUTH_PEPPER = crypto.randomBytes(32).toString("hex");
  }

  const express = (await import("express")).default;
  ({ pool } = await import("../db.js"));
  const { initAuthSchema } = await import("../src/auth/db.js");
  const { initHrSchema } = await import("../src/hr/db.js");
  const { createSession } = await import("../src/auth/sessions.js");
  const { hashPassword } = await import("../src/auth/password.js");
  tg = {
    service: (await import("../src/telegram/service.js")).telegramService,
    pairing: (await import("../src/telegram/pairing.js")).telegramPairing,
    db: await import("../src/telegram/db.js"),
    realtime: await import("../src/telegram/realtime.js"),
    client: await import("../src/telegram/client.js"),
    media: await import("../src/telegram/media.js"),
    dlq: await import("../src/telegram/dlq.js"),
  };
  const router = (await import("../src/telegram/routes.js")).default;

  await initAuthSchema();
  await initHrSchema();
  await tg.db.initTelegramSchema();
  const hash = await hashPassword(PASSWORD);
  for (const [name, role] of [["boss", "admin"], ["olga", "operator"], ["omar", "operator"], ["vic", "viewer"]]) {
    const { rows } = await pool.query(
      `INSERT INTO auth_users (username, username_lc, password_hash, role, created_at) VALUES ($1, $1, $2, $3, $4) RETURNING id`,
      [name, hash, role, Date.now()]
    );
    users[name] = { id: rows[0].id, ...(await createSession({ userId: rows[0].id })) };
  }

  tg.realtime.setTelegramIO({
    to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }),
  });
  tg.client.setTelegramClientFactory((_session, opts) => {
    const client = new FakeClient();
    if (!opts?.app) fake = client; // a setup check never becomes the live client
    return client;
  });

  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/api/telegram", router);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await tg?.service.shutdown();
  await tg?.pairing.cancel();
  tg?.client.setTelegramClientFactory(null);
  await new Promise((resolve) => server?.close(resolve));
  await pool?.end();
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  await admin.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  emitted.length = 0;
});

// ── Tests ────────────────────────────────────────────────────────────────

describe("app setup from the Telegram page", () => {
  test("without an app no QR starts; wrong values are refused; good ones are checked, stored encrypted and used; .env wins", async () => {
    const envId = process.env.TELEGRAM_API_ID;
    const envHash = process.env.TELEGRAM_API_HASH;
    delete process.env.TELEGRAM_API_ID;
    delete process.env.TELEGRAM_API_HASH;
    try {
      const before = await call("boss", "GET", "/config");
      assert.deepEqual([before.json.enabled, before.json.appConfigured, before.json.appSource], [true, false, null]);
      const noApp = await call("boss", "POST", "/account/qr/start");
      assert.deepEqual([noApp.status, noApp.json.code], [409, "app_not_configured"]);

      assert.equal((await call("olga", "PUT", "/account/app", { apiId: "12345", apiHash: "0123456789abcdef0123456789abcdef" })).status, 403);
      const malformed = await call("boss", "PUT", "/account/app", { apiId: "abc", apiHash: "short" });
      assert.deepEqual([malformed.status, malformed.json.code], [400, "bad_app"]);
      const rejected = await call("boss", "PUT", "/account/app", { apiId: "999", apiHash: "fedcba9876543210fedcba9876543210" });
      assert.deepEqual([rejected.status, rejected.json.code], [400, "app_rejected"]);
      assert.equal((await call("boss", "GET", "/config")).json.appConfigured, false, "a refused app is not saved");

      const hash = "ABCDEF0123456789abcdef0123456789";
      const saved = await call("boss", "PUT", "/account/app", { apiId: "777", apiHash: hash });
      assert.deepEqual([saved.status, saved.json.apiId], [200, 777]);
      assert.ok(!saved.text.toLowerCase().includes(hash.toLowerCase()), "the hash is never returned");
      const after = await call("boss", "GET", "/config");
      assert.deepEqual([after.json.appConfigured, after.json.appSource, after.json.apiId], [true, "portal", 777]);
      assert.equal((await call("olga", "GET", "/config")).json.apiId, null, "operators don't see the app id");
      const { rows } = await pool.query(`SELECT api_id, api_hash_encrypted FROM tg_app`);
      assert.equal(rows[0].api_id, 777);
      assert.ok(!rows[0].api_hash_encrypted.toString("utf8").includes("abcdef0123456789"), "stored encrypted");
      const audit = await pool.query(`SELECT detail_json FROM audit_log WHERE event_type = 'telegram.app_saved'`);
      assert.equal(audit.rowCount, 1);
      assert.ok(!JSON.stringify(audit.rows[0].detail_json).includes("abcdef0123456789"));

      // The saved app is what pairing now uses: a QR appears.
      const qr = await call("boss", "POST", "/account/qr/start");
      assert.equal(qr.json.state, "qr");
      await call("boss", "POST", "/account/cancel");
    } finally {
      process.env.TELEGRAM_API_ID = envId;
      process.env.TELEGRAM_API_HASH = envHash;
    }
    const fromEnv = await call("boss", "GET", "/config");
    assert.deepEqual([fromEnv.json.appSource, fromEnv.json.apiId], ["env", 12345]);
    const locked = await call("boss", "PUT", "/account/app", { apiId: "777", apiHash: "0123456789abcdef0123456789abcdef" });
    assert.deepEqual([locked.status, locked.json.code], [409, "app_from_env"]);
  });
});

describe("pairing", () => {
  test("only admins pair; the QR goes to admins only; an unscanned code expires", async () => {
    assert.equal((await call("olga", "POST", "/account/qr/start")).status, 403);
    assert.equal((await call("vic", "GET", "/account/status")).status, 403);
    const cfg = await call("vic", "GET", "/config");
    assert.deepEqual([cfg.status, cfg.json.enabled, cfg.json.status], [200, true, "disconnected"]);

    const start = await call("boss", "POST", "/account/qr/start");
    assert.equal(start.json.state, "qr");
    assert.match(start.json.qr, /^data:image\/png;base64,/);
    assert.ok(start.json.expiresAt > Date.now());
    assert.ok(eventsTo("role:admin", "tg:pairing").length > 0);
    assert.equal(emitted.filter((e) => e.room !== "role:admin" && JSON.stringify(e.payload).includes("data:image")).length, 0);

    // TELEGRAM_PAIRING_TIMEOUT_MS=1500 in this suite.
    await until(async () => (await call("boss", "GET", "/account/status")).json.state === "error", 5000);
    assert.match((await call("boss", "GET", "/account/status")).json.error, /expired/);
    assert.equal(fake.destroyed, true, "an expired pairing closes its connection");
  });

  test("scan + cloud password: a wrong password keeps the step, the right one connects; the session never leaves the server", async () => {
    const start = await call("boss", "POST", "/account/qr/start");
    assert.equal(start.json.state, "qr");
    fake.scanned = true;
    fake.passwordNeeded = true;
    await fake.emit("Raw", new Api.UpdateLoginToken());
    const asking = await until(async () => {
      const s = await call("boss", "GET", "/account/status");
      return s.json.state === "password_needed" ? s.json : null;
    });
    assert.equal(asking.passwordHint, "pet's name");

    const wrong = await call("boss", "POST", "/account/password", { password: "nope" });
    assert.deepEqual([wrong.status, wrong.json.code], [403, "bad_password"]);
    assert.equal((await call("boss", "GET", "/account/status")).json.state, "password_needed");

    const ok = await call("boss", "POST", "/account/password", { password: TG_PASSWORD });
    assert.equal(ok.json.state, "connected");
    const cfg = await call("olga", "GET", "/config");
    assert.equal(cfg.json.status, "connected");
    assert.equal(cfg.json.account.name, "Company Support");
    assert.equal(cfg.json.account.username, "company_support");

    const { rows } = await pool.query(`SELECT session_encrypted, status FROM tg_accounts`);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "connected");
    assert.ok(!rows[0].session_encrypted.toString("utf8").includes("NOTREALSESSION"), "stored encrypted");
    assert.equal(await tg.db.accountSession((await tg.db.currentAccount()).id), SESSION_SECRET);
    for (const e of emitted) assert.ok(!JSON.stringify(e.payload).includes("NOTREALSESSION"));
    const failures = await pool.query(`SELECT 1 FROM audit_log WHERE event_type = 'telegram.password_failure'`);
    assert.equal(failures.rowCount, 1);
    assert.equal((await call("boss", "POST", "/account/qr/start")).json.code, "already_connected");
  });
});

describe("inbox", () => {
  test("an incoming message is stored once, counts as unread and reaches only the inbox room; viewers can't read", async () => {
    await fake.emit("NewMessage", incoming({ id: 101, text: "Hello support" }));
    await fake.emit("NewMessage", incoming({ id: 101, text: "Hello support" })); // the same update twice
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM tg_messages WHERE msg_id = 101`);
    assert.equal(rows[0].n, 1);
    assert.equal(eventsTo("tg:inbox", "tg:message").length, 1);

    const chats = await call("olga", "GET", "/chats");
    const ana = chats.json.chats.find((c) => c.peerId === "1001");
    assert.equal(ana.title, "Ana");
    assert.equal(ana.unreadCount, 1);
    assert.equal(ana.lastMessage.text, "Hello support");
    assert.deepEqual((await call("olga", "GET", "/unread")).json, { total: 1, chats: 1 });

    const page = await call("olga", "GET", "/chats/1001/messages");
    assert.equal(page.json.messages.at(-1).text, "Hello support");
    assert.equal(page.json.messages.at(-1).fromMe, false);

    assert.equal((await call("vic", "GET", "/chats")).status, 403);
    assert.equal((await call("vic", "GET", "/chats/1001/messages")).status, 403);

    assert.equal((await call("olga", "POST", "/chats/1001/read")).status, 200);
    assert.deepEqual((await call("olga", "GET", "/unread")).json, { total: 0, chats: 0 });
  });

  test("a send returns the stored message once: retries and the Telegram echo don't duplicate it", async () => {
    const clientId = crypto.randomUUID();
    const sent = await call("olga", "POST", "/chats/1001/send", { text: "We're on it", clientId });
    assert.equal(sent.status, 200);
    const m = sent.json.message;
    assert.deepEqual([m.text, m.fromMe, m.clientId, m.sentBy.name, m.status], ["We're on it", true, clientId, "olga", "sent"]);

    const retry = await call("olga", "POST", "/chats/1001/send", { text: "We're on it", clientId });
    assert.equal(retry.json.message.msgId, m.msgId);
    assert.equal(fake.calls.filter((c) => c === "sendMessage").length, 1, "the retry didn't send again");

    // Telegram's own update for the same outgoing message.
    const echo = new Api.Message({ id: Number(m.msgId), peerId: new Api.PeerUser({ userId: ANA.id }), date: Math.floor(m.ts / 1000), message: "We're on it", out: true });
    echo._chat = ANA;
    await fake.emit("NewMessage", { message: echo });
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM tg_messages WHERE peer_id = 1001 AND from_me`);
    assert.equal(rows[0].n, 1);

    // The other side read it.
    await fake.emit("Raw", new Api.UpdateReadHistoryOutbox({ peer: new Api.PeerUser({ userId: ANA.id }), maxId: Number(m.msgId), pts: 1, ptsCount: 1 }));
    const after = await call("olga", "GET", "/chats/1001/messages");
    assert.equal(after.json.messages.find((x) => x.msgId === m.msgId).status, "read");
  });

  test("only the portal user who sent a message edits it", async () => {
    const sent = (await call("olga", "POST", "/chats/1001/send", { text: "Typo hre", clientId: crypto.randomUUID() })).json.message;
    const other = await call("omar", "PATCH", `/chats/1001/messages/${sent.msgId}`, { text: "Hijack" });
    assert.deepEqual([other.status, other.json.code], [403, "not_sender"]);
    const own = await call("olga", "PATCH", `/chats/1001/messages/${sent.msgId}`, { text: "Typo here" });
    assert.equal(own.json.message.text, "Typo here");
    assert.ok(own.json.message.editedAt);
  });

  test("a delete from Telegram keeps the row with deletedAt; a supergroup message with the same id is untouched", async () => {
    await fake.emit("NewMessage", incoming({ id: 300, text: "private" }));
    const groupPeer = new Api.PeerChannel({ channelId: CHANNEL_ID });
    await fake.emit("NewMessage", incoming({ id: 300, text: "in the group", chat: GROUP, peer: groupPeer }));
    // Deletes in private chats come without a peer.
    await fake.emit("DeletedMessage", { deletedIds: [300], peer: undefined });
    const priv = (await call("olga", "GET", "/chats/1001/messages")).json.messages.find((x) => x.msgId === "300");
    assert.equal(priv.text, "private");
    assert.ok(priv.deletedAt);
    const groupId = `-100${CHANNEL_ID}`;
    const grp = (await call("olga", "GET", `/chats/${groupId}/messages`)).json.messages.find((x) => x.msgId === "300");
    assert.equal(grp.deletedAt, null);
    assert.equal(grp.fromName, "Ana");
    const chat = (await call("olga", "GET", "/chats")).json.chats.find((c) => c.peerId === groupId);
    assert.equal(chat.kind, "group");
  });

  test("media downloads once on first request and is then served from disk", async () => {
    await fake.emit("NewMessage", incoming({ id: 400, text: "", media: new Api.MessageMediaDocument({
      document: new Api.Document({ id: bigInt(4), accessHash: bigInt(4), fileReference: Buffer.alloc(0), date: 0, dcId: 1, mimeType: "application/pdf", size: bigInt(20), attributes: [new Api.DocumentAttributeFilename({ fileName: "invoice.pdf" })] }),
    }) }));
    const before = fake.calls.filter((c) => c === "downloadMedia").length;
    const first = await call("olga", "GET", "/chats/1001/messages/400/media?download=1");
    assert.equal(first.status, 200);
    assert.equal(first.text, "fake-jpeg-bytes");
    assert.match(first.headers.get("content-disposition"), /^attachment; filename="invoice.pdf"/);
    await call("olga", "GET", "/chats/1001/messages/400/media");
    assert.equal(fake.calls.filter((c) => c === "downloadMedia").length, before + 1);
    assert.throws(() => tg.media.absMediaPath("../../etc/passwd"), /escapes/);
  });

  test("a file upload is sent and stored without downloading it back", async () => {
    const form = new FormData();
    form.append("file", new Blob([Buffer.from("%PDF-1.4 test")], { type: "application/pdf" }), "quote.pdf");
    form.append("clientId", crypto.randomUUID());
    form.append("caption", "Your quote");
    const r = await call("olga", "POST", "/chats/1001/send-media", undefined, { form });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.message.type, r.json.message.text, r.json.message.media.name, r.json.message.media.downloaded], ["document", "Your quote", "quote.pdf", true]);
  });
});

describe("disconnect and delete", () => {
  test("data can't be deleted while connected; Disconnect keeps every chat; delete needs the typed name", async () => {
    const early = await call("boss", "DELETE", "/account/data", { confirmName: "Company Support" });
    assert.deepEqual([early.status, early.json.code], [409, "disconnect_first"]);
    assert.equal((await call("olga", "POST", "/account/disconnect")).status, 403);

    assert.equal((await call("boss", "POST", "/account/disconnect")).status, 200);
    assert.equal((await call("olga", "GET", "/config")).json.status, "disconnected");
    assert.ok((await call("olga", "GET", "/chats")).json.chats.length >= 2, "chats stay readable");
    const { rows } = await pool.query(`SELECT status, session_encrypted FROM tg_accounts`);
    assert.deepEqual([rows[0].status, rows[0].session_encrypted], ["disconnected", null]);
    const offline = await call("olga", "POST", "/chats/1001/send", { text: "hello?", clientId: crypto.randomUUID() });
    assert.deepEqual([offline.status, offline.json.code], [503, "telegram_offline"]);

    const wrong = await call("boss", "DELETE", "/account/data", { confirmName: "company" });
    assert.deepEqual([wrong.status, wrong.json.code], [400, "confirm_mismatch"]);
    const ok = await call("boss", "DELETE", "/account/data", { confirmName: "Company Support" });
    assert.equal(ok.status, 200);
    assert.ok(ok.json.deleted.messages > 0);
    assert.deepEqual((await call("olga", "GET", "/chats")).json.chats, []);
    const audit = await pool.query(`SELECT event_type FROM audit_log WHERE event_type LIKE 'telegram.%' ORDER BY id`);
    assert.ok(["telegram.connected", "telegram.disconnected", "telegram.data_deleted"].every((t) => audit.rows.some((r) => r.event_type === t)));
  });

  test("pairing again after a delete works from a clean slate", async () => {
    await pair();
    assert.equal((await call("olga", "GET", "/config")).json.status, "connected");
    await call("boss", "POST", "/account/disconnect");
  });
});

describe("dead-letter queue", () => {
  test("a failed write is kept and replayed until it succeeds", async () => {
    await tg.dlq.writeTelegramDlq({ peerId: "1", msgId: "1" }, new Error("db down"));
    let attempts = 0;
    const first = await tg.dlq.replayTelegramDlq(async () => {
      attempts++;
      throw new Error("still down");
    });
    assert.deepEqual([first.replayed, first.failed], [0, 1]);
    const second = await tg.dlq.replayTelegramDlq(async () => {
      attempts++;
    });
    assert.deepEqual([second.replayed, second.failed, attempts], [1, 0, 2]);
    assert.equal(await tg.dlq.pendingTelegramDlq(), 0);
  });
});

describe("boundary", () => {
  test("the Telegram module imports nothing from WhatsApp, notifications or presence", () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/telegram");
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".js"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      const imports = [...src.matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
      for (const spec of imports) {
        assert.ok(!/whatsapp|baileys|sessionManager|notifications|presence|server\.js/i.test(spec), `${f} imports ${spec}`);
      }
    }
  });
});
