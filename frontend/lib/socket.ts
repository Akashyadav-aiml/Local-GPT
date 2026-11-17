import { io, Socket } from "socket.io-client";
import { API, notifyFaceRequired } from "./api";
import { msSinceInput } from "./user-activity";

// Dedicated socket URL lets us point to a different origin in production
// (Vercel frontend → Render backend) while keeping REST calls on a relative
// path during dev. Falls back to the REST API origin when unset.
const SOCKET_URL =
  process.env.NEXT_PUBLIC_SOCKET_URL ||
  process.env.NEXT_PUBLIC_API ||
  API ||
  "";

let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    socket = io(SOCKET_URL || undefined, {
      // Polling fallback is critical: some corporate proxies and a handful of
      // Render/Vercel network edges block raw websocket upgrades. Without
      // polling, the socket silently dies and the dashboard stops updating
      // until a manual refresh.
      transports: ["websocket", "polling"],
      upgrade: true,
      withCredentials: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 5_000,
      randomizationFactor: 0.5,
      // Server has connectionStateRecovery — short blips replay buffered events.
      timeout: 20_000,
      // Cross-site cookies for socket auth handshake.
      autoConnect: true,
      path: "/socket.io",
      // Evaluated on every (re)connect: ms since the last real input, so the
      // server doesn't treat an automatic reconnect of an idle tab as the user
      // coming back (backend/src/presence/idle.js).
      auth: (cb) => cb({ idleMs: msSinceInput() }),
    });
    // Face unlock, same path as a 403 `face_required` from REST: AuthGate
    // reloads /api/auth/me and swaps in the lock screen, which drops this
    // socket; a fresh one connects after the unlock.
    //  - `face:required`: a connected session just became locked (day reset
    //    after 30 min idle); the server disconnects it right after, and
    //    Socket.IO doesn't reconnect after a server-side disconnect.
    //  - `connect_error` "face_required": the handshake of a locked session is
    //    refused (a middleware error, which Socket.IO doesn't retry either).
    socket.on("face:required", () => notifyFaceRequired());
    socket.on("connect_error", (err) => {
      if (err?.message === "face_required") notifyFaceRequired();
    });
  }
  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.removeAllListeners();
    socket.disconnect();
    socket = null;
  }
}
