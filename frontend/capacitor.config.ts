import type { CapacitorConfig } from "@capacitor/cli";

// 4XBO Android (Capacitor) — thin native wrapper around the LIVE production
// portal. The WebView loads `server.url` directly, so auth, Socket.IO, media,
// routing and notifications all run against prod exactly as the browser does.
// New deploys to the VPS update the app with no APK rebuild.
//
// See ANDROID_CAPACITOR.md for the full runbook (build, sign, push, rollback).
const config: CapacitorConfig = {
  appId: "com.fourxbo.portal",
  appName: "4XBO Support",
  // Bundled web assets = a tiny offline fallback page only (capacitor-fallback/
  // index.html). The real UI is fetched from server.url below.
  webDir: "capacitor-fallback",
  android: {
    allowMixedContent: false, // HTTPS-only; no cleartext content
  },
  server: {
    url: "https://151-243-101-134.nip.io",
    cleartext: false, // refuse plain HTTP
    androidScheme: "https",
    // On a load failure (offline / TLS error) Capacitor falls back to the
    // bundled webDir index.html — our offline page.
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      backgroundColor: "#0A0A0A", // brand background (matches manifest theme)
      androidScaleType: "CENTER_CROP",
      showSpinner: false,
      splashFullScreen: true,
      splashImmersive: false,
    },
  },
};

export default config;
