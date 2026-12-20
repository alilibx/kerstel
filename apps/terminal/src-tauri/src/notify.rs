//! Telling you when a long command finishes out of sight (spec §8.2). With the
//! app in front, the window you're in shows it as a message you can click. With
//! it behind other apps, the system shows a notification. Either one, clicked,
//! brings back the pane the command ran in.

use serde::Serialize;
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::{AppHandle, Emitter, Manager};

/// What a notification says and where it leads: `tag` names a pane to its window.
#[derive(Serialize, Clone)]
struct Note {
    title: String,
    body: String,
    label: String,
    tag: u32,
}

/// How many system notifications may wait for a click at once, each on its own
/// thread. Past this, one is shown without waiting, so clicking it does nothing.
const MAX_WAITING: usize = 32;
static WAITING: AtomicUsize = AtomicUsize::new(0);

/// Tells you that a command in this window finished. `title` and `body` hold the
/// program's name and never its arguments, which can hold tokens.
#[tauri::command]
pub fn notify(app: AppHandle, window: tauri::Window, title: String, body: String, tag: u32) {
    let note = Note { title, body, label: window.label().to_string(), tag };
    let focused = app.webview_windows().into_values().find(|w| w.is_focused().unwrap_or(false));
    match focused {
        // macOS doesn't show a notification from the app in front, and a message
        // in the window you're looking at is quieter anyway.
        Some(w) => {
            let _ = app.emit_to(w.label(), "notify-toast", note);
        }
        None => {
            std::thread::spawn(move || show(&app, note));
        }
    }
}

/// Brings back the window `label` and its pane `tag`, as clicking a notification does.
#[tauri::command]
pub fn show_pane(app: AppHandle, label: String, tag: u32) {
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit_to(&label, "show-pane", tag);
    }
}

fn show(app: &AppHandle, note: Note) {
    #[cfg(target_os = "macos")]
    set_application(app);
    let mut n = notify_rust::Notification::new();
    n.summary(&note.title).body(&note.body);
    // No sound: notify-rust plays none unless asked.
    #[cfg(all(unix, not(target_os = "macos")))]
    n.appname(&app.package_info().name).action("default", "Show");
    let wait = WAITING.fetch_add(1, Ordering::SeqCst) < MAX_WAITING;
    if let Ok(handle) = n.show() {
        if wait {
            // Returns when the notification is clicked or closed. On macOS this is
            // also what sends it; dropping the handle unwaited sends it too.
            handle.wait_for_action(|action| {
                if action == "default" {
                    show_pane(app.clone(), note.label.clone(), note.tag);
                }
            });
        }
    }
    WAITING.fetch_sub(1, Ordering::SeqCst);
}

/// Notifications on macOS come from an app bundle. One run with `cargo run` has
/// none, so it borrows Terminal's, as tauri-plugin-notification does.
#[cfg(target_os = "macos")]
fn set_application(app: &AppHandle) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let id = if tauri::is_dev() { "com.apple.Terminal".to_string() } else { app.config().identifier.clone() };
        let _ = notify_rust::set_application(&id);
    });
}
