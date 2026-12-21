# Kerstel Terminal updates itself

Status: built in 0.7.1. Before this, Kerstel Terminal had no update check: `kerstel update` updates only the CLI, and people downloaded a new `.dmg`, `.deb` or `.AppImage` from kerstel.dev/terminal.

## What people see

- Soon after launch, and every 4 hours while the app runs, it checks for a new version. Settings has **Check for updates automatically**, on by default.
- When one is out, every window except the quick terminal shows a small card at the bottom right: "Kerstel Terminal 0.8.0 is ready", with **Later** and **Restart to update**. It never takes the focus from the terminal, and it stays until you choose.
- **Later** hides it in every window. The automatic check doesn't show that version again until the app restarts. A newer version, or **Check for updates…**, shows it again.
- **Restart to update** downloads the update, checks its signature, and installs it, with the progress in every window's card. Then, right before restarting, it asks when a program other than the shell runs in any window, with the question used for closing ("**vim** is running in Kerstel Terminal. Restart to update anyway?", with **Restart**). Asking after the download means a program started meanwhile is asked about too. Then every window saves its tabs and the app restarts; the windows reopen as they were, as after quitting. If you keep the program running, the card says "Kerstel Terminal 0.8.0 is installed" with **Restart**, which asks again. A failure shows a message and resets every window's card, so you can try again.
- **Check for updates…** is in the palette, and in the app menu on macOS. It says "Kerstel Terminal is up to date." or shows the card, even for a version you chose Later for. The quick terminal shows no card: there it says which version is out, and its palette offers **Restart to update** or **Download the new version**.
- Nothing downloads, installs or restarts without that click, and running programs are never ended without the question.

## Which copies update in place

`way()` in `src-tauri/src/update.rs`, with unit tests:

| Copy | Way |
| --- | --- |
| macOS, the executable inside `*.app/Contents/MacOS/` | In place: the plugin replaces the `.app` |
| macOS, run from the disk image (`/Volumes/…`), from App Translocation, or outside an `.app` (a dev build) | Link to kerstel.dev/terminal: the app can't be written there |
| Linux with `APPIMAGE` set, and not marked as a `.deb` or `.rpm` | In place: the plugin overwrites the AppImage |
| Linux `.deb`, or anything else | Link to kerstel.dev/terminal |

Tauri's bundler marks each package's copy of the binary with its type (`tauri::utils::platform::bundle_type()`). The updater plugin can install a `.deb` with `pkexec dpkg -i`, but that asks for an administrator password and replaces files a package manager owns, so the `.deb` links to the page instead. The card then says "is out" and its button is **Download**.

## Release

- `tauri.conf.json` has `bundle.createUpdaterArtifacts: true` and `plugins.updater` with the public key and the endpoint `https://github.com/alilibx/kerstel/releases/latest/download/latest.json`.
- The `app` job builds `app,dmg` on macOS, since only `app` makes the `.app.tar.gz`, and signs the update bundles with `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. It uploads `kerstel-terminal-macos-<arch>.app.tar.gz` and `.sig`, and `kerstel-terminal-linux-x64.AppImage.sig`. Existing asset names don't change.
- The `publish` job writes `latest.json` (`apps/terminal/scripts/updater-manifest.ts`) for `darwin-aarch64`, `darwin-x86_64` and `linux-x86_64`, each pointing at this release's own file, and adds it to `SHA256SUMS`.
- Without the signing key the build turns `createUpdaterArtifacts` off (Tauri fails a build that has a public key and no private key), and the release publishes with a job-summary warning and no `latest.json`.
- `KERSTEL_TERMINAL_UPDATE_URL` points the check at another `latest.json`, to rehearse with pre-releases, which `releases/latest` never serves. An update must still be signed with the key in `tauri.conf.json`, and the URL must be HTTPS.

## Not in this

- In-place updates for the `.deb`.
- Release notes in the card: it links nowhere but the download page.
- Updating the `kerstel` that the app installed to `~/.local/bin`. `kerstel update` does that, as before.
