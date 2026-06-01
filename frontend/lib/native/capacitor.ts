// Native (Capacitor) runtime detection.
//
// This file is part of the normal Next.js bundle and is served from the LIVE
// site (server.url). The same bundle runs in three contexts:
//   - desktop/mobile browser  → isNativeApp() === false
//   - installed PWA           → isNativeApp() === false
//   - Capacitor Android shell → isNativeApp() === true
//
// Every native-only behaviour (hardware back button, etc.) is gated on
// isNativeApp() so the browser/PWA experience is byte-for-byte unchanged.

import { Capacitor } from "@capacitor/core";

/** True only when running inside the Capacitor native shell (Android/iOS). */
export function isNativeApp(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    // @capacitor/core not initialised (SSR / very old WebView) → treat as web.
    return false;
  }
}

/** Current native platform string: "android" | "ios" | "web". */
export function nativePlatform(): string {
  try {
    return Capacitor.getPlatform();
  } catch {
    return "web";
  }
}
