import { logger } from "./logger.js";

const isProd = process.env.NODE_ENV === "production";

/**
 * Send a JSON error response without leaking server internals.
 *
 * - `status` < 500: the err.message is treated as a client-facing reason
 *   and returned verbatim (validation, auth, not-found, etc).
 * - `status` >= 500: in production the message is replaced with a generic
 *   string; the actual error is logged with full context. In development
 *   the message is preserved so the dev can read the stack from the UI.
 */
export function sendError(req, res, err, fallbackStatus = 500) {
  const status = err?.status || fallbackStatus;
  const route = req?.originalUrl || req?.url || "?";
  const log = req?.log || logger;

  if (status >= 500) {
    log.error(
      { err: { message: err?.message, stack: err?.stack }, route, status },
      "server_error"
    );
    return res.status(status).json({
      error: isProd ? "internal server error" : err?.message || "internal server error",
      code: err?.code || "internal_error",
    });
  }

  // Client-facing 4xx — message is intentional, expose it.
  log.info({ route, status, code: err?.code, msg: err?.message }, "client_error");
  const body = { error: err?.message || "request failed" };
  if (err?.code) body.code = err.code;
  if (err?.field) body.field = err.field;
  return res.status(status).json(body);
}

/**
 * Wrap an async express handler so any thrown error routes through sendError
 * with the request context. Saves the boilerplate try/catch in every route.
 */
export function asyncRoute(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch((err) => sendError(req, res, err));
  };
}
