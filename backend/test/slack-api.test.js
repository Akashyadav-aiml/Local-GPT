// Tests for the Slack inbox (backend/src/slack). Two things that need no DB:
//
//  1. The boundary: nothing in src/slack/ imports WhatsApp, Telegram,
//     sessionManager, notifications, presence or server.js. This is the same
//     isolation the Telegram inbox enforces; breaking it is how a "shared inbox"
//     accidentally couples to WhatsApp's frozen events or notification gate.
//  2. normalize.js: the only Slack parser. Pure, so it is unit-tested directly.
//
// The DB-backed e2e (connect/ingest/send over a fake Slack client) is a separate
// follow-up, like telegram-api.test.js.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { messageRow, tsToMs, channelKindFromId, peerFromConversation, eagerMedia } from "../src/slack/normalize.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const slackDir = path.resolve(__dirname, "../src/slack");

// Imports that would couple the Slack inbox to another subsystem.
const FORBIDDEN = [
  /from\s+["'][^"']*\/whatsapp\//,
  /from\s+["'][^"']*\/telegram\//,
  /from\s+["'][^"']*sessionManager/,
  /from\s+["'][^"']*\/notifications\//,
  /from\s+["'][^"']*\/presence\//,
  /from\s+["'][^"']*\bserver\.js["']/,
];

describe("slack boundary", () => {
  test("no src/slack file imports WhatsApp / Telegram / notifications / presence / server.js", () => {
    const files = fs.readdirSync(slackDir).filter((f) => f.endsWith(".js"));
    assert.ok(files.length >= 10, "expected the slack module's files to be present");
    for (const f of files) {
      const src = fs.readFileSync(path.join(slackDir, f), "utf8");
      for (const re of FORBIDDEN) {
        assert.ok(!re.test(src), `${f} must not import a matching ${re}`);
      }
    }
  });
});

describe("slack normalize", () => {
  test("tsToMs converts a Slack ts to epoch ms", () => {
    assert.equal(tsToMs("1700000000.000100"), 1700000000000);
    assert.equal(tsToMs("1700000000.500000"), 1700000000500);
    assert.equal(typeof tsToMs("garbage"), "number"); // falls back to now, never NaN
    assert.ok(!Number.isNaN(tsToMs(undefined)));
  });

  test("channelKindFromId reads the id prefix", () => {
    assert.equal(channelKindFromId("C12345678"), "channel");
    assert.equal(channelKindFromId("D12345678"), "im");
    assert.equal(channelKindFromId("G12345678"), "group");
    assert.equal(channelKindFromId(""), "channel");
  });

  test("messageRow: an inbound text message", () => {
    const row = messageRow(
      { type: "message", ts: "1700000000.000100", user: "U111", text: "hello" },
      { channelId: "C999", selfUserId: "UBOT", fromName: "Ana" }
    );
    assert.equal(row.channelId, "C999");
    assert.equal(row.ts, "1700000000.000100");
    assert.equal(row.type, "text");
    assert.equal(row.fromMe, false);
    assert.equal(row.fromName, "Ana");
    assert.equal(row.hasMedia, false);
    assert.equal(row.tsMs, 1700000000000);
  });

  test("messageRow: the bot's own message is fromMe", () => {
    const byUser = messageRow({ ts: "1700000000.000200", user: "UBOT", text: "hi" }, { channelId: "C1", selfUserId: "UBOT" });
    assert.equal(byUser.fromMe, true);
    const byBot = messageRow({ ts: "1700000000.000300", bot_id: "B42", text: "hi" }, { channelId: "C1", selfBotId: "B42" });
    assert.equal(byBot.fromMe, true);
  });

  test("messageRow: a file message is type file with media", () => {
    const row = messageRow(
      {
        ts: "1700000000.000400",
        user: "U111",
        subtype: "file_share",
        text: "",
        files: [{ id: "F1", name: "photo.png", mimetype: "image/png", size: 1234, url_private: "https://files.slack.com/F1" }],
      },
      { channelId: "C1" }
    );
    assert.equal(row.type, "file");
    assert.equal(row.hasMedia, true);
    assert.equal(row.files.length, 1);
    assert.equal(row.files[0].urlPrivate, "https://files.slack.com/F1");
    assert.equal(eagerMedia(row), true);
  });

  test("messageRow: a channel_join is a service message, never unread", () => {
    const row = messageRow({ ts: "1700000000.000500", user: "U111", subtype: "channel_join", text: "joined" }, { channelId: "C1" });
    assert.equal(row.type, "service");
  });

  test("peerFromConversation maps channel/dm/mpim", () => {
    assert.equal(peerFromConversation({ id: "C1", is_channel: true, name: "general" }).kind, "channel");
    assert.equal(peerFromConversation({ id: "D1", is_im: true, user: "U1" }).kind, "im");
    assert.equal(peerFromConversation({ id: "G1", is_mpim: true }).kind, "group");
    assert.equal(peerFromConversation(null), null);
  });
});
