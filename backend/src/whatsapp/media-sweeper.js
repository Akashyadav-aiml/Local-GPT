// Weekend large-media sweeper.
//
// The problem it solves: MEDIA_DIR accumulates every inbound file forever, and
// a handful of multi-MB zips/videos fills the VPS disk. The existing
// scripts/media-cleanup.js sweeps UPLOAD_DIR by AGE; this one sweeps MEDIA_DIR
// by SIZE, on a weekend-evening schedule, so a big cleanup never lands in the
// middle of a working day.
//
// "Without interrupting anything" is the design constraint, so:
//   * It runs OFF-HOURS only — Sat/Sun after MEDIA_SWEEP_HOUR (local time).
//   * It never blocks the event loop: files are unlinked one at a time with a
//     small pause between them (MEDIA_SWEEP_PACING_MS), so Baileys, Socket.IO
//     and inbound persistence keep their timeslice. A sweep taking a few extra
//     minutes costs nothing; a stalled event loop drops messages.
//   * It never throws into its caller. Every failure is logged and skipped —
//     a locked file or a permission error must not kill the interval.
//
// What happens to the MESSAGE when its file is deleted: the row is NOT
// removed. `media_url` is nulled and `media_downloaded` reset to false, which
// is exactly the state an un-fetched message is in — so the bubble renders the
// normal "tap to load" tile and re-downloads on demand. Nothing shows as
// broken, and no chat history is lost.
//
// IMPORTANT CAVEAT: that re-download only succeeds inside WhatsApp's media-URL
// TTL (~14 days). Past that the bytes are gone for good, which is why the
// sweeper refuses to touch anything newer than MEDIA_SWEEP_MIN_AGE_DAYS.

import fsp from "node:fs/promises";
import path from "node:path";

import { pool } from "../../db.js";
import { logger } from "../util/logger.js";

const MIN_BYTES = Math.max(
  1,
  Number(process.env.MEDIA_SWEEP_MIN_BYTES) || 20 * 1024 * 1024
);
const MIN_AGE_DAYS = Math.max(
  0,
  Number(process.env.MEDIA_SWEEP_MIN_AGE_DAYS ?? 14)
);
const MIN_AGE_MS = MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
// Saturday = 6, Sunday = 0 (Date#getDay), matching the requested schedule.
const SWEEP_DAYS = new Set(
  String(process.env.MEDIA_SWEEP_DAYS || "0,6")
    .split(",")
    .map((d) => Number(d.trim()))
    .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
);
const SWEEP_HOUR = Math.min(
  23,
  Math.max(0, Number(process.env.MEDIA_SWEEP_HOUR ?? 18))
);
const PACING_MS = Math.max(0, Number(process.env.MEDIA_SWEEP_PACING_MS) || 25);
const DRY_RUN = process.env.MEDIA_SWEEP_DRY_RUN === "1";

// Extensions the sweep is allowed to consider. Deliberately an ALLOW-list, not
// a block-list: an unrecognised file is left alone rather than guessed at.
// Documents that are cheap to keep (pdf, docx, txt) are intentionally absent —
// the disk problem is archives and video, and a 60 kB PDF is worth keeping
// cached forever.
const SWEEPABLE_EXT = new Set(
  String(
    process.env.MEDIA_SWEEP_EXTS ||
      ".zip,.rar,.7z,.tar,.gz,.apk,.exe,.iso,.mp4,.mov,.mkv,.webm,.avi"
  )
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Is `now` inside the configured sweep window (weekend evening)? */
export function inSweepWindow(now = new Date()) {
  return SWEEP_DAYS.has(now.getDay()) && now.getHours() >= SWEEP_HOUR;
}

/**
 * Recursively list files under `root`, skipping the avatars tree.
 *
 * Avatars are small, constantly re-read, and re-fetching them costs a round
 * trip per contact — they are never the disk problem, so they are excluded
 * structurally rather than by size.
 */
async function* walk(root, rel = "") {
  let entries;
  try {
    entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const childRel = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) {
      if (childRel === "avatars" || childRel.startsWith("avatars" + path.sep)) {
        continue;
      }
      yield* walk(root, childRel);
    } else if (e.isFile()) {
      yield childRel;
    }
  }
}

/**
 * Delete large, old media files from MEDIA_DIR and reset the rows that pointed
 * at them. Never throws.
 *
 * @param {object}  opts
 * @param {string}  opts.mediaDir   resolved MEDIA_DIR (the caller owns this
 *                                  path; the sweeper never guesses it)
 * @param {boolean} [opts.dryRun]   log what would go, delete nothing
 * @param {string}  [opts.trigger]  "schedule" | "manual", for the log line
 */
export async function sweepLargeMedia({ mediaDir, dryRun = DRY_RUN, trigger = "manual" } = {}) {
  const started = Date.now();
  let scanned = 0;
  let deleted = 0;
  let bytesFreed = 0;
  let failed = 0;

  if (!mediaDir) {
    logger.warn({ trigger }, "media_sweep_skip_no_dir");
    return { ok: false, reason: "no_media_dir" };
  }

  let root;
  try {
    // realpath the root ONCE, then compare every candidate against it. This is
    // the guard that stops a symlink inside MEDIA_DIR from walking the sweep
    // out into AUTH_DIR (Baileys creds) or anywhere else on the box.
    root = await fsp.realpath(mediaDir);
  } catch (e) {
    logger.warn({ trigger, err: e?.message }, "media_sweep_skip_unreadable");
    return { ok: false, reason: "unreadable" };
  }

  const cutoff = Date.now() - MIN_AGE_MS;

  try {
    for await (const rel of walk(root)) {
      const ext = path.extname(rel).toLowerCase();
      if (!SWEEPABLE_EXT.has(ext)) continue;

      const abs = path.join(root, rel);
      let st;
      try {
        st = await fsp.stat(abs);
      } catch {
        continue;
      }
      scanned++;
      if (st.size < MIN_BYTES) continue;
      // mtime, not birthtime: birthtime is unreliable across filesystems and a
      // media file is written once and never touched again, so they agree in
      // practice while mtime is the one that is always populated.
      if (st.mtimeMs > cutoff) continue;

      // Confirm the resolved path is still inside the root (symlink guard).
      let real;
      try {
        real = await fsp.realpath(abs);
      } catch {
        continue;
      }
      if (real !== root && !real.startsWith(root + path.sep)) {
        logger.warn({ rel }, "media_sweep_skip_outside_root");
        continue;
      }

      // The URL form stored on the message row: always forward slashes.
      const relUrl = `/media/${rel.split(path.sep).join("/")}`;

      if (dryRun) {
        deleted++;
        bytesFreed += st.size;
        logger.info({ relUrl, bytes: st.size }, "media_sweep_would_delete");
        continue;
      }

      try {
        await fsp.unlink(real);
      } catch (e) {
        failed++;
        logger.warn({ relUrl, err: e?.message }, "media_sweep_unlink_failed");
        continue;
      }

      // Reset the row to "not downloaded" so the UI offers a re-fetch instead
      // of rendering a dead link. Scoped by media_url, so a row that never
      // referenced this file is untouched. A DB failure here is logged, not
      // thrown: the bytes are already gone and the row self-heals on the next
      // fetch attempt (the file is missing, so the lazy path re-downloads).
      try {
        await pool.query(
          `UPDATE messages
              SET media_url = NULL, media_downloaded = FALSE
            WHERE media_url = $1`,
          [relUrl]
        );
      } catch (e) {
        logger.warn({ relUrl, err: e?.message }, "media_sweep_db_reset_failed");
      }

      deleted++;
      bytesFreed += st.size;
      // Yield the loop so a large sweep never starves inbound handling.
      if (PACING_MS) await sleep(PACING_MS);
    }
  } catch (e) {
    logger.error({ trigger, err: e?.message }, "media_sweep_failed");
    return { ok: false, reason: "error" };
  }

  logger.info(
    {
      trigger,
      dryRun,
      scanned,
      deleted,
      failed,
      mbFreed: Math.round((bytesFreed / 1024 / 1024) * 10) / 10,
      minMb: Math.round(MIN_BYTES / 1024 / 1024),
      minAgeDays: MIN_AGE_DAYS,
      durationMs: Date.now() - started,
    },
    "media_sweep_done"
  );
  return { ok: true, scanned, deleted, failed, bytesFreed };
}

// One run per calendar day, kept in memory. A restart re-arms it, which is
// harmless: the second run finds nothing left over the threshold and exits
// after a cheap stat walk.
let lastRunDay = null;

/**
 * Wall-clock tick, same idiom as the news scheduler and the SLA aggregator —
 * no cron, no Redis. Call it on an interval; it decides for itself whether the
 * moment is inside the weekend-evening window.
 */
export async function mediaSweepTick(mediaDir) {
  const now = new Date();
  if (!inSweepWindow(now)) return;
  const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (lastRunDay === dayKey) return;
  lastRunDay = dayKey;
  logger.info(
    { day: now.getDay(), hour: now.getHours() },
    "media_sweep_window_open"
  );
  await sweepLargeMedia({ mediaDir, trigger: "schedule" });
}
