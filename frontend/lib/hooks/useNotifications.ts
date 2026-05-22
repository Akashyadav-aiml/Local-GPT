"use client";

/**
 * Consumer-facing notification hook.
 *
 * The realtime wiring (the single `new_notification` listener, the sound
 * chime, the desktop popup, the global unread counter, the tab title) lives in
 * `NotificationProvider` so there is exactly one socket subscriber for the
 * whole app. This hook is the read/control surface components use:
 *
 *   const {
 *     unreadTotal,            // number — sidebar badge + tab title
 *     settings,               // per-user prefs (or null while loading)
 *     updateSettings,         // PATCH a subset of prefs
 *     desktopPermission,      // "granted" | "denied" | "default" | "unsupported"
 *     requestDesktopPermission, // call from a click handler
 *     setActiveChatId,        // suppress alerts for the chat being read
 *   } = useNotifications();
 *
 * It is a no-arg, side-effect-free accessor — safe to call from any client
 * component mounted under `NotificationProvider` (i.e. anything inside
 * AuthGate). Calling it outside the provider throws, by design.
 */

import { useNotification } from "@/lib/notification-context";

export function useNotifications() {
  return useNotification();
}

export type { NotificationSettings } from "@/lib/notification-context";
