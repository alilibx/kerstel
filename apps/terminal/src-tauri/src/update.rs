//! Updates: Kerstel Terminal checks the latest release's `latest.json` soon after
//! launch and every few hours, while "Check for updates automatically" is on in
//! Settings, and tells every window when a newer version is out. Nothing is
//! downloaded or installed until you choose Restart to update in a window. Once
//! it is installed, the window asks before restarting when a program is running,
//! so a program started during the download is asked about too
//! (`restartToUpdate` in app.js).
//!
//! The app in a macOS `.app` and an AppImage replace themselves. A `.deb` (and
//! anything else) can't, so its notice links to the download page instead.

use serde::Serialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_updater::{Update, UpdaterExt};

/// The first check waits a little, so it never slows the launch.
const FIRST_CHECK: Duration = Duration::from_secs(15);
const EVERY: Duration = Duration::from_secs(4 * 60 * 60);
const TIMEOUT: Duration = Duration::from_secs(30);
/// Where to download the app when it can't replace itself.
pub const PAGE: &str = "https://kerstel.dev/terminal";
/// Points the check at another `latest.json`, to rehearse an update with a
/// pre-release, which `releases/latest` never serves. The update must still be
/// signed with the key in tauri.conf.json, and the address must be HTTPS.
const URL_VAR: &str = "KERSTEL_TERMINAL_UPDATE_URL";

/// How this copy of the app gets a new version.
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Way {
    /// It replaces itself and restarts.
    InPlace,
    /// You download it from the page.
    Download,
}

/// How a copy of the app at `exe`, on `os`, updates. `appimage` is whether it
/// runs from an AppImage (the `APPIMAGE` variable), and `bundle` is the package
/// it was installed from, as the Tauri bundler marked it in the binary.
fn way(os: &str, exe: &Path, appimage: bool, bundle: Option<BundleType>) -> Way {
    match os {
        // Only from inside an .app, and not from the disk image or a copy that
        // macOS moved aside (App Translocation): those can't be written to.
        "macos" => {
            let in_app = exe.parent().is_some_and(|d| d.ends_with("Contents/MacOS"))
                && exe.ancestors().nth(3).is_some_and(|a| a.extension().is_some_and(|e| e == "app"));
            let path = exe.to_string_lossy();
            if in_app && !path.starts_with("/Volumes/") && !path.contains("/AppTranslocation/") {
                Way::InPlace
            } else {
                Way::Download
            }
        }
        // An AppImage overwrites its own file. A package manager owns a .deb's files.
        "linux" if appimage && !matches!(bundle, Some(BundleType::Deb | BundleType::Rpm)) => Way::InPlace,
        _ => Way::Download,
    }
}

fn this_way(app: &AppHandle) -> Way {
    #[cfg(target_os = "linux")]
    let appimage = app.env().appimage.is_some();
    #[cfg(not(target_os = "linux"))]
    let appimage = {
        let _ = app;
        false
    };
    match tauri::utils::platform::current_exe() {
        Ok(exe) => way(std::env::consts::OS, &exe, appimage, tauri::utils::platform::bundle_type()),
        Err(_) => Way::Download,
    }
}

/// A newer version, as the windows show it.
#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    version: String,
    current: String,
    way: Way,
    page: &'static str,
    /// Downloaded and installed: a restart finishes it.
    installed: bool,
}

#[derive(Default)]
pub struct Updates {
    found: Mutex<Option<(Update, Found)>>,
    /// The version you chose Later for. The automatic check doesn't show it again
    /// until the app restarts; Check for updates… does.
    later: Mutex<Option<String>>,
    installing: AtomicBool,
}

impl Updates {
    /// What the windows should show: the update found, unless you chose Later for it.
    fn shown(&self) -> Option<Found> {
        let found = self.found.lock().unwrap().as_ref().map(|(_, f)| f.clone());
        visible(found, self.later.lock().unwrap().as_deref())
    }
}

/// `found`, unless it is the version you chose Later for.
fn visible(found: Option<Found>, later: Option<&str>) -> Option<Found> {
    found.filter(|f| later != Some(f.version.as_str()))
}

/// Starts the automatic checks. Each one asks the settings first, so turning
/// them off in Settings stops the next one.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(FIRST_CHECK);
        loop {
            if app.state::<crate::settings::Store>().current().check_updates {
                // Offline or GitHub unreachable: quietly try again next time.
                if let Err(e) = tauri::async_runtime::block_on(find(&app, false)) {
                    eprintln!("kerstel-terminal: update check failed: {e}");
                }
            }
            std::thread::sleep(EVERY);
        }
    });
}

/// Asks the release server for a newer version, keeps it, and tells every
/// window. `asked` is a check you asked for, which shows an update you chose
/// Later for.
async fn find(app: &AppHandle, asked: bool) -> Result<Option<Found>, String> {
    let updates = app.state::<Updates>();
    // While one downloads, or once it is installed, it stays the one to show.
    let pending = updates.found.lock().unwrap().as_ref().filter(|(_, f)| f.installed).map(|(_, f)| f.clone());
    if updates.installing.load(Ordering::SeqCst) || pending.is_some() {
        if asked {
            *updates.later.lock().unwrap() = None;
            let _ = app.emit("update", updates.shown());
        }
        return Ok(pending.or_else(|| updates.found.lock().unwrap().as_ref().map(|(_, f)| f.clone())));
    }
    let mut builder = app.updater_builder().timeout(TIMEOUT);
    if let Some(url) = std::env::var(URL_VAR).ok().filter(|u| !u.is_empty()) {
        let url = url.parse().map_err(|e| format!("{URL_VAR}: {e}"))?;
        builder = builder.endpoints(vec![url]).map_err(|e| e.to_string())?;
    }
    let update = builder.build().map_err(|e| e.to_string())?.check().await.map_err(|e| e.to_string())?;
    let found = update.map(|u| {
        let f = Found { version: u.version.clone(), current: u.current_version.clone(), way: this_way(app), page: PAGE, installed: false };
        (u, f)
    });
    let result = found.as_ref().map(|(_, f)| f.clone());
    *updates.found.lock().unwrap() = found;
    if asked {
        *updates.later.lock().unwrap() = None;
    }
    let _ = app.emit("update", updates.shown());
    Ok(result)
}

/// Check for updates…: the newer version, or None when this one is the latest.
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<Option<Found>, String> {
    find(&app, true).await
}

/// The update a window opened later should show, if any.
#[tauri::command]
pub fn update_get(updates: tauri::State<'_, Updates>) -> Option<Found> {
    updates.shown()
}

/// Later: hides the notice in every window.
#[tauri::command]
pub fn update_later(app: AppHandle, updates: tauri::State<'_, Updates>) {
    let version = updates.found.lock().unwrap().as_ref().map(|(_, f)| f.version.clone());
    *updates.later.lock().unwrap() = version;
    let _ = app.emit("update", None::<Found>);
}

/// Restart to update, first part: downloads the update, checks its signature,
/// and installs it over this copy. Every window hears how far it got and how it
/// ended, as `update-progress` and `update` events. It doesn't restart: the
/// window asks about running programs first, then calls `update_restart`.
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    let updates = app.state::<Updates>();
    let update = match updates.found.lock().unwrap().as_ref() {
        Some((_, f)) if f.installed => return Ok(()),
        Some((u, f)) if f.way == Way::InPlace => u.clone(),
        Some(_) => return Err(format!("This copy of Kerstel Terminal can't update itself. Download the new version from {PAGE}.")),
        None => return Err("There's no update to install.".into()),
    };
    if updates.installing.swap(true, Ordering::SeqCst) {
        return Err("Kerstel Terminal is already updating.".into());
    }
    *updates.later.lock().unwrap() = None;
    let (mut got, mut shown) = (0u64, u64::MAX);
    let progress = |chunk: usize, total: Option<u64>| {
        got += chunk as u64;
        if let Some(total) = total.filter(|t| *t > 0) {
            let percent = (got * 100 / total).min(100);
            if percent != shown {
                shown = percent;
                let _ = app.emit("update-progress", percent);
            }
        }
    };
    let result = update.download_and_install(progress, || {}).await;
    if result.is_ok() {
        if let Some((_, f)) = updates.found.lock().unwrap().as_mut() {
            f.installed = true;
        }
    }
    updates.installing.store(false, Ordering::SeqCst);
    // Every window's card leaves its progress: ready to restart, or to try again.
    let _ = app.emit("update", updates.shown());
    result.map_err(|e| format!("Couldn't update Kerstel Terminal: {e}"))
}

/// Restart to update, second part: once the window has asked about running
/// programs, the other windows save their tabs, so all of them reopen, and the
/// app restarts into the new version.
#[tauri::command]
pub async fn update_restart(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let installed = app.state::<Updates>().found.lock().unwrap().as_ref().is_some_and(|(_, f)| f.installed);
    if !installed {
        return Err("There's no installed update to restart into.".into());
    }
    let session = app.state::<crate::session::Session>();
    session.flush(&app, window.label());
    session.quitting();
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: &str = "/Applications/Kerstel Terminal.app/Contents/MacOS/kerstel-terminal";

    #[test]
    fn a_mac_app_updates_in_place_from_where_it_was_installed() {
        assert_eq!(way("macos", Path::new(APP), false, Some(BundleType::App)), Way::InPlace);
        let home = "/Users/ada/Applications/Kerstel Terminal.app/Contents/MacOS/kerstel-terminal";
        assert_eq!(way("macos", Path::new(home), false, Some(BundleType::App)), Way::InPlace);
    }

    #[test]
    fn a_mac_app_that_cant_be_written_to_links_to_the_download() {
        let dmg = "/Volumes/Kerstel Terminal/Kerstel Terminal.app/Contents/MacOS/kerstel-terminal";
        assert_eq!(way("macos", Path::new(dmg), false, Some(BundleType::App)), Way::Download, "run from the disk image");
        let moved = "/private/var/folders/x/AppTranslocation/ABC/d/Kerstel Terminal.app/Contents/MacOS/kerstel-terminal";
        assert_eq!(way("macos", Path::new(moved), false, Some(BundleType::App)), Way::Download, "moved aside by macOS");
        let dev = "/Users/ada/kerstel/apps/terminal/src-tauri/target/debug/kerstel-terminal";
        assert_eq!(way("macos", Path::new(dev), false, Some(BundleType::App)), Way::Download, "a build outside an .app");
        let fake = "/Users/ada/Contents/MacOS/kerstel-terminal";
        assert_eq!(way("macos", Path::new(fake), false, Some(BundleType::App)), Way::Download, "no .app around it");
    }

    #[test]
    fn an_appimage_updates_in_place_and_a_package_links_to_the_download() {
        let exe = Path::new("/tmp/.mount_KerstelAbc/usr/bin/kerstel-terminal");
        assert_eq!(way("linux", exe, true, Some(BundleType::AppImage)), Way::InPlace);
        assert_eq!(way("linux", exe, true, None), Way::InPlace, "APPIMAGE alone is enough");
        let deb = Path::new("/usr/bin/kerstel-terminal");
        assert_eq!(way("linux", deb, false, Some(BundleType::Deb)), Way::Download);
        assert_eq!(way("linux", deb, false, Some(BundleType::Rpm)), Way::Download);
        assert_eq!(way("linux", deb, true, Some(BundleType::Deb)), Way::Download, "a .deb never overwrites itself");
        assert_eq!(way("linux", deb, false, None), Way::Download, "a build from source");
    }

    #[test]
    fn other_systems_link_to_the_download() {
        assert_eq!(way("windows", Path::new("C:\\Kerstel\\kerstel-terminal.exe"), false, Some(BundleType::Nsis)), Way::Download);
    }

    fn found(version: &str) -> Found {
        Found { version: version.into(), current: "0.7.1".into(), way: Way::InPlace, page: PAGE, installed: false }
    }

    #[test]
    fn later_hides_only_the_version_it_was_chosen_for() {
        assert_eq!(visible(Some(found("0.8.0")), None), Some(found("0.8.0")));
        assert_eq!(visible(Some(found("0.8.0")), Some("0.8.0")), None);
        assert_eq!(visible(Some(found("0.8.1")), Some("0.8.0")), Some(found("0.8.1")), "a newer one shows again");
        assert_eq!(visible(None, Some("0.8.0")), None);
        assert_eq!(Updates::default().shown(), None, "nothing found yet");
    }

    #[test]
    fn the_windows_get_camel_case() {
        assert_eq!(
            serde_json::to_value(found("0.8.0")).unwrap(),
            serde_json::json!({ "version": "0.8.0", "current": "0.7.1", "way": "inPlace", "page": PAGE, "installed": false })
        );
    }
}
