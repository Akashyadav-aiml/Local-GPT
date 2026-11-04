// Idle presence: what coworkers see, separate from the Online/Offline toggle.
//
// The toggle (a `manual` presence-log row) decides notification delivery and
// never changes here. This tracker only drives `user_presence.status`, which
// the Employees list and admin presence page show:
//
//   toggle OFF                         → offline (a reconnect or input never
//                                        brings it back; only the toggle does)
//   toggle ON, input in the last N min → online
//   toggle ON, no input for N min      → away, shown as "Inactive" (source
//                                        "idle"), while the tab/app stays
//                                        connected and alerts and pushes keep
//                                        arriving
//   toggle ON, any input again         → online (source "activity")
//   last tab/app closed                → offline
//
// "Input" is reported by the browser (pointer, keys, touch, scroll, focus):
// the `presence:activity` socket event, and `idleMs` in the socket handshake
// so an automatic reconnect of an idle tab doesn't count as activity.
// For an inactive user "last seen" is their last input, not the moment the
// timer or a disconnect noticed.
//
// Everything is in memory: a restart puts everyone offline (initPresenceSchema)
// and connects rebuild the state.

const DEFAULT_IDLE_MS = 60 * 60_000;
const MIN_IDLE_MS = 60_000;

export function idleMsFromEnv(env = process.env) {
  const n = Number(env.PRESENCE_IDLE_MS);
  return Number.isFinite(n) && n >= MIN_IDLE_MS ? n : DEFAULT_IDLE_MS;
}

/**
 * @param {object} deps
 * @param {number} deps.idleMs
 * @param {() => number} [deps.now]
 * @param {(userId: number, status: string, source: string) => Promise<object>} deps.setStatus  presence/db.js setStatus
 * @param {(userId: number) => Promise<string|null>} deps.getManualStatus
 * @param {(userId: number, at: number) => Promise<void>} deps.touchLastSeen
 * @param {(userId: number) => Promise<object>} deps.getPresence  presence/db.js getMyPresence
 * @param {(row: object) => void} deps.emit  broadcast a presence:update (no `source`, so toggles ignore it)
 * @param {(userId: number) => boolean} deps.isConnected
 */
export function createIdleTracker(deps) {
  const now = deps.now || Date.now;
  const idleMs = deps.idleMs;
  /** userId → "online" | "idle" | "toggle_off" */
  const state = new Map();
  /** userId → ms of the latest reported input */
  const lastInput = new Map();

  function clampIdle(reported) {
    const n = Number(reported);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(n, idleMs * 2);
  }

  function noteInput(userId, reportedIdleMs) {
    const at = now() - clampIdle(reportedIdleMs);
    const prev = lastInput.get(userId) || 0;
    if (at > prev) lastInput.set(userId, at);
    return lastInput.get(userId);
  }

  async function show(userId, status, source) {
    const row = await deps.setStatus(userId, status, source);
    deps.emit(row);
    return row;
  }

  return {
    idleMs,

    /** First socket of a user connected. `reportedIdleMs`: ms since their last input. */
    async connected(userId, reportedIdleMs) {
      const at = noteInput(userId, reportedIdleMs);
      if ((await deps.getManualStatus(userId)) === "offline") {
        state.set(userId, "toggle_off");
        // Heals rows a pre-tracker connect left "online" despite the toggle.
        return show(userId, "offline", "socket-connect:toggle-off");
      }
      if (now() - at >= idleMs) {
        state.set(userId, "idle");
        await deps.setStatus(userId, "away", "idle");
        await deps.touchLastSeen(userId, at);
        const row = await deps.getPresence(userId);
        deps.emit(row);
        return row;
      }
      state.set(userId, "online");
      return show(userId, "online", "socket-connect");
    },

    /** Input from any tab/device of the user (also an extra tab connecting). */
    async activity(userId, reportedIdleMs) {
      const at = noteInput(userId, reportedIdleMs);
      if (state.get(userId) !== "idle" || now() - at >= idleMs) return null;
      if ((await deps.getManualStatus(userId)) === "offline") {
        state.set(userId, "toggle_off");
        return null;
      }
      state.set(userId, "online");
      return show(userId, "online", "activity");
    },

    /** The toggle was flipped (presence route already wrote the status). */
    toggled(userId, status) {
      if (status === "offline") {
        state.set(userId, "toggle_off");
      } else {
        lastInput.set(userId, now());
        if (state.has(userId) || deps.isConnected(userId)) state.set(userId, "online");
      }
    },

    /**
     * The user's last socket is gone (after the offline debounce): write
     * offline and return the row to broadcast, or null when nothing changes
     * (toggled off: already offline). An inactive user keeps their last
     * input as "last seen" instead of the tab-close time.
     */
    async disconnected(userId) {
      const s = state.get(userId);
      const at = lastInput.get(userId);
      state.delete(userId);
      lastInput.delete(userId);
      if (s === "toggle_off") return null;
      await deps.setStatus(userId, "offline", "socket-disconnect");
      if (s === "idle" && at) await deps.touchLastSeen(userId, at);
      return deps.getPresence(userId);
    },

    /** Show everyone connected with no input for idleMs as away (Inactive). Run on an interval. */
    async sweep() {
      const t = now();
      const changed = [];
      for (const [userId, s] of state) {
        if (s !== "online" || !deps.isConnected(userId)) continue;
        const at = lastInput.get(userId) || 0;
        if (t - at < idleMs) continue;
        state.set(userId, "idle");
        await deps.setStatus(userId, "away", "idle");
        // "Last seen" = their last input, not the moment the timer noticed.
        await deps.touchLastSeen(userId, at);
        const row = await deps.getPresence(userId);
        deps.emit(row);
        changed.push(userId);
      }
      return changed;
    },

    /** Connected but shown Inactive because nobody touched the portal for idleMs. */
    isIdle(userId) {
      return state.get(userId) === "idle";
    },
  };
}

// The process-wide tracker, wired by server.js (bindIdleTracker) so the
// presence route and the realtime bridge can reach it without importing
// server.js (circular import).
let _tracker = null;

export function bindIdleTracker(tracker) {
  _tracker = tracker;
}

export function idleTracker() {
  return _tracker;
}

export function isUserIdle(userId) {
  return _tracker ? _tracker.isIdle(userId) : false;
}
