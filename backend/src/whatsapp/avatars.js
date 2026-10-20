// Profile-picture fetcher + cache.
//
// Lifecycle:
//   sessionManager event (chats.upsert, contacts.upsert/update, groups.*,
//     incoming live message)
//     → scheduleAvatarFetch({ sock, sessionId, jid, force })
//       → isStale check (24h refresh window; `force` — a WhatsApp
//         picture-change push — skips it)
//         → per-session concurrency gate (3 parallel max)
//           → groups: sock.profilePictureUrl(jid, "image")
//             users:  queryUserPictureUrl (Baileys rc13 workaround, below)
//             → fetch(url) → write to $MEDIA_DIR/avatars/{groups|users}/<safeJid>.jpg
//               → persist relative URL to chats.avatar_url and/or
//                 contacts.avatar_url, stamp avatar_updated_at
//
// Privacy / failures:
//   * 404 item-not-found = the JID has no picture → clear it (removeAvatar).
//   * 401 not-authorized (privacy), timeouts, empty downloads → stamp
//     avatar_checked_at only and keep any known photo, so the JID isn't
//     probed again for 24h — every lookup is a WhatsApp round-trip.
//
// Concurrency:
//   * In-flight Map dedups concurrent scheduleAvatarFetch calls for the
//     same (sessionId, jid).
//   * Per-session gate caps Baileys API pressure so a bulk chats.upsert
//     (e.g. boot resume) doesn't fire N parallel profilePictureUrl calls
//     and get the account rate-limited.

import path from "path";
import fsp from "fs/promises";
import crypto from "crypto";
import { fileURLToPath } from "url";

import { getBinaryNodeChild } from "@whiskeysockets/baileys";

import { logger } from "../util/logger.js";
import { pool } from "../../db.js";
import { MEDIA_DIR } from "./media.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const AVATAR_REFRESH_MS =
  Number(process.env.AVATAR_REFRESH_MS) || 24 * 60 * 60 * 1000;
const SESSION_CONCURRENCY = 3;
// One picture lookup. Baileys' 60 s default would let a server that never
// answers hold one of the session's 3 gate slots for a full minute.
const PICTURE_QUERY_TIMEOUT_MS = 15_000;
// tctoken validity, as in Baileys' tc-token-utils (not exported): 7-day
// buckets, a token stays usable for the current bucket plus the 3 before it.
const TC_TOKEN_BUCKET_S = 7 * 24 * 60 * 60;
const TC_TOKEN_BUCKETS = 4;

const SKIP_DB = process.env.SKIP_DB === "1" || !process.env.DATABASE_URL;

// In-flight dedupe: N concurrent schedule calls for the same JID resolve
// to one Baileys round-trip + one disk write.
const inFlight = new Map();

// Per-session gate. Same shape as the media-download gate in media.js so
// the two compete fairly on a single shared session.
const sessionGates = new Map();
function gateFor(sessionId) {
  let g = sessionGates.get(sessionId);
  if (!g) {
    g = { running: 0, queue: [] };
    sessionGates.set(sessionId, g);
  }
  return g;
}
function withGate(sessionId, fn) {
  const g = gateFor(sessionId);
  return new Promise((resolve, reject) => {
    const run = async () => {
      g.running++;
      try {
        resolve(await fn());
      } catch (e) {
        reject(e);
      } finally {
        g.running--;
        const next = g.queue.shift();
        if (next) next();
      }
    };
    if (g.running < SESSION_CONCURRENCY) run();
    else g.queue.push(run);
  });
}

function safeJidComponent(jid) {
  // Filesystem-safe local name. Strips @ + control chars; preserves the
  // domain so groups and users are still distinguishable in `ls`.
  return String(jid).replace(/[^a-zA-Z0-9_.-]/g, "_");
}

/**
 * Strip Baileys' device suffix and normalize to the canonical user JID.
 *
 *   "919820883125:7@s.whatsapp.net"  → "919820883125@s.whatsapp.net"
 *   "919820883125@s.whatsapp.net"    → unchanged
 *   "919820883125"                    → "919820883125@s.whatsapp.net"
 *   "<groupId>@g.us"                  → null (this helper is for USERS only)
 *   "<id>@lid" / "@broadcast" / etc.  → null
 *
 * Use this on `key.participant` before scheduling a per-sender avatar
 * fetch — otherwise the same human ends up keyed differently across rows
 * because of the device suffix.
 */
export function normalizeUserJid(input) {
  if (!input) return null;
  let s = String(input).trim();
  if (!s) return null;
  if (s.endsWith("@g.us")) return null;
  if (s.endsWith("@broadcast")) return null;
  if (s.endsWith("@lid")) return null;
  if (s.endsWith("@newsletter")) return null;
  // Bare digits → assume phone, append the canonical domain.
  if (/^\d{6,15}$/.test(s)) return `${s}@s.whatsapp.net`;
  const atIdx = s.indexOf("@");
  if (atIdx < 0) return null;
  const local = s.slice(0, atIdx);
  const domain = s.slice(atIdx + 1);
  if (domain !== "s.whatsapp.net" && domain !== "c.us") return null;
  // Strip device-suffix: "phone:device".
  const phone = local.split(":")[0];
  if (!/^\d{6,15}$/.test(phone)) return null;
  return `${phone}@s.whatsapp.net`;
}

function pathForJid(jid) {
  const isGroup = jid.endsWith("@g.us");
  // Per spec: user avatars live under MEDIA_DIR/avatars/users/.
  // Group icons stay under MEDIA_DIR/avatars/groups/.
  const sub = isGroup ? "groups" : "users";
  const fname = `${safeJidComponent(jid)}.jpg`;
  const absDir = path.join(MEDIA_DIR, "avatars", sub);
  const absPath = path.join(absDir, fname);
  // Relative URL — express.static is mounted at /media so this URL works
  // directly in <img src="…">. Next.js's /media/:path* rewrite forwards
  // the cookie so the requireAuth gate on /media accepts it.
  const relUrl = `/media/avatars/${sub}/${fname}`;
  return { absDir, absPath, relUrl };
}

/**
 * Profile-picture URL for a USER JID, or undefined when WhatsApp returns none.
 *
 * Built by hand because Baileys 7.0.0-rc13's `profilePictureUrl` puts the
 * contact's privacy token (tctoken) next to `<picture>` instead of inside it.
 * WhatsApp never answers that query, so every contact photo timed out after
 * 60 s and was stored as "no picture" (groups have no token and were fine).
 * Baileys rc14 nests it (WhiskeySockets/Baileys PR #2607); this sends the same
 * stanza. Remove it and call `sock.profilePictureUrl` once Baileys is >= rc14.
 *
 * The token is stored under the contact's LID. The LID comes from the local
 * key store only — no USync round-trip just to fetch a picture. No token (or
 * our own number) sends the plain query, which still works for public photos.
 */
async function queryUserPictureUrl(sock, jid) {
  const picture = { tag: "picture", attrs: { type: "image", query: "url" } };
  const keys = sock.authState?.keys;
  const self = normalizeUserJid(sock.user?.id);
  if (keys && jid !== self) {
    const pnUser = jid.split("@")[0];
    const lidUser = (await keys.get("lid-mapping", [pnUser]))?.[pnUser];
    if (typeof lidUser === "string" && lidUser) {
      const tokenJid = `${lidUser}@lid`;
      const entry = (await keys.get("tctoken", [tokenJid]))?.[tokenJid];
      const t = Number(entry?.timestamp);
      const cutoff =
        (Math.floor(Date.now() / 1000 / TC_TOKEN_BUCKET_S) - (TC_TOKEN_BUCKETS - 1)) *
        TC_TOKEN_BUCKET_S;
      if (entry?.token?.length && t >= cutoff) {
        picture.content = [{ tag: "tctoken", attrs: { t: String(t) }, content: entry.token }];
      }
    }
  }
  const result = await sock.query(
    {
      tag: "iq",
      attrs: { target: jid, to: "s.whatsapp.net", type: "get", xmlns: "w:profile:picture" },
      content: [picture],
    },
    PICTURE_QUERY_TIMEOUT_MS
  );
  return getBinaryNodeChild(result, "picture")?.attrs?.url;
}

/**
 * Read the row that drives `isStale` + dedup decisions. Returns
 * { hash, checkedAt, updatedAt, url } or empty record on miss.
 */
async function readAvatarRow(sessionId, jid) {
  if (SKIP_DB) return {};
  const isGroup = jid.endsWith("@g.us");
  const q = isGroup
    ? `SELECT avatar_url, avatar_hash, avatar_updated_at, avatar_checked_at
         FROM chats WHERE session_id = $1 AND id = $2`
    : `SELECT avatar_url, avatar_hash, avatar_updated_at, avatar_checked_at
         FROM contacts WHERE session_id = $1 AND jid = $2`;
  try {
    const { rows } = await pool.query(q, [sessionId, jid]);
    const r = rows[0] || {};
    return {
      url: r.avatar_url || null,
      hash: r.avatar_hash || null,
      updatedAt: r.avatar_updated_at ? Number(r.avatar_updated_at) : null,
      checkedAt: r.avatar_checked_at ? Number(r.avatar_checked_at) : null,
    };
  } catch {
    return {};
  }
}

/**
 * Decide whether to skip a Baileys round-trip for this JID. `force`
 * always returns false (re-sync flow bypasses the cache window).
 * Without force, an avatar checked within the last AVATAR_REFRESH_MS
 * is treated as fresh — same row whether the previous fetch returned
 * an image or a no-pic miss.
 */
async function isStale(sessionId, jid, force) {
  if (force) return true;
  if (SKIP_DB) return true;
  const row = await readAvatarRow(sessionId, jid);
  const stamp = row.checkedAt ?? row.updatedAt;
  if (!stamp) return true;
  return Date.now() - stamp > AVATAR_REFRESH_MS;
}

/**
 * SHA-256 of the downloaded bytes. Used to skip the disk + DB write
 * when the new image is byte-identical to what's already cached.
 */
function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Persist a freshly-downloaded avatar. Stamps `avatar_url` with a
 * ?v=<updatedAt> cache-buster so browsers reliably re-fetch even
 * though the file path stayed the same. `avatar_checked_at` ALWAYS
 * advances; `avatar_updated_at` + `avatar_hash` + `avatar_url`
 * advance only when the bytes actually changed.
 */
async function persistChangedAvatar(sessionId, jid, relUrl, hash) {
  if (SKIP_DB) return;
  const now = Date.now();
  const versioned = `${relUrl}?v=${now}`;
  await pool.query(
    `UPDATE chats
        SET avatar_url = $3,
            avatar_hash = $4,
            avatar_updated_at = $5,
            avatar_checked_at = $5
      WHERE session_id = $1 AND id = $2`,
    [sessionId, jid, versioned, hash, now]
  );
  if (!jid.endsWith("@g.us")) {
    await pool.query(
      `INSERT INTO contacts
         (session_id, jid, avatar_url, avatar_hash, avatar_updated_at, avatar_checked_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $5, $5)
       ON CONFLICT (session_id, jid) DO UPDATE SET
         avatar_url        = EXCLUDED.avatar_url,
         avatar_hash       = EXCLUDED.avatar_hash,
         avatar_updated_at = EXCLUDED.avatar_updated_at,
         avatar_checked_at = EXCLUDED.avatar_checked_at`,
      [sessionId, jid, versioned, hash, now]
    );
  }
  return versioned;
}

/**
 * Bytes were identical to the cached copy — bump only `avatar_checked_at`.
 * No file write, no avatar_url change, no socket emit.
 */
async function persistUnchangedCheck(sessionId, jid) {
  if (SKIP_DB) return;
  const now = Date.now();
  await pool.query(
    `UPDATE chats SET avatar_checked_at = $3
       WHERE session_id = $1 AND id = $2`,
    [sessionId, jid, now]
  );
  if (!jid.endsWith("@g.us")) {
    await pool.query(
      `INSERT INTO contacts (session_id, jid, avatar_checked_at, updated_at)
       VALUES ($1, $2, $3, $3)
       ON CONFLICT (session_id, jid) DO UPDATE SET
         avatar_checked_at = EXCLUDED.avatar_checked_at`,
      [sessionId, jid, now]
    );
  }
}

/**
 * Socket fan-out for an avatar that ACTUALLY changed. Emits both event
 * names so legacy + spec-compliant subscribers see the update. Skipped
 * silently when io was not passed in (unit-tests / SKIP_DB).
 */
function emitAvatarUpdated(io, sessionId, jid, versionedUrl) {
  if (!io || !sessionId) return;
  const type = jid.endsWith("@g.us") ? "group" : "user";
  const ts = Date.now();
  const payload = {
    sessionId,
    jid,
    type,
    chatId: jid,
    profilePhotoUrl: versionedUrl,
    avatarUrl: versionedUrl,
    avatarUpdatedAt: ts,
    ts,
  };
  io.to(`wa:${sessionId}`).emit("avatar:updated", payload);
  // Legacy event for hooks that haven't migrated yet (useChats listens
  // to both). Same payload shape — cheap to emit twice.
  io.to(`wa:${sessionId}`).emit("contact_avatar_updated", payload);
}

/**
 * No avatar available (privacy / deleted / never had one). Stamp
 * checked-at so we don't re-probe for AVATAR_REFRESH_MS. Existing
 * cached avatar bytes + URL are PRESERVED — losing a known photo
 * because WhatsApp briefly hid it would be a worse UX than serving
 * a slightly stale image. To purge a known photo, the caller must
 * explicitly invoke the removal path (out of scope for the default).
 */
async function markNoAvatar(sessionId, jid) {
  await persistUnchangedCheck(sessionId, jid);
}

/**
 * WhatsApp says the JID has NO picture (`item-not-found`, 404): the person
 * or group removed it. Clear it like WhatsApp does — unlike markNoAvatar,
 * which keeps a known photo through privacy denials and timeouts.
 */
async function removeAvatar(sessionId, jid, existing, io) {
  if (SKIP_DB) return;
  const now = Date.now();
  await pool.query(
    `UPDATE chats
        SET avatar_url = NULL, avatar_hash = NULL,
            avatar_updated_at = $3, avatar_checked_at = $3
      WHERE session_id = $1 AND id = $2`,
    [sessionId, jid, now]
  );
  if (!jid.endsWith("@g.us")) {
    await pool.query(
      `UPDATE contacts
          SET avatar_url = NULL, avatar_hash = NULL,
              avatar_updated_at = $3, avatar_checked_at = $3
        WHERE session_id = $1 AND jid = $2`,
      [sessionId, jid, now]
    );
  }
  if (!existing.url) return;
  await fsp.unlink(pathForJid(jid).absPath).catch(() => {});
  logger.info({ sessionId, jid }, "[AVATAR_UPDATED] avatar_removed");
  emitAvatarUpdated(io, sessionId, jid, null);
}

async function downloadToBuffer(url) {
  try {
    const res = await fetch(url, { method: "GET" });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * Public entry point. Fire-and-forget: returns immediately, the actual
 * Baileys + disk + DB work runs async. Never throws — every failure path
 * is internally logged and stamps a "tried and failed" record so the
 * caller is safe to schedule from a hot event handler.
 *
 * Accepted JIDs:
 *   *@g.us              — group icon
 *   *@s.whatsapp.net    — contact / 1-on-1 chat picture
 *
 * Anything else (LIDs, broadcasts, bots, communities) is ignored. The
 * frontend Avatar component renders initials in that case.
 *
 * @param {object} args
 * @param {object} args.sock        live Baileys socket (sessionManager's `this.sock`)
 * @param {string} args.sessionId
 * @param {string} args.jid
 */
export function scheduleAvatarFetch({
  sock,
  sessionId,
  jid: rawJid,
  chatJid,
  io,
  force,
}) {
  if (!sock || !sessionId || !rawJid) return;
  if (typeof sock.profilePictureUrl !== "function") return;

  // Normalize. Groups pass through untouched (avatar of the GROUP itself).
  // For users, strip the device suffix so two devices on the same number
  // don't fight over distinct rows.
  let jid;
  const isGroup = rawJid.endsWith("@g.us");
  if (isGroup) {
    jid = rawJid;
  } else {
    jid = normalizeUserJid(rawJid);
    if (!jid) return;
  }

  logger.debug(
    {
      sessionId,
      chatJid: chatJid || null,
      userJid: isGroup ? null : jid,
      isGroup,
      avatarFetchTarget: jid,
      force: !!force,
    },
    "avatar_fetch_scheduled"
  );

  const key = `${sessionId}::${jid}`;
  if (inFlight.has(key)) return inFlight.get(key);

  const p = (async () => {
    try {
      if (!(await isStale(sessionId, jid, force))) return;
      await withGate(sessionId, async () => {
        // Read what we already have so we can hash-compare new bytes.
        const existing = await readAvatarRow(sessionId, jid);

        let url = null;
        try {
          // Groups carry no privacy token, so Baileys' own query is correct
          // for them; users go through the corrected stanza (see above).
          url = isGroup
            ? await sock.profilePictureUrl(jid, "image", PICTURE_QUERY_TIMEOUT_MS)
            : await queryUserPictureUrl(sock, jid);
        } catch (e) {
          // 404 item-not-found = no picture (removed / never set); 401 =
          // privacy hides it from this number.
          logger.debug(
            { err: e?.message, sessionId, jid, isGroup },
            "[PROFILE_FETCH_FAILED] avatar_no_picture"
          );
          if (e?.data === 404 || e?.message === "item-not-found") {
            await removeAvatar(sessionId, jid, existing, io).catch((err) =>
              logger.warn({ err: err?.message, sessionId, jid }, "avatar_remove_failed")
            );
          } else {
            await markNoAvatar(sessionId, jid).catch(() => {});
          }
          return;
        }
        if (!url) {
          logger.debug(
            { sessionId, jid, isGroup, avatarUrlFound: false },
            "[PROFILE_FETCH_FAILED] avatar_no_picture"
          );
          await markNoAvatar(sessionId, jid).catch(() => {});
          return;
        }
        const buf = await downloadToBuffer(url);
        if (!buf) {
          logger.debug(
            { sessionId, jid, isGroup, url },
            "[PROFILE_FETCH_FAILED] avatar_download_empty"
          );
          await markNoAvatar(sessionId, jid).catch(() => {});
          return;
        }

        const newHash = sha256(buf);

        // Hash match → bytes identical → skip file write + skip socket
        // emit. Only `avatar_checked_at` bumps so future scans honor
        // the 24h cooldown.
        if (existing.hash && existing.hash === newHash) {
          await persistUnchangedCheck(sessionId, jid);
          logger.debug(
            { sessionId, jid, isGroup, hash: newHash },
            "avatar_unchanged"
          );
          return;
        }

        // Bytes are new (or first-ever). Write the SAME stable path —
        // no per-timestamp filename. Overwrites the existing file when
        // it exists; creates it otherwise.
        const { absDir, absPath, relUrl } = pathForJid(jid);
        await fsp.mkdir(absDir, { recursive: true });
        await fsp.writeFile(absPath, buf);
        const versionedUrl = await persistChangedAvatar(
          sessionId,
          jid,
          relUrl,
          newHash
        );
        logger.info(
          {
            sessionId,
            jid,
            isGroup,
            bytes: buf.length,
            hash: newHash,
            url: versionedUrl,
          },
          "[AVATAR_UPDATED] avatar_updated"
        );
        emitAvatarUpdated(io, sessionId, jid, versionedUrl);
      });
    } catch (e) {
      logger.warn(
        { err: e?.message, sessionId, jid },
        "avatar_failed"
      );
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, p);
  return p;
}

/**
 * One-shot backfill on connection.open. The `chats.upsert` event only
 * fires for NEW chats Baileys discovers during this session — existing
 * rows that pre-date the avatar feature stay at avatar_updated_at NULL
 * forever unless something else nudges them.
 *
 * This helper walks every chat row for the session whose avatar has
 * never been attempted (or whose stamp is older than the refresh
 * window) and schedules a fetch. The per-session concurrency gate (3)
 * still bounds Baileys pressure, so a 500-chat inbox is paced safely
 * instead of firing 500 parallel profilePictureUrl calls.
 *
 * Idempotent — safe to call on every reconnect.
 */
export async function backfillSessionAvatars({
  sock,
  sessionId,
  io,
  force = false,
}) {
  if (!sock || !sessionId || SKIP_DB) {
    return { checked: 0, scheduled: 0 };
  }
  const cutoff = Date.now() - AVATAR_REFRESH_MS;
  let chatRows = [];
  try {
    // When force=true, ignore the 24h cooldown and consider every chat.
    // Otherwise filter to rows whose last check (or non-existent stamp)
    // landed before the cooldown window.
    const query = force
      ? `SELECT id FROM chats
           WHERE session_id = $1
           ORDER BY last_ts DESC NULLS LAST
           LIMIT 1000`
      : `SELECT id FROM chats
           WHERE session_id = $1
             AND (avatar_checked_at IS NULL OR avatar_checked_at < $2)
           ORDER BY last_ts DESC NULLS LAST
           LIMIT 1000`;
    const params = force ? [sessionId] : [sessionId, cutoff];
    const { rows } = await pool.query(query, params);
    chatRows = rows;
  } catch (e) {
    logger.warn(
      { err: e?.message, sessionId },
      "avatar_backfill_query_failed"
    );
    return { checked: 0, scheduled: 0 };
  }
  logger.info(
    { sessionId, candidates: chatRows.length, force },
    "avatar_refresh_started"
  );
  let scheduled = 0;
  for (const r of chatRows) {
    scheduleAvatarFetch({
      sock,
      sessionId,
      jid: r.id,
      chatJid: r.id,
      io,
      force,
    });
    scheduled++;
  }
  logger.info(
    { sessionId, scheduled, force },
    "avatar_refresh_finished"
  );
  return { checked: chatRows.length, scheduled };
}
