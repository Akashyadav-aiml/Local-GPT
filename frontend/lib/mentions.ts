// Shared helpers for teammate @mentions inside Internal Notes.
//
// Scope: this module is ONLY used by the internal-notes surface
// (CollabNotes in ContactInfoPanel). It has nothing to do with the
// WhatsApp message composer or the WhatsApp-participant `@<digits>`
// mention rendering in ChatPanel — that path is untouched.
//
// Mention model: while composing, a teammate is referenced as a contiguous
// `@<query>` token (no internal whitespace) sitting immediately before the
// caret. On selection we insert `@<DisplayName> ` (display names may contain
// spaces) and record a { userId, displayName } entry. We do NOT track fragile
// character offsets: on submit we reconcile the recorded mentions against the
// final text, keeping only those whose `@<DisplayName>` substring still exists.
// That naturally drops a mention the user deleted before saving.

// A tracked mention. `userId` is set only for portal teammates (Internal
// Notes); WhatsApp group-participant mentions have no portal account, so it's
// optional. `jid` is the WhatsApp participant JID — present for group-member
// mentions and used to attach real WhatsApp mention metadata on send.
// `displayName` is always the inserted @name.
export type MentionUser = { userId?: number; displayName: string; jid?: string };

/** Active `@token` query immediately preceding the caret, or null. */
export function getActiveMentionQuery(
  value: string,
  caret: number
): { query: string; start: number } | null {
  if (caret < 1) return null;
  const upto = value.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  // The `@` must start the text or follow whitespace/newline — so an email
  // address (foo@bar) or a mid-word `@` never triggers the picker.
  const prev = at > 0 ? value[at - 1] : "";
  if (prev && !/\s/.test(prev)) return null;
  const query = upto.slice(at + 1);
  // Token ends at the first whitespace; a still-open query has none yet.
  if (/\s/.test(query)) return null;
  if (query.length > 40) return null;
  return { query, start: at };
}

/**
 * Replace the active `@query` token with `@<DisplayName> ` and return the new
 * text + caret position (placed after the inserted trailing space).
 */
export function applyMention(
  value: string,
  token: { start: number; caret: number },
  user: MentionUser
): { text: string; caret: number } {
  const before = value.slice(0, token.start);
  const after = value.slice(token.caret);
  const insert = `@${user.displayName} `;
  const text = before + insert + after;
  return { text, caret: (before + insert).length };
}

/**
 * Keep only the mentions whose `@<DisplayName>` substring still appears in the
 * final composed text, de-duped by userId. Submit-time sanitization mirrored
 * (and re-validated) server-side.
 */
export function reconcileMentions(
  text: string,
  tracked: MentionUser[]
): MentionUser[] {
  const out: MentionUser[] = [];
  const seen = new Set<number>();
  for (const m of tracked) {
    if (seen.has(m.userId)) continue;
    if (text.includes(`@${m.displayName}`)) {
      // Preserve `jid` through reconciliation. WhatsApp participant mentions
      // carry the participant JID (set in ChatPanel.selectMention); the send
      // path filters on `m.jid` to build the outbound `mentions:[{jid,name}]`
      // payload, so dropping it here made every WhatsApp mention lose its JID
      // (composer text shipped un-rewritten, e.g. "@+161843595186221"). Internal
      // Notes mentions have no jid, so this stays `undefined` for them — their
      // userId-keyed flow is unaffected.
      out.push({ userId: m.userId, displayName: m.displayName, jid: m.jid });
      seen.add(m.userId);
    }
  }
  return out;
}

/** Escape a string for safe use inside a RegExp character sequence. */
export function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
