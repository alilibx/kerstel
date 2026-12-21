//! Settings (spec §9.1): a few choices kept in `settings.json` in the config
//! folder. Every window reads them at launch, and a change made in one window
//! reaches the others as a `settings` event.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

const FONT_MIN: f64 = 9.0;
const FONT_MAX: f64 = 28.0;
/// How long a command runs before you hear it finished: 0 is never.
const NOTIFY_AFTER: [u32; 4] = [10, 30, 60, 0];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    /// A font installed on this machine, or empty for JetBrains Mono.
    pub font_family: String,
    pub font_size: f64,
    /// "system", "dark" or "light".
    pub appearance: String,
    /// macOS: Option sends Meta (Esc+key) rather than typing `@`, `#` and the like.
    pub option_as_meta: bool,
    /// Seconds: 10, 30, 60, or 0 for never.
    pub notify_after: u32,
    pub reopen: bool,
    pub hints: bool,
    /// The quick terminal's global shortcut, such as "Alt+Space", or empty for none.
    pub quick_shortcut: String,
    /// Look for a new version of Kerstel Terminal at launch and every few hours (update.rs).
    pub check_updates: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            font_family: String::new(),
            font_size: 13.5,
            appearance: "system".into(),
            option_as_meta: true,
            notify_after: 10,
            reopen: true,
            hints: true,
            quick_shortcut: String::new(),
            check_updates: true,
        }
    }
}

impl Settings {
    /// Brings every value back into range, so a hand-edited file can't break a window.
    fn normalize(mut self) -> Self {
        let d = Settings::default();
        self.font_family = font_name(&self.font_family);
        self.font_size = if self.font_size.is_finite() { (self.font_size * 2.0).round() / 2.0 } else { d.font_size };
        self.font_size = self.font_size.clamp(FONT_MIN, FONT_MAX);
        if !["system", "dark", "light"].contains(&self.appearance.as_str()) {
            self.appearance = d.appearance;
        }
        if !NOTIFY_AFTER.contains(&self.notify_after) {
            self.notify_after = d.notify_after;
        }
        if !self.quick_shortcut.is_empty() && !crate::quick::valid(&self.quick_shortcut) {
            self.quick_shortcut = d.quick_shortcut;
        }
        self
    }

    /// These settings with the keys of `changes` laid over them. A key with a
    /// value of the wrong kind is ignored, and so is a key that isn't a setting.
    fn merged(&self, changes: &Value) -> Settings {
        let mut out = self.clone();
        let Some(changes) = changes.as_object() else { return out };
        let mut whole = serde_json::to_value(&out).unwrap_or(Value::Null);
        for (key, value) in changes {
            let Some(slot) = whole.get_mut(key) else { continue };
            let old = std::mem::replace(slot, value.clone());
            match serde_json::from_value::<Settings>(whole.clone()) {
                Ok(next) => out = next,
                Err(_) => whole[key] = old,
            }
        }
        out.normalize()
    }
}

/// A font family name, or empty: letters, digits, spaces and `-_.+`, so it can
/// go in a CSS font list without quoting trouble.
fn font_name(name: &str) -> String {
    let name = name.trim();
    if name.chars().count() <= 64 && name.chars().all(|c| c.is_alphanumeric() || " -_.+".contains(c)) {
        name.to_string()
    } else {
        String::new()
    }
}

/// Reads a settings file. None when there is none, so the page can bring over
/// what it kept before; a broken file gives the defaults.
fn read(path: &Path) -> Option<Settings> {
    let text = std::fs::read_to_string(path).ok()?;
    Some(serde_json::from_str::<Settings>(&text).unwrap_or_default().normalize())
}

fn write(path: &Path, settings: &Settings) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(settings).map_err(std::io::Error::other)?)?;
    std::fs::rename(&tmp, path)
}

#[derive(Default)]
pub struct Store {
    /// None until a file exists: the first window then brings over its old
    /// preferences. With it, how many changes there have been, so a window can
    /// tell an older answer from a newer one.
    current: Mutex<(Option<Settings>, u64)>,
    path: Mutex<Option<PathBuf>>,
}

impl Store {
    /// The settings in effect: the defaults until something is saved.
    pub fn current(&self) -> Settings {
        self.current.lock().unwrap().0.clone().unwrap_or_default()
    }

    pub fn load(&self, app: &AppHandle) {
        let path = app.path().app_config_dir().ok().map(|d| d.join("settings.json"));
        let saved = path.as_deref().and_then(read);
        if let Some(s) = &saved {
            crate::quick::start(app, &s.quick_shortcut);
        }
        self.current.lock().unwrap().0 = saved;
        *self.path.lock().unwrap() = path;
    }
}

/// The settings, as `settings_get`, `settings_set` and the `settings` event give them.
#[derive(Serialize, Clone)]
pub struct Update {
    settings: Settings,
    /// Counts the changes: a window keeps the answer with the highest.
    revision: u64,
    /// True when nothing has been saved yet.
    fresh: bool,
    /// False where the quick terminal's global shortcut can't work.
    quick: bool,
}

#[tauri::command]
pub fn settings_get(store: tauri::State<'_, Store>) -> Update {
    let (current, revision) = store.current.lock().unwrap().clone();
    Update { fresh: current.is_none(), settings: current.unwrap_or_default(), revision, quick: crate::quick::available() }
}

/// Changes some settings, saves them, and tells every window.
#[tauri::command]
pub fn settings_set(app: AppHandle, store: tauri::State<'_, Store>, changes: Value) -> Result<Update, String> {
    let update = {
        let mut current = store.current.lock().unwrap();
        let was = current.0.clone().unwrap_or_default();
        let next = was.merged(&changes);
        crate::quick::change(&app, &was.quick_shortcut, &next.quick_shortcut)?;
        if let Some(path) = store.path.lock().unwrap().as_deref() {
            if let Err(e) = write(path, &next) {
                // Unsaved, so the shortcut that works is still the one Settings shows.
                let _ = crate::quick::change(&app, &next.quick_shortcut, &was.quick_shortcut);
                return Err(format!("Couldn't save settings: {e}"));
            }
        }
        current.0 = Some(next.clone());
        current.1 += 1;
        Update { settings: next, revision: current.1, fresh: false, quick: crate::quick::available() }
    };
    let _ = app.emit("settings", &update);
    Ok(update)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn changes_lay_over_what_is_set_and_bad_values_are_ignored() {
        let s = Settings::default().merged(&json!({ "fontSize": 16, "appearance": "light", "reopen": false }));
        assert_eq!((s.font_size, s.appearance.as_str(), s.reopen), (16.0, "light", false));
        assert!(s.hints, "keys that weren't changed keep their value");
        assert!(s.check_updates, "update checks are on unless turned off");
        assert!(!s.merged(&json!({ "checkUpdates": false })).check_updates);

        let t = s.merged(&json!({ "fontSize": "huge", "hints": 1, "secret": "x", "notifyAfter": 30 }));
        assert_eq!(t.font_size, 16.0, "a value of the wrong kind is ignored");
        assert!(t.hints);
        assert_eq!(t.notify_after, 30, "the good keys in the same change still apply");
        assert_eq!(Settings::default().merged(&json!("not an object")), Settings::default());
    }

    #[test]
    fn values_out_of_range_come_back_into_it() {
        let s = Settings::default().merged(&json!({
            "fontSize": 99, "appearance": "neon", "notifyAfter": 7, "fontFamily": "Fira Code\"; } body { x: y"
        }));
        assert_eq!(s.font_size, FONT_MAX);
        assert_eq!(s.appearance, "system");
        assert_eq!(s.notify_after, 10);
        assert_eq!(s.font_family, "", "a name that could break out of the font list is dropped");
        assert_eq!(Settings::default().merged(&json!({ "fontSize": 3.3 })).font_size, FONT_MIN);
        assert_eq!(Settings::default().merged(&json!({ "fontSize": 14.2 })).font_size, 14.0, "half sizes only");
        assert_eq!(Settings::default().merged(&json!({ "fontFamily": "  Fira Code  " })).font_family, "Fira Code");
        assert_eq!(Settings::default().merged(&json!({ "quickShortcut": "Alt+Space" })).quick_shortcut, "Alt+Space");
        assert_eq!(Settings::default().merged(&json!({ "quickShortcut": "Shift+KeyA" })).quick_shortcut, "", "a shortcut that would take a letter is dropped");
    }

    #[test]
    fn reads_and_writes_the_file() {
        let dir = std::env::temp_dir().join(format!("ks-term-settings-{}", std::process::id()));
        let path = dir.join("settings.json");
        assert_eq!(read(&path), None, "no file: nothing saved yet");
        let s = Settings::default().merged(&json!({ "fontFamily": "Iosevka", "optionAsMeta": false }));
        write(&path, &s).unwrap();
        assert_eq!(read(&path), Some(s));
        std::fs::write(&path, r#"{"fontSize": 15}"#).unwrap();
        assert_eq!(read(&path).unwrap().font_size, 15.0, "missing keys take their defaults");
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(read(&path), Some(Settings::default()), "a broken file gives the defaults");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
