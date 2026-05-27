
import fsp from "fs/promises";
import path from "path";
import pg from "pg";

const MEDIA_ROOT = path.resolve("/root/4xbo-chat/backend/media");
const DRY = process.env.DRY_RUN === "1";

// Recurse year-month subdirs only — skip avatars/ deliberately.
async function listMediaFiles() {
  const entries = await fsp.readdir(MEDIA_ROOT, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (e.name === "avatars") continue;
    if (!/^\d{4}-\d{2}$/.test(e.name)) continue;
    const sub = path.join(MEDIA_ROOT, e.name);
    const files = await fsp.readdir(sub, { withFileTypes: true });
    for (const f of files) {
      if (f.isFile()) out.push(path.join(sub, f.name));
    }
  }
  return out;
}

function urlFor(absPath) {
  const rel = path.relative(MEDIA_ROOT, absPath).split(path.sep).join("/");
  return `/media/${rel}`;
}

const files = await listMediaFiles();
const urls = files.map(urlFor);
console.log(`Found ${files.length} files (~${(
  await Promise.all(files.map(f => fsp.stat(f).then(s => s.size)))
).reduce((a, b) => a + b, 0)} bytes)`);

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const matches = await client.query(
  `SELECT count(*)::int AS n FROM messages WHERE media_url = ANY($1::text[])`,
  [urls]
);
console.log(`messages.media_url rows that reference these files: ${matches.rows[0].n}`);

if (DRY) {
  console.log("[DRY_RUN] would NULL", matches.rows[0].n, "rows and delete", files.length, "files");
} else {
  const upd = await client.query(
    `UPDATE messages SET media_url = NULL WHERE media_url = ANY($1::text[])`,
    [urls]
  );
  console.log(`NULLed ${upd.rowCount} messages.media_url rows`);
  let deleted = 0;
  for (const f of files) {
    try {
      await fsp.unlink(f);
      deleted++;
    } catch (e) {
      console.warn(`failed to delete ${f}: ${e.message}`);
    }
  }
  console.log(`deleted ${deleted} files`);
}
await client.end();
