// Daily media cleanup. Sweeps /root/4xbo/uploads/{images,videos,audio,documents}
// for files older than UPLOADS_TTL_DAYS (default 30) matching an allow-listed
// extension set, then nulls out any messages.media_url that pointed at a
// deleted file. Self-contained: no Baileys, no Socket.IO, no Express. Safe to
// run from cron alongside the live backend.
//
// Restrictions (mirrors the task spec):
//   - Never deletes files outside UPLOADS_ROOT (realpath-checked).
//   - Never deletes anything under backend/auth/, backend/media/, backend/db/
//     (those paths are not under UPLOADS_ROOT, so the realpath check blocks
//     them implicitly; we also refuse to follow symlinks that escape root).
//   - Allow-list of extensions only. Anything else is left untouched.
//   - DB UPDATE is a no-op if no rows reference the deleted files.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import "dotenv/config";
import pg from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const REPO_ROOT = path.resolve(__dirname, "..", "..");
// Honour UPLOAD_DIR — the same env var server.js validates at boot and multer
// writes through. This used to hardcode <repo>/uploads, which on any deployment
// that sets UPLOAD_DIR (i.e. all of them — the VPS points it at
// backend/uploads) meant the sweep scanned an empty path, silently cleaned
// nothing for its whole lifetime, and CREATED a stray <repo>/uploads tree as a
// side effect. The realpath gate below is applied against whichever root wins,
// so the traversal protection is unchanged.
const UPLOADS_ROOT = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.resolve(REPO_ROOT, "uploads");
const SUBDIRS = ["images", "videos", "audio", "documents"];
const ALLOWED_EXT = new Set([
  ".jpg", ".jpeg", ".png", ".webp",
  ".mp4",
  ".mp3",
  ".pdf", ".doc", ".docx",
]);
const TTL_DAYS = Number(process.env.UPLOADS_TTL_DAYS || 30);
const TTL_MS = TTL_DAYS * 24 * 60 * 60 * 1000;
const DRY_RUN = process.env.DRY_RUN === "1";

function log(line) {
  process.stdout.write(`${new Date().toISOString()} [media-cleanup] ${line}\n`);
}

function isAllowedFile(name) {
  return ALLOWED_EXT.has(path.extname(name).toLowerCase());
}

// Reject anything whose realpath isn't strictly inside UPLOADS_ROOT. This is
// the single guard that keeps a stray symlink or future bug from chewing
// through backend/auth/ or the DB files.
async function safeResolve(p) {
  const real = await fsp.realpath(p);
  if (real !== UPLOADS_ROOT && !real.startsWith(UPLOADS_ROOT + path.sep)) {
    return null;
  }
  return real;
}

async function ensureRoot() {
  for (const sub of SUBDIRS) {
    const dir = path.join(UPLOADS_ROOT, sub);
    try {
      await fsp.mkdir(dir, { recursive: true });
    } catch (err) {
      log(`mkdir failed for ${dir}: ${err.message}`);
    }
  }
}

async function* walk(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== "ENOENT") log(`readdir failed for ${dir}: ${err.message}`);
    return;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue; // never follow symlinks
    if (ent.isDirectory()) {
      yield* walk(full);
    } else if (ent.isFile()) {
      yield full;
    }
  }
}

async function collectDeletable(cutoffMs) {
  const targets = [];
  for (const sub of SUBDIRS) {
    const root = path.join(UPLOADS_ROOT, sub);
    for await (const file of walk(root)) {
      if (!isAllowedFile(file)) continue;
      const real = await safeResolve(file).catch(() => null);
      if (!real) continue;
      let stat;
      try { stat = await fsp.stat(real); } catch { continue; }
      if (!stat.isFile()) continue;
      if (stat.mtimeMs > cutoffMs) continue;
      targets.push(real);
    }
  }
  return targets;
}

// Build the URL form that would appear in messages.media_url for a given
// on-disk path. Mirrors how express.static would serve /uploads/<rel>.
function urlFor(absPath) {
  const rel = path.relative(UPLOADS_ROOT, absPath).split(path.sep).join("/");
  return `/uploads/${rel}`;
}

async function nullifyDbReferences(client, urls) {
  if (!urls.length) return 0;
  // Match exact stored URL. If your code stores absolute or query-suffixed
  // URLs, broaden this with LIKE. We deliberately don't DELETE message rows —
  // the message text + metadata stays; only the media reference is cleared so
  // the UI can render a "media expired" placeholder.
  const { rowCount } = await client.query(
    `UPDATE messages SET media_url = NULL WHERE media_url = ANY($1::text[])`,
    [urls]
  );
  return rowCount;
}

async function main() {
  log(""); // blank separator before the header in cron logs
  log(`run start ttlDays=${TTL_DAYS} dryRun=${DRY_RUN}`);

  try {
    await fsp.access(UPLOADS_ROOT, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    log(`uploads root missing or unwritable: ${UPLOADS_ROOT} — creating`);
  }
  await ensureRoot();

  const cutoffMs = Date.now() - TTL_MS;
  const targets = await collectDeletable(cutoffMs);
  log(`scanned, ${targets.length} candidate file(s) older than ${TTL_DAYS}d`);

  let deleted = 0;
  const deletedUrls = [];
  for (const abs of targets) {
    try {
      if (!DRY_RUN) await fsp.unlink(abs);
      deleted += 1;
      deletedUrls.push(urlFor(abs));
      log(`Deleted: ${path.basename(abs)}`);
    } catch (err) {
      log(`delete failed for ${abs}: ${err.message}`);
    }
  }

  let dbCleared = 0;
  if (deletedUrls.length && !DRY_RUN) {
    const url = process.env.DATABASE_URL;
    if (!url) {
      log("DATABASE_URL not set — skipping DB reference cleanup");
    } else {
      const client = new pg.Client({ connectionString: url });
      try {
        await client.connect();
        dbCleared = await nullifyDbReferences(client, deletedUrls);
      } catch (err) {
        log(`db cleanup failed: ${err.message}`);
      } finally {
        await client.end().catch(() => {});
      }
    }
  }

  log(`Total deleted: ${deleted}`);
  log(`messages.media_url rows nulled: ${dbCleared}`);
  log(`run end`);
}

main().catch((err) => {
  log(`fatal: ${err.stack || err.message}`);
  process.exit(1);
});
