//! Reopening windows and tabs (spec §8.3). Each window's page sends its tabs as
//! plain data (folders, layouts and names, never scrollback or commands), and
//! Rust adds where the window is and writes `session.json` in the config folder.
//! At launch the first window asks for the saved session once: it takes the
//! first saved window's tabs for itself, and Rust opens the others.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewWindow};

/// Bigger than any real window's tabs: a page sending more is refused.
const MAX_STATE: usize = 256 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Saved {
    #[serde(default)]
    pub x: Option<f64>,
    #[serde(default)]
    pub y: Option<f64>,
    pub width: f64,
    pub height: f64,
    #[serde(default)]
    pub maximized: bool,
    /// The page's own data, which the page checks when it reads it back.
    pub tabs: Value,
}

#[derive(Serialize, Deserialize, Default, Debug, PartialEq)]
struct File {
    version: u32,
    windows: Vec<Saved>,
}

#[derive(Default)]
pub struct Session {
    /// The open windows, by label, with when each opened, to keep their order.
    open: Mutex<HashMap<String, (u64, Saved)>>,
    /// What the last run left, until the first window takes it.
    left: Mutex<Option<Vec<Saved>>>,
    next: AtomicU64,
    /// Set once the app is quitting: windows that close then are still reopened.
    quitting: AtomicBool,
    path: Mutex<Option<PathBuf>>,
    /// While quitting: the windows still sending their last changes.
    flushing: Mutex<HashSet<String>>,
    flushed: Condvar,
    /// The last ordinary window to close while the quick terminal stays open:
    /// kept to reopen, until another ordinary window opens and takes its place.
    fallback: Mutex<Option<String>>,
}

/// A window `label` is about to be kept: if it is a new one and a closed window
/// was being kept in its place, that closed window is forgotten.
fn replace_fallback<T>(open: &mut HashMap<String, T>, fallback: &mut Option<String>, label: &str) {
    if open.contains_key(label) || fallback.as_deref() == Some(label) {
        return;
    }
    if let Some(closed) = fallback.take() {
        open.remove(&closed);
    }
}

/// True when saved tabs hold at least one tab.
fn has_tabs(tabs: &Value) -> bool {
    tabs.get("tabs").and_then(Value::as_array).is_some_and(|t| !t.is_empty())
}

/// Reads a session file, or nothing when it is missing, unreadable or from
/// another version.
fn read(path: &std::path::Path) -> Option<Vec<Saved>> {
    let text = std::fs::read_to_string(path).ok()?;
    let file: File = serde_json::from_str(&text).ok()?;
    (file.version == 1).then_some(file.windows)
}

/// Writes a session file through a temporary file, so a crash never leaves half of one.
fn write(path: &std::path::Path, windows: Vec<Saved>) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(&File { version: 1, windows }).map_err(std::io::Error::other)?)?;
    std::fs::rename(&tmp, path)
}

impl Session {
    /// Reads what the last run left. Called once, at launch.
    pub fn load(&self, app: &AppHandle) {
        let path = app.path().app_config_dir().ok().map(|d| d.join("session.json"));
        *self.left.lock().unwrap() = path.as_deref().and_then(read);
        *self.path.lock().unwrap() = path;
    }

    fn save(&self) {
        let windows = {
            let open = self.open.lock().unwrap();
            let mut list: Vec<&(u64, Saved)> = open.values().collect();
            list.sort_by_key(|(order, _)| *order);
            list.into_iter().map(|(_, s)| s.clone()).collect()
        };
        if let Some(path) = self.path.lock().unwrap().as_deref() {
            let _ = write(path, windows);
        }
    }

    /// Keeps a window's tabs and where it is.
    fn put(&self, window: &WebviewWindow, tabs: Option<Value>) {
        // Asked before taking the lock: off the main thread, asking a window waits
        // for the main thread, which may be waiting for the lock in `moved`.
        if window.label() == crate::quick::LABEL {
            return; // never reopened: the shortcut brings it back
        }
        let at = Place::of(window);
        let mut open = self.open.lock().unwrap();
        replace_fallback(&mut open, &mut self.fallback.lock().unwrap(), window.label());
        let next = &self.next;
        let entry = open.entry(window.label().to_string()).or_insert_with(|| {
            (next.fetch_add(1, Ordering::Relaxed), Saved { x: None, y: None, width: 0.0, height: 0.0, maximized: false, tabs: Value::Null })
        });
        if let Some(tabs) = tabs {
            entry.1.tabs = tabs;
        }
        at.apply(&mut entry.1);
    }

    /// Keeps a reopened window as it was saved, before it is maximized: asking
    /// the window now could read its maximized size as the one to go back to.
    fn seed(&self, window: &WebviewWindow, saved: Saved) {
        let order = self.next.fetch_add(1, Ordering::Relaxed);
        self.open.lock().unwrap().insert(window.label().to_string(), (order, saved));
    }

    /// Asks every window but `except` to send the changes it has not sent yet,
    /// and waits for them, a second and a half at most. Call it off the main
    /// thread, which runs the windows' answers.
    pub fn flush(&self, app: &AppHandle, except: &str) {
        let labels: HashSet<String> = app.webview_windows().into_keys().filter(|l| l != except).collect();
        if labels.is_empty() {
            return;
        }
        *self.flushing.lock().unwrap() = labels.clone();
        for label in &labels {
            let _ = app.emit_to(label.as_str(), "session-flush", ());
        }
        let waiting = self.flushing.lock().unwrap();
        let _ = self.flushed.wait_timeout_while(waiting, Duration::from_millis(1500), |w| !w.is_empty());
    }

    /// A window moved or changed size: remember where it is, for when it closes.
    pub fn moved(&self, window: &WebviewWindow) {
        let at = Place::of(window);
        if let Some((_, saved)) = self.open.lock().unwrap().get_mut(window.label()) {
            at.apply(saved);
        }
    }

    /// A window closed. While others stay open it is forgotten; the last one,
    /// and every window while quitting, is kept to reopen next time.
    pub fn closed(&self, app: &AppHandle, label: &str) {
        if label == crate::quick::LABEL {
            return;
        }
        // The quick terminal, even hidden, isn't a window you left open.
        let others = app.webview_windows().keys().any(|l| l != label && l != crate::quick::LABEL);
        if !self.quitting.load(Ordering::SeqCst) {
            let mut open = self.open.lock().unwrap();
            let mut fallback = self.fallback.lock().unwrap();
            if others {
                open.remove(label);
                if fallback.as_deref() == Some(label) {
                    *fallback = None;
                }
            } else {
                // The last one: kept to reopen, unless another window opens after it.
                *fallback = Some(label.to_string());
            }
        }
        self.save();
    }

    /// The app is quitting: every window open now reopens next time.
    pub fn quitting(&self) {
        if !self.quitting.swap(true, Ordering::SeqCst) {
            self.save();
        }
    }
}

/// Where a window is, in logical pixels.
struct Place {
    maximized: bool,
    size: Option<(f64, f64)>,
    pos: Option<(f64, f64)>,
}

impl Place {
    fn of(window: &WebviewWindow) -> Place {
        let scale = window.scale_factor().unwrap_or(1.0);
        Place {
            maximized: window.is_maximized().unwrap_or(false),
            size: window.inner_size().ok().map(|s| s.to_logical::<f64>(scale)).map(|s| (s.width, s.height)),
            pos: window.outer_position().ok().map(|p| p.to_logical::<f64>(scale)).map(|p| (p.x, p.y)),
        }
    }

    /// A maximized window keeps the size it had before, so it un-maximizes to that.
    fn apply(self, saved: &mut Saved) {
        saved.maximized = self.maximized;
        if self.maximized && saved.width > 0.0 {
            return;
        }
        if let Some((w, h)) = self.size {
            saved.width = w;
            saved.height = h;
        }
        if let Some((x, y)) = self.pos {
            saved.x = Some(x);
            saved.y = Some(y);
        }
    }
}

/// True when a window at `x`, `y` would show its title bar on a screen that is
/// still there.
fn on_screen(app: &AppHandle, x: f64, y: f64) -> bool {
    app.available_monitors().unwrap_or_default().iter().any(|m| {
        let scale = m.scale_factor();
        let at = m.position().to_logical::<f64>(scale);
        let size = m.size().to_logical::<f64>(scale);
        let (px, py) = (x + 60.0, y + 16.0);
        px >= at.x && px < at.x + size.width && py >= at.y && py < at.y + size.height
    })
}

/// Where a reopened window goes: its old place if a screen is still there.
pub fn position(app: &AppHandle, saved: &Saved) -> Option<(f64, f64)> {
    match (saved.x, saved.y) {
        (Some(x), Some(y)) if on_screen(app, x, y) => Some((x, y)),
        _ => None,
    }
}

/// Where a window of `size` (or its own size) sits in the middle of the main screen.
fn centred(window: &WebviewWindow, size: Option<(f64, f64)>) -> Option<(f64, f64)> {
    let screen = window.primary_monitor().ok().flatten().or_else(|| window.current_monitor().ok().flatten())?;
    let scale = screen.scale_factor();
    let at = screen.position().to_logical::<f64>(scale);
    let area = screen.size().to_logical::<f64>(scale);
    let (w, h) = match size {
        Some(size) => size,
        None => window.outer_size().ok().map(|s| s.to_logical::<f64>(window.scale_factor().unwrap_or(1.0))).map(|s| (s.width, s.height))?,
    };
    Some((at.x + ((area.width - w) / 2.0).max(0.0), at.y + ((area.height - h) / 2.0).max(0.0)))
}

/// A window's page sends its tabs here, a second or so after each change.
#[tauri::command]
pub fn session_save(state: tauri::State<'_, Session>, window: WebviewWindow, tabs: Value) -> Result<(), String> {
    if serde_json::to_string(&tabs).map_or(true, |s| s.len() > MAX_STATE) {
        return Err("too big".into());
    }
    state.put(&window, Some(tabs));
    state.save();
    Ok(())
}

/// A window answered `flush`: it has sent its changes, or had none to send.
#[tauri::command]
pub fn session_flushed(state: tauri::State<'_, Session>, window: WebviewWindow) {
    let mut waiting = state.flushing.lock().unwrap();
    if waiting.remove(window.label()) && waiting.is_empty() {
        state.flushed.notify_all();
    }
}

/// Called once by the first window at launch. With `reopen`, opens the other
/// saved windows and returns the first one's tabs for the caller; without it,
/// forgets them. Any later call, such as after a reload, returns nothing.
#[tauri::command]
pub async fn session_restore(app: AppHandle, window: WebviewWindow, reopen: bool) -> Option<Value> {
    if window.label() != "main" {
        return None;
    }
    let state = app.state::<Session>();
    let left = state.left.lock().unwrap().take()?;
    let mut left = left.into_iter().filter(|s| has_tabs(&s.tabs));
    if !reopen {
        return None;
    }
    let first = left.next()?;
    let size = (first.width >= 200.0 && first.height >= 120.0).then_some((first.width, first.height));
    if let Some((w, h)) = size {
        let _ = window.set_size(LogicalSize::new(w, h));
    }
    // Its screen gone, it goes in the middle of the main one, like the others.
    // Worked out here: `center()` would use its size from before `set_size`.
    let at = position(&app, &first);
    if let Some((x, y)) = at.or_else(|| centred(&window, size)) {
        let _ = window.set_position(LogicalPosition::new(x, y));
    }
    let tabs = first.tabs.clone();
    state.seed(&window, Saved { x: at.map(|p| p.0), y: at.map(|p| p.1), ..first.clone() });
    if first.maximized {
        let _ = window.maximize();
    }
    for saved in left {
        let start = serde_json::json!({ "restore": saved.tabs });
        let size = (saved.width >= 200.0 && saved.height >= 120.0).then_some((saved.width, saved.height));
        let at = position(&app, &saved);
        if let Ok(w) = crate::open_window(&app, size, at, start) {
            let maximized = saved.maximized;
            state.seed(&w, Saved { x: at.map(|p| p.0), y: at.map(|p| p.1), ..saved });
            if maximized {
                let _ = w.maximize();
            }
        }
    }
    state.save();
    Some(tabs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_reads_back_a_session() {
        let dir = std::env::temp_dir().join(format!("ks-term-session-{}", std::process::id()));
        let path = dir.join("session.json");
        assert_eq!(read(&path), None, "no file yet");
        let windows = vec![Saved {
            x: Some(10.0), y: None, width: 900.0, height: 580.0, maximized: true,
            tabs: serde_json::json!({ "active": 0, "tabs": [{ "name": "", "focus": 0, "tree": { "cwd": "/tmp" } }] }),
        }];
        write(&path, windows.clone()).unwrap();
        assert_eq!(read(&path), Some(windows));
        assert!(!dir.join("session.json.tmp").exists(), "the temporary file is renamed into place");

        std::fs::write(&path, r#"{"version":2,"windows":[]}"#).unwrap();
        assert_eq!(read(&path), None, "another version is ignored");
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read(&path), None, "a broken file is ignored");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_closed_last_window_is_kept_only_until_another_opens() {
        let mut open: HashMap<String, u8> = HashMap::from([("main".into(), 0)]);
        let mut fallback = Some("main".to_string());
        replace_fallback(&mut open, &mut fallback, "main");
        assert!(open.contains_key("main"), "its own last changes don't forget it");
        replace_fallback(&mut open, &mut fallback, "w-2");
        assert!(!open.contains_key("main"), "a new window takes its place");
        assert_eq!(fallback, None);

        let mut open: HashMap<String, u8> = HashMap::from([("main".into(), 0), ("w-2".into(), 1)]);
        let mut fallback = None;
        replace_fallback(&mut open, &mut fallback, "w-3");
        assert_eq!(open.len(), 2, "with nothing kept in place, nothing is forgotten");
    }

    #[test]
    fn only_windows_with_tabs_reopen() {
        assert!(has_tabs(&serde_json::json!({ "tabs": [{}] })));
        assert!(!has_tabs(&serde_json::json!({ "tabs": [] })));
        assert!(!has_tabs(&Value::Null));
    }
}
