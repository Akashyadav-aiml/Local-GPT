// Native push (FCM via @capacitor/push-notifications) for the Capacitor
// Android app. Pairs with backend/src/notifications/fcm.js.
//
// Why this exists separately from lib/push.ts: the Web Push API
// (PushManager/serviceWorker push) is NOT available in the Android System
// WebView, so lib/push.ts is a no-op inside the app. FCM is the only transport
// that wakes a backgrounded/closed app. Everything here is gated on
// isNativeApp() — on web/PWA these functions are inert and never import-fail.
//
// Flow:
//   1. enableNativePush()  — user gesture in Settings → request permission →
//      create the "4XBO Messages" channel → register() → FCM token.
//   2. 'registration' listener → POST /api/push/fcm/register {token,platform}.
//   3. 'pushNotificationActionPerformed' (tap) → dispatch "4xbo:open-chat"
//      with the chatId; AuthGate routes to /whatsapp?chat=<id>.
//
// We never auto-prompt for permission (project rule): registerNativePushQuietly()
// only registers when permission is ALREADY granted; the prompt itself fires
// from the Settings "Mobile push" button via enableNativePush().

import { PushNotifications } from "@capacitor/push-notifications";
import { getJSON, postJSON, API } from "../api";
import { isNativeApp, nativePlatform } from "./capacitor";

// v2: the original "4xbo_messages" channel was created on some devices without
// a sound. Android channels are immutable after creation, so changing sound on
// the same id is ignored. Bumping the id forces a fresh channel (sound+vibrate)
// on next launch — users just update the APK, no uninstall needed.
const CHANNEL_ID = "4xbo_messages_v2";
const CSRF_COOKIE = "portal_csrf";
const LAST_TOKEN_KEY = "4xbo_fcm_token";

export type NativePushStatus = {
  supported: boolean; // running inside the native shell
  enabled: boolean; // FCM configured on the server
  permission: "granted" | "denied" | "prompt" | "prompt-with-rationale" | "unsupported";
  deviceCount: number;
  lastTokenRefresh: number | null;
};

export function isNativePushSupported(): boolean {
  return isNativeApp();
}

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : null;
}

function rememberToken(token: string) {
  try {
    localStorage.setItem(LAST_TOKEN_KEY, token);
    localStorage.setItem(LAST_TOKEN_KEY + "_ts", String(Date.now()));
  } catch {}
}
function lastToken(): string | null {
  try {
    return localStorage.getItem(LAST_TOKEN_KEY);
  } catch {
    return null;
  }
}
export function lastTokenRefresh(): number | null {
  try {
    const v = localStorage.getItem(LAST_TOKEN_KEY + "_ts");
    return v ? Number(v) : null;
  } catch {
    return null;
  }
}

/**
 * Fast, LOCAL-ONLY permission check (no network). Used by the settings panel to
 * render the correct enabled/disabled state immediately on (re)mount, instead of
 * flashing the "Enable notifications" button while the slower /fcm/status network
 * call in getNativePushStatus() is still in flight. Mirrors the synchronous
 * permission seed the Web Push panel already has.
 */
export async function getNativePushPermission(): Promise<NativePushStatus["permission"]> {
  if (!isNativeApp()) return "unsupported";
  try {
    const p = await PushNotifications.checkPermissions();
    return p.receive as NativePushStatus["permission"];
  } catch {
    return "prompt";
  }
}

/**
 * Whether this device has a remembered FCM token. Optimistic "registered" hint
 * so a slow or failed /fcm/status call (deviceCount falls back to 0) can't regress
 * a genuinely-registered device's UI to "Off".
 */
export function hasLocalPushToken(): boolean {
  return !!lastToken();
}

// Listeners are process-global and must be attached exactly once.
let _listenersBound = false;

/**
 * Bind the FCM lifecycle listeners once. Safe to call repeatedly.
 * The 'registration' handler persists the token to the backend; the
 * 'pushNotificationActionPerformed' handler deep-links to the tapped chat.
 */
export async function initNativePushListeners(): Promise<void> {
  if (!isNativeApp() || _listenersBound) return;
  _listenersBound = true;

  await PushNotifications.addListener("registration", async (token) => {
    try {
      rememberToken(token.value);
      await postJSON("/api/push/fcm/register", {
        token: token.value,
        platform: nativePlatform(),
        userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
      });
    } catch {
      /* best-effort; a refresh or next login retries */
    }
  });

  await PushNotifications.addListener("registrationError", () => {
    /* swallow — surfaced in Settings via getNativePushStatus() */
  });

  // Tap on a notification (app background/closed) → open the chat. We dispatch
  // a window event so AuthGate (which owns the Next router) handles routing,
  // mirroring the service-worker "open_chat" bridge used for Web Push.
  await PushNotifications.addListener(
    "pushNotificationActionPerformed",
    (action) => {
      const data = action?.notification?.data || {};
      const chatId = data.chatId || data.contactId || "";
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new CustomEvent("4xbo:open-chat", { detail: { chatId } })
        );
      }
    }
  );
}

async function createChannel(): Promise<void> {
  if (!isNativeApp()) return;
  // Android-only; the iOS proxy treats createChannel as a no-op.
  try {
    await PushNotifications.createChannel({
      id: CHANNEL_ID,
      name: "4XBO Messages",
      description: "New WhatsApp messages in the 4XBO Support inbox",
      importance: 5, // IMPORTANCE_HIGH → heads-up + sound
      sound: "default",
      visibility: 1, // VISIBILITY_PUBLIC (show on lock screen)
      vibration: true,
    });
  } catch {
    /* channel may already exist or iOS — ignore */
  }
}

/**
 * Silent path: register for FCM only if permission is ALREADY granted.
 * Safe to call on every login. Never shows a permission prompt.
 */
export async function registerNativePushQuietly(): Promise<void> {
  if (!isNativeApp()) return;
  try {
    const perm = await PushNotifications.checkPermissions();
    if (perm.receive !== "granted") return;
    await initNativePushListeners();
    await createChannel();
    await PushNotifications.register(); // → 'registration' listener POSTs token
  } catch {
    /* best-effort */
  }
}

/**
 * Gesture path: request permission (Android 13+ runtime prompt), then register.
 * Returns the resulting permission state.
 */
export async function enableNativePush(): Promise<{
  ok: boolean;
  permission: string;
}> {
  if (!isNativeApp()) return { ok: false, permission: "unsupported" };
  try {
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive === "prompt" || perm.receive === "prompt-with-rationale") {
      perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== "granted") {
      return { ok: false, permission: perm.receive };
    }
    await initNativePushListeners();
    await createChannel();
    await PushNotifications.register();
    return { ok: true, permission: "granted" };
  } catch (e) {
    return { ok: false, permission: "error" };
  }
}

/** Drop this device's token from the backend (best-effort local + server). */
export async function disableNativePush(): Promise<{ ok: boolean }> {
  if (!isNativeApp()) return { ok: false };
  const token = lastToken();
  if (!token) return { ok: true };
  try {
    const csrf = readCookie(CSRF_COOKIE);
    await fetch(`${API}/api/push/fcm/register`, {
      method: "DELETE",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      body: JSON.stringify({ token }),
    });
  } catch {}
  try {
    localStorage.removeItem(LAST_TOKEN_KEY);
  } catch {}
  return { ok: true };
}

export async function getNativePushStatus(): Promise<NativePushStatus> {
  if (!isNativeApp()) {
    return {
      supported: false,
      enabled: false,
      permission: "unsupported",
      deviceCount: 0,
      lastTokenRefresh: null,
    };
  }
  let permission: NativePushStatus["permission"] = "prompt";
  try {
    const p = await PushNotifications.checkPermissions();
    permission = p.receive as NativePushStatus["permission"];
  } catch {}
  let enabled = false;
  let deviceCount = 0;
  try {
    const r = await getJSON<{ enabled: boolean; deviceCount: number }>(
      "/api/push/fcm/status"
    );
    enabled = !!r.enabled;
    deviceCount = r.deviceCount || 0;
  } catch {}
  return {
    supported: true,
    enabled,
    permission,
    deviceCount,
    lastTokenRefresh: lastTokenRefresh(),
  };
}

export async function sendTestNativePush(): Promise<{
  ok: boolean;
  sent?: number;
  reason?: string;
}> {
  try {
    const r = await postJSON<{ ok: boolean; sent?: number }>(
      "/api/push/fcm/test",
      {}
    );
    return r;
  } catch (e: any) {
    return { ok: false, reason: e?.message || "failed" };
  }
}
