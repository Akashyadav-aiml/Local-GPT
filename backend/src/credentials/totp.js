// Time-based one-time passwords (RFC 6238: HMAC-SHA1, 30 s steps, 6 digits),
// the format Google Authenticator, Microsoft Authenticator, Authy and 1Password
// all read from an otpauth:// QR code.

import crypto from "node:crypto";

const STEP_SECONDS = 30;
const DIGITS = 6;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/[\s=]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("invalid base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 20 random bytes: the RFC 4226 recommended secret length for SHA-1. */
export function generateSecret() {
  return crypto.randomBytes(20);
}

export function timeStep(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000 / STEP_SECONDS);
}

/** HOTP value for one counter (RFC 4226 §5.3), zero-padded to `digits`. */
export function hotp(secret, counter, digits = DIGITS, algorithm = "sha1") {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac(algorithm, secret).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(bin).padStart(digits, "0");
}

/**
 * The code an authenticator app shows for `secret` at `nowMs` (RFC 6238),
 * plus the next one and when the current one stops being shown.
 * `algorithm` is SHA1 | SHA256 | SHA512, as written in otpauth:// links.
 */
export function totpCodes(secret, { nowMs = Date.now(), period = STEP_SECONDS, digits = DIGITS, algorithm = "SHA1" } = {}) {
  const algo = algorithm.toLowerCase();
  const step = Math.floor(nowMs / 1000 / period);
  return {
    code: hotp(secret, step, digits, algo),
    next: hotp(secret, step + 1, digits, algo),
    expiresAt: (step + 1) * period * 1000,
  };
}

/**
 * Checks `code` against the current step and one step either side (clock
 * drift). Steps at or before `lastStep` are refused so a code can't be used
 * twice. Returns the matching step, or null.
 */
export function verifyTotp(secret, code, { nowMs = Date.now(), lastStep = -1, window = 1 } = {}) {
  const c = String(code ?? "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  const now = timeStep(nowMs);
  for (let s = now - window; s <= now + window; s++) {
    if (s <= lastStep) continue;
    const expected = Buffer.from(hotp(secret, s));
    if (crypto.timingSafeEqual(expected, Buffer.from(c))) return s;
  }
  return null;
}

export function otpauthUrl({ secret, account, issuer }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: base32Encode(secret),
    issuer,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params}`;
}
