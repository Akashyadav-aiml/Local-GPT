// Telegram inbox settings (docs/telegram-inbox-plan.md §9), read from the
// environment on every call so tests and the boot order never see a stale value.
//
//   TELEGRAM_ENABLED=1           feature on (default off)
//   TELEGRAM_ENC_KEY             32 bytes (base64 or 64 hex). Encrypts the account
//                                session and the app's api_hash. Never change or lose
//                                it: the account would have to be paired again.
//   TELEGRAM_API_ID / _HASH      the portal's app (my.telegram.org → API development
//                                tools). Optional here: an admin can enter them once on
//                                the Telegram page instead (stored encrypted, tg_app).
//                                When set here they win, and the page can't change them.
//   TELEGRAM_MEDIA_DIR           default backend/media-telegram. Keep it OUTSIDE MEDIA_DIR:
//                                WhatsApp's media sweeper deletes large old files anywhere
//                                under MEDIA_DIR, and /media/* serves that tree to viewers.
//   TELEGRAM_UPLOAD_MAX_BYTES    default 50 MiB
//   TELEGRAM_SYNC_CHATS          chats synced on connect (default 100)
//   TELEGRAM_PAIRING_TIMEOUT_MS  a QR pairing stops after this long without a scan (default 3 min)

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseKey } from "../credentials/crypto.js";
import { logger } from "../util/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let cachedKey = { raw: null, key: null };
let warned = false;
let portalApp = null; // { apiId, apiHash } saved from the Telegram page (db.js loads it)

/** The encryption key, or null when unset/invalid (the feature then stays off). */
export function telegramKey() {
  const raw = process.env.TELEGRAM_ENC_KEY || "";
  if (cachedKey.raw === raw) return cachedKey.key;
  let key = null;
  try {
    key = raw ? parseKey(raw) : null;
  } catch {
    key = null;
  }
  cachedKey = { raw, key };
  return key;
}

/** Valid api_id (positive 32-bit int) and api_hash (32 hex chars)? */
export function validApp(apiId, apiHash) {
  const id = Number(apiId);
  return Number.isInteger(id) && id > 0 && id <= 2 ** 31 - 1 && /^[0-9a-f]{32}$/i.test(String(apiHash || ""));
}

/** Set by db.js after reading tg_app (null to forget). */
export function setPortalAppCredentials(app) {
  portalApp = app && validApp(app.apiId, app.apiHash) ? { apiId: Number(app.apiId), apiHash: String(app.apiHash) } : null;
}

function num(name, fallback, min, max) {
  const v = Number(process.env[name]);
  return process.env[name] && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
}

export function telegramConfig() {
  const wanted = process.env.TELEGRAM_ENABLED === "1";
  const key = telegramKey();
  if (wanted && !key && !warned) {
    warned = true;
    logger.warn({}, "telegram_key_missing");
  }
  const envId = process.env.TELEGRAM_API_ID;
  const envHash = (process.env.TELEGRAM_API_HASH || "").trim();
  const app = validApp(envId, envHash)
    ? { apiId: Number(envId), apiHash: envHash, source: "env" }
    : portalApp
      ? { ...portalApp, source: "portal" }
      : null;
  return {
    // The section works (page, stored chats) with just the switch and the key;
    // pairing and the live connection also need the app (appConfigured).
    enabled: wanted && !!key,
    appConfigured: !!app,
    appSource: app?.source ?? null,
    apiId: app?.apiId ?? null,
    apiHash: app?.apiHash ?? null,
    mediaDir: process.env.TELEGRAM_MEDIA_DIR
      ? path.resolve(process.env.TELEGRAM_MEDIA_DIR)
      : path.resolve(__dirname, "../../media-telegram"),
    uploadMaxBytes: num("TELEGRAM_UPLOAD_MAX_BYTES", 50 * 1024 * 1024, 1024, 2 * 1024 ** 3),
    syncChats: Math.trunc(num("TELEGRAM_SYNC_CHATS", 100, 1, 1000)),
    pairingTimeoutMs: num("TELEGRAM_PAIRING_TIMEOUT_MS", 3 * 60_000, 1_000, 30 * 60_000),
  };
}
