#!/usr/bin/env node
//
// 4XBO Portal — DLQ recovery end-to-end test.
//
// Modes:
//   node scripts/dlq-recovery-test.mjs --self-check
//     Pure module integrity check — writes a synthetic entry to a temp
//     DLQ, replays it through a stub sessionManager, asserts the lifecycle
//     (write → drain → file empty → metric counters). No DB involvement.
//     Used by scripts/verify-production.sh.
//
//   node scripts/dlq-recovery-test.mjs --full
//     Live drain against the running backend's DLQ_DIR. Calls replayDlq()
//     with the real sessionManager. Requires the backend Node process to
//     NOT be currently calling replayDlq itself (the periodic 5min drain
//     can race). Safest: stop the backend, run this, restart.
//
// Exit 0 = pass, exit 1 = fail.

import path from "path";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const mode = process.argv[2] || "--self-check";

if (mode === "--self-check") {
  await selfCheck();
} else if (mode === "--full") {
  await fullDrain();
} else {
  console.error(`unknown mode: ${mode}`);
  process.exit(2);
}

// ----------------------------------------------------------------------
// Self-check — uses a sandboxed DLQ_DIR + a stub sessionManager so we can
// validate the write/replay state machine without touching the live DB or
// the live DLQ. Detects regressions in dlq.js without side effects.
// ----------------------------------------------------------------------
async function selfCheck() {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "4xbo-dlq-test-"));
  process.env.DLQ_DIR = tmpDir;

  try {
    const { writeToDlq, replayDlq, pendingDlqCount } = await import(
      pathToFileUrl(path.join(ROOT, "backend/src/whatsapp/dlq.js"))
    );

    // Two synthetic Baileys WAMessage payloads.
    const msg1 = {
      key: { remoteJid: "111@s.whatsapp.net", id: "AAA", fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "test-1" },
    };
    const msg2 = {
      key: { remoteJid: "222@s.whatsapp.net", id: "BBB", fromMe: false },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "test-2" },
    };

    const wOk1 = await writeToDlq({
      sessionId: "self-check-session",
      rawMessage: msg1,
      error: new Error("simulated db down"),
    });
    const wOk2 = await writeToDlq({
      sessionId: "self-check-session",
      rawMessage: msg2,
      error: new Error("simulated db down"),
    });
    assert(wOk1 && wOk2, "writeToDlq returned false");

    const pendingBefore = await pendingDlqCount();
    assert(pendingBefore === 2, `pending pre-replay = ${pendingBefore} (expected 2)`);

    // Stub session — _persistIncomingMessage simulates a successful write
    // (returns truthy) for msg1 and a normalize-skip (null) for msg2 to
    // exercise both code paths.
    const replayed = [];
    const stub = {
      get(sessionId) {
        return {
          _persistIncomingMessage: async (raw) => {
            replayed.push(raw.key.id);
            // Return null for BBB → counts as "failed" in dlq.js bookkeeping
            // but the line is still removed (no duplicate accumulation).
            return raw.key.id === "BBB" ? null : { id: raw.key.id };
          },
        };
      },
    };

    const r = await replayDlq(stub);
    assert(
      r.replayed === 1 && r.failed === 1 && r.remaining === 0,
      `replay metrics wrong: ${JSON.stringify(r)}`
    );
    assert(
      replayed.length === 2 && replayed.includes("AAA") && replayed.includes("BBB"),
      `replay list wrong: ${replayed}`
    );

    const pendingAfter = await pendingDlqCount();
    assert(pendingAfter === 0, `pending post-replay = ${pendingAfter} (expected 0)`);

    // Idempotency — a second replay on an empty DLQ must be a clean no-op.
    const r2 = await replayDlq(stub);
    assert(
      r2.replayed === 0 && r2.failed === 0 && r2.remaining === 0,
      `second replay must be no-op: ${JSON.stringify(r2)}`
    );

    console.log("DLQ_SELF_CHECK_OK", {
      pendingBefore,
      metrics: r,
      pendingAfter,
    });
    process.exit(0);
  } catch (e) {
    console.error("DLQ_SELF_CHECK_FAIL", e?.stack || e?.message || String(e));
    process.exit(1);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
}

// ----------------------------------------------------------------------
// Full drain — production tool. Imports the live sessionManager so any
// queued entries actually flow into Postgres. Use after a DB outage if
// the periodic drain isn't catching up fast enough, or as the post-restore
// step in docs/backup-restore.md.
// ----------------------------------------------------------------------
async function fullDrain() {
  // Honor backend/.env so DATABASE_URL et al. are loaded before importing
  // the modules that open the PG pool.
  const envFile = path.join(ROOT, "backend/.env");
  if (fs.existsSync(envFile)) {
    const { config } = await import("dotenv");
    config({ path: envFile });
  }

  const { replayDlq, pendingDlqCount } = await import(
    pathToFileUrl(path.join(ROOT, "backend/src/whatsapp/dlq.js"))
  );
  const { sessionManager } = await import(
    pathToFileUrl(path.join(ROOT, "backend/src/whatsapp/sessionManager.js"))
  );

  const before = await pendingDlqCount();
  console.log("dlq_pending_before", before);
  if (before === 0) {
    console.log("nothing_to_drain");
    process.exit(0);
  }

  const r = await replayDlq(sessionManager);
  console.log("dlq_drain_result", r);
  process.exit(r.failed === 0 && r.remaining === 0 ? 0 : 1);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAILED: ${msg}`);
}

function pathToFileUrl(p) {
  const u = new URL("file://");
  u.pathname = p.replace(/\\/g, "/");
  return u.href;
}
