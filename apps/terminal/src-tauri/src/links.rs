// Opening links from the terminal: web links, OSC 8 hyperlinks and file paths
// that exist. The webview has no opener permission of its own; it asks here, and
// only `http`, `https` and local files are ever opened. A program or script is
// shown in the file manager instead of being run.

use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

/// What a link resolves to.
#[derive(Debug, PartialEq)]
enum Target {
    Web(String),
    File(PathBuf),
}

/// Extensions that run something when opened, as apps, scripts or launchers.
const RUNS: &[&str] = &[
    "app", "command", "tool", "terminal", "desktop", "appimage", "sh", "bash", "zsh", "fish",
    "py", "rb", "pl", "jar", "scpt", "workflow", "action", "url", "webloc", "inetloc", "exe",
];

/// Resolves a link's target, as the terminal shows it, to something that can be
/// opened, or None. `cwd` is the pane's folder, for relative paths.
fn resolve(target: &str, cwd: Option<&str>, home: Option<&Path>) -> Option<Target> {
    let t = target.trim();
    if t.is_empty() || t.chars().any(char::is_control) {
        return None;
    }
    let lower = t.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return (!t.contains(char::is_whitespace)).then(|| Target::Web(t.to_string()));
    }
    if lower.starts_with("file://") {
        // file://host/path: the host is dropped, and the path must exist here.
        let rest = &t[7..];
        let path = &rest[rest.find('/')?..];
        return existing(Path::new(&percent_decode(path)?)).map(Target::File);
    }
    if t.contains("://") || t.starts_with("mailto:") {
        return None; // any other scheme
    }
    let base = |p: &str| -> Option<PathBuf> {
        let path = if let Some(rest) = p.strip_prefix("~/") {
            home?.join(rest)
        } else if p == "~" {
            home?.to_path_buf()
        } else if Path::new(p).is_absolute() {
            PathBuf::from(p)
        } else {
            Path::new(cwd?).join(p)
        };
        existing(&path)
    };
    // As written first, then without a :line or :line:col suffix.
    base(t).or_else(|| base(strip_position(t)?)).map(Target::File)
}

fn existing(path: &Path) -> Option<PathBuf> {
    path.exists().then(|| path.to_path_buf())
}

/// "src/main.rs:12:5" -> "src/main.rs". None when there is no position.
fn strip_position(s: &str) -> Option<&str> {
    let mut rest = s;
    for _ in 0..2 {
        match rest.rsplit_once(':') {
            Some((head, tail)) if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) => rest = head,
            _ => break,
        }
    }
    (rest.len() < s.len() && !rest.is_empty()).then_some(rest)
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// True for a file that would run something if opened: an app bundle, a script
/// or launcher by its extension, or any file marked executable.
fn runs_when_opened(path: &Path) -> bool {
    let ext = path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase);
    if ext.is_some_and(|e| RUNS.contains(&e.as_str())) {
        return true;
    }
    if path.is_dir() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(m) = std::fs::metadata(path) {
            return m.permissions().mode() & 0o111 != 0;
        }
    }
    false
}

/// For each candidate path, whether it exists (relative ones from `cwd`). The
/// terminal asks this before underlining a path.
#[tauri::command]
pub fn paths_exist(cwd: Option<String>, candidates: Vec<String>) -> Vec<bool> {
    let home = dirs::home_dir();
    candidates
        .iter()
        .take(200)
        .map(|c| !c.contains("://") && resolve(c, cwd.as_deref(), home.as_deref()).is_some())
        .collect()
}

/// Opens a web link in the browser, or a file with its default app. A program
/// or script is shown in the file manager instead.
#[tauri::command]
pub fn open_link(app: AppHandle, target: String, cwd: Option<String>) -> Result<(), String> {
    let home = dirs::home_dir();
    match resolve(&target, cwd.as_deref(), home.as_deref()) {
        Some(Target::Web(url)) => app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string()),
        Some(Target::File(path)) if runs_when_opened(&path) => {
            app.opener().reveal_item_in_dir(&path).map_err(|e| e.to_string())
        }
        Some(Target::File(path)) => {
            app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
        }
        None => Err("not_found".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
    }
    fn scratch() -> Dir {
        let d = std::env::temp_dir().join(format!("ks-term-links-{}-{:?}", std::process::id(), std::thread::current().id()));
        std::fs::create_dir_all(d.join("src")).unwrap();
        std::fs::write(d.join("src/main.rs"), "").unwrap();
        std::fs::write(d.join("my file.txt"), "").unwrap();
        Dir(d)
    }

    #[test]
    fn opens_only_web_links_and_files() {
        assert_eq!(resolve("https://kerstel.dev/x?y=1", None, None), Some(Target::Web("https://kerstel.dev/x?y=1".into())));
        assert_eq!(resolve("HTTP://example.com", None, None), Some(Target::Web("HTTP://example.com".into())));
        for bad in ["javascript:alert(1)", "ftp://example.com", "mailto:a@b.c", "vscode://file/x", "https://a b", "https://a\u{7}"] {
            assert_eq!(resolve(bad, None, None), None, "{bad}");
        }
    }

    #[test]
    fn finds_paths_from_the_pane_folder_home_and_root() {
        let d = scratch();
        let cwd = d.0.to_str().unwrap();
        let file = d.0.join("src/main.rs");
        assert_eq!(resolve("src/main.rs", Some(cwd), None), Some(Target::File(file.clone())));
        assert_eq!(resolve("~/src/main.rs", None, Some(&d.0)), Some(Target::File(file.clone())));
        assert_eq!(resolve(file.to_str().unwrap(), None, None), Some(Target::File(file.clone())));
        assert_eq!(resolve("src/missing.rs", Some(cwd), None), None);
        assert_eq!(resolve("src/main.rs", None, None), None); // relative, with no folder to start from
    }

    #[test]
    fn drops_a_line_and_column() {
        let d = scratch();
        let cwd = d.0.to_str().unwrap();
        let file = Some(Target::File(d.0.join("src/main.rs")));
        assert_eq!(resolve("src/main.rs:12", Some(cwd), None), file);
        assert_eq!(resolve("src/main.rs:12:5", Some(cwd), None), file);
        assert_eq!(resolve("src/main.rs:x", Some(cwd), None), None);
        assert_eq!(strip_position("a:1:2:3"), Some("a:1"));
        assert_eq!(strip_position(":12"), None);
    }

    #[test]
    fn reads_file_urls() {
        let d = scratch();
        let path = d.0.join("my file.txt");
        let url = format!("file://somehost{}", path.to_str().unwrap().replace(' ', "%20"));
        assert_eq!(resolve(&url, None, None), Some(Target::File(path)));
        assert_eq!(resolve("file://host/no/such/file", None, None), None);
        assert_eq!(resolve("file://host/bad%zz", None, None), None);
    }

    #[test]
    fn programs_and_scripts_are_not_opened() {
        let d = scratch();
        let script = d.0.join("run.sh");
        std::fs::write(&script, "").unwrap();
        assert!(runs_when_opened(&script));
        assert!(runs_when_opened(Path::new("/Applications/Safari.app")));
        assert!(!runs_when_opened(&d.0.join("src/main.rs")));
        assert!(!runs_when_opened(&d.0.join("src")));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin = d.0.join("tool");
            std::fs::write(&bin, "").unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(runs_when_opened(&bin));
        }
    }

    #[test]
    fn checks_many_paths_at_once() {
        let d = scratch();
        let cwd = Some(d.0.to_str().unwrap().to_string());
        let got = paths_exist(cwd, vec!["src".into(), "src/main.rs:3".into(), "nope".into(), "https://x.y".into()]);
        assert_eq!(got, vec![true, true, false, false]);
    }
}
