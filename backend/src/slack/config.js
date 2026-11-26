// Slack inbox settings, read from the environment on every call so tests and
// the boot order never see a stale value. Mirrors telegram/config.js.
//
//   SLACK_ENABLED=1        feature on (default off)
//   SLACK_ENC_KEY          32 bytes (base64 or 64 hex). Encrypts the bot and app
//                          tokens stored in slack_app. Never change or lose it:
//                          the tokens would have to be entered again.
//   SLACK_BOT_TOKEN        xoxb-… the app's bot token. Optional here: an admin can
//   SLACK_APP_TOKEN        xapp-… the app-level token (Socket Mode). Optional here.
//                          Both can be entered once on the Slack page instead
//                          (stored encrypted, slack_app). When set here they win,
//                          and the page can't change them.
//   SLACK_MEDIA_DIR        default backend/media-slack. Keep it OUTSIDE MEDIA_DIR:
//                          WhatsApp's media sweeper deletes large old files anywhere
//                          under MEDIA_DIR, and /media/* serves that tree to viewers.
//   SLACK_UPLOAD_MAX_BYTES default 50 MiB
//   SLACK_SYNC_MESSAGES    messages fetched per channel on connect (default 50)

import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseKey } from "../credentials/crypto.js";
import { logger } from "../util/logger.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let cachedKey = { raw: null, key: null };
let warned = false;
let portalTokens = null; // { botToken, appToken } saved from the Slack page (db.js loads it)

/** The encryption key, or null when unset/invalid (the feature then stays off). */
export function slackKey() {
  const raw = process.env.SLACK_ENC_KEY || "";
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

/** A plausible bot token (xoxb-…) and app-level token (xapp-…)? */
export function validTokens(botToken, appToken) {
  return /^xoxb-[A-Za-z0-9-]{10,}$/.test(String(botToken || "")) && /^xapp-[A-Za-z0-9-]{10,}$/.test(String(appToken || ""));
}

/** Set by db.js after reading slack_app (null to forget). */
export function setPortalTokens(tokens) {
  portalTokens = tokens && validTokens(tokens.botToken, tokens.appToken)
    ? { botToken: String(tokens.botToken), appToken: String(tokens.appToken) }
    : null;
}

function num(name, fallback, min, max) {
  const v = Number(process.env[name]);
  return process.env[name] && Number.isFinite(v) && v >= min && v <= max ? v : fallback;
}

export function slackConfig() {
  const wanted = process.env.SLACK_ENABLED === "1";
  const key = slackKey();
  if (wanted && !key && !warned) {
    warned = true;
    logger.warn({}, "slack_key_missing");
  }
  const envBot = (process.env.SLACK_BOT_TOKEN || "").trim();
  const envApp = (process.env.SLACK_APP_TOKEN || "").trim();
  const tokens = validTokens(envBot, envApp)
    ? { botToken: envBot, appToken: envApp, source: "env" }
    : portalTokens
      ? { ...portalTokens, source: "portal" }
      : null;
  return {
    // The section works (page, stored chats) with just the switch and the key;
    // the live connection also needs the tokens (tokensConfigured).
    enabled: wanted && !!key,
    tokensConfigured: !!tokens,
    tokenSource: tokens?.source ?? null,
    botToken: tokens?.botToken ?? null,
    appToken: tokens?.appToken ?? null,
    mediaDir: process.env.SLACK_MEDIA_DIR
      ? path.resolve(process.env.SLACK_MEDIA_DIR)
      : path.resolve(__dirname, "../../media-slack"),
    uploadMaxBytes: num("SLACK_UPLOAD_MAX_BYTES", 50 * 1024 * 1024, 1024, 2 * 1024 ** 3),
    syncMessages: Math.trunc(num("SLACK_SYNC_MESSAGES", 50, 1, 200)),
  };
}
