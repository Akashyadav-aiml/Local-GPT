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
