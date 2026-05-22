// Lightweight in-process rate limiter — token bucket per key.
// Good enough for a single-node deployment; swap for Redis-backed limiter
// (rate-limit-redis, ioredis) when going multi-node. Key is userId when
// authenticated, otherwise the trusted client IP (Express `req.ip`, which
// respects the `trust proxy` setting).
import { clientIp } from "../util/clientIp.js";

const buckets = new Map(); // key -> { tokens, lastRefill }
const SWEEP_MS = 60_000;
let sweepTimer = null;

function clientKey(req) {
  if (req.user?.id != null) return `u:${req.user.id}`;
  const ip = clientIp(req) || "unknown";
  return `ip:${ip}`;
}

function ensureSweep() {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, b] of buckets) {
      if (b.lastRefill < cutoff) buckets.delete(k);
    }
  }, SWEEP_MS);
  sweepTimer.unref?.();
}

/**
 * @param {object} opts
 * @param {number} opts.capacity      max burst size
 * @param {number} opts.refillPerSec  steady-state rate
 * @param {string} [opts.scope]       namespace so different routes don't share buckets
 */
export function rateLimit({ capacity, refillPerSec, scope = "" }) {
  ensureSweep();
  return function rateLimitMw(req, res, next) {
    const key = `${scope}:${clientKey(req)}`;
    const now = Date.now();
    let b = buckets.get(key);
    if (!b) {
      b = { tokens: capacity, lastRefill: now };
      buckets.set(key, b);
    } else {
      const elapsedSec = (now - b.lastRefill) / 1000;
      if (elapsedSec > 0) {
        b.tokens = Math.min(capacity, b.tokens + elapsedSec * refillPerSec);
        b.lastRefill = now;
      }
    }
    if (b.tokens < 1) {
      const retryAfter = Math.ceil((1 - b.tokens) / refillPerSec);
      res.setHeader("Retry-After", String(retryAfter));
      return res.status(429).json({ error: "rate limited", retryAfter });
    }
    b.tokens -= 1;
    next();
  };
}
