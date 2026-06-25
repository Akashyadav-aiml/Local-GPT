//! 4XBO Support — Windows desktop client.
//!
//! A THIN Tauri wrapper around the live production web app. It never bundles,
//! duplicates, or runs any backend/frontend logic: the main window simply loads
//! the remote site, so every web deploy is reflected immediately, with no
//! desktop rebuild. The only code here is native desktop glue — single instance,
//! system tray, minimize-to-tray, native notifications, optional launch-on-
//! startup, and an offline fallback page.

use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_notification::NotificationExt;

/// THE single config value: which web app this desktop client wraps.
/// Override at runtime with the `FOURXBO_URL` environment variable.
const DEFAULT_URL: &str = "https://chat.4xbo.com";

fn app_url() -> String {
    std::env::var("FOURXBO_URL").unwrap_or_else(|_| DEFAULT_URL.to_string())
}

/// Best-effort, dependency-free reachability probe: resolve the host and try a
/// short TCP connect on 443. Used only to decide whether to open the live site
/// or the bundled offline page at launch.
fn is_reachable(url: &str) -> bool {
    let host = url
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    if host.is_empty() {
        return false;
    }
    match (host, 443u16).to_socket_addrs() {
        Ok(mut addrs) => addrs
            .next()
            .map(|addr| TcpStream::connect_timeout(&addr, Duration::from_secs(4)).is_ok())
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// Live site when reachable, the bundled offline page otherwise.
fn initial_target() -> WebviewUrl {
    let url = app_url();
    match (is_reachable(&url), url.parse()) {
        (true, Ok(parsed)) => WebviewUrl::External(parsed),
        _ => WebviewUrl::App("index.html".into()),
    }
}

/// Injected into every page load. Forwards the web Notification API to native
/// OS toasts WITHOUT changing existing behaviour: the original Notification is
/// still constructed and returned (the web app's logic is untouched) — we only
/// ALSO raise a native toast. Fully guarded: if the Tauri bridge or the web
/// Notification API is unavailable, it silently no-ops.
const NOTIFICATION_BRIDGE: &str = r#"
(function () {
  try {
    var bridge = window.__TAURI__ && window.__TAURI__.notification;
    if (!bridge || typeof bridge.sendNotification !== 'function') return;
    function fire(title, options) {
      try {
        bridge.sendNotification({
          title: String(title == null ? '4XBO Support' : title),
          body: options && options.body != null ? String(options.body) : undefined
        });
      } catch (e) {}
    }
    var Original = window.Notification;
    if (!Original) {
      var Shim = function (title, options) { fire(title, options); };
      Shim.permission = 'granted';
      Shim.requestPermission = function (cb) { if (cb) cb('granted'); return Promise.resolve('granted'); };
      window.Notification = Shim;
      return;
    }
    var Patched = function (title, options) { fire(title, options); return new Original(title, options); };
    Patched.prototype = Original.prototype;
    try {
      Object.defineProperty(Patched, 'permission', { get: function () { return Original.permission; } });
    } catch (e) { Patched.permission = Original.permission; }
    Patched.requestPermission = function () { return Original.requestPermission.apply(Original, arguments); };
    window.Notification = Patched;
  } catch (e) {}
})();
"#;

/// Reveal + focus the main window (used by the tray and single-instance).
fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // One-time "still running in the tray" hint, shown on first minimize-to-tray.
    let tray_hint_shown = AtomicBool::new(false);

    tauri::Builder::default()
        // Single instance MUST be registered first: a second launch focuses the
        // existing window instead of opening a duplicate.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            None::<Vec<&str>>,
        ))
        .setup(|app| {
            // ---- main window: the live web app (or the offline fallback) ----
            let _window = WebviewWindowBuilder::new(app, "main", initial_target())
                .title("4XBO Support")
                .inner_size(1200.0, 800.0)
                .min_inner_size(360.0, 600.0)
                .background_color((10, 10, 10, 255).into()) // #0A0A0A
                .initialization_script(NOTIFICATION_BRIDGE)
                .build()?;

            // ---- system tray: Open / Reload / Start with Windows / Quit -----
            let autostart_on = app.autolaunch().is_enabled().unwrap_or(false);

            let open_i = MenuItem::with_id(app, "open", "Open", true, None::<&str>)?;
            let reload_i = MenuItem::with_id(app, "reload", "Reload", true, None::<&str>)?;
            let autostart_i = CheckMenuItem::with_id(
                app,
                "autostart",
                "Start with Windows",
                true,
                autostart_on,
                None::<&str>,
            )?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open_i,
                    &reload_i,
                    &PredefinedMenuItem::separator(app)?,
                    &autostart_i,
                    &PredefinedMenuItem::separator(app)?,
                    &quit_i,
                ],
            )?;

            let autostart_handle = autostart_i.clone();
            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("4XBO Support")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "reload" => {
                        if let Some(window) = app.get_webview_window("main") {
                            if let Ok(url) = app_url().parse::<tauri::Url>() {
                                let _ = window.navigate(url);
                            }
                            show_main(app);
                        }
                    }
                    "autostart" => {
                        let manager = app.autolaunch();
                        let enabled = manager.is_enabled().unwrap_or(false);
                        let _ = if enabled { manager.disable() } else { manager.enable() };
                        let now = manager.is_enabled().unwrap_or(!enabled);
                        let _ = autostart_handle.set_checked(now);
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            Ok(())
        })
        // Minimize to tray: closing the window hides it instead of quitting.
        .on_window_event(move |window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
                if !tray_hint_shown.swap(true, Ordering::SeqCst) {
                    let _ = window
                        .app_handle()
                        .notification()
                        .builder()
                        .title("4XBO Support")
                        .body("Still running in the system tray. Right-click the tray icon to quit.")
                        .show();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running 4XBO Support");
}
