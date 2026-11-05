//! 4XBO Support — Windows desktop client.
//!
//! A THIN Tauri wrapper around the live production web app. It never bundles,
//! duplicates, or runs any backend/frontend logic: the main window simply loads
//! the remote site, so every web deploy is reflected immediately, with no
//! desktop rebuild. The only code here is native desktop glue — single instance,
//! system tray, minimize-to-tray, native notifications, optional launch-on-
//! startup, links opened in the default browser, and an offline fallback page.

use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::{DownloadEvent, NewWindowResponse},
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

/// Reveal + focus the main window (used by the tray and single-instance).
fn show_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// Where a page's request for a new window goes (a chat link has
/// `target="_blank"`). WebView2 inside Tauri opens no new window on its own,
/// so a tap on a link used to do nothing. Pages of the app itself open in an
/// app window (same cookies, still signed in); web, mail and phone links go to
/// the default browser / handler; any other scheme (file:, javascript:, …) is
/// refused.
fn new_window_response(url: &tauri::Url, app_origin: Option<&str>) -> NewWindowResponse<tauri::Wry> {
    if app_origin == Some(url.origin().ascii_serialization().as_str()) {
        return NewWindowResponse::Allow;
    }
    if matches!(url.scheme(), "http" | "https" | "mailto" | "tel") {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
    NewWindowResponse::Deny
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
            let app_origin = app_url().parse::<tauri::Url>().ok().map(|u| u.origin().ascii_serialization());
            let _window = WebviewWindowBuilder::new(app, "main", initial_target())
                .title("4XBO Support")
                .inner_size(1200.0, 800.0)
                .min_inner_size(360.0, 600.0)
                .background_color((10, 10, 10, 255).into()) // #0A0A0A
                // Tells the site this shell toasts downloads itself, so it skips
                // its own "Saving …" hint (frontend/lib/native/tauri.ts).
                .initialization_script("window.__FOURXBO_DOWNLOAD_TOASTS__ = true;")
                // Links: open in the default browser (see new_window_response).
                .on_new_window(move |url, _features| new_window_response(&url, app_origin.as_deref()))
                // Downloads: WebView2 already saves into the Downloads folder
                // (unique name), but on its own it shows nothing, so a click on
                // Download looked like it did nothing. Keep its path and tell
                // the user where the file went.
                .on_download(|webview, event| {
                    if let DownloadEvent::Finished { path, success, .. } = event {
                        let name = path
                            .as_deref()
                            .and_then(|p| p.file_name())
                            .map(|n| n.to_string_lossy().into_owned());
                        let body = match (success, name) {
                            (true, Some(name)) => format!("Saved to Downloads: {name}"),
                            (true, None) => "Saved to your Downloads folder.".to_string(),
                            (false, _) => "Download failed. Try again.".to_string(),
                        };
                        let _ = webview
                            .app_handle()
                            .notification()
                            .builder()
                            .title("4XBO Support")
                            .body(body)
                            .show();
                    }
                    true
                })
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
