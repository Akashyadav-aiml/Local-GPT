// Socket.IO plumbing for the Telegram inbox (docs/telegram-inbox-plan.md §7).
// Own room and event names; WhatsApp's are frozen and never reused here.
//
//   room TG_ROOM ("tg:inbox")  admin + operator sockets, joined on connect
//   room "role:admin"          the existing admin room: pairing QR / state only

export const TG_ROOM = "tg:inbox";
const WRITERS = new Set(["admin", "operator"]);

let io = null;

/** server.js hands over the Socket.IO server once (like sessionManager.setIO). */
export function setTelegramIO(server) {
  io = server;
}

/** Called from the connection handler: admin/operator sockets join the Telegram room. */
export function joinTelegramRoom(socket) {
  if (WRITERS.has(socket.data?.user?.role)) socket.join(TG_ROOM);
}

export function emitInbox(event, payload) {
  io?.to(TG_ROOM).emit(event, payload);
}

/** Pairing state carries the QR: admins only, never the inbox room. */
export function emitAdmins(event, payload) {
  io?.to("role:admin").emit(event, payload);
}
