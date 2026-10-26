import { test } from "node:test";
import assert from "node:assert/strict";

import { buildCredentialsPdf, toWinAnsi } from "../src/credentials/export-pdf.js";

test("keeps Latin-1 and common punctuation, flags what the PDF fonts can't draw", () => {
  assert.deepEqual(toWinAnsi("Pässwörd – €5 “ok”"), { text: "Pässwörd – €5 “ok”", lossy: false });
  assert.deepEqual(toWinAnsi("key ✓ हिं"), { text: "key ? ???", lossy: true }, "one ? per code point");
  assert.deepEqual(toWinAnsi("a\tb"), { text: "a    b", lossy: false });
});

test("produces an AES-256 encrypted PDF with no readable secret", async () => {
  const secret = "Hunter2!Never-Plain";
  const pdf = await buildCredentialsPdf({
    groups: [
      {
        project: { name: "CentFX", status: "active", tags: ["RMS"] },
        credentials: [{ summary: "MT5 Manager", fields: [{ name: "Password", value: secret }] }],
      },
    ],
    scopeLabel: "All active projects",
    exportedBy: "akash",
    password: "Open-This-PDF-1",
  });
  const raw = pdf.toString("latin1");
  assert.ok(raw.startsWith("%PDF-1.7"));
  assert.match(raw, /\/Encrypt/);
  assert.match(raw, /\/V 5/);
  assert.equal(pdf.includes(Buffer.from(secret)), false);
  assert.equal(pdf.includes(Buffer.from("MT5 Manager")), false, "titles are encrypted too");
});

test("an empty export still builds", async () => {
  const pdf = await buildCredentialsPdf({ groups: [], scopeLabel: "All active projects", exportedBy: "a", password: "12345678" });
  assert.ok(pdf.length > 500);
});
