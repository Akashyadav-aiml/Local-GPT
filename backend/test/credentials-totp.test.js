import { test } from "node:test";
import assert from "node:assert/strict";

import { base32Decode, base32Encode, hotp, otpauthUrl, totpCodes, verifyTotp } from "../src/credentials/totp.js";

// RFC 6238 appendix B, SHA-1 seed.
const SEED = Buffer.from("12345678901234567890", "ascii");

test("matches the RFC 6238 SHA-1 test vectors", () => {
  for (const [seconds, expected] of [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ]) {
    assert.equal(hotp(SEED, Math.floor(seconds / 30), 8), expected, `t=${seconds}`);
  }
});

test("matches the RFC 6238 SHA-256 and SHA-512 test vectors", () => {
  const seed256 = Buffer.from("12345678901234567890123456789012", "ascii");
  const seed512 = Buffer.from("1234567890".repeat(6) + "1234", "ascii");
  for (const [seconds, s256, s512] of [
    [59, "46119246", "90693936"],
    [1111111109, "68084774", "25091201"],
    [1234567890, "91819424", "93441116"],
    [20000000000, "77737706", "47863826"],
  ]) {
    const nowMs = seconds * 1000;
    assert.equal(totpCodes(seed256, { nowMs, digits: 8, algorithm: "SHA256" }).code, s256, `sha256 t=${seconds}`);
    assert.equal(totpCodes(seed512, { nowMs, digits: 8, algorithm: "SHA512" }).code, s512, `sha512 t=${seconds}`);
  }
});

test("totpCodes gives the current code, the next one and when it expires", () => {
  const nowMs = 1_800_000_012_345;
  const step = Math.floor(nowMs / 30_000);
  assert.deepEqual(totpCodes(SEED, { nowMs }), {
    code: hotp(SEED, step),
    next: hotp(SEED, step + 1),
    expiresAt: (step + 1) * 30_000,
  });
  const slow = totpCodes(SEED, { nowMs, period: 60, digits: 7 });
  assert.equal(slow.code, hotp(SEED, Math.floor(nowMs / 60_000), 7));
  assert.equal(slow.expiresAt % 60_000, 0);
  assert.ok(slow.expiresAt > nowMs && slow.expiresAt - nowMs <= 60_000);
});

test("base32 round-trips and matches RFC 4648", () => {
  assert.equal(base32Encode(Buffer.from("foobar")), "MZXW6YTBOI");
  assert.deepEqual(base32Decode("mzxw 6ytb oi=="), Buffer.from("foobar"));
  assert.throws(() => base32Decode("not!base32"));
});

test("accepts the current step and ±1, refuses replays and other steps", () => {
  const now = 1_800_000_000_000;
  const step = Math.floor(now / 30_000);
  const code = hotp(SEED, step);
  assert.equal(verifyTotp(SEED, code, { nowMs: now }), step);
  assert.equal(verifyTotp(SEED, hotp(SEED, step - 1), { nowMs: now }), step - 1);
  assert.equal(verifyTotp(SEED, hotp(SEED, step + 1), { nowMs: now }), step + 1);
  assert.equal(verifyTotp(SEED, hotp(SEED, step + 2), { nowMs: now }), null);
  assert.equal(verifyTotp(SEED, code, { nowMs: now, lastStep: step }), null, "same code twice");
  assert.equal(verifyTotp(SEED, "12345", { nowMs: now }), null);
  assert.equal(verifyTotp(SEED, "abcdef", { nowMs: now }), null);
});

test("otpauth URL carries issuer, account and the base32 secret", () => {
  const u = new URL(otpauthUrl({ secret: Buffer.from("foobar"), account: "akash", issuer: "4XBO Credentials" }));
  assert.equal(u.protocol, "otpauth:");
  assert.equal(u.host, "totp");
  assert.equal(decodeURIComponent(u.pathname), "/4XBO Credentials:akash");
  assert.equal(u.searchParams.get("secret"), "MZXW6YTBOI");
  assert.equal(u.searchParams.get("issuer"), "4XBO Credentials");
});
