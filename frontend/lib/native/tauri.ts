// Windows desktop app (Tauri, `desktop/`) detection and native toasts.
//
// The desktop app is a WebView2 window on the live site. WebView2 answers the
// web Notification API with "denied" (the shell has no PermissionRequested
// handler) and has no Web Push at all. The page's `window.Notification` is
// also not usable there: the notification plugin and the shell's old bridge
// (desktop/src-tauri/src/lib.rs, 1.0.0) both replace it, and together they
// recurse forever. So inside the app popups call the plugin's `notify` command
// directly, which https://chat.4xbo.com may use
// (desktop/src-tauri/capabilities/remote.json). Everywhere else (browser, PWA,
// Capacitor) there is no `__TAURI_INTERNALS__` and this returns null.

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

declare global {
  interface Window {
    // Set by the desktop shell; absent everywhere else.
    __TAURI_INTERNALS__?: { invoke?: unknown };
  }
}

function tauriInvoke(): TauriInvoke | null {
  if (typeof window === "undefined") return null;
  const internals = window.__TAURI_INTERNALS__;
  const invoke = internals?.invoke;
  if (typeof invoke !== "function") return null;
  return (cmd, args) => Promise.resolve(invoke.call(internals, cmd, args));
}

/** True inside the Windows desktop app, where popups are native OS toasts. */
export function isDesktopApp(): boolean {
  return tauriInvoke() !== null;
}

/**
 * Raise a native Windows notification from the desktop app. Resolves false
 * outside the app or when the shell refuses (an origin other than the live
 * site, an older shell without the plugin).
 */
export async function showDesktopAppToast(title: string, body: string): Promise<boolean> {
  const invoke = tauriInvoke();
  if (!invoke) return false;
  try {
    await invoke("plugin:notification|notify", { options: { title, body } });
    return true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[POPUP_FAILED]", { reason: "desktop_app", message: String(err) });
    return false;
  }
}
