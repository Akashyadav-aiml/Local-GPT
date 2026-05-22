import pino from "pino";

const level =
  process.env.LOG_LEVEL ||
  (process.env.NODE_ENV === "production" ? "info" : "debug");

// PII-redaction list — never log message bodies, auth tokens, cookies, QR codes.
const redactPaths = [
  "req.headers.cookie",
  "req.headers.authorization",
  "req.headers['x-csrf-token']",
  "headers.cookie",
  "headers.authorization",
  "headers['x-csrf-token']",
  "password",
  "newPassword",
  "currentPassword",
  "recoverySecret",
  "*.password",
  "*.newPassword",
  "*.currentPassword",
  "*.recoverySecret",
  "text",
  "caption",
  "qr",
  "rawMessage",
];

export const logger = pino({
  level,
  redact: { paths: redactPaths, censor: "[redacted]" },
  base: { pid: process.pid },
  formatters: {
    level: (label) => ({ level: label }),
  },
});

export function child(bindings) {
  return logger.child(bindings || {});
}
