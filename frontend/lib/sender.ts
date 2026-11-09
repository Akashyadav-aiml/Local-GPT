// Centralized sender-JID resolution for WhatsApp surfaces.
//
// Rejects:
//   * non-phone JIDs (@g.us, @newsletter, @broadcast, @lid, @bot)
//   * WhatsApp internal namespace (120363*  → groups / communities /
//     newsletters / broadcasts; never a personal number)
//   * digit strings outside the E.164 length window (8–15)
//
// Falls back to a stable "WhatsApp System" label when nothing usable
// exists — better than leaking a raw 18-digit JID into the UI.

/**
 * True only when `jid` is the standard 1-on-1 `<phone>@s.whatsapp.net`
 * shape with a phone-shaped local part. Anything else is some flavor of
 * group / community / bot ID and must NOT be formatted as a phone.
 */
export function isProbablePhone(jid: string | null | undefined): boolean {
  if (!jid) return false;
  const idx = jid.indexOf("@");
  if (idx < 0) {
    // Bare digits (rare in our pipeline but defensible) — accept only if
    // it falls inside the E.164 window and isn't the WA internal range.
    return /^\d+$/.test(jid) && jid.length >= 8 && jid.length <= 15 && !jid.startsWith("120363");
  }
  const localPart = jid.slice(0, idx);
  const domain = jid.slice(idx + 1);
  if (domain !== "s.whatsapp.net" && domain !== "c.us") return false;
  if (!/^\d+$/.test(localPart)) return false;
  if (localPart.length < 8 || localPart.length > 15) return false;
  // 120363xxxxxxx is WhatsApp's reserved namespace for groups, communities,
  // newsletters, and broadcast lists. Even when these arrive with an
  // @s.whatsapp.net domain (rare but observed in newsletter/community
  // events) they are NOT phones.
  if (localPart.startsWith("120363")) return false;
  return true;
}

/**
 * Render a phone-shaped JID or digit string as a WhatsApp-Web style
 * number ("+91 98 20 883125", "+1 415 555 0123"). Returns "" if the input
 * isn't phone-shaped.
 *
 * The caller is responsible for passing a JID that `isProbablePhone`
 * approved — passing arbitrary digits will still return a "+xxx" form,
 * which is correct behavior for the chat-list COALESCE fallback that
 * already pre-filters to @s.whatsapp.net.
 */
export function formatPhoneNumber(input: string | null | undefined): string {
  if (!input) return "";
  const digits = input.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return "";
  if (digits.startsWith("120363")) return "";

  // India — country code 91, 10-digit national number → 12 total.
  if (digits.length === 12 && digits.startsWith("91")) {
    return `+${digits.slice(0, 2)} ${digits.slice(2, 4)} ${digits.slice(4, 6)} ${digits.slice(6)}`;
  }
  // US/Canada — country code 1, 10-digit national number → 11 total.
  if (digits.length === 11 && digits.startsWith("1")) {
    return `+${digits.slice(0, 1)} ${digits.slice(1, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  // Generic E.164: group into +CC NNN NNN NNNN-ish. Bare numbers stay
  // readable without faking a country-specific layout we can't validate.
  const grouped = digits.replace(
    /^(\d{1,3})(\d{2,4})(\d{2,4})(\d+)?/,
    (_m, cc, a, b, c) => `+${cc} ${a} ${b}${c ? " " + c : ""}`
  );
  return grouped === digits ? `+${digits}` : grouped;
}

export type SenderLabel = {
  phone: string | null;
  name: string | null;
  /** True when no phone + no name + JID is a WhatsApp system namespace. */
  system: boolean;
};

/**
 * Resolve the header label for an incoming group message bubble — and
 * any other surface that needs to identify the sender behind a JID.
 *
 * Priority (matches the product spec):
 *   1. saved contact display name (`senderName` — frozen at ingest)
 *   2. pushName (Baileys-captured at message time)
 *   3. formatted real phone (when JID is `<phone>@s.whatsapp.net`)
 *   4. "WhatsApp System" (group/community/newsletter/broadcast/bot)
 *
 * Returns BOTH phone + name when both exist so the caller can render
 * "+91 98 20 883125  ~Aayush Pandey" like WhatsApp Web does.
 */
export function senderDisplayLabel(
  jid: string | null | undefined,
  savedName: string | null | undefined,
  pushName: string | null | undefined,
): SenderLabel {
  const name = (savedName || pushName || "").trim() || null;
  const phone = isProbablePhone(jid) ? formatPhoneNumber(jid!.split("@")[0]) : null;

  if (!phone && !name) {
    // Last-resort fallback chain when the backend resolution produced no
    // saved name / push_name / verified_name / notify / formatted phone.
    //
    // WhatsApp anonymizes group participants behind LID aliases
    // (`<digits>@lid`). The same LID is stable per participant per
    // session, so surfacing it as a number-shaped identifier still lets
    // the user distinguish senders ("the +1234567890123 person again")
    // — better than no header at all. Pattern matches the user's spec
    // priority: phone-fallback when nothing else is available.
    //
    // BUT NEVER fall back for WhatsApp-internal namespaces:
    //   * `@g.us` group ids
    //   * `120363*` community / newsletter / broadcast ids
    //   * `@broadcast` / `@newsletter` domains
    // Those IDs are not participants — surfacing them as `+<digits>`
    // would render a meaningless 18-digit "phone".
    if (jid) {
      const at = jid.indexOf("@");
      const localPart = at >= 0 ? jid.slice(0, at) : jid;
      const domain = at >= 0 ? jid.slice(at + 1) : "";
      const isDigits = /^\d+$/.test(localPart);
      // WhatsApp's reserved internal namespace — group / community /
      // newsletter / broadcast ids — never a real participant.
      const isInternalNamespace =
        localPart.startsWith("120363") ||
        domain === "g.us" ||
        domain === "broadcast" ||
        domain === "newsletter";
      // Accept any digit-only participant JID (with reasonable length).
      // Covers:
      //   * `<phone>@s.whatsapp.net` rows where length > 15 made
      //     `isProbablePhone` reject the JID (newer WA LID-shaped phone JIDs
      //     are 18-19 digits and slip past the phone formatter above).
      //   * `<digits>@lid` anonymous group-participant aliases.
      //   * `<phone>@c.us` legacy 1-on-1 JIDs that lost their formatter path.
      // Lower bound 8 = shortest legal E.164 length. No upper bound so 18-19
      // digit LID-shaped identifiers still surface as `+<digits>`.
      if (isDigits && !isInternalNamespace && localPart.length >= 8) {
        return { phone: `+${localPart}`, name: null, system: false };
      }
    }
    // True absolute-no-data path. Returns `name: null` so the bubble
    // header guard at ChatPanel.tsx (`savedSender || phone || name`)
    // falls through and hides the header entirely — never renders a
    // raw group id / internal namespace id / "Unknown" placeholder.
    // `system: true` is preserved so `senderSingleLine` (chat-list /
    // topbar) still falls through to its "WhatsApp System" string
    // fallback — those surfaces need a non-empty label.
    return { phone: null, name: null, system: true };
  }
  return { phone, name, system: false };
}

/**
 * Short, single-line label suitable for chat-list rows + topbar headers.
 * Prefers saved name, then a formatted phone, then "WhatsApp System".
 * Never returns a raw JID.
 */
export function senderSingleLine(
  jid: string | null | undefined,
  savedName: string | null | undefined,
  pushName: string | null | undefined,
): string {
  const r = senderDisplayLabel(jid, savedName, pushName);
  if (r.name && !r.system) return r.name;
  if (r.phone) return r.phone;
  return r.name || "WhatsApp System";
}

/**
 * Initials/letters shown inside the avatar disc when no profile picture
 * is available. Rules (per product spec):
 *
 *   * Real name (e.g. "Aayush Pandey") → first letter of first two words.
 *   * Phone-only label (e.g. "+91 98 20 883125" or "919820883125") →
 *     last two digits ("25").
 *   * "WhatsApp System" / "WhatsApp Group" → first letter of each word ("WS"/"WG").
 *   * Empty / null → "?".
 *
 * NEVER returns a long raw JID — the caller can hand in `chat.name`
 * directly without sanitizing first.
 */
export function chatInitials(label: string | null | undefined): string {
  const raw = (label || "").trim();
  if (!raw) return "?";
  // Strip a leading "+" so phone numbers fall through to the digit branch.
  const cleaned = raw.replace(/^\+/, "").trim();
  if (!cleaned) return "?";
  // All digits + spaces → phone number. Take last two digits.
  if (/^[\d\s]+$/.test(cleaned)) {
    const digits = cleaned.replace(/\s+/g, "");
    return digits.slice(-2) || "?";
  }
  // Otherwise initials of the first two whitespace-split tokens.
  const parts = cleaned.split(/\s+/).filter(Boolean);
  const ini = ((parts[0]?.[0] || "") + (parts[1]?.[0] || "")).toUpperCase();
  return ini || "?";
}

/**
 * True when a mention token is the company's own number: either the token is
 * the phone digits, or the server resolved it (e.g. from the company's LID)
 * to that phone. WhatsApp shows such a tag as "@You".
 */
export function isSelfMention(
  digits: string,
  resolvedPhone: string | null | undefined,
  selfDigits: string | null | undefined,
): boolean {
  if (!selfDigits) return false;
  if (digits === selfDigits) return true;
  return !!resolvedPhone && resolvedPhone.replace(/\D/g, "") === selfDigits;
}

/**
 * Pure-string pass that rewrites WhatsApp mention tokens ("@<digits>")
 * into a display form. When the optional `mentions` array is supplied
 * (server-resolved contact rows keyed by digit string), the resolved
 * contact name wins; otherwise the function falls back to a formatted
 * phone. Backward-compatible: old callers that pass only `text` get the
 * phone-only behavior unchanged.
 *
 * Per-token priority (mirrors db.js getMessages.mentions COALESCE):
 *   0. the company's own number (`selfDigits`) → "@You"
 *   1. mentions[digits].name             → "@<Name>"
 *      (custom_name → saved → push_name → verified_name → notify)
 *   2. mentions[digits].phone            → "@+<real phone>"
 *      (real phone from a contact row; must beat formatPhoneNumber
 *       below because `digits` may be a LID alias not a real phone)
 *   3. formatPhoneNumber(digits)         → "@+CC NN NN NNNN"
 *      (last-resort cosmetic format when no mentions row matched)
 *   4. 8+ digits, not 120363* namespace  → "@+<digits>"
 *   5. otherwise                         → "@<digits>" verbatim
 */
export function renderMentionedText(
  text: string | null | undefined,
  mentions?: Array<{ digits: string; name: string | null; phone?: string | null }>,
  selfDigits?: string | null,
): string {
  if (!text) return "";
  return text.replace(/@(\d{8,15})\b/g, (raw, digits) => {
    if (digits.startsWith("120363")) return raw;
    const resolved = mentions?.find((x) => x.digits === digits);
    if (isSelfMention(digits, resolved?.phone, selfDigits)) return "@You";
    if (resolved?.name) return `@${resolved.name}`;
    if (resolved?.phone) return `@${resolved.phone}`;
    const formatted = formatPhoneNumber(digits);
    if (formatted) return `@${formatted}`;
    return `@+${digits}`;
  });
}

/**
 * Splits a "@<digits> rest..." body into its mention digits + remainder.
 * Returns mentionDigits=null when no leading mention OR when the digits
 * fall in WA's reserved 120363* namespace (groups/communities/etc).
 * Pure string op — no contact lookup, no JSX. Caller decides how to
 * render the extracted mention (typically as a sender-label header line).
 */
export function splitLeadingMention(text: string | null | undefined): {
  mentionDigits: string | null;
  remainder: string;
} {
  if (!text) return { mentionDigits: null, remainder: "" };
  const m = text.match(/^@(\d{8,15})\b\s*/);
  if (!m) return { mentionDigits: null, remainder: text };
  const digits = m[1];
  if (digits.startsWith("120363")) return { mentionDigits: null, remainder: text };
  return { mentionDigits: digits, remainder: text.slice(m[0].length) };
}

const MEDIA_ICONS: Record<string, [string, string]> = {
  image: ["📷", "Photo"],
  video: ["🎥", "Video"],
  document: ["📄", "Document"],
  // Voice notes and inbound audio attachments both surface as 🎙 — the
  // portal only sends voice notes today and inbound non-voice audio is
  // rare; keeping a single icon keeps chat-list rows visually consistent.
  audio: ["🎙", "Voice message"],
  sticker: ["", "Sticker"],
  voice: ["🎙", "Voice message"],
};

/**
 * Replace the backend's "[image]"/"[video]"/etc. placeholder marker with
 * a WhatsApp-style emoji preview. Caption present → "📷 caption text";
 * caption absent → "📷 Photo". Pure string op; passes non-marker text
 * through unchanged so plain text bodies are untouched.
 *
 * Backend writes the bracketed marker form in sessionManager._normalize +
 * bumpChatFromMessage; the frontend transforms at render time so no
 * persistence change is required.
 *
 * Also handles the inbound-voice quoted-preview literal "[voice message]"
 * (with a space inside the brackets) sessionManager writes for replies to
 * a voice note.
 */
export function prettifyMediaMarker(text: string): string {
  if (!text) return text;
  if (text === "[pinned a message]") return "📌 Pinned a message";
  // Special-case the literal "[voice message]" form that sessionManager
  // writes for quoted-preview of inbound voice notes — bracketed text
  // with an internal space so the generic regex below would skip it.
  if (/^\[voice message\]\s*([\s\S]*)$/i.test(text)) {
    const rest = text.replace(/^\[voice message\]\s*/i, "").trim();
    return rest ? `🎙 ${rest}` : "🎙 Voice message";
  }
  const m = text.match(/^\[(image|video|document|audio|sticker|voice)\]\s*([\s\S]*)$/);
  if (!m) return text;
  const [, type, rest] = m;
  const [icon, label] = MEDIA_ICONS[type] || ["", type];
  const body = rest.trim() || label;
  return icon ? `${icon} ${body}` : body;
}

/**
 * Single source of truth for "Sender: <text>" / "You: <text>" preview
 * rendering. Used by the chat-list rows, the chat-panel header subtitle,
 * and any future surface that needs the same WhatsApp one-liner shape.
 * Reuses renderMentionedText so "@<digits>" tokens resolve to "@<Name>"
 * when the caller supplies a mentions[] array, then runs the result
 * through prettifyMediaMarker so "[image]"/"[video]" markers surface as
 * the WhatsApp emoji form.
 *
 *   group + known sender → "<Sender>: <text>"
 *   own outbound         → "You: <text>"
 *   else                 → "<text>"
 *
 * Empty input → empty string. Pure function. No state, no fetch.
 */
export function formatMessagePreview(
  opts: {
    lastMessage?: string | null;
    lastMentions?: Array<{ digits: string; name: string | null; phone?: string | null }>;
    lastFromMe?: boolean;
    isGroup?: boolean;
    lastSenderName?: string | null;
  },
  selfDigits?: string | null,
): string {
  const withMentions = renderMentionedText(opts.lastMessage || "", opts.lastMentions, selfDigits);
  const body = prettifyMediaMarker(withMentions);
  if (!body) return "";
  if (opts.lastFromMe) return `You: ${body}`;
  if (opts.isGroup && opts.lastSenderName) return `${opts.lastSenderName}: ${body}`;
  return body;
}

/**
 * Soft fallback for chat row names supplied by older backend rows where
 * the display_name COALESCE landed on the raw JID. Strips the domain and
 * formats the local part as a phone if it qualifies; otherwise returns
 * "WhatsApp System".
 */
export function prettyChatName(raw: string | null | undefined): string {
  if (!raw) return "";
  if (!raw.includes("@")) return raw;
  const [local, domain] = raw.split("@");
  if (domain === "g.us") {
    // Group with no subject set — never render the raw group id.
    return "WhatsApp Group";
  }
  if (/^\d+$/.test(local) && isProbablePhone(local)) {
    return formatPhoneNumber(local) || "WhatsApp System";
  }
  return "WhatsApp System";
}
