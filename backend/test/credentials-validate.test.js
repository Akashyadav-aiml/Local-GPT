import { test } from "node:test";
import assert from "node:assert/strict";

import {
  LIMITS,
  normalizeTotpSecret,
  parseAuthenticatorInput,
  parseCredentialInput,
  parseOtpauthUri,
  parseProjectInput,
} from "../src/credentials/validate.js";

const rejects = (body, field) =>
  assert.throws(() => parseCredentialInput(body), (e) => e.status === 400 && e.field === field);

test("trims, drops wholly empty rows and keeps order", () => {
  const out = parseCredentialInput({
    summary: "  Elvan RDP  ",
    fields: [
      { name: " Username ", value: " admin " },
      { name: "", value: "   " },
      { name: "Host", value: "10.0.0.5" },
    ],
  });
  assert.deepEqual(out, {
    summary: "Elvan RDP",
    fields: [
      { name: "Username", value: "admin", isSecret: false },
      { name: "Host", value: "10.0.0.5", isSecret: false },
    ],
  });
});

test("flags secret-looking names unless the client says otherwise", () => {
  const { fields } = parseCredentialInput({
    summary: "MT5",
    fields: [
      { name: "Master Password", value: "x" },
      { name: "API Key", value: "x" },
      { name: "PIN", value: "x" },
      { name: "Access token", value: "x" },
      { name: "Login", value: "x" },
      { name: "Passphrase", value: "x", isSecret: false },
      { name: "Server", value: "x", isSecret: true },
    ],
  });
  assert.deepEqual(
    fields.map((f) => f.isSecret),
    [true, true, true, true, false, false, true]
  );
});

test("requires a summary and at least one complete field", () => {
  rejects({ summary: "   ", fields: [{ name: "a", value: "b" }] }, "summary");
  rejects({ summary: "x", fields: [{ name: "", value: "" }] }, "fields");
  rejects({ summary: "x" }, "fields");
});

test("rejects half-filled rows instead of silently dropping a value", () => {
  rejects({ summary: "x", fields: [{ name: "Password", value: "" }] }, "fields.0.value");
  rejects({ summary: "x", fields: [{ name: "a", value: "b" }, { name: "", value: "orphan" }] }, "fields.1.name");
});

test("rejects duplicate field names case-insensitively", () => {
  rejects({ summary: "x", fields: [{ name: "Login", value: "a" }, { name: "login ", value: "b" }] }, "fields.1.name");
});

test("enforces length limits", () => {
  rejects({ summary: "s".repeat(LIMITS.summary + 1), fields: [{ name: "a", value: "b" }] }, "summary");
  rejects({ summary: "x", fields: [{ name: "n".repeat(LIMITS.fieldName + 1), value: "b" }] }, "fields.0.name");
  rejects({ summary: "x", fields: [{ name: "a", value: "v".repeat(LIMITS.fieldValue + 1) }] }, "fields.0.value");
  const many = Array.from({ length: LIMITS.fields + 1 }, (_, i) => ({ name: `f${i}`, value: "v" }));
  rejects({ summary: "x", fields: many }, "fields");
});

test("error messages never echo a submitted value", () => {
  const value = "hunter2-very-secret";
  try {
    parseCredentialInput({ summary: "x", fields: [{ name: "", value }] });
    assert.fail("expected a validation error");
  } catch (e) {
    assert.equal(e.message.includes(value), false);
  }
});

test("project input: name required on create, partial on update", () => {
  assert.deepEqual(parseProjectInput({ name: "  CentFX " }), { name: "CentFX" });
  assert.throws(() => parseProjectInput({}), { field: "name" });
  assert.deepEqual(parseProjectInput({ status: "inactive" }, { partial: true }), { status: "inactive" });
  assert.throws(() => parseProjectInput({ status: "archived" }, { partial: true }), { field: "status" });
  assert.throws(() => parseProjectInput({}, { partial: true }), /Nothing to update/);
});

test("project tags are trimmed, de-duplicated and capped", () => {
  assert.deepEqual(parseProjectInput({ tags: [" RMS ", "rms", "", "Bridge"] }, { partial: true }), {
    tags: ["RMS", "Bridge"],
  });
  assert.throws(() => parseProjectInput({ tags: "RMS" }, { partial: true }), { field: "tags" });
  assert.throws(() => parseProjectInput({ tags: ["x".repeat(LIMITS.tag + 1)] }, { partial: true }), { field: "tags" });
  const many = Array.from({ length: LIMITS.tags + 1 }, (_, i) => `t${i}`);
  assert.throws(() => parseProjectInput({ tags: many }, { partial: true }), { field: "tags" });
});

const KEY = "JBSWY3DPEHPK3PXP";

test("setup keys: spaces, dashes, padding and lower case are normalised; bad keys refused", () => {
  assert.equal(normalizeTotpSecret(" jbsw y3dp-ehpk 3pxp== "), KEY);
  const bad = (v, code) => assert.throws(() => normalizeTotpSecret(v), (e) => e.status === 400 && e.code === code);
  bad("", "invalid_input");
  bad("JBSWY3DPEHPK3PX1", "otp_invalid_secret"); // 1 isn't base32
  bad("JBSWY3DPEHPK3PX", "otp_invalid_secret"); // 15 chars: shorter than Google Authenticator accepts
  bad("A".repeat(206), "otp_invalid_secret");
});

test("otpauth links: label, issuer param, settings and defaults", () => {
  assert.deepEqual(parseOtpauthUri(`otpauth://totp/Centroid%20Bridge:Avora?secret=${KEY}&issuer=Centroid`), {
    secret: KEY,
    issuer: "Centroid",
    account: "Avora",
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  });
  const custom = parseOtpauthUri(`otpauth://totp/akash@gmail.com?secret=${KEY.toLowerCase()}&algorithm=sha256&digits=8&period=60`);
  assert.deepEqual(
    [custom.issuer, custom.account, custom.algorithm, custom.digits, custom.period],
    ["", "akash@gmail.com", "SHA256", 8, 60]
  );
  const refused = (uri, code) => assert.throws(() => parseOtpauthUri(uri), (e) => e.status === 400 && e.code === code);
  refused(`otpauth://hotp/X?secret=${KEY}&counter=1`, "otp_hotp_unsupported");
  refused("otpauth-migration://offline?data=CjEKCkhlbGxv", "otp_migration_unsupported");
  refused("https://example.com", "otp_invalid_uri");
  refused(`otpauth://totp/X?secret=${KEY}&digits=4`, "invalid_input");
  refused(`otpauth://totp/X?secret=${KEY}&algorithm=MD5`, "invalid_input");
  refused("otpauth://totp/X", "invalid_input");
});

test("authenticator input: create from a key or a link; update never takes the link's name", () => {
  assert.deepEqual(parseAuthenticatorInput({ name: " 4XBO ", account: " admin ", secret: KEY }), {
    key: { secret: KEY, issuer: "", algorithm: "SHA1", digits: 6, period: 30 },
    account: "admin",
    name: "4XBO",
    sectionId: null,
  });
  const fromLink = parseAuthenticatorInput({ uri: `otpauth://totp/Centroid:Avora?secret=${KEY}` });
  assert.equal(fromLink.name, "Centroid");
  assert.equal(fromLink.account, "Avora");
  assert.equal(fromLink.key.issuer, "Centroid");

  assert.throws(() => parseAuthenticatorInput({ secret: KEY }), (e) => e.field === "name");
  assert.throws(() => parseAuthenticatorInput({ name: "x" }), (e) => e.field === "secret");

  assert.deepEqual(parseAuthenticatorInput({ name: "Renamed" }, { partial: true }), { name: "Renamed" });
  const replaced = parseAuthenticatorInput({ uri: `otpauth://totp/Other:someone?secret=${KEY}` }, { partial: true });
  assert.deepEqual(Object.keys(replaced), ["key"]);
  assert.throws(() => parseAuthenticatorInput({}, { partial: true }), (e) => e.status === 400);
});
