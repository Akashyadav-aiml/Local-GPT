import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import { credentialAad, decryptValue, encryptValue, parseKey } from "../src/credentials/crypto.js";

const key = crypto.randomBytes(32);
const secret = "Sup3r$ecret-pässwörd 🔑";

test("round-trips unicode values", () => {
  const box = encryptValue(secret, credentialAad(7), key);
  assert.equal(decryptValue(box, credentialAad(7), key), secret);
});

test("never reuses an IV and never stores the plaintext", () => {
  const a = encryptValue(secret, credentialAad(1), key);
  const b = encryptValue(secret, credentialAad(1), key);
  assert.equal(a.iv.length, 12);
  assert.equal(a.tag.length, 16);
  assert.notDeepEqual(a.iv, b.iv);
  assert.notDeepEqual(a.ciphertext, b.ciphertext);
  assert.equal(a.ciphertext.includes(Buffer.from(secret, "utf8")), false);
});

test("refuses a value moved to another credential", () => {
  const box = encryptValue(secret, credentialAad(1), key);
  assert.throws(() => decryptValue(box, credentialAad(2), key), { code: "credential_decrypt_failed" });
});

test("refuses tampered ciphertext, tag or a different key", () => {
  const box = encryptValue(secret, credentialAad(1), key);
  const flipped = Buffer.from(box.ciphertext);
  flipped[0] ^= 0xff;
  const badTag = Buffer.from(box.tag);
  badTag[0] ^= 0xff;
  for (const [b, k] of [
    [{ ...box, ciphertext: flipped }, key],
    [{ ...box, tag: badTag }, key],
    [box, crypto.randomBytes(32)],
  ]) {
    assert.throws(
      () => decryptValue(b, credentialAad(1), k),
      (e) => e.code === "credential_decrypt_failed" && !e.message.includes(secret)
    );
  }
});

test("accepts exactly 32-byte keys in base64 or hex", () => {
  const raw = crypto.randomBytes(32);
  assert.deepEqual(parseKey(raw.toString("base64")), raw);
  assert.deepEqual(parseKey(raw.toString("hex")), raw);
  assert.throws(() => parseKey(""), /not set/);
  assert.throws(() => parseKey(crypto.randomBytes(16).toString("base64")), /32 bytes/);
  assert.throws(() => parseKey("not a key"), /32 bytes/);
});
