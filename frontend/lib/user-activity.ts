// Real input on the portal (pointer, keys, touch, scroll, focus, coming back to
// the tab), reported to the server so coworkers see someone who walked away as
// Inactive after PRESENCE_IDLE_MS while their Online/Offline toggle stays on
// (backend/src/presence/idle.js). Never touches the toggle or notifications.

// A page load is the user opening the portal: count it as input.
let lastInputAt = Date.now();

/** Ms since the last real input in this tab. Sent in the socket handshake. */
export function msSinceInput(): number {
  return Math.max(0, Date.now() - lastInputAt);
}

// Report at most this often while the user keeps working. The first input
// after a quieter spell goes out at once, so an idle user shows online again
// on their first mouse move.
const REPORT_EVERY_MS = 30_000;

const INPUT_EVENTS = ["pointermove", "pointerdown", "keydown", "wheel", "touchstart", "scroll"] as const;

/**
 * Start reporting input through `report` (emits `presence:activity`).
 * Returns the cleanup. Mount once for the signed-in user.
 */
export function startActivityReporting(report: () => void): () => void {
  let lastReportAt = 0;
  const onInput = () => {
    const now = Date.now();
    lastInputAt = now;
    if (now - lastReportAt >= REPORT_EVERY_MS) {
      lastReportAt = now;
      report();
    }
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") onInput();
  };
  const opts: AddEventListenerOptions = { passive: true, capture: true };
  for (const e of INPUT_EVENTS) window.addEventListener(e, onInput, opts);
  window.addEventListener("focus", onInput);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    for (const e of INPUT_EVENTS) window.removeEventListener(e, onInput, opts);
    window.removeEventListener("focus", onInput);
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
