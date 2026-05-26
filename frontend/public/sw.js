/* eslint-disable no-restricted-globals */
// 4XBO Portal — Service Worker.
//
// Responsibilities:
//   1. PWA installability (paired with /manifest.webmanifest).
//   2. Web Push receive — surfaces lock-screen / OS-tray notifications when
//      the app is closed, backgrounded, or even reboot-cold-started.
//   3. notificationclick — focus an existing portal tab on the right chat or
//      open a new one if none exists.
//
// Versioning: bump SW_VERSION when changing logic so the browser fetches the
// new file. The activate handler clients.claim() so the new SW takes over
// pages on the next page-load without requiring a manual reload.
//
// Caching: deliberately none for API/socket — those must always be live.
// We could pre-cache the app shell for offline-first, but the inbox is
// useless without the backend so it's not worth the complexity. Add later
// if read-only offline-chat-viewing becomes a requirement.

const SW_VERSION = "1.0.0";

self.addEventListener("install", (event) => {
  // Take over immediately on first install + on every upgrade — no
  // "stale until next reload" window.
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// Per-chat counter for burst aggregation. When 5 messages from the same
// customer arrive within ~30s, we show ONE notification "Name (5 new
// messages)" instead of 5 stacked cards. Mirrors the in-app behaviour
// in notification-context.tsx so the experience is consistent across
// channels.
const burstCounts = new Map(); // chatId -> { count, last }
const BURST_WINDOW_MS = 30_000;

function bump(chatId) {
  const now = Date.now();
  const cur = burstCounts.get(chatId);
  if (!cur || now - cur.last > BURST_WINDOW_MS) {
    burstCounts.set(chatId, { count: 1, last: now });
    return 1;
  }
  cur.count += 1;
  cur.last = now;
  return cur.count;
}

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    try {
      payload = { body: event.data ? event.data.text() : "New message" };
    } catch {
      payload = {};
    }
  }

  const chatId = payload.chatId || `__no_chat_${Date.now()}`;
  const title = payload.title || "WhatsApp";
  const count = bump(chatId);
  const baseBody = payload.body || "New message";
  const body = count > 1 ? `${baseBody}  (${count} new messages)` : baseBody;

  const icon = payload.avatar ? toAbsoluteUrl(payload.avatar) : "/icons/icon-192.png";
  const url = payload.url || `/whatsapp?chat=${encodeURIComponent(chatId)}`;

  const options = {
    body,
    icon,
    badge: "/icons/badge.png",
    tag: chatId,             // collapse repeats of the same chat into one card
    renotify: count > 1,     // ring/vibrate on each new arrival in a burst
    requireInteraction: false,
    data: {
      url,
      chatId,
      sessionId: payload.sessionId || null,
      messageId: payload.messageId || null,
      ts: payload.ts || Date.now(),
      isTest: !!payload.isTest,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const target = toAbsoluteUrl(data.url || "/whatsapp");
  event.waitUntil(focusOrOpen(target, data.chatId));
});

self.addEventListener("notificationclose", () => {
  // No-op today. If we ever surface "missed N messages" badges based on
  // dismissed pushes, this is the hook.
});

async function focusOrOpen(url, chatId) {
  const all = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  // Prefer an already-open portal tab — broadcast which chat to open and
  // bring it forward. Fall back to opening a new window otherwise.
  for (const client of all) {
    if (!client.url) continue;
    try {
      const u = new URL(client.url);
      // Match against any portal page; the SW client message tells the
      // page to navigate to the right chat without a full reload.
      if (u.origin === self.location.origin) {
        client.postMessage({ type: "open_chat", chatId, url });
        try {
          await client.focus();
        } catch {}
        return;
      }
    } catch {}
  }
  if (self.clients.openWindow) {
    await self.clients.openWindow(url);
  }
}

function toAbsoluteUrl(maybeRelative) {
  if (!maybeRelative) return self.location.origin + "/";
  try {
    return new URL(maybeRelative, self.location.origin).toString();
  } catch {
    return self.location.origin + "/";
  }
}

// Allow the app to ping the SW (e.g. to force version refresh). The page
// posts {type:"ping"} and the SW responds with its version so we can show
// the running version in /admin/system-health.
self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "ping") {
    event.source?.postMessage({ type: "pong", version: SW_VERSION });
  } else if (data.type === "skip_waiting") {
    self.skipWaiting();
  }
});
