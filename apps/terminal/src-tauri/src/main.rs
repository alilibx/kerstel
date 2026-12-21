// Kerstel Terminal: a real terminal (PTY + xterm.js) with a calm, minimal UI.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod kerstel;
mod links;
mod notify;
mod pty;
mod quick;
mod session;
mod settings;
mod update;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};
use tauri::{AppHandle, Emitter, Manager, Runtime, WebviewWindow, WebviewWindowBuilder, WindowEvent};

/// The current git branch for `cwd`, read from `.git/HEAD` without running git.
/// Returns a short commit id when HEAD is detached.
#[tauri::command]
fn git_branch(cwd: String) -> Option<String> {
    let mut dir: Option<&Path> = Some(Path::new(&cwd));
    while let Some(d) = dir {
        let dotgit = d.join(".git");
        let git_dir: Option<PathBuf> = if dotgit.is_dir() {
            Some(dotgit)
        } else if dotgit.is_file() {
            // Worktrees and submodules: ".git" is a file holding "gitdir: <path>".
            std::fs::read_to_string(&dotgit).ok()
                .and_then(|s| s.strip_prefix("gitdir:").map(|p| d.join(p.trim())))
        } else {
            None
        };
        if let Some(g) = git_dir {
            let head = std::fs::read_to_string(g.join("HEAD")).ok()?;
            let head = head.trim();
            return Some(match head.strip_prefix("ref: refs/heads/") {
                Some(b) => b.to_string(),
                None => head.chars().take(7).collect(),
            });
        }
        dir = d.parent();
    }
    None
}

#[tauri::command]
fn home_dir() -> String {
    dirs::home_dir().map(|p| p.display().to_string()).unwrap_or_default()
}

#[tauri::command]
fn clipboard_read() -> Result<String, String> {
    with_clipboard(|c| c.get_text())
}

#[tauri::command]
fn clipboard_write(text: String) -> Result<(), String> {
    with_clipboard(|c| c.set_text(text))
}

/// One clipboard for the life of the app. On Linux (X11) the app itself serves
/// what it copied, so the copy would vanish with a clipboard dropped at once,
/// unless a clipboard manager happens to take it over.
fn with_clipboard<T>(f: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>) -> Result<T, String> {
    static CLIPBOARD: std::sync::Mutex<Option<arboard::Clipboard>> = std::sync::Mutex::new(None);
    let mut slot = CLIPBOARD.lock().unwrap_or_else(|e| e.into_inner());
    if slot.is_none() {
        *slot = Some(arboard::Clipboard::new().map_err(|e| e.to_string())?);
    }
    f(slot.as_mut().expect("set above")).map_err(|e| e.to_string())
}

/// Opens another window with the same look as the first, the size of `from` and
/// offset a little from it. Its first tab starts in `cwd`. Async, because a
/// window made on the thread that runs synchronous commands can deadlock.
#[tauri::command]
async fn new_window(app: AppHandle, from: WebviewWindow, cwd: Option<String>) -> Result<(), String> {
    let scale = from.scale_factor().unwrap_or(1.0);
    let size = from.inner_size().ok().map(|s| s.to_logical::<f64>(scale)).map(|s| (s.width, s.height));
    let pos = from.outer_position().ok().map(|p| p.to_logical::<f64>(scale)).map(|p| (p.x + 28.0, p.y + 28.0));
    open_window(&app, size, pos, serde_json::json!({ "cwd": cwd })).map(|_| ())
}

/// Opens a window like the first, with `start` for its page as `__KT_START__`:
/// the folder of its first tab, or the tabs to reopen. Call it off the main thread.
fn open_window(app: &AppHandle, size: Option<(f64, f64)>, pos: Option<(f64, f64)>, start: serde_json::Value) -> Result<WebviewWindow, String> {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let mut config = app.config().app.windows.first().cloned().ok_or("no window to copy")?;
    config.label = format!("w-{}", NEXT.fetch_add(1, Ordering::Relaxed));
    config.center = pos.is_none();
    if let Some((w, h)) = size {
        config.width = w;
        config.height = h;
    }
    if let Some((x, y)) = pos {
        config.x = Some(x);
        config.y = Some(y);
    }
    WebviewWindowBuilder::from_config(app, &config)
        .map_err(|e| e.to_string())?
        .initialization_script(format!("window.__KT_START__ = {start};"))
        .build()
        .map_err(|e| e.to_string())
}

/// Quits once the window that asked has checked nothing is running, or the
/// user chose to quit anyway. The other windows first send the changes they
/// have not saved yet, so each reopens as it was.
#[tauri::command]
async fn quit_app(app: AppHandle, window: WebviewWindow) {
    let session = app.state::<session::Session>();
    session.flush(&app, window.label());
    session.quitting();
    app.exit(0);
}

/// The app's menus on macOS. Items that act on tabs send their id to the focused
/// window as a "menu" event, which runs the same action as the shortcut. They also
/// replace Tauri's default menus, whose ⌘W would close the whole window.
fn app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let item = |id: &str, label: &str, keys: &str| MenuItem::with_id(app, id, label, true, Some(keys));
    let sep = || PredefinedMenuItem::separator(app);
    let name = app.package_info().name.clone();
    Menu::with_items(app, &[
        &Submenu::with_items(app, &name, true, &[
            &PredefinedMenuItem::about(app, None, None)?,
            &MenuItem::with_id(app, "checkUpdates", "Check for Updates…", true, None::<&str>)?,
            &sep()?,
            &item("settings", "Settings…", "CmdOrCtrl+,")?,
            &sep()?,
            &PredefinedMenuItem::services(app, None)?,
            &sep()?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &sep()?,
            // Not the predefined Quit, which ends the app at once: this one asks
            // first when a program is running (`quit` in app.js).
            &item("quit", &format!("Quit {name}"), "CmdOrCtrl+Q")?,
        ])?,
        &Submenu::with_items(app, "Shell", true, &[
            &item("newWindow", "New Window", "CmdOrCtrl+N")?,
            &item("newTab", "New Tab", "CmdOrCtrl+T")?,
            &sep()?,
            &item("splitRight", "Split Right", "CmdOrCtrl+D")?,
            &item("splitDown", "Split Down", "CmdOrCtrl+Shift+D")?,
            &sep()?,
            &item("close", "Close", "CmdOrCtrl+W")?,
        ])?,
        &Submenu::with_items(app, "Edit", true, &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &sep()?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
            &sep()?,
            &item("find", "Find…", "CmdOrCtrl+F")?,
            &item("findNext", "Find Next", "CmdOrCtrl+G")?,
            &item("findPrev", "Find Previous", "CmdOrCtrl+Shift+G")?,
        ])?,
        &Submenu::with_items(app, "View", true, &[
            &item("palette", "Command Palette", "CmdOrCtrl+K")?,
            &item("kerstel", "Kerstel Panel", "CmdOrCtrl+J")?,
            &sep()?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ])?,
        // This id makes macOS list the open windows here.
        &Submenu::with_id_and_items(app, WINDOW_SUBMENU_ID, "Window", true, &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
            &sep()?,
            &item("nextTab", "Show Next Tab", "CmdOrCtrl+Shift+]")?,
            &item("prevTab", "Show Previous Tab", "CmdOrCtrl+Shift+[")?,
        ])?,
    ])
}

fn main() {
    let builder = tauri::Builder::default();
    let builder = if cfg!(target_os = "macos") {
        builder.menu(app_menu).on_menu_event(|app, event| {
            let windows = app.webview_windows();
            let focused = windows.values().find(|w| w.is_focused().unwrap_or(false));
            // Quitting works with no window focused, and with none open.
            let target = match event.id().0.as_str() {
                "quit" => focused.or_else(|| {
                    // Ask where it can be seen, even with every window minimized.
                    let w = windows.values().next()?;
                    let _ = w.unminimize();
                    let _ = w.show();
                    let _ = w.set_focus();
                    Some(w)
                }),
                _ => focused,
            };
            match target {
                Some(w) => {
                    let _ = app.emit_to(w.label(), "menu", event.id().0.as_str());
                }
                None if event.id().0 == "quit" => app.exit(0),
                None => {}
            }
        })
    } else {
        builder
    };
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        // Off the main thread: the quick terminal may be opened for the first time.
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move { quick::toggle(&app) });
                    }
                })
                .build(),
        )
        .manage(pty::Sessions::default())
        .manage(session::Session::default())
        .manage(settings::Store::default())
        .manage(update::Updates::default())
        .setup(|app| {
            app.state::<session::Session>().load(app.handle());
            app.state::<settings::Store>().load(app.handle());
            update::start(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // A closed window's shells end with it.
            WindowEvent::Destroyed => {
                window.state::<pty::Sessions>().kill_owned_by(window.label());
                window.state::<session::Session>().closed(window.app_handle(), window.label());
            }
            // The quick terminal hides when you click away from it.
            WindowEvent::Focused(false) if window.label() == quick::LABEL => quick::blurred(window),
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                if let Some(w) = window.app_handle().get_webview_window(window.label()) {
                    window.state::<session::Session>().moved(&w);
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_running,
            pty::pty_reset_window,
            new_window,
            quit_app,
            git_branch,
            home_dir,
            clipboard_read,
            clipboard_write,
            kerstel::kerstel_info,
            kerstel::kerstel_install,
            kerstel::kerstel_run,
            links::open_link,
            links::paths_exist,
            notify::notify,
            notify::show_pane,
            session::session_save,
            session::session_restore,
            session::session_flushed,
            settings::settings_get,
            settings::settings_set,
            update::update_check,
            update::update_get,
            update::update_later,
            update::update_install,
            update::update_restart,
        ])
        .build(tauri::generate_context!())
        .expect("Kerstel Terminal failed to start")
        .run(|app, event| {
            // Quitting by any road (⌘Q, the last window, the system) keeps every window to reopen.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                app.state::<session::Session>().quitting();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::git_branch;

    #[test]
    fn finds_the_branch_from_a_subfolder() {
        let root = std::env::temp_dir().join(format!("ks-term-git-{}", std::process::id()));
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("src/deep")).unwrap();
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/feat/terminal\n").unwrap();
        assert_eq!(git_branch(root.join("src/deep").display().to_string()).as_deref(), Some("feat/terminal"));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
