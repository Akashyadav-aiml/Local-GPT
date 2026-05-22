// Centralized client-IP extraction. Express already honors `app.set("trust proxy", N)`
// so `req.ip` is the correct value when behind a known reverse proxy. Raw
// X-Forwarded-For is spoofable when trust-proxy is not configured, so we never
// read it directly outside this module.

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9a-fA-F:]+$/;

export function clientIp(req) {
  const raw = req?.ip || req?.socket?.remoteAddress || null;
  if (!raw) return null;
  // Strip IPv6-mapped IPv4 prefix (::ffff:1.2.3.4 → 1.2.3.4) for cleaner logs.
  const cleaned = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (IPV4.test(cleaned)) return cleaned;
  if (IPV6.test(cleaned)) return cleaned;
  return null;
}
