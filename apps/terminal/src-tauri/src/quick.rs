//! The quick terminal (spec §9.2): a global shortcut you choose in Settings
//! shows and hides a window that drops in at the top of the screen you're on.
//! It hides when it loses the focus and keeps its tabs while hidden. It is
//! never saved for reopening, and doesn't count as a window you left open.

use std::str::FromStr;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};

pub const LABEL: &str = "quick";

/// When the quick terminal last hid because it lost the focus.
static BLURRED: Mutex<Option<Instant>> = Mutex::new(None);

/// It lost the focus: it hides. On X11 pressing the shortcut itself takes the
/// focus away for a moment, so `toggle` then leaves it hidden.
pub fn blurred(window: &tauri::Window) {
    let _ = window.hide();
    *BLURRED.lock().unwrap() = Some(Instant::now());
}

/// False where global shortcuts can't work: a Wayland session, which gives
/// an app keys only while one of its own windows has the focus.
pub fn available() -> bool {
    let set = |name: &str| std::env::var(name).is_ok_and(|v| !v.is_empty());
    !(cfg!(target_os = "linux") && (set("WAYLAND_DISPLAY") || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v == "wayland")))
}

/// True for a shortcut that parses and holds Ctrl, Alt or ⌘, or is a function
/// key: Shift alone would take a character from every app.
pub fn valid(shortcut: &str) -> bool {
    let Ok(s) = Shortcut::from_str(shortcut) else { return false };
    let function = matches!(
        s.key,
        Code::F1 | Code::F2 | Code::F3 | Code::F4 | Code::F5 | Code::F6 | Code::F7 | Code::F8 | Code::F9 | Code::F10
            | Code::F11 | Code::F12 | Code::F13 | Code::F14 | Code::F15 | Code::F16 | Code::F17 | Code::F18 | Code::F19
            | Code::F20 | Code::F21 | Code::F22 | Code::F23 | Code::F24
    );
    function || s.mods.intersects(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SUPER)
}

/// Moves the shortcut from `old` to `new` (empty is none). When `new` can't be
/// had, `old` stays and the error says why.
pub fn change(app: &AppHandle, old: &str, new: &str) -> Result<(), String> {
    if old == new {
        return Ok(());
    }
    if !new.is_empty() && !available() {
        return Err("Global shortcuts don't work on Wayland, so the quick terminal is off.".into());
    }
    let shortcuts = app.global_shortcut();
    if !old.is_empty() {
        let _ = shortcuts.unregister(old);
    }
    if !new.is_empty() && shortcuts.register(new).is_err() {
        if !old.is_empty() {
            let _ = shortcuts.register(old);
        }
        return Err("Couldn't use that shortcut: another app may have it. Try another.".into());
    }
    Ok(())
}

/// At launch: takes the saved shortcut, if it can.
pub fn start(app: &AppHandle, shortcut: &str) {
    if !shortcut.is_empty() && available() && app.global_shortcut().register(shortcut).is_err() {
        eprintln!("Kerstel Terminal: couldn't register the quick terminal's shortcut {shortcut}");
    }
}

/// The shortcut was pressed: hides the quick terminal if it is showing, and
/// otherwise brings it to the top of the screen you're on, opening it the first time.
pub fn toggle(app: &AppHandle) {
    if BLURRED.lock().unwrap().is_some_and(|t| t.elapsed() < Duration::from_millis(400)) {
        return; // this press already hid it
    }
    match app.get_webview_window(LABEL) {
        // Not asking whether it has the focus: holding the shortcut's keys takes
        // the focus from it for a moment on X11, so it would never hide.
        Some(w) if w.is_visible().unwrap_or(false) => {
            let _ = w.hide();
        }
        Some(w) => show(app, &w),
        None => {
            if let Ok(w) = create(app) {
                show(app, &w);
            }
        }
    }
}

fn show(app: &AppHandle, window: &WebviewWindow) {
    place(app, window);
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
}

/// Across most of the top of the screen under the pointer, below the menu bar
/// or panel: up to 1100 points wide and 45% of the screen high.
fn place(app: &AppHandle, window: &WebviewWindow) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else { return };
    let scale = monitor.scale_factor();
    let area = monitor.work_area();
    let (aw, ah) = (area.size.width as f64, area.size.height as f64);
    let width = (1100.0 * scale).min(aw - 40.0 * scale).max(aw.min(420.0 * scale));
    let height = (ah * 0.45).clamp((260.0 * scale).min(ah), ah);
    let x = area.position.x as f64 + (aw - width) / 2.0;
    let _ = window.set_size(PhysicalSize::new(width.round() as u32, height.round() as u32));
    let _ = window.set_position(PhysicalPosition::new(x.round() as i32, area.position.y));
}

fn create(app: &AppHandle) -> Result<WebviewWindow, String> {
    let mut config = app.config().app.windows.first().cloned().ok_or("no window to copy")?;
    config.label = LABEL.into();
    config.title = "Quick Terminal".into();
    config.visible = false;
    config.center = false;
    config.decorations = false;
    config.always_on_top = true;
    config.skip_taskbar = true;
    config.visible_on_all_workspaces = true;
    WebviewWindowBuilder::from_config(app, &config)
        .map_err(|e| e.to_string())?
        .initialization_script(r#"window.__KT_START__ = { "quick": true };"#)
        .build()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shortcut_needs_a_modifier_other_than_shift_or_a_function_key() {
        assert!(valid("Alt+Space"));
        assert!(valid("Control+Shift+KeyT"));
        assert!(valid("Super+Backquote"));
        assert!(valid("F12"));
        assert!(!valid("Shift+KeyA"), "Shift alone would take a capital letter from every app");
        assert!(!valid("KeyA"));
        assert!(!valid("Alt+Nonsense"));
        assert!(!valid(""));
    }
}
