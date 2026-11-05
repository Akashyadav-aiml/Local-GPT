// What an employee's portal reply means for tickets (src/ticketing/rules.js).

import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_KEYWORDS, classifyReply, cleanPhrases, normalize } from "../src/ticketing/rules.js";

const lists = {
  open: cleanPhrases(DEFAULT_KEYWORDS.open),
  close: cleanPhrases(DEFAULT_KEYWORDS.close),
  ask: cleanPhrases(DEFAULT_KEYWORDS.ask),
};
const kind = (text) => classifyReply(text, lists);

describe("classifyReply", () => {
  test("acknowledgements open, whatever the case or punctuation", () => {
    for (const t of ["checking", "Checking.", "CHECKING 👍", "Ok, let me check", "On it!", "noted, will do"]) {
      assert.equal(kind(t), "open", t);
    }
  });

  test("finished work is a close phrase (it never opens a ticket; closing is by hand)", () => {
    for (const t of ["done", "Done ✅", "It's resolved now", "Your account is completed", "ho gaya"]) {
      assert.equal(kind(t), "close", t);
    }
  });

  test("asking for information is an ask, whatever else it says", () => {
    for (const t of [
      "Please share your MT5 ID",
      "checking, please share your email",
      "Can you send a screenshot",
      "Which account?",
      "Have you done the deposit?",
      "checking?",
    ]) {
      assert.equal(kind(t), "ask", t);
    }
  });

  test("whole words only, and ordinary chat means nothing", () => {
    for (const t of ["undone", "rechecking", "hello", "thanks", "ok", "", "   ", "👍"]) {
      assert.equal(kind(t), null, JSON.stringify(t));
    }
  });

  test("close beats open in one message, so \"checked and done\" opens nothing", () => {
    assert.equal(kind("checked and done"), "close");
  });

  test("the lists drive it: an empty list matches nothing", () => {
    assert.equal(classifyReply("checking", { open: [], close: [], ask: [] }), null);
    assert.equal(classifyReply("dekh raha hu", { ...lists, open: [...lists.open, "dekh raha"] }), "open");
  });
});

describe("phrase lists", () => {
  test("admin input is normalised, de-duplicated and blanks dropped", () => {
    assert.deepEqual(cleanPhrases(["  Checking! ", "checking", "", "On   it", null, "x".repeat(61)]), ["checking", "on it"]);
    assert.equal(normalize("Done ✅!!"), "done");
  });
});
