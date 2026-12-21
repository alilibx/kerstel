# Kerstel Terminal: tabs, splits, windows and everyday tools

- **Status:** draft for review, 2026-12-20
- **Release:** 0.7.0. Machines (#133) moves to 0.8.0.
- **Issues:** [#142](https://github.com/alilibx/kerstel/issues/142), [#143](https://github.com/alilibx/kerstel/issues/143) and [#144](https://github.com/alilibx/kerstel/issues/144) (fixes), [#145](https://github.com/alilibx/kerstel/issues/145), [#146](https://github.com/alilibx/kerstel/issues/146), [#147](https://github.com/alilibx/kerstel/issues/147), [#148](https://github.com/alilibx/kerstel/issues/148), [#149](https://github.com/alilibx/kerstel/issues/149), [#150](https://github.com/alilibx/kerstel/issues/150), [#151](https://github.com/alilibx/kerstel/issues/151), [#152](https://github.com/alilibx/kerstel/issues/152), [#153](https://github.com/alilibx/kerstel/issues/153), [#154](https://github.com/alilibx/kerstel/issues/154), [#155](https://github.com/alilibx/kerstel/issues/155) and [#156](https://github.com/alilibx/kerstel/issues/156) (features, one per row in §12)
- **Covers:** the desktop app in `apps/terminal`. The `kerstel ui` TUI has its own spec (`2026-09-19-terminal-ui-design.md`).

## 1. Problem

Kerstel Terminal runs one shell per window. Someone switching from iTerm2, Ghostty, Warp, GNOME Terminal or Windows Terminal reaches for ⌘T, ⌘D, ⌘N or ⌘F on day one, and nothing happens. Each of those terminals has tabs, split panes, more than one window, find in scrollback and clickable links. Most also have a warning before closing a running program, a notification when a long command finishes, and reopen your tabs after a restart. Until Kerstel Terminal has these, it can't be someone's only terminal, and the Kerstel panel is only useful to people who keep it open beside another one.

We surveyed eight terminals (iTerm2, Warp, Ghostty, WezTerm, kitty, Terminal.app, GNOME Terminal and Ptyxis, and Windows Terminal) and audited the app. The audit also found reliability bugs that more sessions would make worse (§10).

## 2. Principles

The app stays what its README promises: "A calm, minimal terminal… It is a real terminal… On top of that it adds a few quiet helpers." For this work that means:

1. **Nothing new to learn.** Use the shortcuts people already have in their hands (§11). Every new action is also in the ⌘K palette, so nobody has to learn a key.
2. **One bar.** The top bar that shows the folder and branch also holds the tabs, and only once there are two (§4). No second toolbar, no pane headers.
3. **Quiet by default.** No sounds, no badges that keep counting up, and a notification only when you're not looking (§8.2).
4. **Secrets don't leak into new places.** Scrollback is never written to disk (§8.3). Notifications show the program's name, not the whole command (§8.2). Copying a command's output is explicit (§7.2). Typing into every pane at once is left out (§13).
5. **A real terminal.** Every pane is the user's own login shell in its own PTY, the same as today.

## 3. Model

```
Window ─┬─ Tab ─── layout: a tree of splits, with a pane at each leaf
        └─ Tab ─── …
Pane = one xterm.js terminal + one PTY session + its own folder, branch, block marks and history
```

- A **pane** is the unit that exists today, and it moves into a `Pane` class in `ui/`. It owns its `Terminal`, its fit addon, its OSC handlers, its block state (running command, dividers, prompt marks), its folder and branch, its PTY id and Channel, and its own recent commands.
- A **tab** holds a layout tree. A leaf is a pane. An inner node is a split with a direction (`row` places panes side by side, `column` stacks them) and the sizes of its children as fractions. A tab has one focused pane.
- A **window** holds tabs and one active tab. Each window is its own webview and holds only its own panes. The Kerstel panel is per window and acts on that window's focused pane.
- **What follows the focus.** The top bar, the window title, the palette's Recent group, `KT.runInTerminal` and the Kerstel panel all use the focused pane of the active tab.

Rust keeps sessions in its `HashMap<u32, Session>` keyed by id, as now. Each session also records the label of the window that owns it, so closing a window kills exactly its shells (§6). Spawning a pane passes the starting folder, which is the focused pane's last OSC 7 folder.

## 4. Tabs

- **New tab** (⌘T): opens in the focused pane's folder, after the current tab.
- **Close** (⌘W): closes the focused pane. Closing the last pane closes the tab, and closing the last tab closes the window. A running program triggers a prompt first (§8.1).
- **Switch**: ⌘1–⌘8 go to that tab and ⌘9 to the last one. ⌘⇧] and ⌘⇧[ go to the next and previous tab, and Ctrl+Tab and Ctrl+Shift+Tab work on both platforms. Clicking a tab switches to it.
- **Reorder** by dragging a tab, or with "Move tab left" and "Move tab right" in the palette.
- **Title**: the folder name of the tab's focused pane, as the window title is today. A program title set with OSC 0 or OSC 2 (vim, ssh, htop) replaces it while that program runs. Double-click a tab, or use "Rename tab…" in the palette, to give it a fixed name; both ask for the name in the palette's input, so renaming works the same with one tab or many. An empty name goes back to automatic.
- **Activity**: when a command finishes in a tab you're not looking at, the tab shows a small ✓ or ✕ dot until you switch to it. Nothing else changes, and nothing counts up.
- **The bar.** With one tab, the top bar looks exactly as it does today: the folder, the branch, and the ◆ Kerstel button. From two tabs on, the left part of the same 38px bar becomes the tab strip. Each tab shows its title, and the active tab also shows its branch. The tab strip scrolls sideways when it overflows. The bar stays a drag region outside the tabs, keeps the padding for the macOS traffic lights, and keeps the ◆ Kerstel button at the right. A `+` button after the last tab opens a new tab.

## 5. Split panes

- **Split right** (⌘D) and **split down** (⌘⇧D) split the focused pane in two. The new pane starts in the same folder and takes the focus.
- **Move focus**: ⌘⌥ arrows go to the nearest pane in that direction, and ⌘] and ⌘[ go to the next and previous pane in reading order. Clicking a pane focuses it.
- **Resize**: drag the 1px divider, which has a wider grab area, or press ⌘⌃ arrows to move the nearest divider by 5%. A pane never shrinks below 12 columns by 4 rows.
- **Zoom** (⌘⇧↩): the focused pane fills the tab until you zoom out, focus another pane, or split. The tab shows a small ⤢ while a pane is zoomed.
- **Look**: panes are divided by a 1px line in `--line`. Unfocused panes are dimmed a little (opacity 0.82 on the text layer), so the focused pane is clear without a border or header.
- **Close** with ⌘W. Its space goes to its sibling.
- **Text size** (⌘+ ⌘− ⌘0) stays one setting for every pane in every window, as now.

## 6. Windows and the menu bar

- **New window** (⌘N): opens a window, the same size as the current one and offset a little, in the focused pane's folder.
- Each window is created from Rust with `WebviewWindowBuilder`, with the same overlay title bar as `main` and the label `w-<n>`. The capability file covers `main` and `w-*`.
- When a window is destroyed, Rust kills every session that window owns. This also happens when its webview reloads, so a reload never leaves orphaned shells.
- **Quitting** (⌘Q) with a program running anywhere asks first (§8.1).
- **macOS menu bar**: the app menu (About, Settings…, Hide, Quit), Shell (New Window, New Tab, Split Right, Split Down, Close), Edit (Copy, Paste, Select All, Find…, Find Next, Find Previous), View (Bigger Text, Smaller Text, Actual Size, Command Palette, Kerstel Panel, Key Hints), and Window (Next Tab, Previous Tab, Minimize, Zoom, and the open windows). A menu item sends its action to the focused window, which runs the same handler as the shortcut. This also replaces Tauri's default menu, so ⌘W no longer closes the whole window.
- **Linux** has no menu bar, which would add a second row to the window. Every action is in the palette.
- **Wording:** in user-facing copy (README, website, changelog), call these "the app's menus". The website build refuses the phrase "menu bar", which belongs to the retired product.

## 7. Finding your way

### 7.1 Find in scrollback

⌘F opens a small find bar at the top right of the focused pane. Its controls:

- typing searches as you type, highlights every match, and shows a count such as "3 of 12";
- Enter or ⌘G finds the next match, and Shift+Enter or ⌘⇧G the previous one;
- toggles for case and regular expressions;
- Esc closes the bar and gives the focus back to the pane.

It uses `@xterm/addon-search`, vendored like the fit addon.

### 7.2 Commands as blocks

The shell hooks already mark each prompt (OSC 133 A), the start of each command's output (C) and its end (D).

- **Jump between commands**: ⌘↑ and ⌘↓ scroll to the previous and next prompt.
- **Copy a command's output**: click its ✓ or ✕ mark, or use "Copy last command's output" in the palette. The toast says how many lines were copied. Like any copy, it may contain secrets, so it only ever happens when you ask.
- **Select a command's output**: ⌘⇧A selects the output of the command at or above the viewport's last prompt, ready for ⌘C.

### 7.3 Links

- URLs (`http`, `https`) and OSC 8 hyperlinks are underlined on hover and open with ⌘-click (Ctrl-click on Linux) in the default browser. A plain click never opens anything, so selecting text stays safe.
- File paths that exist, either absolute or relative to the pane's folder, open the same way with the system's default app. A path followed by `:line` or `:line:col` opens the file.
- No other schemes are opened. An OSC 8 link whose text differs from its target shows the target in a tooltip before you click. Hovering any link for a moment also says how to open it.
- A file that would run something when opened (an app, a script or launcher by its extension, or any file marked executable) is shown in the file manager instead, so a click never runs a program.
- Opening goes through a Rust command, `open_link`, which checks the target and calls `tauri-plugin-opener` itself. The webview gets no opener permission of its own.

## 8. Staying in flow

### 8.1 Ask before closing a running program

Closing a pane, tab or window, or quitting, asks first when any of its panes has a program running in the foreground other than the shell itself. Rust checks this by comparing the PTY's foreground process group (`tcgetpgrp`, which `portable-pty` exposes as `process_group_leader`) with the shell's pid, and returns the program's name. The prompt is in-app, in the style of the palette: "**vim** is running in this tab. Close it anyway?" It has Close and Cancel buttons, and Enter means Cancel. A shell sitting at its prompt closes without asking, as do programs listed in an allowlist (`less`, `man`, `top`, `htop`) that lose nothing when closed.

- Cancel has the focus, so Enter and Esc both cancel. Tab moves to Close, and Enter there closes. Clicking outside the prompt cancels, and no other shortcut runs while it is open.
- The question names what is closing: "in this pane" for one pane of several, "in this tab", "in this window", or "in Kerstel Terminal" for quitting, whose button reads Quit. With several programs it names two and counts the rest ("**vim**, **node** and 2 more are running in this window").
- When the process that leads the foreground group has exited while the rest of it runs, as can happen in a pipeline, the question says "**a program**".
- `exec vim` runs vim in the shell's own process, so a foreground group led by the shell's pid is checked by name too: only the shell, or another shell it exec'd into, closes without asking.
- The window's close button goes through Tauri's close-requested event, which the page answers after asking. On macOS, Quit in the app menu is the app's own item, not the predefined one, which would end the app at once. Quitting from the Dock or at logout doesn't ask, because the window library has no hook for it. Linux has no Quit: closing each window asks.

### 8.2 A notification when a long command finishes

When a command that ran for at least the threshold (default 10 seconds, adjustable in Settings, or off) finishes while its window isn't focused, or while its tab isn't the active one, Kerstel Terminal shows a system notification. For example: "**npm** finished ✓ in 2m 3s · ~/code/app", or "**cargo** failed ✕ 101 in 48s". It shows only the program's name, never its arguments, because arguments can hold tokens. Clicking the notification focuses the window, the tab and the pane. There is no sound.

- **Where it shows.** When no Kerstel Terminal window is focused, it is a system notification, through `notify-rust`. On Linux that is the freedesktop notification service, with a default action, so clicking the body works. On macOS it uses `NSUserNotificationCenter`, which never shows a notification from the app in front. So when a Kerstel Terminal window is focused, but the command ran in another tab or window, the focused window shows it as a message at the bottom instead, which also stays quieter. Its **Show** goes to the pane, and so does "Show the command that finished" in the palette, for the keyboard. A pane hidden by another pane's zoom counts as out of sight.
- **The name** is read the way the shell reads the line, so quotes, escapes, `$(…)` and backticks never split a word, and a line with an unclosed quote or bracket gives "A command". It is the first word that isn't a `VAR=value` setting, a wrapper (`sudo`, `env`, `time`, `nohup`, `exec`, …) or a set-up command (`cd`, `export`, `source`), without its folder. A word that doesn't look like a program's name, such as one with quotes or `$`, is never shown, and the notification says "A command".
- **The threshold** is set in Settings (§9.1): 10 seconds, 30 seconds, 1 minute, or off.
- `tauri-plugin-notification` was the plan, but on desktop it can't tell the app that a notification was clicked.

### 8.3 Reopen windows and tabs

On quit, and a few seconds after each change, the app writes `session.json` in its config folder. The file holds each window's size and position, its tabs, their fixed names, their layout trees, and each pane's folder. On launch it reopens all of that, with a fresh shell in each pane in its folder. It never saves scrollback, command output or commands, and never re-runs anything. It can be turned off in Settings ("Reopen windows and tabs", on by default). A folder that no longer exists falls back to home.

- **Which windows.** A window closed while others stay open is forgotten. The last window to close, and every window open when the app quits (⌘Q, or the system ending it), is kept. Closing a window's last tab saves it with no tabs, so the next launch starts fresh, as it does when nothing was saved.
- **What is saved.** For each window: its position, its size, whether it is maximized, and its tabs. For each tab: its fixed name, which pane has the focus, and the layout tree with each pane's folder. Nothing else, and never a program's title.
- **When.** The page sends its tabs a second after each change and on close. On ⌘Q the other windows send theirs first, so a change made just before quitting is kept. Rust keeps each window's place as it moves, and writes the file through a temporary file and a rename. A crash keeps the last write.
- **Reopening.** The first window asks once. It takes the first saved window's place and tabs, and Rust opens the others. A reload gets nothing, so it never opens windows twice. A saved position with no screen under it any more is centred instead. A file that doesn't parse, or a tree that is too deep (8) or too big (32 panes in a tab, 50 tabs), is skipped rather than half-used.
- **Off.** Settings (§9.1) turns it on and off. Turning it off forgets every window's saved tabs, so the next launch starts with one tab.

### 8.4 Drop a file to paste its path

Dropping files on a pane types their paths, quoted for the shell and separated by spaces, at that pane's prompt. Nothing runs until you press Enter.

- **Where.** While files are dragged over the window, the pane under them is outlined. Dropping them there focuses that pane and types the paths. A drop outside every pane, such as on the top bar, goes to the pane with the focus. A tab dragged along the bar carries no files, so it never outlines a pane.
- **Quoting.** A path made only of letters, digits and `@%+=:,./-_` goes in as it is; any other goes in single quotes, with each `'` written as `'\''`. That reads as one word in bash, zsh and sh, and in fish unless the name holds a backslash, which fish reads as an escape even in single quotes. A space follows the last path, so you can keep typing.
- **Safety.** The paths go in as a paste, so a shell with bracketed paste sees them as typed text. A name holding a control character (an escape, a newline) is left out, and a message says how many were, because it could act on the terminal or end the line.

## 9. Settings and the quick terminal

### 9.1 Settings

⌘, opens a Settings sheet in the style of the palette. Settings live in `settings.json` in the app's config folder, which Rust reads and writes. The `localStorage` preferences move into it on first launch. There are deliberately few settings:

| Setting | Default |
| --- | --- |
| Font family | `JetBrains Mono`, then the current fallbacks |
| Text size | 13.5, as today, also changed with ⌘+ ⌘− ⌘0 |
| Appearance | System (follows light or dark), Dark, or Light |
| Option key as Meta (macOS) | On. Turn it off to type characters such as `@` and `#` on non-US layouts |
| Notify when a command takes longer than | 10s, 30s, 1 min, or Off |
| Reopen windows and tabs | On |
| Quick terminal shortcut | Off (§9.2) |
| Key hints | Shown, also toggled with ⌘/ |

The light theme is a new palette that keeps the same calm look: a warm off-white background, a green cursor and the same accents, darkened to reach WCAG AA contrast.

- **The sheet.** ⌘, (Ctrl+Shift+, on Linux), **Settings…** in the palette, or **Settings…** in the macOS app menu opens it. It lists one setting per row, lit like a palette item: ↑ and ↓ (or Tab) move between rows, ← and → change the one you're on, and the font row takes typing, saved on Enter or when you leave it. Esc, ⌘, again, or a click outside closes it. Option as Meta shows only on macOS.
- **Every window.** A change applies at once, in every window: Rust saves `settings.json` (through a temporary file) and sends each window a `settings` event. ⌘+ ⌘− ⌘0 and ⌘/ change the same settings, so they too reach every window.
- **Values.** Rust brings every value back into range, so a hand-edited file can't break a window: the text size goes from 9 to 28 in half points, the threshold is one of the four choices, and a font name is letters, digits, spaces and `-_.+` only, so it can't break out of the font list. A value of the wrong kind is ignored, and a broken file gives the defaults. A font that isn't installed falls back to JetBrains Mono.
- **Appearance.** System follows the system as it switches between light and dark. Dark or Light also sets the window's own theme, for the title bar on macOS and the window frame on Linux.
- **Moving over.** The first launch that finds no `settings.json` brings over what the browser storage kept (text size, key hints, threshold, reopening) and writes the file, even with nothing to bring. Earlier versions were always dark, so anyone who used one keeps Dark; a new install starts on System.

### 9.2 Quick terminal

An opt-in global shortcut (none by default; you record one in Settings, such as ⌥Space) shows and hides a dedicated quick-terminal window. The window drops in at the top of the current screen, hides when it loses focus, and keeps its tabs while it's hidden. It uses `tauri-plugin-global-shortcut`. Where global shortcuts can't work, such as on many Wayland sessions, Settings says so and the option is disabled.

- **Recording.** In Settings, the **Quick terminal** row shows the shortcut (Off by default). Enter or a click starts recording: the next key with Ctrl, Alt or ⌘ (or a function key alone) becomes the shortcut; Esc stops, and Delete or Backspace turns it off. Shift alone isn't enough, since it would take a capital letter from every app. Rust keeps it as the plugin writes it (`Alt+Space`, `Control+Shift+KeyT`) and registers it before saving, so a shortcut another app holds is refused with a message and the old one stays.
- **The window.** It has no title bar, stays above other windows and out of the taskbar, and is on every desktop. Each time it shows, it goes across the top of the screen under the pointer, below the menu bar or panel: up to 1100 points wide and 45% of the screen high, centred. It opens the first time the shortcut is pressed, in the home folder, and closing its last tab closes it; the next press opens a fresh one.
- **Showing and hiding.** The shortcut shows it and takes the focus, or hides it when it shows. It hides when it loses the focus. On X11, holding the shortcut's keys takes the focus away for a moment, so a press that comes within 400 ms of hiding for that reason leaves it hidden.
- **Not a saved window.** It is never saved for reopening, and it doesn't count as a window left open: closing the last other window still keeps that window's tabs for next time. While it exists, even hidden, the app keeps running, so the shortcut still works.
- **Wayland.** On Linux with `WAYLAND_DISPLAY` set or `XDG_SESSION_TYPE=wayland`, the row is disabled and says why, and Rust refuses the setting.

## 10. Reliability fixes first

The audit found these bugs. They ship before tabs, because more sessions make each one worse.

1. **Typing or pasting into a busy program can freeze the whole app.** `pty_write` is a synchronous Tauri command, so it runs on the main thread, and it holds the lock for every session while `write_all` blocks. Fix: each session gets a writer thread fed by a channel, so `pty_write` only queues bytes and returns at once, and no lock is held during I/O.
2. **Shell exit leaves stale state.** After `exit`, the end mark never arrives, so the Kerstel panel keeps saying "Finish the running command first". A ⌘L clear pressed while no shell runs is replayed into the next shell. A resize while the shell is starting is lost, so the shell can start at the wrong size. If a background job keeps the PTY open (`cmd & disown; exit`), the exit never shows. Fix: reset the block state on exit and on restart, drop the clear when no shell runs, send a resize once the shell has started, and detect exit by waiting on the child process, not only for end of file.
3. **The bash integration replaces the user's own `DEBUG` trap**, which breaks bash-preexec and the prompt timing that tools such as starship use. With `HISTCONTROL=ignorespace`, a command typed with a leading space is labelled with the previous command. Worse, where `PROMPT_COMMAND` is an array (bash 5.1+), the hook rewrites only its first element. On recent Ubuntu, systemd's `/etc/profile.d` hook makes it an array, so systemd's entry runs after preexec is armed and is taken for the user's command. Every prompt is then mislabelled, real commands get no ✓/✕, and the panel says a command is still running. Fix: chain any existing `DEBUG` trap, fall back to `$BASH_COMMAND` when history did not record the line, and arm preexec after every `PROMPT_COMMAND` entry.

The shell integration files are also written once at startup instead of on every spawn, so shells that start at the same time never read a half-written file.

## 11. Shortcuts

On macOS the modifier is ⌘. On Linux it is Ctrl+Shift, because every plain Ctrl+letter already has a job in the shell (Ctrl+T transposes, Ctrl+W deletes a word, Ctrl+D ends input), and Ctrl+Shift+T sends the shell the same byte as Ctrl+T, so the app has to take the shifted form for itself. Keys are matched on `KeyboardEvent.code`, not `key`, so Shift on Linux doesn't turn `1` into `!`.

| Action | macOS | Linux |
| --- | --- | --- |
| Command palette | ⌘K (also ⌘⇧P) | Ctrl+Shift+K (also Ctrl+Shift+P) |
| New tab | ⌘T | Ctrl+Shift+T |
| New window | ⌘N | Ctrl+Shift+N |
| Close pane, tab or window | ⌘W | Ctrl+Shift+W |
| Next / previous tab | ⌘⇧] / ⌘⇧[, Ctrl+Tab / Ctrl+Shift+Tab | Ctrl+PgDn / Ctrl+PgUp, Ctrl+Tab / Ctrl+Shift+Tab |
| Go to tab 1–8, last tab | ⌘1–⌘8, ⌘9 | Ctrl+Shift+1–8, Ctrl+Shift+9 |
| Split right / down | ⌘D / ⌘⇧D | Ctrl+Shift+O / Ctrl+Shift+E |
| Focus pane in a direction | ⌘⌥ arrows | Ctrl+Alt+arrows |
| Next / previous pane | ⌘] / ⌘[ | Ctrl+Shift+] / Ctrl+Shift+[ |
| Resize pane | ⌘⌃ arrows | Ctrl+Shift+Alt+arrows |
| Zoom pane | ⌘⇧↩ | Ctrl+Shift+Enter |
| Find, next, previous | ⌘F, ⌘G, ⌘⇧G | Ctrl+Shift+F, Enter, Shift+Enter |
| Previous / next command | ⌘↑ / ⌘↓ | Ctrl+Shift+↑ / Ctrl+Shift+↓ |
| Select a command's output | ⌘⇧A | Ctrl+Shift+A |
| Settings | ⌘, | Ctrl+Shift+, |
| Clear, Kerstel panel, copy, paste, text size, key hints | unchanged | unchanged |

⌘K stays the palette and ⌘L stays clear, even though Terminal.app and iTerm2 clear with ⌘K. Both are already in people's hands and in the key-hint footer. ⌘⇧P is added for people who reach for the palette key from Ghostty or VS Code.

The Linux split keys follow Ghostty. Ctrl+Shift+↑ and ↓ take over GNOME Terminal's scroll-a-line keys. Alt+digit is left alone, because readline uses it for numeric arguments when Option or Alt is Meta.

The key-hint footer gains two hints, **New tab** and **Split**. To keep the footer on one row at the default window width, **New tab** replaces the **Tab Complete** hint and **Split** replaces the **History** (↑) hint, since both only repeated what every shell does. Every other new action is in the palette, which adds a **Tabs** group listing the open tabs to switch to. The palette also shows a chord in full, such as ⌘⇧D, where today it can only show the modifier and one key.

## 12. Delivery

Each line is one PR, in this order (find and links may be two). Each issue links to this spec.

| Part | Issue | Contents |
| --- | --- | --- |
| Fixes | [#142](https://github.com/alilibx/kerstel/issues/142), [#143](https://github.com/alilibx/kerstel/issues/143), [#144](https://github.com/alilibx/kerstel/issues/144) | §10, plus writing the integration files once |
| Tabs | [#145](https://github.com/alilibx/kerstel/issues/145) | the `Pane` refactor, §3, §4, `e.code` matching, the palette's Tabs group |
| Windows | [#146](https://github.com/alilibx/kerstel/issues/146) | §6 |
| Splits | [#147](https://github.com/alilibx/kerstel/issues/147) | §5 |
| Find and links | [#148](https://github.com/alilibx/kerstel/issues/148), [#149](https://github.com/alilibx/kerstel/issues/149) | §7.1, §7.3 |
| Blocks | [#150](https://github.com/alilibx/kerstel/issues/150) | §7.2 |
| Close prompt | [#151](https://github.com/alilibx/kerstel/issues/151) | §8.1 |
| Notifications | [#152](https://github.com/alilibx/kerstel/issues/152) | §8.2 |
| Restore | [#153](https://github.com/alilibx/kerstel/issues/153) | §8.3 (after tabs, splits and windows) |
| Drop | [#154](https://github.com/alilibx/kerstel/issues/154) | §8.4 |
| Settings | [#155](https://github.com/alilibx/kerstel/issues/155) | §9.1, including the light theme and Option as Meta |
| Quick terminal | [#156](https://github.com/alilibx/kerstel/issues/156) | §9.2 (after settings) |

Every PR that changes what people see:

- adds a line to the `(unreleased)` section of `CHANGELOG.md`;
- ticks its roadmap line;
- updates `apps/terminal/README.md` (its feature list and shortcut table) and `apps/website/src/pages/terminal.md`;
- rebuilds `docs/`.

The website's screenshot (`/terminal.png`) is retaken once tabs ship.

**Testing.** Rust unit tests cover session ownership, the writer thread, exit detection and foreground-process detection, with real PTYs running `sh`. The UI's layout tree (split, close, resize, focus by direction) is plain JavaScript with no DOM, and is tested with `bun test` in `apps/terminal/ui/`. Each PR is also checked by hand in a dev build on macOS and Linux.

## 13. Left out

- **Typing into every pane at once.** It makes sending a secret or a destructive command everywhere too easy, and it doesn't fit a calm terminal.
- **Saving scrollback or command history to disk**, which would put printed secrets in a file (§8.3).
- **Profiles, a theme gallery, AI features, snippets or workflows.** Settings stays small (§9.1), and the palette already inserts commands.
- **Windows**, which follows the CLI's Windows support (#17).
