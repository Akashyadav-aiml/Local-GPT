// GramJS client construction, in one place so tests can swap in a fake
// (setTelegramClientFactory) and so every client gets the same settings:
// plain-text sends (no markdown parsing of what agents type), GramJS's own
// logs routed into pino, and auto-reconnect.

import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { Logger, LogLevel } from "telegram/extensions/Logger.js";
import { telegramConfig } from "./config.js";
import { logger } from "../util/logger.js";

class PinoTelegramLogger extends Logger {
  constructor() {
    super(LogLevel.WARN);
  }
  log(level, message) {
    // Library messages never carry the session; still, keep them short.
    const msg = String(message).slice(0, 300);
    if (level === LogLevel.ERROR) logger.warn({ msg }, "tg_lib_error");
    else logger.debug({ msg, level }, "tg_lib");
  }
}

/** opts.app = { apiId, apiHash } to try values not saved yet (the setup check). */
function defaultFactory(session, { pairing = false, app = null } = {}) {
  const cfg = telegramConfig();
  const apiId = app?.apiId ?? cfg.apiId;
  const apiHash = app?.apiHash ?? cfg.apiHash;
  const client = new TelegramClient(new StringSession(session || ""), apiId, apiHash, {
    connectionRetries: pairing ? 5 : Infinity,
    retryDelay: 2000,
    autoReconnect: true,
    floodSleepThreshold: 30,
    baseLogger: new PinoTelegramLogger(),
    deviceModel: "4XBO Portal",
    appVersion: "1.0",
  });
  client.setParseMode(undefined);
  return client;
}

let factory = defaultFactory;

/** session: saved string ("" for a new pairing); opts: { pairing?, app? }. */
export function createTelegramClient(session, opts) {
  return factory(session, opts);
}

/** Tests only: replace how clients are made. Pass null to restore the real one. */
export function setTelegramClientFactory(fn) {
  factory = fn || defaultFactory;
}

/** The RPC error name GramJS attaches (e.g. "PASSWORD_HASH_INVALID"). */
export function rpcError(e) {
  return e?.errorMessage || (typeof e?.message === "string" ? e.message.split(" ")[0] : "") || "";
}

/** Seconds of a FLOOD_WAIT_X error, or null. */
export function floodSeconds(e) {
  if (typeof e?.seconds === "number") return e.seconds;
  const m = /FLOOD_WAIT_(\d+)/.exec(rpcError(e));
  return m ? Number(m[1]) : null;
}
