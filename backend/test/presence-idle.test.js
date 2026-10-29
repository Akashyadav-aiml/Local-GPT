// Unit tests for the idle presence tracker (src/presence/idle.js): what the
// Employees list shows while the Online/Offline toggle stays untouched.

import { beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";

import { createIdleTracker, idleMsFromEnv } from "../src/presence/idle.js";

const IDLE = 30 * 60_000;
const MIN = 60_000;

let clock;
let toggle; // userId → "online" | "offline" (latest manual toggle)
let status; // userId → shown status
let lastSeen; // userId → ms
let writes; // [userId, status, source]
let emitted;
let connected;
let tracker;

beforeEach(() => {
  clock = 1_000_000_000;
  toggle = new Map();
  status = new Map();
  lastSeen = new Map();
  writes = [];
  emitted = [];
  connected = new Set();
  tracker = createIdleTracker({
    idleMs: IDLE,
    now: () => clock,
    setStatus: async (userId, s, source) => {
      writes.push([userId, s, source]);
      status.set(userId, s);
      lastSeen.set(userId, clock);
      return { user_id: userId, status: s, last_seen: clock };
    },
    getManualStatus: async (userId) => toggle.get(userId) ?? null,
    touchLastSeen: async (userId, at) => {
      lastSeen.set(userId, at);
    },
    getPresence: async (userId) => ({ user_id: userId, status: status.get(userId), last_seen: lastSeen.get(userId) }),
    emit: (row) => emitted.push(row),
    isConnected: (userId) => connected.has(userId),
  });
});

async function connect(userId, idleMs = 0) {
  connected.add(userId);
  return tracker.connected(userId, idleMs);
}

describe("idle presence", () => {
  test("a connected user with no input for the idle time shows offline; the toggle is not written", async () => {
    await connect(7);
    assert.equal(status.get(7), "online");

    clock += IDLE - MIN;
    assert.deepEqual(await tracker.sweep(), [], "not idle yet");
    assert.equal(status.get(7), "online");

    clock += MIN;
    assert.deepEqual(await tracker.sweep(), [7]);
    assert.equal(status.get(7), "offline");
    assert.equal(tracker.isIdle(7), true);
    assert.deepEqual(writes.at(-1), [7, "offline", "idle"]);
    assert.ok(writes.every(([, , source]) => !source.includes("manual")), "never touches the toggle");
    assert.equal(lastSeen.get(7), clock - IDLE, "last seen is the last input, not the sweep time");
    assert.equal(emitted.at(-1).status, "offline");
  });

  test("input keeps a user online, and any input after going idle shows them online again", async () => {
    await connect(7);
    clock += IDLE - MIN;
    await tracker.activity(7, 0);
    clock += IDLE - MIN;
    await tracker.sweep();
    assert.equal(status.get(7), "online", "the input reset the timer");

    clock += 2 * MIN;
    await tracker.sweep();
    assert.equal(status.get(7), "offline");

    const row = await tracker.activity(7, 0);
    assert.equal(row.status, "online");
    assert.deepEqual(writes.at(-1), [7, "online", "activity"]);
    assert.equal(tracker.isIdle(7), false);
  });

  test("a reconnect that reports old input doesn't count as activity", async () => {
    await connect(7, IDLE + MIN);
    assert.equal(status.get(7), "offline");
    assert.equal(tracker.isIdle(7), true);
    assert.equal(await tracker.activity(7, IDLE + 5 * MIN), null, "a second idle tab stays idle");
    assert.equal(status.get(7), "offline");
  });

  test("toggle off stays offline through reconnects and input; toggle on brings the user back", async () => {
    toggle.set(7, "offline");
    await connect(7);
    assert.equal(status.get(7), "offline");
    assert.deepEqual(writes.at(-1), [7, "offline", "socket-connect:toggle-off"]);
    assert.ok(!writes.at(-1)[2].includes("manual"), "the notification gate only reads manual rows");

    clock += IDLE + MIN;
    await tracker.sweep();
    assert.equal(await tracker.activity(7, 0), null);
    assert.equal(status.get(7), "offline");

    // The route writes the manual "online" row, then tells the tracker.
    toggle.set(7, "online");
    status.set(7, "online");
    tracker.toggled(7, "online");
    clock += IDLE - MIN;
    await tracker.sweep();
    assert.equal(status.get(7), "online", "the toggle click counts as input");
  });

  test("toggling off while idle-tracked stops the idle timer from rewriting the status", async () => {
    await connect(7);
    toggle.set(7, "offline");
    status.set(7, "offline");
    tracker.toggled(7, "offline");
    clock += 2 * IDLE;
    assert.deepEqual(await tracker.sweep(), []);
    assert.equal(await tracker.activity(7, 0), null);
    assert.equal(status.get(7), "offline");
  });

  test("on disconnect only an online user still needs the offline write", async () => {
    await connect(1);
    await connect(2);
    clock += IDLE;
    await tracker.activity(1, 0);
    await tracker.sweep(); // 2 goes idle
    toggle.set(3, "offline");
    await connect(3);
    assert.equal(tracker.disconnected(1), true);
    assert.equal(tracker.disconnected(2), false, "idle: keep the real last-seen time");
    assert.equal(tracker.disconnected(3), false, "toggled off: already offline");
    assert.equal(tracker.disconnected(99), true, "unknown user: write offline to be safe");
  });

  test("the idle time comes from PRESENCE_IDLE_MS, at least one minute, default 30", () => {
    assert.equal(idleMsFromEnv({}), IDLE);
    assert.equal(idleMsFromEnv({ PRESENCE_IDLE_MS: "600000" }), 600_000);
    assert.equal(idleMsFromEnv({ PRESENCE_IDLE_MS: "1000" }), IDLE);
    assert.equal(idleMsFromEnv({ PRESENCE_IDLE_MS: "abc" }), IDLE);
  });
});
