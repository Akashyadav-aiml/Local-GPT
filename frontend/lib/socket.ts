import { io, Socket } from "socket.io-client";
import { API } from "./api";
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
