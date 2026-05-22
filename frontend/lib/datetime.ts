// Shared date/time formatters for chat surfaces (bubbles, chat list,
// quoted/replied previews). One module so a future change to the
// WhatsApp-Web display contract (e.g. swap "9:21 AM" for "9.21 am")
// touches one file instead of N call sites.
//
// All formatters honor the BROWSER's local timezone via the platform
// `toLocaleDateString` / `toLocaleTimeString` defaults. The stored
// epoch-ms timestamp on the message row is never mutated.

/** True when `ts` is a positive finite millisecond timestamp. */
export function isValidTs(ts: unknown): ts is number {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0;
}

/**
 * Message bubble time. WhatsApp-Web style 12-hour AM/PM.
 *
 *   23:50  →  11:50 PM
 *   09:21  →  9:21 AM
 *   12:00  →  12:00 PM
 *   00:00  →  12:00 AM
 *
 * Returns "" for null/undefined/invalid input so callers can guard with
 * `time && <span>{time}</span>` without a runtime crash on a malformed
 * row from an old migration.
 */
export function formatMessageTime(ts: unknown): string {
  if (!isValidTs(ts)) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

/**
 * Centered date pill label between message groups.
 *
 *   today        → "TODAY"
 *   yesterday    → "YESTERDAY"
 *   anything else → "22 JANUARY 2015" (uppercase, locale-formatted)
 *
 * Returns "" for invalid timestamps so the caller can suppress an empty
 * pill rather than rendering a blank badge.
 */
export function formatDateSeparator(ts: unknown): string {
  if (!isValidTs(ts)) return "";
  const d = new Date(ts);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  if (sameDay(d, today)) return "TODAY";
  if (sameDay(d, yest)) return "YESTERDAY";
  return d
    .toLocaleDateString(undefined, {
      day: "2-digit",
      month: "long",
      year: "numeric",
    })
    .toUpperCase();
}
