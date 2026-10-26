// AES-256-GCM for credential field values.
//
// Every value gets its own random 96-bit IV. The additional authenticated
// data binds a ciphertext to the credential it belongs to, so a row copied
// into another credential fails to decrypt instead of leaking.
//
// Key: CREDENTIALS_ENC_KEY = 32 random bytes, base64 (or 64 hex chars).
// Generate with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
// Losing or changing the key makes every stored value unreadable.

import crypto from "node:crypto";

const ALGO = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

let cached = { raw: null, key: null };

/** Parses a key string; throws on anything that isn't exactly 32 bytes. */
export function parseKey(raw) {
  const s = String(raw ?? "").trim();
  if (!s) throw new Error("CREDENTIALS_ENC_KEY is not set");
  const buf = /^[0-9a-fA-F]{64}$/.test(s) ? Buffer.from(s, "hex") : Buffer.from(s, "base64");
  if (buf.length !== 32) {
    throw new Error("CREDENTIALS_ENC_KEY must be 32 bytes (base64 or 64 hex chars)");
  }
  return buf;
}

function envKey() {
  const raw = process.env.CREDENTIALS_ENC_KEY || "";
  if (cached.raw !== raw) cached = { raw, key: parseKey(raw) };
  return cached.key;
}

/** True when a valid key is configured. Never throws. */
export function credentialsKeyConfigured() {
  try {
    envKey();
    return true;
  } catch {
    return false;
  }
}

export function credentialAad(credentialId) {
  return Buffer.from(`credential:${credentialId}`, "utf8");
}

/** @returns {{ ciphertext: Buffer, iv: Buffer, tag: Buffer }} */
export function encryptValue(plain, aad, key = envKey()) {
  const iv = crypto.randomBytes(IV_BYTES);
  const c = crypto.createCipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  c.setAAD(aad);
  const ciphertext = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return { ciphertext, iv, tag: c.getAuthTag() };
}

/** Throws (without echoing any input) if the key, AAD or bytes don't match. */
export function decryptValue({ ciphertext, iv, tag }, aad, key = envKey()) {
  const d = crypto.createDecipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  d.setAAD(aad);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(ciphertext), d.final()]).toString("utf8");
  } catch {
    const e = new Error("credential value could not be decrypted");
    e.code = "credential_decrypt_failed";
    throw e;
  }
}
