# 4XBO Android App — Capacitor Wrapper

> Native Android APK that wraps the **live production portal** at
> `https://151-243-101-134.nip.io`. No second frontend, no second repo, no
> backend changes. The APK is a thin native shell around the same website
> employees already use; deploying new frontend/backend code to the VPS updates
> the app with **no APK rebuild**.

This document is the single source of truth for the Android build. It is the
companion to `CLAUDE.md` / `ARCHITECTURE.md` — read those first for the web
system itself.

## Build status (verified on this machine)

✅ Scaffolded and built end-to-end. Capacitor **7.6.5**, Gradle **8.11.1**,
JDK **21**, target SDK from the Capacitor template.

- `frontend/android/app/build/outputs/apk/debug/app-debug.apk` (~5.1 MB)
- `frontend/android/app/build/outputs/apk/release/app-release.apk` (~3.7 MB) —
  **signed** with `CN=4XBO, O=4XBO Portal` (V2 signer verified).
- `npm run build` (Next.js prod) passes with the back-button code included.

> **Gotcha that bit the first build:** `android/local.properties` MUST use
> **forward slashes** for `sdk.dir`. The Java `.properties` parser treats `\`
> as an escape char, so a Windows path with single backslashes mangles to a
> nonexistent dir and Gradle fails with
> `IOException: The filename, directory name, or volume label syntax is incorrect`
> during `compileDebugJavaWithJavac`. `local.properties` is git-ignored and
> regenerated per-machine — fix it the same way on any new build host.

> **Deploy order reminder:** the back-button hook ships from the **live site**
> (`server.url`), so the current APK gains it only **after** the frontend is
> deployed to the VPS. Build sequence for a release that changes web behaviour:
> deploy frontend → then (optionally) rebuild the APK.

---

## PLAN (what we are building and why)

| Decision | Choice | Why |
|---|---|---|
| Wrapper | **Capacitor 7** | Mature, native-WebView, first-class plugin model, one codebase → Android **and** future iOS (`npx cap add ios`). JDK 21 (installed) matches Cap 7's requirement exactly. |
| Load strategy | **`server.url` = remote HTTPS** | The WebView loads the live site directly. Auth, Socket.IO, media, push, routing — all run against prod exactly as the browser does. New deploys appear instantly; no rebuild. |
| Location | `frontend/android/` + `frontend/capacitor.config.ts` | Generated **inside** the existing frontend package. No separate mobile project. |
| App identity | name **4XBO**, id **`com.fourxbo.portal`** | Per spec. |
| Back button | `@capacitor/app` + a global interceptor registry | Chat → Inbox → Exit. The chat view is React state, not a route, so a plain `history.back()` is not enough (see below). |
| Push | **Phase 1: in-app socket alerts only** (web Push API is unavailable in Android WebView). **Phase 2: FCM** if reliable background/closed notifications are required. | Honest assessment below. FCM needs backend work + approval. |

### Runtime flow

```
Android launcher → Capacitor native shell → fullscreen WebView
  → loads https://151-243-101-134.nip.io
  → cookies/session/socket/media all first-party to the prod domain
  → in-app realtime via the SAME Socket.IO server
```

No local API layer, no embedded DB, no offline clone. The only bundled web
asset is a tiny **offline fallback page** (`capacitor-fallback/index.html`)
shown if the device has no connectivity at launch.

---

## ROOT CAUSE (why a wrapper, not a rewrite)

The portal is already a working PWA: SSR Next.js served over HTTPS, cookie
auth, Socket.IO realtime, Web Push. The only gaps for "an app on the home
screen" are: (1) an installable native package, (2) hardware-back-button
behaviour, (3) reliable background notifications. Capacitor with `server.url`
closes (1) with zero logic duplication, a small client hook closes (2), and (3)
is a documented follow-up. Re-implementing any of the business logic natively
would violate every "DO NOT" in the brief and create a second system to keep in
sync with the backend.

---

## Prerequisites (verified on this machine)

| Tool | Required | Present |
|---|---|---|
| Node | ≥ 20 | ✅ 24.15.0 |
| JDK | 21 | ✅ 21.0.11 (`JAVA_HOME` set) |
| Android SDK | platform 34/35 + build-tools | ✅ `ANDROID_HOME` set |
| `adb` | for device install | ✅ 1.0.41 |
| Android Studio | recommended for first SDK/AVD setup | (optional — Gradle wrapper builds headless) |

Global `gradle` is **not** required — the generated project ships `gradlew`.

---

## 1. Capacitor installation commands

Run from `frontend/`:

```bash
cd frontend

# Core + Android platform + the App plugin (back button) + splash screen
npm install @capacitor/core @capacitor/cli @capacitor/android @capacitor/app @capacitor/splash-screen

# Asset generator (icons + splash), dev-only
npm install -D @capacitor/assets

# One-time: create capacitor.config.ts (we commit our own — see §3)
# npx cap init "4XBO" "com.fourxbo.portal" --web-dir capacitor-fallback

# Generate the native Android project
npx cap add android

# Generate launcher icons + splash from frontend/assets/*
npx @capacitor/assets generate --android

# Push web assets + plugin config into the native project
npx cap sync android
```

`cap sync` is the command you re-run after **any** Capacitor config or plugin
change. You do **not** run it for ordinary website changes — those are picked up
live from `server.url`.

---

## 2. Exact `package.json` changes (`frontend/package.json`)

Added to `dependencies`:

```jsonc
"@capacitor/android": "^7.x",
"@capacitor/app": "^7.x",
"@capacitor/core": "^7.x",
"@capacitor/splash-screen": "^7.x",
```

Added to `devDependencies`:

```jsonc
"@capacitor/assets": "^3.x",
"@capacitor/cli": "^7.x",
```

Added convenience scripts:

```jsonc
"cap:sync":   "cap sync android",
"cap:open":   "cap open android",
"cap:icons":  "capacitor-assets generate --android",
"android:apk:debug":   "cd android && gradlew.bat assembleDebug",
"android:apk:release": "cd android && gradlew.bat assembleRelease"
```

> The web app's `build`/`dev`/`start`/`lint` scripts are **unchanged**. Capacitor
> does not participate in the Next.js build — it only wraps the deployed URL.

---

## 3. `capacitor.config.ts`

Committed at `frontend/capacitor.config.ts`:

```ts
import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.fourxbo.portal",
  appName: "4XBO",
  // Bundled web assets = a tiny offline fallback only. The real UI is loaded
  // remotely from server.url below, so the live site updates the app with no
  // rebuild.
  webDir: "capacitor-fallback",
  android: {
    allowMixedContent: false, // HTTPS-only; no cleartext
  },
  server: {
    url: "https://151-243-101-134.nip.io",
    cleartext: false,         // refuse plain HTTP
    androidScheme: "https",   // WebView origin scheme
    // errorPath defaults to index.html in webDir → our offline fallback page
  },
  plugins: {
    SplashScreen: {
      launchShowDuration: 1200,
      backgroundColor: "#0A0A0A",     // brand background (matches manifest)
      androidScaleType: "CENTER_CROP",
      showSpinner: false,
      splashFullScreen: true,
      splashImmersive: false,
    },
  },
};

export default config;
```

**Why `server.url` (not a bundled Next export):** the brief mandates automatic
updates from the VPS. Loading the remote URL means the WebView is, for all
practical purposes, Chrome pointed at prod — identical cookies, identical
socket, identical everything. The trade-off (documented in RISKS) is that
**client-side changes — including the back-button hook in §4 — only take effect
after the frontend is deployed to the VPS.**

---

## 4. Android back-button implementation

### The problem to solve

In `WhatsAppWidget.tsx`, opening a chat sets React state (`activeChatId`), **not
a route**. The mobile back-arrow calls `setActiveChatId(null)`. So
`history.back()` alone cannot do "chat → inbox" — there is no history entry for
an open chat. We therefore use a **global hardware-back handler + an interceptor
registry**: components register a callback that consumes the back press if they
have internal UI state to unwind (open chat, contact drawer, multi-select).

### Resolution order on each hardware back press

```
1. Run registered interceptors (newest first). If one returns true → stop.
   (chat open → close chat; contact drawer open → close; select mode → exit)
2. Else if NOT on a "root" route (/whatsapp, /) → router.back()
   (or replace('/whatsapp') if there is no history entry)
3. Else (root route, nothing to unwind) → App.exitApp()
```

This yields exactly the required hierarchy and works for **all current and
future routes** without per-route wiring:

```
Chat (open)            → back → Inbox (chat list)
Inbox /whatsapp        → back → Exit app
/employees, /admin/*…  → back → previous route (→ eventually /whatsapp)
```

### New files

- `frontend/lib/native/capacitor.ts` — `isNativeApp()` + safe lazy access to the
  Capacitor runtime. No-ops on web so the same bundle runs in the browser.
- `frontend/lib/native/back-button.tsx` — `BackButtonProvider` (attaches the
  `@capacitor/app` `backButton` listener **only** when
  `Capacitor.isNativePlatform()`), plus `useBackInterceptor(fn)` for components.

### Wiring (minimal, additive)

- `frontend/components/AuthGate.tsx` — wrap `children` with `BackButtonProvider`
  inside the existing provider stack.
- `frontend/components/WhatsAppWidget.tsx` — one `useBackInterceptor` call that
  closes the contact drawer / exits select mode / clears the active chat, in
  that priority.

Nothing else changes. On the web the provider mounts but its listener never
fires (the web implementation of `@capacitor/app`'s `backButton` is inert), so
desktop/PWA behaviour is byte-for-byte unchanged.

---

## 5. Required React hooks / components

| Symbol | File | Role |
|---|---|---|
| `isNativeApp()` | `lib/native/capacitor.ts` | true only inside the Capacitor shell |
| `BackButtonProvider` | `lib/native/back-button.tsx` | owns the single `backButton` listener + interceptor stack |
| `useBackInterceptor(fn)` | `lib/native/back-button.tsx` | register/unregister a back-press consumer |

These compile and ship in the normal Next bundle. They have **zero** effect on
the browser/PWA — guarded by `isNativeApp()` and the inert web plugin shims.

---

## 6. Android Studio configuration

You normally don't need to open Studio (the Gradle wrapper builds headless), but
for first-time SDK setup or an emulator:

1. Install **Android Studio**; via SDK Manager install **Android SDK Platform 35**,
   **Build-Tools 35.x**, **Platform-Tools**.
2. Ensure env: `JAVA_HOME` → JDK 21, `ANDROID_HOME` →
   `C:\Users\<you>\AppData\Local\Android\Sdk` (already set on this machine).
3. `npx cap open android` opens the project in Studio. Build ▸ Build APK, or use
   the Gradle commands in §7.
4. The generated `android/local.properties` pins `sdk.dir` — it is git-ignored.

---

## 7. APK build instructions

From `frontend/android/` (Windows PowerShell — use `gradlew.bat`):

```powershell
# Debug APK (auto-signed with the debug key; for testing only)
.\gradlew.bat assembleDebug
# → android/app/build/outputs/apk/debug/app-debug.apk

# Release APK (signed with the release keystore configured in §8)
.\gradlew.bat assembleRelease
# → android/app/build/outputs/apk/release/app-release.apk
```

Install on a connected device:

```powershell
adb install -r android\app\build\outputs\apk\release\app-release.apk
```

Or just copy `app-release.apk` to the phone and open it (enable
"Install unknown apps" for the file manager / browser).

---

## 8. APK signing instructions

### Create the release keystore (one time, keep it FOREVER)

```powershell
keytool -genkeypair -v `
  -keystore 4xbo-release.keystore `
  -alias 4xbo `
  -keyalg RSA -keysize 2048 -validity 10000 `
  -storepass <STORE_PASSWORD> -keypass <KEY_PASSWORD> `
  -dname "CN=4XBO, OU=IT, O=4XBO, L=, S=, C=IN"
```

| Field | Value |
|---|---|
| **Keystore file** | `4xbo-release.keystore` (store OUTSIDE the repo; back it up — losing it means you can never ship an update to the same app id) |
| **Alias** | `4xbo` |
| **Store/key password** | chosen at creation; store in a password manager |
| **Validity** | 10000 days (~27 yrs) |

### Wire it into Gradle (without committing secrets)

`android/key.properties` (git-ignored):

```properties
storeFile=C:/secure/4xbo-release.keystore
storePassword=<STORE_PASSWORD>
keyAlias=4xbo
keyPassword=<KEY_PASSWORD>
```

`android/app/build.gradle` gets a `signingConfigs.release` block that reads
`key.properties` and is attached to `buildTypes.release` (the exact diff is in
the file-by-file list, §10). If `key.properties` is absent, the release build
falls back gracefully (debug signing) so CI without secrets still compiles.

### Output

`android/app/build/outputs/apk/release/app-release.apk` → sideload to the ~10
employee devices.

> For Play Store later, build `assembleRelease`→`bundleRelease` (`.aab`) instead;
> sideloading uses the `.apk`.

---

## 9. Push notification assessment

### TL;DR

| Scenario | Web Push (current VAPID) in **browser/PWA** | Web Push in **Capacitor Android WebView** | Native **FCM** (Phase 2) |
|---|---|---|---|
| App open (foreground) | ✅ socket chime + popup | ✅ socket chime + popup (in-app, unchanged) | ✅ |
| App backgrounded | ✅ (SW push) | ❌ Push API absent in WebView | ✅ |
| App closed | ✅ (SW push) | ❌ | ✅ |

### Why web push does not fire in the native shell

Android **System WebView does not implement the Push API**
(`'PushManager' in window` is `false`) — and `frontend/lib/push.ts:isPushSupported()`
already gates on exactly that, so inside the app it cleanly returns
`"unsupported"` and never tries to subscribe. **No crash, no error** — push
simply stays off in the native app. Service Workers themselves run (caching),
but the OS-level push pipeline a closed app needs is browser-only.

**What still works in the app:** every realtime alert that depends on the live
Socket.IO connection. While the app is open, `new_notification` → the existing
`NotificationProvider` plays the chime and shows the in-app toast exactly as on
desktop. The shared-inbox "all my devices chime" UX is intact **when the app is
foreground**. Only **lock-screen / background / app-closed** notifications are
missing.

### Recommendation

- **Phase 1 (this APK):** ship as-is. In-app notifications work; background does
  not. For ~10 internal employees who keep the inbox open during shifts this is
  often acceptable for launch.
- **Phase 2 (if background notifications are required):** add
  `@capacitor/push-notifications` + **Firebase Cloud Messaging**. This is the
  only reliable way to wake a closed Android app.

### Phase 2 / FCM migration path (needs approval — touches backend)

1. Create a Firebase project; download `google-services.json` → `android/app/`.
2. `npm i @capacitor/push-notifications`; register the FCM token on login and
   POST it to a **new** endpoint (e.g. `POST /api/push/fcm-token`) storing tokens
   alongside the existing `push_subscriptions` rows.
3. Backend: in `sendPushToUser` (`backend/src/notifications/push.js`), add an FCM
   fan-out branch **next to** the existing web-push branch — the gate
   (`shouldNotify`, mute, quiet-hours, active-chat suppression) stays in one
   place (`shouldNotify` / `presence-bridge`), satisfying the CLAUDE.md
   "gate lives once" rule. Web subscribers keep getting web push; app installs
   get FCM.
4. No schema rewrite — additive table/columns via the existing
   `CREATE TABLE IF NOT EXISTS` boot pattern.

> This is the one place where "no backend changes" cannot hold **if** background
> push is a hard requirement. It is additive and does not alter any existing
> path. Flagged for explicit go/no-go.

### Web Push vs Native FCM — summary

- **Web Push (VAPID):** standards-based, works in real browsers and installed
  PWAs, zero native code, no Google dependency. **Does not work in a plain
  Android WebView / closed app.**
- **FCM:** the native Android push transport; works backgrounded/closed; requires
  a Firebase project, `google-services.json`, a native plugin, and a backend
  sender. Adds a Google dependency and a token lifecycle to manage.
- **Best production solution:** keep Web Push for browser/PWA users; add FCM for
  the installed app. They coexist behind the single `shouldNotify` gate.

---

## 10. File-by-file change list

### New (native + tooling)

| Path | Purpose | Committed? |
|---|---|---|
| `frontend/capacitor.config.ts` | Capacitor config (server.url, identity, splash) | ✅ |
| `frontend/capacitor-fallback/index.html` | offline fallback page (the only bundled web asset) | ✅ |
| `frontend/assets/icon-only.png`, `icon-foreground.png`, `icon-background.png`, `splash.png`, `splash-dark.png` | 1024/2732 sources for icon+splash generation | ✅ |
| `frontend/android/**` | generated native project | ✅ (except ignored build dirs) |
| `frontend/android/key.properties` | signing secrets | ❌ git-ignored |
| `frontend/lib/native/capacitor.ts` | `isNativeApp()` runtime guard | ✅ |
| `frontend/lib/native/back-button.tsx` | `BackButtonProvider` + `useBackInterceptor` | ✅ |

### Modified (web — additive, guarded)

| Path | Change | Risk |
|---|---|---|
| `frontend/package.json` | Capacitor deps + scripts | none (web build untouched) |
| `frontend/components/AuthGate.tsx` | wrap children in `BackButtonProvider` | none on web (listener inert) |
| `frontend/components/WhatsAppWidget.tsx` | one `useBackInterceptor(...)` call | none on web |
| `frontend/android/app/src/main/AndroidManifest.xml` | permissions (§11) | native only |
| `frontend/android/app/build.gradle` | `signingConfigs.release` from `key.properties` | native only |
| `frontend/.gitignore` (or root) | ignore `android/build`, `android/app/build`, `android/.gradle`, `android/local.properties`, `android/key.properties`, `*.keystore` | none |

### Explicitly NOT touched (surgical mode)

Backend (all of it), DB schema, auth flow, Socket.IO, Baileys, API routes,
message rendering, `lib/push.ts`, `public/sw.js`, notification pipeline,
`next.config.js` rewrites. The wrapper consumes these as-is over the network.

---

## 11. Android permissions

Declared in `AndroidManifest.xml`:

| Permission | Why | Justified |
|---|---|---|
| `INTERNET` | load the remote site + socket | ✅ (Capacitor default) |
| `ACCESS_NETWORK_STATE` | offline-fallback detection | ✅ (Capacitor default) |
| `RECORD_AUDIO` | voice notes (PTT) via `getUserMedia` in the WebView | ✅ existing feature |
| `MODIFY_AUDIO_SETTINGS` | audio routing for voice capture | ✅ supports voice notes |
| `POST_NOTIFICATIONS` (Android 13+) | forward-compat for FCM (Phase 2) | ⚠️ declared, unused in Phase 1 |

**Deliberately excluded:** camera, location, contacts, storage (scoped storage +
SAF cover file picking via the WebView), Bluetooth. None are needed.

> **Voice-note caveat:** declaring `RECORD_AUDIO` is necessary but the WebView
> must also be granted the mic at runtime. Capacitor's WebView grants the JS
> `getUserMedia` request only once the OS-level `RECORD_AUDIO` is granted, so the
> first record tap may need a runtime prompt. If recording fails silently in the
> app, this is the cause — tracked as a known limitation (see RISKS), fixable
> with a small runtime-permission request without backend changes.

---

## RISKS

1. **Client changes need a deploy to take effect.** Because `server.url` loads
   prod, the back-button hook (and any web change) is live in the app only after
   the frontend is deployed to the VPS. **Order of operations: deploy frontend →
   then build APK.** — *Mitigation:* documented; the APK itself rarely changes.
2. **No background/closed push** (Phase 1). — *Mitigation:* in-app socket alerts
   cover foreground; FCM is the Phase-2 path.
3. **TLS cert must be valid for `151-243-101-134.nip.io`.** A self-signed/expired
   cert makes the WebView show a blank/error screen (stricter than desktop
   Chrome). — *Mitigation:* verify a real (e.g. Let's Encrypt) cert; do **not**
   enable `cleartext`/ignore-TLS as a workaround.
4. **Cookie persistence in WebView.** Session cookies are first-party to the prod
   domain and persist across launches via Android `CookieManager`. If the prod
   cookie is `SameSite=None; Secure`, HTTPS satisfies it. — *Mitigation:* prod is
   HTTPS; no cookie/auth code changes. Verify auto-login survives an app restart
   in QA.
5. **Voice-note mic grant** in WebView (see §11). — *Mitigation:* known
   limitation; small runtime-permission addition if needed.
6. **Keystore loss = cannot update the app id ever again.** — *Mitigation:* store
   `4xbo-release.keystore` + passwords in the company password manager + an
   offsite backup.
7. **WebView version skew** across cheap/old devices (CSS/JS support). —
   *Mitigation:* WebView is Play-updated on modern Android; the site already
   targets evergreen Chromium.

## EDGE CASES

- **Back press with a modal/drawer open** → interceptor closes it first, never
  exits.
- **Back press deep in `/admin/*`** → walks history back toward `/whatsapp`,
  exits only from the root route.
- **Push notification tap (Phase 2)** → reuse the existing SW→page bridge
  semantics (`open_chat` → `/whatsapp?chat=`) already wired in `AuthGate`.
- **Offline launch** → WebView shows `capacitor-fallback/index.html` instead of a
  white screen; auto-reloads when connectivity returns (page has a retry).
- **Token/session expiry** → handled by the existing `AuthGate` 401 → `/login`
  redirect; identical in the app.

## TEST CASES

1. Install `app-debug.apk`; launch → prod login screen renders over HTTPS.
2. Log in → lands on `/whatsapp`; reopen app → still logged in (cookie persists).
3. Open a chat → **back** → chat list. On chat list → **back** → app exits.
4. Sidebar → `/employees` → **back** → returns toward `/whatsapp` (not exit).
5. Send/receive a WhatsApp message → appears in app **and** browser in realtime
   (same socket).
6. Deploy a trivial visible frontend change to the VPS → reopen app → change is
   present with **no** rebuild.
7. Airplane mode → launch → offline fallback page (not a white screen).
8. Release APK installs and runs; `app-release.apk` is signed (verify with
   `apksigner verify`).

## ROLLBACK STRATEGY

- **The web app is unaffected at all times** — browser/PWA users never touch the
  Android artifacts.
- To remove the wrapper entirely: delete `frontend/android/`,
  `frontend/capacitor.config.ts`, `frontend/capacitor-fallback/`,
  `frontend/assets/`, `frontend/lib/native/`, revert the 3 web edits
  (`package.json`, `AuthGate.tsx`, `WhatsAppWidget.tsx`), `npm install`. Zero
  backend/DB impact.
- The two web edits are individually revertible: the `BackButtonProvider`
  wrapper and the single `useBackInterceptor` call are inert on web, so reverting
  them changes nothing for browser users.
- Employees on an old APK keep working — the app just loads whatever the VPS
  currently serves.

---

## Future iOS

The implementation is Capacitor-native and introduces **no Android-only
architecture**. When needed:

```bash
cd frontend
npm install @capacitor/ios
npx cap add ios
npx @capacitor/assets generate --ios
npx cap sync ios
```

The same `server.url`, the same back-button provider (iOS has no hardware back
button, so the interceptor simply never fires there — no code change), and the
same FCM-or-APNs decision for push (APNs via the same `@capacitor/push-notifications`
plugin). No rework required.

---

## Maintainer cheat-sheet

| I changed… | I need to… |
|---|---|
| Website code (UI/feature/API/page) | **Nothing** — deploy to VPS; app updates live |
| App icon / name / package id / splash | edit `assets/` or `capacitor.config.ts` → `cap sync` → rebuild APK |
| Capacitor plugin / native config | `cap sync` → rebuild APK |
| Domain URL | edit `server.url` in `capacitor.config.ts` → `cap sync` → rebuild APK |
| Back-button behaviour | edit `lib/native/back-button.tsx` → **deploy frontend** (it runs from server.url) |
