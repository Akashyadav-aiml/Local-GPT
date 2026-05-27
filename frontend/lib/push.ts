// Web Push client — paired with backend/src/notifications/push.js.
//
// Two-step flow:
//   1. registerServiceWorker() — installs /sw.js. Idempotent. Runs from
//      AuthGate after the user signs in (and on every subsequent reload).
//   2. subscribeToPush() — only after the user grants Notification permission
//      via a real gesture (button click). Browsers reject silent permission
//      requests, and iOS additionally requires the PWA to be installed
//      ("Add to Home Screen") before push subscriptions resolve.
//
// We never trigger the permission prompt automatically. The settings page
// (Mobile Push section) owns that interaction — the user clicks "Enable
// push" and the prompt fires.

import { getJSON, postJSON, API } from "./api";

const CSRF_COOKIE = "portal_csrf";

function readCookie(name: string): string | null {
  if (typeof document === "undefined") return null;
  const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
  return m ? decodeURIComponent(m[1]) : null;
}

export type PushPermission = "default" | "granted" | "denied" | "unsupported";

export function getPushPermission(): PushPermission {
  if (typeof window === "undefined") return "unsupported";
  if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) {
    return "unsupported";
  }
  return Notification.permission as PushPermission;
}

export function isPushSupported(): boolean {
  if (typeof window === "undefined") return false;
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

/**
 * Detect whether the app is running as an installed PWA (standalone display
 * mode). Used to surface the iOS install-instructions panel — iOS Safari
 * refuses push subscriptions outside the installed PWA context.
 */
export function isStandalonePWA(): boolean {
  if (typeof window === "undefined") return false;
  const mql = window.matchMedia?.("(display-mode: standalone)");
  if (mql?.matches) return true;
  // iOS quirk — `standalone` is non-standard but the only reliable signal
  // on Safari.
  // @ts-expect-error: iOS-only field
  if (typeof navigator !== "undefined" && navigator.standalone) return true;
  return false;
}

let _swReg: ServiceWorkerRegistration | null = null;
let _registering: Promise<ServiceWorkerRegistration | null> | null = null;

export async function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!isPushSupported()) return null;
  if (_swReg) return _swReg;
  if (_registering) return _registering;
  _registering = navigator.serviceWorker
    .register("/sw.js", { scope: "/" })
    .then((reg) => {
      _swReg = reg;
      return reg;
    })
    .catch((e) => {
      // Common cause in dev: visiting http://localhost over a non-localhost
      // hostname (e.g. 127.0.0.1) — service workers only register on secure
      // contexts. Don't throw; the rest of the app keeps working.
      // eslint-disable-next-line no-console
      console.warn("[push] service worker registration failed", e);
      return null;
    })
    .finally(() => {
      _registering = null;
    });
  return _registering;
}

export async function getRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!isPushSupported()) return null;
  if (_swReg) return _swReg;
  const r = await navigator.serviceWorker.getRegistration("/");
  if (r) _swReg = r;
  return r || (await registerServiceWorker());
}

export async function requestPushPermission(): Promise<PushPermission> {
  if (!isPushSupported()) return "unsupported";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  try {
    const r = await Notification.requestPermission();
    return r as PushPermission;
  } catch {
    return "denied";
  }
}

function urlBase64ToUint8Array(b64: string): Uint8Array {
  const padding = "=".repeat((4 - (b64.length % 4)) % 4);
  const base64 = (b64 + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return arr;
}

async function getVapidPublicKey(): Promise<string | null> {
  try {
    const r = await getJSON<{ key: string; enabled?: boolean }>("/api/push/public-key");
    return r?.key || null;
  } catch {
    return null;
  }
}

export async function subscribeToPush(): Promise<{
  ok: boolean;
  reason?: string;
}> {
  if (!isPushSupported()) return { ok: false, reason: "unsupported" };
  const perm = await requestPushPermission();
  if (perm !== "granted") return { ok: false, reason: perm };

  const reg = await getRegistration();
  if (!reg) return { ok: false, reason: "no_sw" };

  const vapid = await getVapidPublicKey();
  if (!vapid) return { ok: false, reason: "no_vapid" };

  let sub: PushSubscription;
  try {
    const existing = await reg.pushManager.getSubscription();
    if (existing) {
      // If the existing subscription was issued for a different VAPID key
      // (e.g. backend key rotated), unsubscribe first so the new subscribe
      // doesn't return the stale one.
      try {
        const cur = existing.options.applicationServerKey;
        const next = urlBase64ToUint8Array(vapid);
        const isSame =
          cur instanceof ArrayBuffer &&
          new Uint8Array(cur).every((b, i) => b === next[i]);
        if (!isSame) {
          await existing.unsubscribe();
        } else {
          sub = existing;
        }
      } catch {}
    }
    if (!sub!) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapid) as BufferSource,
      });
    }
  } catch (e) {
    return { ok: false, reason: "subscribe_failed" };
  }

  const json = sub.toJSON() as {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  };
  try {
    await postJSON<{ ok: boolean }>("/api/push/subscribe", {
      subscription: json,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
    });
    return { ok: true };
  } catch {
    return { ok: false, reason: "server_save_failed" };
  }
}

export async function unsubscribeFromPush(): Promise<{ ok: boolean }> {
  if (!isPushSupported()) return { ok: false };
  const reg = await getRegistration();
  if (!reg) return { ok: false };
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return { ok: true };
  const endpoint = sub.endpoint;
  try {
    await sub.unsubscribe();
  } catch {}
  try {
    const csrf = readCookie(CSRF_COOKIE);
    await fetch(`${API}/api/push/subscribe`, {
      method: "DELETE",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      body: JSON.stringify({ endpoint }),
    });
  } catch {}
  return { ok: true };
}

export type PushDevice = {
  id: number;
  endpointHost: string | null;
  userAgent: string | null;
  createdAt: number;
  lastSeenAt: number;
  lastPushAt: number | null;
  failCount: number;
};

export async function listMyPushDevices(): Promise<{
  subscriptions: PushDevice[];
  enabled: boolean;
}> {
  try {
    const r = await getJSON<{ subscriptions: PushDevice[]; enabled?: boolean }>(
      "/api/push/subscriptions"
    );
    return { subscriptions: r.subscriptions || [], enabled: !!r.enabled };
  } catch {
    return { subscriptions: [], enabled: false };
  }
}

export async function sendTestPush(): Promise<{ ok: boolean; sent?: number }> {
  try {
    const r = await postJSON<{ ok: boolean; sent?: number }>("/api/push/test", {});
    return r;
  } catch {
    return { ok: false };
  }
}

/**
 * Quietly try to subscribe if permission is already granted. Safe to call
 * after sign-in. Never triggers a permission prompt.
 */
export async function autoResubscribeIfGranted(): Promise<void> {
  if (!isPushSupported()) return;
  if (Notification.permission !== "granted") return;
  try {
    const reg = await registerServiceWorker();
    if (!reg) return;
    const sub = await reg.pushManager.getSubscription();
    // Re-POST to the backend even if a subscription already exists locally —
    // the backend may have purged the row (browser revoke, key rotation,
    // cleanup) and a re-POST is idempotent.
    if (!sub) {
      await subscribeToPush();
    } else {
      const json = sub.toJSON() as {
        endpoint: string;
        keys: { p256dh: string; auth: string };
      };
      await postJSON("/api/push/subscribe", {
        subscription: json,
        userAgent:
          typeof navigator !== "undefined" ? navigator.userAgent : null,
      }).catch(() => {});
    }
  } catch {}
}
