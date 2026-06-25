// Prevents an extra console window from appearing alongside the app on Windows
// release builds. Debug builds keep the console for logs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    fourxbo_desktop_lib::run();
}
