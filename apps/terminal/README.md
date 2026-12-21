# Kerstel Terminal

A calm, minimal terminal for macOS and Linux. It is a real terminal: your own shell runs in a
pseudo-terminal, so `vim`, `htop`, `ssh`, prompts and colors all work as usual. On top of that it
adds a few quiet helpers:

- **Where you are**: the current folder and git branch sit at the top of the window.
- **Tabs**: ⌘T (Ctrl+Shift+T on Linux) opens a tab in the current folder, and ⌘W closes it. From two
  tabs on, the top bar shows them, with the branch on the one in view. Drag a tab to move it, and
  double-click it to name it. A dot marks a tab whose command finished while you were elsewhere.
- **Windows**: ⌘N (Ctrl+Shift+N) opens another window in the current folder. Each window has its
  own tabs, and closing a window ends its shells.
- **Asks before closing a running program**: closing a pane, tab or window, or quitting, while
  a program such as `vim` or `ssh` runs in it asks first, and Enter keeps it open. A shell at its
  prompt, and `less`, `man`, `top` and `htop`, close without asking.
- **Tells you when a long command finishes**: a command that took 10 seconds or more and finishes
  where you can't see it shows "npm finished ✓ in 2m 3s · ~/code/app": a system notification
  when you're in another app, or a message in the window when you're in another tab. Click it to
  go to the pane. It names only the program, never its arguments. Set how long in Settings.
- **Reopens your windows and tabs**: on launch, each window comes back where it was, with its
  tabs, their names and splits, and a fresh shell in each pane's folder. Scrollback, output and
  commands are never saved. Turn it off in Settings.
- **Settings** (⌘, or Ctrl+Shift+, on Linux): font, text size, a light or dark look (or follow
  the system), Option as Meta on macOS, when to hear about long commands, reopening windows, key
  hints, the quick terminal's shortcut, and checking for updates. A change applies to every window at once.
- **Updates itself**: at launch and every few hours it reads the latest release's `latest.json`
  from GitHub. When a new version is out, a notice at the bottom right offers **Restart to update**
  and **Later**. Nothing downloads, installs or restarts until you click, and restarting asks
  first when a program is running. The macOS app and the AppImage replace themselves, and only
  with an update signed with the key in `tauri.conf.json`. The `.deb` can't, so its notice links
  to [kerstel.dev/terminal](https://kerstel.dev/terminal). **Check for updates…** in the palette
  (and the app menu on macOS) checks now. Turn the automatic check off in Settings.
- **Quick terminal**: choose a shortcut in Settings, such as ⌥Space, and it shows and hides a
  terminal at the top of the screen from any app. It hides when you click elsewhere and keeps its
  tabs. Off by default, and not available on Wayland.
- **Drop a file to type its path**: drop files on a pane and their paths appear at its prompt,
  quoted for the shell and followed by a space. Nothing runs until you press Enter.
- **Split panes**: ⌘D splits the pane you're in to the right and ⌘⇧D splits it down, in the same
  folder. Drag the line between panes to resize them, and zoom one to fill the tab. Panes you're
  not typing in are dimmed a little.
- **Find**: ⌘F (Ctrl+Shift+F) searches the pane's scrollback as you type, with a match count, and
  options to match case or use a regular expression.
- **Commands as blocks**: ⌘↑ and ⌘↓ jump between prompts. Click a command's ✓ or ✕ to copy its
  output, and ⌘⇧A selects the output of the last command in view.
- **Links**: ⌘-click (Ctrl-click) opens a web link, an OSC 8 link, or a file path that exists
  (relative to the pane's folder, and with an optional `:line:col`). A plain click never opens
  anything, and a program or script is shown in the file manager rather than run.
- **Command blocks**: a hairline separates each command, and every command shows its duration
  and a ✓ or ✕ with the exit code at the right.
- **Key hints**: a row of shortcuts at the bottom that lights up as you use them.
  Hide it with ⌘/ (Ctrl+Shift+/ on Linux).
- **Command palette** (⌘K or ⌘⇧P, or Ctrl+Shift+K or Ctrl+Shift+P on Linux): your recent
  commands, your open tabs, common commands and window actions. Choosing a command types it at the prompt; it runs only when you press Enter.
- **Kerstel built in** (⌘J, or Ctrl+Shift+J on Linux, or the ◆ Kerstel button): the app ships the
  `kerstel` CLI. On first launch it offers to install `kerstel` and `ks` to `~/.local/bin` (or
  `KERSTEL_INSTALL_DIR`), the same place `install.sh` uses, so they work in every terminal. The
  panel lists, adds and deletes secrets, shows or copies a value (recorded in `ks audit`), shows
  sync status and devices, and starts `sync setup`, `sync join`, `sync add-device` and
  `sync remove-device` in the terminal, where Kerstel asks its usual questions.

| Action          | macOS | Linux            |
| --------------- | ----- | ---------------- |
| Command palette | ⌘K or ⌘⇧P | Ctrl+Shift+K or Ctrl+Shift+P |
| New tab         | ⌘T    | Ctrl+Shift+T     |
| Close pane or tab | ⌘W  | Ctrl+Shift+W     |
| New window      | ⌘N    | Ctrl+Shift+N     |
| Split right / down | ⌘D / ⌘⇧D | Ctrl+Shift+O / Ctrl+Shift+E |
| Focus the pane in a direction | ⌘⌥ arrows | Ctrl+Alt+arrows |
| Next / previous pane | ⌘] / ⌘[ | Ctrl+Shift+] / Ctrl+Shift+[ |
| Resize the pane | ⌘⌃ arrows | Ctrl+Shift+Alt+arrows |
| Zoom the pane   | ⌘⇧↩   | Ctrl+Shift+Enter |
| Find, next, previous | ⌘F, ⌘G, ⌘⇧G | Ctrl+Shift+F, Enter, Shift+Enter |
| Open a link or path | ⌘-click | Ctrl-click |
| Previous / next command | ⌘↑ / ⌘↓ | Ctrl+Shift+↑ / Ctrl+Shift+↓ |
| Select a command's output | ⌘⇧A | Ctrl+Shift+A |
| Next / previous tab | ⌘⇧] / ⌘⇧[, Ctrl+Tab / Ctrl+Shift+Tab | Ctrl+PgDn / Ctrl+PgUp, Ctrl+Tab / Ctrl+Shift+Tab |
| Go to tab 1–8, last tab | ⌘1–⌘8, ⌘9 | Ctrl+Shift+1–8, Ctrl+Shift+9 |
| Clear           | ⌘L    | Ctrl+Shift+L     |
| Kerstel panel   | ⌘J    | Ctrl+Shift+J     |
| Copy / Paste    | ⌘C / ⌘V | Ctrl+Shift+C / V |
| Text size       | ⌘+ ⌘− ⌘0 | Ctrl+Shift+ + − 0 |
| Hide key hints  | ⌘/    | Ctrl+Shift+/     |
| Settings        | ⌘,    | Ctrl+Shift+,     |

Dividers and exit status need shell integration, which Kerstel Terminal loads automatically for
**zsh** and **bash** without changing your dotfiles. Other shells work as a plain terminal.

## Install

Download it from [kerstel.dev/terminal](https://kerstel.dev/terminal): a `.dmg` for macOS (Apple Silicon or Intel), or a `.deb` or `.AppImage` for Linux x64. Every release lists their checksums in `SHA256SUMS`. The `.deb` also puts `kerstel` in `/usr/bin`.

## How it works

- `src-tauri/` is the Rust app ([Tauri 2](https://tauri.app)). `src/pty.rs` runs your login shell
  in a PTY with `portable-pty` and streams its output to the window.
- `src-tauri/shell/` holds the zsh and bash hooks. They emit standard OSC 133 prompt and command
  marks, OSC 7 for the current folder, and OSC 6973 with the command text.
- `src-tauri/src/update.rs` checks for a new version with Tauri's updater plugin and installs it
  when you choose Restart to update. `scripts/updater-manifest.ts` writes the `latest.json` it
  reads, in the release workflow.
- `src-tauri/src/kerstel.rs` finds, installs and runs Kerstel. The panel runs the *installed*
  `kerstel` with `--json`, and only an allowlisted set of commands; secrets reach `kerstel set`
  on stdin, never in arguments.
- `ui/` is the window: [xterm.js](https://xtermjs.org) for the terminal, `pane.js` for one
  terminal and its shell (blocks and exit status included), `tabs.js` for the tabs, `layout.js`
  for each tab's split panes, `paths.js` for spotting file paths and `blocks.js` for a
  command's output and the prompts, as plain data, `app.js` for the top bar, tabs, panes, shortcuts, hints
  and palette, and `kerstel.js` for the panel.
  On macOS, `src/main.rs` also sets the app's menus, whose tab items run the same actions. `bun run vendor` copies xterm.js
  into `ui/vendor/`, and `bun run sidecar` compiles the CLI into `src-tauri/binaries/`. Both run
  on their own before `cargo tauri dev` and `cargo tauri build`.

## Build and run

```bash
# Once: Rust and the Tauri CLI
curl https://sh.rustup.rs -sSf | sh
cargo install tauri-cli --version "^2" --locked
# Linux only: the system webview and build tools
sudo apt install libwebkit2gtk-4.1-dev build-essential libssl-dev libxdo-dev \
  libayatana-appindicator3-dev librsvg2-dev

bun install                          # from the repo root
cd apps/terminal
bun run dev                          # run it
bun run build                        # .app and .dmg on macOS, .deb and .AppImage on Linux
```

`bun run build` leaves out the signed update bundles, which need the release's signing key. The
release workflow builds those (see `AGENTS.md`, Releasing). A build run with plain
`cargo tauri build` makes them, and stops with "no private key" unless `TAURI_SIGNING_PRIVATE_KEY`
is set.

`cd src-tauri && cargo test` runs the Rust tests, and `bun test apps/terminal` (from the repo root) the
tab model, split layout and shell integration tests. A plain `cargo build` needs `bun run prepare-app`
once first, so the bundled CLI exists.
