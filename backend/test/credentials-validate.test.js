import { test } from "node:test";
import assert from "node:assert/strict";

import { LIMITS, parseCredentialInput, parseProjectInput } from "../src/credentials/validate.js";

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
