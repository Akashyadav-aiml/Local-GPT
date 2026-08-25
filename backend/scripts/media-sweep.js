// Manual runner for the weekend large-media sweep.
//
// The sweep normally fires on its own (Sat/Sun evening, wired into server.js
// Phase 4). This runner exists so you can (a) DRY-RUN it before trusting the
// schedule and (b) reclaim disk immediately during an incident without waiting
// for the weekend.
//
//   node --env-file=.env scripts/media-sweep.js --dry     # log only
//   node --env-file=.env scripts/media-sweep.js           # actually delete
//
// Safe to run alongside the live backend: it only unlinks files and nulls the
// rows that referenced them, both of which the running server tolerates (a
// message with no cached file simply re-fetches on demand).

import path from "node:path";
import { fileURLToPath } from "node:url";

import { sweepLargeMedia } from "../src/whatsapp/media-sweeper.js";
import { pool } from "../db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Same resolution order as server.js, so the script can never sweep a
// different directory than the one the server is serving.
const MEDIA_DIR = process.env.MEDIA_DIR
  ? path.resolve(process.env.MEDIA_DIR)
  : path.resolve(__dirname, "..", "media");

const dryRun = process.argv.includes("--dry") || process.env.MEDIA_SWEEP_DRY_RUN === "1";

const res = await sweepLargeMedia({ mediaDir: MEDIA_DIR, dryRun, trigger: "manual" });
await pool.end().catch(() => {});
process.exit(res?.ok ? 0 : 1);
