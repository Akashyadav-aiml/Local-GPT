// Slack client construction, in one place so tests can swap in a fake
// (setSlackClientFactory) and so every client gets the same settings. A pair:
//   web    @slack/web-api WebClient  — REST calls (send, history, users, files)
//   socket @slack/socket-mode client — the persistent inbound event stream
//
// No public URL: Socket Mode dials out to Slack over a WebSocket, so nothing is
// exposed. One connection only — never run two backends on the same app token.

import { WebClient, LogLevel } from "@slack/web-api";
import { SocketModeClient } from "@slack/socket-mode";
import { logger } from "../util/logger.js";

// Route the SDK's own logs into pino at a quiet level.
const sdkLogger = {
  debug: (...a) => logger.debug({ sdk: a }, "slack_sdk"),
  info: (...a) => logger.debug({ sdk: a }, "slack_sdk"),
  warn: (...a) => logger.debug({ sdk: a }, "slack_sdk"),
  error: (...a) => logger.warn({ sdk: a }, "slack_sdk_error"),
  setLevel: () => {},
  getLevel: () => LogLevel.WARN,
  setName: () => {},
};

function defaultFactory(botToken, appToken) {
  const web = new WebClient(botToken, { logLevel: LogLevel.WARN, logger: sdkLogger, retryConfig: { retries: 3 } });
  const socket = new SocketModeClient({ appToken, logLevel: LogLevel.WARN, logger: sdkLogger, autoReconnectEnabled: true });
  return { web, socket };
}

let factory = defaultFactory;

/** Returns { web, socket } for the given tokens. */
export function createSlackClients(botToken, appToken) {
  return factory(botToken, appToken);
}

/** Tests only: replace how clients are made. Pass null to restore the real one. */
export function setSlackClientFactory(fn) {
  factory = fn || defaultFactory;
}

/** The Slack API error code a WebClient call rejects with (e.g. "channel_not_found"). */
export function slackError(e) {
  return e?.data?.error || (typeof e?.message === "string" ? e.message : "") || "";
}
