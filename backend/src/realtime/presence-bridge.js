// Cross-module bridge for Socket.IO presence.
//
// server.js owns the realtime primitives (io + userSockets Map). Background
// services (notifications/push fan-out, support metrics, future routing) need
// read-only access to "who is connected right now" and "which chat is each
// user actively viewing" — but importing server.js from those modules would
// create a circular import (server.js already imports them).
//
// This module is the agreed-upon bridge. server.js calls bindRealtime() once
// after socket setup; consumers import the read accessors. All accessors are
// pure reads — they never mutate the underlying state.
//
// Active-chat tracking: each connected socket stores `socket.data.activeChatId`
// (set via the `presence:active_chat` socket event). The push fan-out checks
// this so a user actively viewing chat X gets the in-app sound but no push
// (which would be redundant and noisy).

import { isUserIdle } from "../presence/idle.js";

let _io = null;
let _userSockets = null;

/**
 * Called once from server.js after the Socket.IO server and userSockets
 * Map are constructed. Subsequent reads from the accessors below become
 * live snapshots.
 */
export function bindRealtime({ io, userSockets }) {
  _io = io;
  _userSockets = userSockets;
}

/**
 * Snapshot of every userId that has at least one connected socket. The
 * notification fan-out uses this to decide which users still need a push
 * (they did NOT get the socket emit because they're offline).
 *
 * Returns [] before bindRealtime() runs so callers during boot can rely on
 * the same shape.
 */
export function getOnlineUserIds() {
  if (!_userSockets) return [];
  return [..._userSockets.keys()];
}

export function isUserOnline(userId) {
  if (!_userSockets) return false;
  return _userSockets.has(userId);
}

/**
 * For a given user, list the chatIds they're actively viewing across all
 * their tabs. Empty array if user is offline or no tab has set an active
 * chat. Used by the push gate: if the user is actively viewing chatX on
 * web, the push for chatX is suppressed (sound + in-app popup still fire
 * via the socket emit).
 */
export function getActiveChatsForUser(userId) {
  if (!_io || !_userSockets) return [];
  const socketIds = _userSockets.get(userId);
  if (!socketIds || socketIds.size === 0) return [];
  const chats = new Set();
  for (const sid of socketIds) {
    const sock = _io.sockets.sockets.get(sid);
    const chatId = sock?.data?.activeChatId;
    if (chatId) chats.add(chatId);
  }
  return [...chats];
}

export function isUserActivelyViewing(userId, chatId) {
  if (!userId || !chatId) return false;
  // A chat left open on an untouched screen isn't being read: an idle user
  // (no input for PRESENCE_IDLE_MS) gets the OS push for it like any other.
  if (isUserIdle(userId)) return false;
  return getActiveChatsForUser(userId).includes(chatId);
}
