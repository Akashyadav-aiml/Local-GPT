# 4XBO Support — Windows Desktop Client

A **thin desktop wrapper** (Tauri v2) around the live production web app at
**https://chat.4xbo.com**. The native window simply loads the remote site, so:

- It looks and behaves exactly like the web app.
- **Any UI/feature you deploy to the website appears automatically** — no desktop
  rebuild required.
- Authentication (HTTPS session cookies), Socket.IO, media upload/download, RBAC,
  APIs, and routes all run **unchanged**, against production.

This project is **completely isolated** from the existing app. It bundles **no**
backend, database, Express server, API, or Baileys — it is a client only. It is
the desktop sibling of the existing Android (Capacitor) wrapper.

> The single WhatsApp/Baileys engine continues to run only on the server. This
> client never runs it (which would corrupt the session) — it only displays the
> site.

---

## Project layout

```
desktop/
├── package.json            # @tauri-apps/cli + npm scripts (dev/build/icon)
├── icons/
│   └── app-icon.png        # 1024×1024 source logo → run `npm run icon` to (re)generate
├── src/                    # bundled local assets (offline fallback only)
│   ├── index.html          # reused verbatim from the Android offline page
│   └── icon.jpg            # brand icon for the offline page
└── src-tauri/
    ├── Cargo.toml
    ├── build.rs
    ├── tauri.conf.json     # productName/identifier/bundle targets (msi + nsis)
    ├── capabilities/
    │   ├── default.json    # core + notification for the app window
    │   └── remote.json     # grants the live site NOTIFICATION access only
    ├── icons/              # generated app icons (icon.ico, *.png, …)
    └── src/
        ├── main.rs
        └── lib.rs          # window, tray, single-instance, offline, notifications
```

---

## Prerequisites (build machine — Windows 10/11)

1. **Rust** (stable): https://rustup.rs → `rustup default stable`
2. **Microsoft C++ Build Tools** — “Desktop development with C++” workload
   (MSVC linker + Windows SDK). Required to compile Rust on Windows.
3. **WebView2 runtime** — preinstalled on Windows 10/11 (Evergreen). No bundling
   needed.
4. **Node.js 18+** — only to run the Tauri CLI (`@tauri-apps/cli`).

Verify: `rustc --version` and `node --version` should both print a version.

---

## Install & run

```bash
cd desktop
npm install          # installs @tauri-apps/cli

npm run dev          # dev: opens the window pointing at the live site
npm run build        # release: compiles + produces installers
```

### Build output

`npm run build` produces (under `src-tauri/target/release/`):

| Artifact | Path |
|---|---|
| Executable (`.exe`) | `src-tauri/target/release/fourxbo-desktop.exe` |
| MSI installer | `src-tauri/target/release/bundle/msi/4XBO Support_<version>_x64_en-US.msi` |
| NSIS installer (`.exe`) | `src-tauri/target/release/bundle/nsis/4XBO Support_<version>_x64-setup.exe` |

---

## Configuration — the URL (single value)

The wrapped URL is defined in **one** place: `DEFAULT_URL` in
`src-tauri/src/lib.rs`.

```rust
const DEFAULT_URL: &str = "https://chat.4xbo.com";
```

You can also override it at runtime without recompiling, via the `FOURXBO_URL`
environment variable — handy for pointing a build at a staging host:

```powershell
$env:FOURXBO_URL = "https://staging.4xbo.com"; & ".\4XBO Support.exe"
```

---

## Native features

| Feature | Behaviour |
|---|---|
| Native window | 1200×800 (min 360×600), title **4XBO Support**, background `#0A0A0A`. |
| Custom icon | App + tray icon generated from `icons/app-icon.png`. |
| Single instance | A second launch focuses the running window (no duplicate). |
| System tray | **Open** · **Reload** · **Start with Windows** (toggle) · **Quit**. Left-click the tray = Open. |
| Minimize to tray | Closing the window **hides** it (keeps running); quit only from the tray (or `app.exit`). |
| Native notifications | The website raises Windows toasts through the notification plugin (see note). |
| Downloads | WebView2 saves into the Downloads folder (unique name). Since 1.0.1 a Windows toast says "Saved to Downloads: <name>" or "Download failed" (`.on_download` in `lib.rs`); the shell also sets `window.__FOURXBO_DOWNLOAD_TOASTS__`, and without it (1.0.0) the website shows its own "Saving <name>" toast instead. |
| Links | A chat link (`target="_blank"`) opens in the **default browser** since 1.0.2 (`on_new_window` → `new_window_response` in `lib.rs`); before, WebView2 inside Tauri opened nothing. Pages of the app itself open in an app window (same sign-in); `file:`, `javascript:` and other schemes are refused. Same-window navigations are left alone, so Meetings' Connect Google still runs inside the app. |
| Launch on startup | Optional, toggled from the tray (`tauri-plugin-autostart`). |
| Offline fallback | If the site is unreachable **at launch**, the bundled offline page is shown; it auto-recovers when connectivity returns, and **Reload** retries the live site. |

### Notifications — important

- **Native OS toasts only fire for an *installed* app on Windows.** In `npm run dev`
  they show under the “PowerShell” name/icon — that’s expected. Install the MSI/NSIS
  build to see them branded as **4XBO Support**.
- The in-app sound + popup that the website already shows work **in-window** as-is.
- WebView2 reports the web `Notification` permission as **denied** and has no Web
  Push, so the website (`frontend/lib/native/tauri.ts`) detects the app and calls the
  plugin's `notify` command directly; `capabilities/remote.json` allows that for the
  live site only. Toasts carry the title and text; clicking one does not open the chat.
- Up to 1.0.0 `lib.rs` also injected a bridge that wrapped `window.Notification`.
  Together with the plugin's own `Notification` it recursed forever (stack overflow,
  no toast), so it was removed; the website no longer calls `new Notification` here.

---

## Icons

The app/tray icons live in `src-tauri/icons/` and were generated from
`icons/app-icon.png` (a 1024×1024 PNG derived from the brand logo).

To regenerate after changing the logo:

```bash
cd desktop
npm run icon         # tauri icon icons/app-icon.png  → writes src-tauri/icons/*
```

---

## Optional: auto-updater

Not enabled by default (it requires signing keys + a release endpoint, which
would otherwise break a plain build). To enable later:

1. `cargo add tauri-plugin-updater` (in `src-tauri/`) and add the npm package.
2. Generate a key pair: `npm run tauri signer generate -- -w ~/.tauri/4xbo.key`.
3. In `tauri.conf.json` add:
   ```json
   "plugins": {
     "updater": {
       "pubkey": "<public key>",
       "endpoints": ["https://chat.4xbo.com/desktop/latest.json"]
     }
   }
   ```
4. Register the plugin in `lib.rs`: `.plugin(tauri_plugin_updater::Builder::new().build())`
   and add `"updater:default"` to `capabilities/default.json`.
5. Build with `TAURI_SIGNING_PRIVATE_KEY` set; host the generated `latest.json`
   + artifacts at the endpoint.

---

## What this project does NOT do

- Does not modify the existing backend or frontend in any way.
- Does not bundle or run a backend, database, API, or Baileys.
- Does not duplicate or migrate any app logic.
- Does not change API contracts, routes, RBAC, or authentication.

It only adds native Windows capabilities around the existing production website.
