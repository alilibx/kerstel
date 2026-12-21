# Plan: Kerstel Terminal tabs, splits and windows (0.7.0)

Spec: `docs/superpowers/specs/2026-12-20-terminal-sessions-design.md`. One PR per row of the spec's §12, in that order. This plan fixes the decisions for the first two PRs in detail and sketches the rest; each later PR adds its own section here before it starts.

## PR 1. Reliability fixes (#142, #143, #144)

Branch `fix/terminal-pty-reliability`. No visible feature, so it ships under `Fixed` in the changelog.

**Rust, `src-tauri/src/pty.rs`:**

1. **Writer thread.** `Session` drops `writer` and holds `input: std::sync::mpsc::Sender<Vec<u8>>`. `pty_spawn` starts a thread that owns the writer and runs `for bytes in rx { write_all; flush }`, stopping at the first error or when the sender is dropped. `pty_write` takes the lock just long enough to clone the sender, then sends. A full PTY buffer now blocks only that session's writer thread.
2. **Exit by waiting on the child.** `Session` holds `killer: Box<dyn ChildKiller>` (from `child.clone_killer()`), and the child itself moves into a waiter thread. Both the reader and the waiter send into one internal channel (`Out::Data`, `Out::Eof`, `Out::Exited(code)`), which a forwarder thread drains:
   - it forwards each `Data` to the Tauri `Channel` as now;
   - when the shell exits, it keeps forwarding for up to 300 ms, until `Eof` or until the reader goes quiet, so the shell's last output still shows;
   - it then removes the session and sends `Exit { code }` exactly once.

   A disowned job that keeps the PTY open no longer hides the exit; its reader thread ends when that job closes the PTY.
3. **Integration files once.** `integration_dir` caches its result in a `OnceLock`, so the files are written by the first spawn only and never rewritten while another shell reads them.
4. **`pty_kill`** removes the session and calls `killer.kill()`.
5. **Tests**, with real PTYs running `/bin/sh`. These need a test seam: `spawn_session(cmd, size) -> (id, Receiver<PtyEvent>)` without an `AppHandle`, which `pty_spawn` wraps.
   - A write larger than the PTY buffer to a program that doesn't read returns at once.
   - `sh -c 'sleep 30 & exit 3'` reports exit code 3 within a second.
   - Output written just before exit arrives before `Exit`.

**UI, `ui/app.js`:**

1. On `exit`: clear `running`, and send the queued listeners nothing.
2. On restart: also reset `lastDivider`.
3. `clearScreen` sends `\x0c` only while a shell runs (`session != null && !exited`).
4. After `pty_spawn` resolves, compare the size passed with `term.cols`/`term.rows`, and send `pty_resize` if they differ.

**Shell, `src-tauri/shell/kerstel.bash`:**

1. **Chain the DEBUG trap.** Read an existing trap with `trap -p DEBUG` and keep its command. Install `trap '<existing>'$'\n''_ks_preexec' DEBUG`, so bash-preexec runs first and sees its own `$_`.
2. **Label unrecorded commands correctly.** In `_ks_precmd`, record the current history number. In `_ks_preexec`, when `history 1` still shows that number, the line wasn't recorded (`ignorespace`, `ignoredups` or `HISTIGNORE`), so label it with `$BASH_COMMAND` instead.
3. **Tests:** a `bun test` in `apps/terminal/test/` runs `bash --rcfile kerstel.bash -i` under a pipe with a user `DEBUG` trap and checks both traps fire. It is skipped where bash is missing.

## PR 2. Tabs (#145)

Branch `feat/terminal-tabs`.

1. **`ui/pane.js`**: `class Pane` holds everything in today's `app.js` lines 19–161 (terminal, fit, OSC handlers, block state, PTY, its folder and branch, its recent commands) and emits `cwd`, `title`, `commandDone` and `exit` events. `app.js` keeps the window-level parts: prefs, shortcuts, palette, toast, and `KT`.
2. **`ui/tabs.js`**: the tab model, a plain array of `{ id, pane, name, autoTitle, activity }` plus `active`, with no DOM, so `bun test` can cover add, close, move and switch. Splits later replace `pane` with a layout tree.
3. **DOM.** Each pane's host element lives in `.screen`, and only the active tab's pane is displayed. A pane fits when it is shown, and a hidden one never fits.
4. **The bar.** `#tabs` renders inside `header.top` when there are two or more tabs; `.where` shows otherwise. Tabs are `<button>`s with `draggable`. Dragging uses HTML5 drag events and reorders through `tabs.move`. Double-click swaps the label for an `<input>`. The bar keeps `data-tauri-drag-region` on its empty space.
5. **Shortcuts** move to a table keyed by `KeyboardEvent.code`, for both platforms, which drives the hints, the palette's chord labels, and dispatch. Linux keeps `Ctrl+Shift`, plus `Ctrl+PgUp`/`Ctrl+PgDn` and `Ctrl+Tab`.
6. **OSC 0/2** titles are handled per pane: while a command runs, a program's title replaces the folder name, and it is cleared at the next prompt (OSC 133 A).
7. **Closing the last tab** closes the window through `getCurrentWindow().close()`, which needs `core:window:allow-close`.
8. **`KT`** gains `activePane()`. `runInTerminal`, `focusTerminal`, `refit` and `onCommandDone` go through it, so `kerstel.js` doesn't change.

## Later PRs, in outline

- **Windows (#146):**
  - `new_window` command with `WebviewWindowBuilder`, labels `w-<n>`, and a capability glob;
  - `Sessions` records each session's owner label and kills them on `WindowEvent::Destroyed`;
  - the macOS `Menu` sends events to the focused window;
  - the new window's first folder reaches its page through an initialization script (`window.__KT_START__`), not the URL;
  - each page calls `pty_reset_window` when it starts, ending shells an earlier load of the same window left behind.
- **Splits (#147):**
  - `ui/layout.js` is a pure split tree, tested with `bun test`. It covers split, close, focus by direction (from each pane's rectangle), next and previous in reading order, resize and zoom.
  - Splits are n-ary: splitting the same way as the parent adds a sibling that shares the pane's room, and a split left with one child folds into its parent.
  - A closed pane's room goes to the sibling before it, or the one after it for the first child.
  - The 12-column by 4-row minimum is measured from the focused pane's cell size and passed in as a share of the tab.
  - Each tab is a `.tabview` element of nested flex boxes, with 1px dividers that have a wider grab area, dragged with pointer capture.
  - Zoom is CSS only: the zoomed pane and the splits around it get `.zoompath`, and everything else is hidden, so no terminal is detached.
  - Panes and dividers take no room beyond their share, so the drawn sizes match the layout. A pane has no padding, and its terminal is inset inside it. A divider is a zero-width flex item whose line is drawn with `::after`.
  - Along a split's own axis, its minimum is the largest of each child's minimum divided by its share, because a split shrinks its children in proportion.
  - A pane's element is blurred before the layout is rebuilt, because moving a focused terminal doesn't blur it.
- **Find (#148):** a PR of its own.
  - Vendor `@xterm/addon-search` 0.15.0, the release that matches xterm 5.5. Each pane loads it.
  - The window has one find bar, which moves into the focused pane while open and closes when the focus moves to another pane, tab or a closed pane.
  - Typing searches incrementally with decorations, so every match is highlighted and `onDidChangeResults` gives the count.
  - A bad regular expression shows "Bad pattern" in place of the count.
  - On macOS, the Edit menu gains Find…, Find Next and Find Previous.
- **Links (#149):**
  - Vendor `@xterm/addon-web-links` 0.11.0 for URLs, including ones that wrap. OSC 8 links go through xterm's own `linkHandler`, with `allowNonHttpProtocols` so `file://` links reach Rust.
  - `ui/paths.js` picks the words in a line that could be paths, tested with `bun test`. Each pane registers a link provider, which reads rows that wrap as one line. It asks the Rust `paths_exist` command which words exist, with one question in flight per pane, and caches the answers for 5 seconds. It maps characters to cells so wide characters line up.
  - `src/links.rs` resolves a target:
    - `http` and `https` URLs pass;
    - a `file://` URL's path must exist;
    - a path is taken as written or without a `:line:col`, relative to the pane's folder or `~`;
    - every other scheme is refused.
  - `open_link` opens through `tauri-plugin-opener`'s Rust API, so the capability grants the webview nothing. Both commands are async and do their file checks with `spawn_blocking`, so a stalled network mount can't freeze the window.
  - Paths are canonicalized, so the choice between opening and revealing goes by a symlink's target.
  - A file that runs something (an app, a script or launcher by its extension, or the executable bit) is revealed in its folder, not opened.
  - The app checks the modifier (⌘ on macOS, Ctrl on Linux) before asking Rust. After 450 ms of hovering, a tooltip shows the hint, plus the target when an OSC 8 link's text differs from it.
- **Blocks (#150):**
  - Each pane keeps a marker at every prompt (OSC 133 A). Each finished command keeps markers for its command line (OSC 6973), its output start (C) and the cursor's line at its end (D), with the number of characters of output on that line. A character count survives the line rewrapping on a resize, where a column would not.
  - Block output is read from the normal screen, and selecting output or jumping between prompts does nothing while a full-screen program has the alternate one.
  - Markers that scroll out of the scrollback are dropped. There are at most 2000 prompts and 500 commands per pane.
  - `ui/blocks.js` has the pure parts, tested with `bun test`:
    - the output range: it ends on the line before the cursor, or at the cursor's column when the output didn't end with a newline, since the prompt then shares that line;
    - reading lines with wrapped rows joined and trailing blanks dropped;
    - the nearest prompt above or below the top of the view.
  - The ✓/✕ decoration's mark takes clicks (its `mousedown` is stopped so xterm doesn't start a selection) and copies that command's output.
  - ⌘⇧A selects with `selectLines`, or with `select` when it has to stop before the prompt.
  - The clipboard is one `arboard::Clipboard` kept for the life of the app, because on X11 the app serves its own copies and a dropped clipboard loses them.
- **Close prompt (#151):**
  - Each session keeps the shell's pid. `pty_running(ids?) -> Vec<String>` compares each PTY's `process_group_leader()` (`tcgetpgrp`) with it and names the rest, from `/proc/<pid>/comm` on Linux and `proc_name` on macOS (`libc`), leaving out `less`, `man`, `top` and `htop`. When the leader is the shell's pid, its name is checked against the shell's and a list of shells, because `exec` keeps the pid. Without `ids` it covers every window, for quitting. A Rust test runs `sleep` under an interactive bash, and a copy of `sleep` named `less`.
  - `ui/ask.js` words the question, tested with `bun test`. `mayClose(panes, where)` in `app.js` asks it, one question at a time, and `closePane`, `closeTab` and the window's `onCloseRequested` wait for it. The capability adds `core:window:allow-destroy`, which `onCloseRequested` needs to close the window after asking.
  - On macOS, Quit in the app menu is a custom `quit` item sent to the focused window (or any window), which asks and then calls `quit_app`.
- **Notifications (#152):**
  - `ui/notify.js` has the pure parts, tested with `bun test`: the program's name, durations, the threshold, and the message.
  - When a pane's command ends (`onCommandDone`, with its duration), `app.js` checks the threshold, read fresh from the stored preferences, then whether the pane's tab is in view in a focused window. If it isn't, `app.js` keeps a weak reference to the pane under its tag (one per pane, for as long as it lives) and calls Rust's `notify(title, body, tag)`.
  - `notify.rs`: with a window focused, it emits `notify-toast` to that window, which shows a clickable message. Otherwise a thread shows a `notify-rust` notification and waits for its click (at most 32 wait at once). A click calls `show_pane(label, tag)`, which unminimizes, shows and focuses the window and emits `show-pane`. Then `app.js` switches to the tab and the pane.
  - macOS: `set_application` with the bundle identifier, or Terminal's under `cargo run`.
  - The palette has a choice mode (`openChoice`) for the threshold.
  - Checked on Linux under Xvfb with a fake `org.freedesktop.Notifications` service in dbus-python, which logs each notification and sends `ActionInvoked` to click it.
- **Restore (#153):**
  - `ui/session.js` has the pure parts, tested with `bun test`: `snapshot` (a window's tabs as data), `parse` (checks and tidies saved data: sizes, depth, counts, names) and `build` (a layout tree with a pane per folder).
  - `app.js` saves through `session_save` a second after a change (`renderBar` and `sizeBoxes` call `saveSoon`), and at once before quitting, before the window closes, and when the last tab closes (with no tabs, for a fresh start). At launch the first window calls `session_restore(reopen)`; a reopened window gets its tabs in `__KT_START__.restore`.
  - `session.rs` keeps each open window's tabs and place by label, in the order they opened. `Moved` and `Resized` update the place. On `Destroyed`, it forgets the window if others remain and the app isn't quitting. `quit_app` (async) first emits `session-flush` to the other windows, which save and answer with `session_flushed`, and waits for them up to 1.5 s; then it and `RunEvent::ExitRequested` set quitting. A restored window's entry is seeded from what was saved before it is maximized, so its normal size survives, and a first window whose screen is gone is centred from its saved size (`center()` would use the size from before `set_size`). It writes `session.json` (version 1) in the app config folder through a temporary file.
  - Window calls from a worker thread wait for the main thread, so `put` and `moved` read the window before taking the lock. Doing it the other way round deadlocked against the main thread's `Resized` handler.
  - `new_window` and reopening share `open_window`.
  - Checked under Xvfb: two windows, a split and renamed tab, and a missing folder came back after SIGTERM; closing one of two forgot it; the last one came back; closing every tab started fresh.
- **Drop (#154):** Tauri's `onDragDropEvent` on the webview (`enter`, `over`, `drop`, `leave`, with paths and a physical position). `app.js` finds the pane whose box holds the position over `devicePixelRatio` (by box, since the palette's backdrop covers the panes), outlines it with `.dropping`, and on `drop` closes the palette if it is open, focuses the pane and calls `pane.paste`. Drags that enter with no paths, such as a tab being moved, are ignored. `ui/drop.js` (`KTDrop.quote`, `KTDrop.typed`) quotes like `shlex.quote` and leaves out names with control characters; `test/drop.test.ts` checks each name reaches bash and sh as one word.
- **Settings (#155):** `settings.rs` keeps a `Settings` struct (serde, camelCase, every field defaulted) in `settings.json`. `settings_get` returns it with `fresh` (no file yet); `settings_set(changes)` lays each known key over the current values (a key whose value doesn't deserialize is dropped), normalizes, writes, and emits `settings` to every window. Every answer and event carries a `revision` that counts the changes, and a window keeps only the newest; it subscribes before it asks, so a change made while it starts isn't missed. The migration drops the old keys only once `settings_set` succeeded, and a switch of the system's theme is caught by comparing with the theme the panes show. `ui/settings.js` has the sheet's rows, `step`, `fontStack` and `fromPrefs` (the migration, which adds `appearance: "dark"` when the old storage held anything); `ui/theme.js` has the dark and light xterm palettes, with a test that every light text colour reaches 4.5:1. The window's colours are CSS variables, with a `:root[data-theme="light"]` set. `app.js` applies a change through `applySettings`, which touches only what changed (font size, `Pane.setLook`, hints, `setTheme`, and on reopen off, `session_save(null)`). The palette's choice mode, used only by the notification and reopen items, is gone; `core:window:allow-set-theme` is added.
- **Quick terminal (#156):** `quick.rs` with `tauri-plugin-global-shortcut`, registered from Rust only (no JS permission). `quickShortcut` is a setting: `settings_set` calls `quick::change`, which registers the new one before the file is written and puts the old one back if that fails; `Store::load` registers the saved one. The plugin's handler spawns `quick::toggle`, which shows a window labelled `quick` (copied from the first window's config with no decorations, always on top, skipping the taskbar, on all workspaces; `__KT_START__.quick`) placed on the monitor under the cursor (`work_area`), or hides it. `WindowEvent::Focused(false)` hides it and stamps the time, and a toggle within 400 ms of that does nothing, because the X11 key grab steals the focus. `session.rs` skips `quick` in `put` and `closed`, and doesn't count it as another window. `ui/shortcut.js` turns a key press into the plugin's format (`fromEvent`) and back into a label. `quick::available` is false on Wayland, and `Update.quick` tells the page so.
