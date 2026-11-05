// Ticketing rules — pure functions, no I/O (unit-tested in
// test/ticketing-rules.test.js). They decide what an employee's portal reply
// means for tickets; the engine (./engine.js) applies the answer.
//
// Three admin-editable phrase lists (ticket_keywords, Ticketing → Settings):
//   ask    the employee is asking the client for information — never opens
//          anything ("please share your MT5 ID", "which account?")
//   close  the work is finished ("done", "resolved") — never opens anything
//          either; tickets are closed by hand, never by a chat reply
//   open   the employee took the request on ("checking", "on it")
// Precedence: ask > close > open, so "done, noted" opens nothing. A message
// that ends with "?" is an ask.
// Matching is case-insensitive, on whole words: "done" matches "Done ✅" but
// not "undone"; a phrase matches only as the same words in the same order.

export const KEYWORD_KINDS = ["open", "close", "ask"];

/** Defaults seeded on first boot; admins edit them afterwards. */
export const DEFAULT_KEYWORDS = {
  open: [
    "checking",
    "on it",
    "looking into it",
    "looking into this",
    "will check",
    "let me check",
    "let us check",
    "we will check",
    "working on it",
    "noted",
    "will do",
    "in process",
    "processing",
  ],
  close: ["done", "resolved", "completed", "closed", "fixed", "sorted", "processed", "ho gaya"],
  ask: [
    "please share",
    "kindly share",
    "share your",
    "please send",
    "kindly send",
    "send me",
    "please provide",
    "kindly provide",
    "can you",
    "could you",
    "need your",
    "what is your",
  ],
};

/** Lower-case, letters/digits only, single spaces: "Done ✅!" → "done". */
export function normalize(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Clean an admin-entered list: trimmed, normalised, no blanks or repeats. */
export function cleanPhrases(raw) {
  const out = [];
  const seen = new Set();
  for (const p of Array.isArray(raw) ? raw : []) {
    const n = normalize(p);
    if (n && n.length <= 60 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function containsPhrase(normalized, phrases) {
  const padded = ` ${normalized} `;
  return phrases.some((p) => p && padded.includes(` ${p} `));
}

/**
 * What a reply means: "ask" | "close" | "open" | null.
 * `lists` holds already-normalised phrases ({ open, close, ask }).
 */
export function classifyReply(text, lists) {
  const raw = String(text ?? "").trim();
  const n = normalize(raw);
  if (!n) return null;
  if (/[?？؟]$/u.test(raw) || containsPhrase(n, lists.ask || [])) return "ask";
  if (containsPhrase(n, lists.close || [])) return "close";
  if (containsPhrase(n, lists.open || [])) return "open";
  return null;
}
