/**
 * Single wrapper around the Web Notifications API (the Windows/macOS/Linux
 * desktop popup that appears even when the browser tab is in the background).
 *
 * Mirrors the `notificationSound` singleton: one instance for the whole app,
 * imperative surface, all browser-quirk handling contained here.
 *
 * Public surface:
 *   notificationDesktop.permission            → "granted" | "denied" | "default" | "unsupported"
 *   notificationDesktop.requestPermission()   → Promise<permission>
 *   notificationDesktop.show({ ... })          → fire one popup
 *
 * Notes:
 *  - Permission is requested ONCE, and only from a user gesture (browsers
 *    reject `requestPermission()` outside a gesture and some now hard-block
 *    repeat prompts). The settings page is the gesture entry point.
 *  - `tag` (we pass the WhatsApp message id) collapses duplicate popups for
 *    the same message — a reconnect-driven re-emit can't stack two cards.
 *  - Clicking the popup focuses the tab and runs `onClick` (used to deep-link
 *    into the chat). The popup is then closed.
 *  - Popups auto-dismiss after AUTO_CLOSE_MS so a quiet shift doesn't leave a
 *    wall of stale cards.
 *  - Inside the Windows desktop app (lib/native/tauri.ts) the web API is
 *    always "denied" by WebView2, so permission reads "granted" and popups
 *    are the app's native toasts. Those have no click action, tag or auto-close.
 */

import { isDesktopApp, showDesktopAppToast } from "@/lib/native/tauri";

export type DesktopPermission = "granted" | "denied" | "default" | "unsupported";

const AUTO_CLOSE_MS = 8000;

type ShowOpts = {
  title: string;
  body: string;
  icon?: string | null;
  /** Collapses duplicates — pass the message id. */
  tag?: string;
  onClick?: () => void;
};

function supported(): boolean {
  return typeof window !== "undefined" && "Notification" in window;
}

class NotificationDesktop {
  get permission(): DesktopPermission {
    if (isDesktopApp()) return "granted";
    if (!supported()) return "unsupported";
    return Notification.permission as DesktopPermission;
  }

  /**
   * Ask the browser for permission. Idempotent — if already decided
   * (granted/denied) the browser resolves immediately without a prompt.
   * Call from a click handler so the gesture requirement is satisfied.
   */
  async requestPermission(): Promise<DesktopPermission> {
    if (isDesktopApp()) return "granted";
    if (!supported()) return "unsupported";
    if (Notification.permission !== "default") {
      return Notification.permission as DesktopPermission;
    }
    try {
      const result = await Notification.requestPermission();
      return result as DesktopPermission;
    } catch {
      // Older Safari used a callback signature; treat a throw as "no decision".
      return Notification.permission as DesktopPermission;
    }
  }

  /**
   * Show a popup. No-op (returns false) if unsupported or not granted — the
   * caller decides whether to fall back to in-page UI. Logs `[POPUP_SHOWN]`
   * on success for ops correlation with the backend `[NOTIFICATION_SENT]`.
   */
  show(opts: ShowOpts): boolean {
    if (isDesktopApp()) {
      // Fire-and-forget like the web popup; a refusal is logged by the helper.
      void showDesktopAppToast(opts.title, opts.body).then((ok) => {
        // eslint-disable-next-line no-console
        if (ok) console.info("[POPUP_SHOWN]", { tag: opts.tag, title: opts.title, via: "desktop_app" });
      });
      return true;
    }
    if (!supported()) {
      // eslint-disable-next-line no-console
      console.warn("[POPUP_SKIPPED]", { reason: "unsupported" });
      return false;
    }
    if (Notification.permission !== "granted") {
      // eslint-disable-next-line no-console
      console.warn("[POPUP_SKIPPED]", {
        reason: "no_permission",
        permission: Notification.permission,
      });
      return false;
    }
    try {
      const n = new Notification(opts.title, {
        body: opts.body,
        icon: opts.icon || undefined,
        tag: opts.tag,
        renotify: !!opts.tag,
        silent: true,
      } as NotificationOptions);
      n.onclick = () => {
        try {
          window.focus();
        } catch {}
        opts.onClick?.();
        n.close();
      };
      if (AUTO_CLOSE_MS > 0) {
        setTimeout(() => {
          try {
            n.close();
          } catch {}
        }, AUTO_CLOSE_MS);
      }
      // eslint-disable-next-line no-console
      console.info("[POPUP_SHOWN]", { tag: opts.tag, title: opts.title });
      return true;
    } catch (err) {
      // Most common cause: page is served from an insecure origin (plain HTTP
      // on a non-localhost host). Chromium browsers allow Notification
      // permission to resolve "granted" but throw `TypeError: Failed to
      // construct 'Notification': Illegal constructor` at fire time. Surface
      // the error so the operator sees the real reason in DevTools.
      const insecure =
        typeof window !== "undefined" &&
        !window.isSecureContext &&
        window.location.hostname !== "localhost" &&
        window.location.hostname !== "127.0.0.1";
      // eslint-disable-next-line no-console
      console.warn("[POPUP_FAILED]", {
        reason: insecure ? "insecure_context" : "constructor_threw",
        message: (err as Error)?.message,
        origin: typeof window !== "undefined" ? window.location.origin : null,
      });
      return false;
    }
  }
}

export const notificationDesktop = new NotificationDesktop();
