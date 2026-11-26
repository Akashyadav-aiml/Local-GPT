// Socket.IO plumbing for the Slack inbox. Own room and event names; WhatsApp's
// and Telegram's are never reused here.
//
//   room SLACK_ROOM ("slack:inbox")  admin + operator sockets, joined on connect
//   room "role:admin"                connection state only (reserved)

export const SLACK_ROOM = "slack:inbox";
const WRITERS = new Set(["admin", "operator"]);

let io = null;

/** server.js hands over the Socket.IO server once (like sessionManager.setIO). */
export function setSlackIO(server) {
  io = server;
}

/** Called from the connection handler: admin/operator sockets join the Slack room. */
export function joinSlackRoom(socket) {
  if (WRITERS.has(socket.data?.user?.role)) socket.join(SLACK_ROOM);
}

export function emitInbox(event, payload) {
  io?.to(SLACK_ROOM).emit(event, payload);
}

/** Connection state: admins only, never the inbox room. */
export function emitAdmins(event, payload) {
  io?.to("role:admin").emit(event, payload);
}
