# Changelog

All notable changes to Kerstel are listed here. Versions follow [Semantic Versioning](https://semver.org). Kerstel is pre-1.0: minor releases may change behaviour.

## 0.7.1 (unreleased)

### Added

- `kerstel-server` is ready for machines, which a coming release adds to Kerstel: servers, CI runners and agent sandboxes that get only the projects and environments you grant them. Your devices can give a machine more access or a new end time without new keys, and replace the keys of only the projects and environments a machine loses. The server refuses a machine whose end time has passed, and only your own devices can list a vault's devices. Update your server before you add a machine.
- Machines: give a server, a CI runner, or an agent's sandbox only the projects and environments you grant it. On one of your devices, `kerstel machine add prod-1 --grant myapp:prod` shows a one-time line; running it on the machine with `kerstel machine join` gives it the values of `myapp` in `prod` and `myapp`'s shared values, and nothing else: the server never sends it a key for anything more. It reads only, unless you add `--write`, and `--expires 8h` ends its access at a time you choose. A machine granted one environment uses it without being told; on one granted several, `kerstel env use` in a project's folder picks one for that checkout. `kerstel machine ls` and `kerstel machine show` list your machines and the keys each grant covers, `kerstel sync devices` marks them, and `kerstel doctor` on a machine says what it may read and when that ends. If you stop waiting, your device's next sync adds the machine once it joins.
- Change and remove machines. `kerstel machine grant prod-1 myapp:staging` gives a machine more, and `--write` lets it change values where it reads. `kerstel machine revoke` takes grants away, and `kerstel machine remove` removes a machine: either way, the keys of what it loses are replaced, so it can't read what's set from then on, and Kerstel names the keys it could read, to rotate at the provider. A machine that loses a grant deletes those values on its next sync. `revoke --write` keeps read access and changes no key. `kerstel machine extend prod-1 --expires 7d` moves an end time, and `--expires never` takes it away. When a machine's end time passes, the first of your devices to sync removes it.
- `kerstel machine add --no-reveal` keeps Kerstel on a machine from printing a value: `get --reveal`, `resolve`, a reveal in `kerstel ui` or Kerstel Terminal, `sync --reveal`, and `uninstall` writing values back into files all refuse, while apps still get their values through `kerstel exec` and `kerstel run`. It's a guardrail for an agent's sandbox, not a boundary: a program running as the same user can still read the machine's vault, and the command says so. [Machines](https://kerstel.dev/docs/machines) has a recipe for an agent's sandbox.
- `kerstel machine add prod-1 --grant myapp:prod --ssh deploy@203.0.113.7` adds a server you can already reach over SSH in one command: it installs Kerstel there if needed and joins, and the one-time line never shows on screen.
- A machine past its end time stops handing out values, and says how to get more time. On your own devices, `kerstel doctor` lists your machines: when each last synced, a warning for one on an older Kerstel, and a problem for one past its end time that hasn't been removed yet.
- Kerstel Terminal keeps itself up to date. At launch and every few hours it checks for a new version, and when one is out a quiet notice at the bottom right of the window names it, with **Restart to update** and **Later**. Nothing downloads, installs or restarts until you click, and if a program such as vim or ssh is running when the update is ready, it asks before restarting. Your windows and tabs come back after the restart. The macOS app and the AppImage replace themselves, and only with an update signed with Kerstel's release key. The `.deb` can't, so its notice links to [kerstel.dev/terminal](https://kerstel.dev/terminal) instead. **Check for updates…** in the command palette, or the app menu on macOS, checks now, and Settings turns the automatic check off. This version is the first that can update itself, so get it from [kerstel.dev/terminal](https://kerstel.dev/terminal).

## 0.7.0 (2026-12-21)

### Added

- Tabs in Kerstel Terminal. ⌘T (Ctrl+Shift+T on Linux) opens a tab in the folder you're in, and ⌘W (Ctrl+Shift+W) closes it. Switch tabs with ⌘1 to ⌘9 (Ctrl+Shift+1 to 9), ⌘⇧] and ⌘⇧[ (Ctrl+PgDn and Ctrl+PgUp), or Ctrl+Tab. From two tabs on, the top bar shows them, with the branch on the tab in view. Drag a tab to move it, and double-click it or use **Rename tab…** in the palette to name it. A program's own title, such as vim's or ssh's, names its tab while it runs, and a dot marks a tab whose command finished while you were elsewhere. The command palette lists your open tabs, and ⌘⇧P (Ctrl+Shift+P) opens it too. On macOS the app has its own menus, and ⌘W closes the tab, not the window. The key hints show **New tab** where they showed **Tab Complete**.
- More than one Kerstel Terminal window. ⌘N (Ctrl+Shift+N on Linux) opens a window in the folder you're in, the size of the one you're in. Each window has its own tabs, and closing a window ends its shells, and only those. On macOS the Window menu lists your open windows.
- Split panes in Kerstel Terminal. ⌘D (Ctrl+Shift+O on Linux) splits the pane you're in to the right, and ⌘⇧D (Ctrl+Shift+E) splits it down, with the new pane in the same folder. Move between panes with ⌘⌥ and the arrows (Ctrl+Alt and the arrows), or ⌘] and ⌘[ (Ctrl+Shift+] and [), or click one. Drag the line between two panes to resize them, or press ⌘⌃ and an arrow (Ctrl+Shift+Alt and an arrow). ⌘⇧↩ (Ctrl+Shift+Enter) zooms a pane to fill the tab until you press it again, and ⌘W closes the pane you're in. Panes you're not typing in are dimmed a little. The key hints show **Split** where they showed **History**.
- Find in Kerstel Terminal. ⌘F (Ctrl+Shift+F on Linux) opens a find bar at the top right of the pane you're in. It highlights every match as you type, shows a count such as "3 of 12", and has buttons to match case or use a regular expression. Enter or ⌘G goes to the next match, and Shift+Enter or ⌘⇧G to the previous one. Esc closes it. Text you've selected on one line is searched for straight away.
- Links in Kerstel Terminal. Web links, links that programs print with OSC 8, and file paths that exist are underlined when you point at them, and ⌘-click (Ctrl-click on Linux) opens them: a web link in your browser, and a file or folder with its default app. A path with a line and column, such as `src/main.rs:12:5`, opens the file. A plain click never opens anything. A program or script is shown in the file manager instead of being run, and links to anything other than the web and your files are never opened. When a link's text hides where it goes, hovering shows the real address.
- Commands as blocks in Kerstel Terminal. ⌘↑ and ⌘↓ (Ctrl+Shift+↑ and ↓ on Linux) scroll to the previous and next prompt. Click a command's ✓ or ✕ to copy its output, or use **Copy last command's output** in the palette; a message says how many lines were copied. ⌘⇧A (Ctrl+Shift+A) selects the output of the last command in view, ready to copy. Output is only ever copied when you ask, since it can hold secrets.
- Kerstel Terminal asks before closing a program that's running. Closing a pane, tab or window while a program other than the shell runs in it, such as vim or ssh, first asks "**vim** is running in this tab. Close it anyway?", and so does ⌘Q on macOS. Enter or Esc keeps it open. Tab then Enter, or a click on **Close**, closes it. A shell at its prompt closes without asking, and so do `less`, `man`, `top` and `htop`.
- Kerstel Terminal tells you when a command that took 10 seconds or more finishes where you can't see it, such as "npm finished ✓ in 2m 3s · ~/code/app" or "cargo failed ✕ 101". When you're in another app, it is a system notification. When you're in another Kerstel Terminal tab or window, it is a message at the bottom of the window. Click either one, or use **Show the command that finished** in the palette, to go to the command's pane. It names only the program, never its arguments, which can hold tokens, and it makes no sound. Settings sets it to 10 seconds, 30 seconds, 1 minute, or never.
- Kerstel Terminal reopens your windows and tabs when it starts: each window where it was, each tab with its name and splits, and a fresh shell in each pane's folder. It never saves scrollback, output or commands, and never runs anything again. A window you close while others stay open isn't reopened, and closing every tab starts fresh next time. A folder that's gone opens in your home folder instead. Settings turns it off.
- Drop files on Kerstel Terminal to type their paths. Dragging files over a pane outlines it, and dropping them there types each path at its prompt, in quotes when the name needs them and followed by a space. Nothing runs until you press Enter. A file whose name holds control characters is left out, with a message saying so.
- Settings in Kerstel Terminal. ⌘, (Ctrl+Shift+, on Linux), **Settings…** in the palette, or the app menu on macOS opens a short list: the font, the text size, the look (light, dark, or following the system), whether Option works as Meta on macOS (turn it off to type characters such as @ and # with Option), when to hear about long commands, reopening windows and tabs, and the key hints. Use ↑ and ↓ to move and ← and → to change one; a change applies to every window at once. The new light look keeps the same calm colours on a warm off-white, with every text colour readable. Your text size, key hints and other choices carry over, and if you used Kerstel Terminal before, it stays dark until you choose otherwise.
- A quick terminal in Kerstel Terminal. Choose a shortcut under **Quick terminal** in Settings, such as ⌥Space, and pressing it in any app drops a terminal in at the top of the screen you're on. Press it again, or click somewhere else, and it hides, keeping its tabs and what's running for next time. It's off until you choose a shortcut, and it isn't reopened with your other windows. On Wayland, where apps can't have shortcuts that work everywhere, Settings says so and leaves it off.

### Fixed

- On Linux, text copied in Kerstel Terminal stays on the clipboard when no clipboard manager is running. Before, it could vanish as soon as it was copied.
- Kerstel Terminal no longer freezes when you paste a lot of text into a program that isn't reading its input. The paste arrives once the program reads it.
- In Kerstel Terminal on bash, every command gets its own duration and ✓ or ✕ again on systems whose startup files make `PROMPT_COMMAND` a list, as systemd's do on recent Linux distributions. Before, commands there were mislabelled, and the Kerstel panel kept saying "Finish the running command first."
- Kerstel Terminal's bash integration keeps your own `DEBUG` trap, so bash-preexec and prompt timings such as starship's work alongside it. A command typed with a leading space under `HISTCONTROL=ignorespace` is labelled with its own text, not the one before it.
- After `exit` in Kerstel Terminal, the Kerstel panel works in the new shell straight away. Clearing the screen while no shell runs no longer reaches the next shell, the new shell starts at the window's size, and the exit shows even when a background job is still running.

## 0.6.0 (2026-12-20)

### Added

- Environments. `kerstel env add staging prod` adds environments, and `dev` with the first one. A key keeps one value for every environment until you give it a value per environment with `kerstel set <scope>/<KEY> --env prod --per-env`. `--shared` turns it back into one value. References don't change: code reads the value for wherever it runs, which is `--env` on `run`, `exec`, `get`, `resolve` and `ui`, then the environment of the `run` or `exec` that started it, then `KERSTEL_ENV`, then `kerstel env use` in a checkout, then `dev`. A key with no value in that environment is an error that names it, never a fallback, and `NODE_ENV` is never read. A project's own files can't pick the environment. See [Environments](https://kerstel.dev/docs/environments).
- `kerstel ls` shows a column per environment, with `missing` where a key has no value, and `--env` shows one. `kerstel ls --json` adds `environments` to each entry. `kerstel rm --env` removes one environment's value, and `kerstel env rm`, `env rename` and `env use` look after environments. `kerstel audit` shows the environment a value was read or changed in.
- `kerstel init` reads `.env.production`, `.env.staging` and similar files into environments. When a key loads a different value in one, it asks **Keep a value per environment?**, suggests a name for each file (`production` becomes `prod`), and lets you rename or skip files. Each environment gets the value the framework would load there, and every file then holds the same reference. `--no-environments` keeps one value per key. On a clone, `init` asks only for the values your environment is missing.
- `kerstel uninstall` puts each environment's value back in its own file, such as the `prod` value in `.env.production` (or the environment you named it during `init`), and lists any value no file takes before it deletes the vault.
- Environments sync between devices. `kerstel sync setup` against an updated server makes a vault in the new sync format, and `kerstel sync upgrade` moves a vault that already syncs, once every device runs this release (it names any that doesn't). Every value travels signed by the device that wrote it, and every device checks it against the vault's signed list of devices, so the server can't change a value, replay an old one, or hand a device a key of its own. A value the server stops holding becomes a conflict for you to settle, not a deletion. An environment removed on one device goes on the others, with its values backed up first.
- `kerstel-server` speaks a second sync format, which environments need in order to sync between devices: a key per project and environment, records signed by the device that wrote them, and a signed list of the devices in each vault. `GET /v1/health` lists the formats a server speaks. Vaults already on the server keep working as they are. Update your server before your devices.
- A [Coding agents](https://kerstel.dev/docs/coding-agents) page in the docs. It covers what an agent working in your terminal can reach today, how to give it a new secret without pasting the value into the chat, and how to keep the tokens an agent's own tools use, such as an MCP server's, in the vault instead of in a config file.
- `kerstel init` offers to add a short note on Kerstel to the project's `AGENTS.md` or `CLAUDE.md`, when it has one. The note tells coding agents to run code through Kerstel, never to print a value, and to ask you to store a new secret rather than take it in the chat. `--yes` adds it, no file is ever created for it, a re-run brings it up to date, and `kerstel uninstall` takes it out. It is advice: an agent that ignores it can still reveal a value.

### Fixed

- `kerstel sync setup <url> --pin <pin>` with a pin that starts with `-` and is missing its `sha256/` prefix now says it is not a certificate pin, instead of printing the usage line.

## 0.5.0 (2026-11-22)

### Added

- Kerstel Terminal, a calm terminal app for macOS and Linux. It runs your own shell, shows the current folder and git branch, separates each command with a quiet line that shows its duration and whether it worked, and has a command palette and key hints. Download it from [kerstel.dev/terminal](https://kerstel.dev/terminal).
- Kerstel Terminal includes Kerstel. On first launch it offers to install `kerstel` and `ks` to `~/.local/bin`, where `install.sh` puts them, or to update an older copy. Its Kerstel panel (⌘J, or Ctrl+Shift+J on Linux) lists your secrets, adds and deletes them, and shows or copies a value, which is recorded in `kerstel audit`. It also shows sync status and devices, and runs `sync setup`, `sync join`, `sync add-device` and `sync remove-device` in the terminal, where Kerstel asks its usual questions.
- Kerstel Terminal downloads for macOS (Apple Silicon and Intel, `.dmg`) and Linux (x64 `.deb` and `.AppImage`) on every release, with checksums in `SHA256SUMS`. The macOS builds are signed and notarized. See [Kerstel Terminal](https://kerstel.dev/terminal).
- `kerstel ls --json`, `kerstel sync status --json` and `kerstel sync devices --json` print JSON for other programs. None of them prints a value.

## 0.4.0 (2026-11-20)

### Added

- `kerstel sync setup` with no arguments sets up a sync server and this device step by step. It installs `kerstel-server` over SSH with your own SSH setup, gives you one command to run on the server yourself, or installs it on this machine, with Docker or as a service, and picks how your devices reach it. See [Sync](https://kerstel.dev/docs/sync).
- `kerstel sync server` shows the server this device set up, and `update`, `address`, `manage`, `stop` and `remove` look after it. `kerstel update` offers to update an older server, and `doctor` warns about one.
- A device can hold several addresses for its server, such as a home box's `.local` name and its IP address. It tries the one that answered last first, then the others in order.
- `kerstel-server value` prints a server value for `kerstel sync setup --server-value -`.
- `kerstel-server` serves HTTPS itself. `--tls self` makes a certificate that your devices pin, so a server at home or on a VPS needs no domain and no proxy; it prints the pin when it starts. `--domain` gets and renews a Let's Encrypt certificate. A pinned server can move to `--domain` later with the same database, and its devices keep working. A plain HTTP server behind your own proxy works as before. See [Sync](https://kerstel.dev/docs/sync).
- `kerstel sync setup <url> --pin sha256/…` syncs with a server that pins its certificate. The pin travels in the join value, so other devices pair as before, and every request checks the server's key. If the key changes, nothing is sent, and `kerstel sync off` still turns sync off on that device. Without `--pin`, setup against such a server says to pass the pin.
- Pair a device by pasting one value. `kerstel sync add-device` prints one `kerstel sync join ks1-…` line and copies it to the clipboard when it can, and `kerstel sync join` takes it as an argument or, with no arguments, at a hidden prompt. The fingerprint check is unchanged. A device on an older Kerstel can't read the value, so update it first; `kerstel sync join <url> <code>` still works for pairing from an older device. See [Sync](https://kerstel.dev/docs/sync).
- `kerstel audit` shows what Kerstel did with your secrets on this device, without printing a value. It opens with a summary, then lists every reveal (with a hint to rotate a credential that is unchanged since you revealed it), the reads your apps made, grouped by project and process, and every change. It covers the last 7 days and 50 rows per section by default; `--since`, `--limit`, `--scope`, `--key` and `--action` narrow or widen it. Each row records the chain of programs that started the command or app, and the project checkout. The chain is names only, so a program that wants to hide can fake it. Rows stay on this device and never sync, and the daemon deletes rows older than 90 days. See the [CLI reference](https://kerstel.dev/docs/cli) and the [security model](https://kerstel.dev/security).
- `kerstel ui` has a third screen, **Audit** (`3` or `Tab`): the same log as a list, newest first, with reveals marked. Its summary covers the last 7 days, and its rows go back through everything kept. `a` shows one action or all of them, `n` loads more rows, and `Enter` jumps to the secret.
- The audit log now records every change as well as every read: `set` and `rm` from any command and from `kerstel ui` (including `init` and `move`), a value that arrives from another device or a conflict you settle with `kerstel sync`, a device paired or removed, and a reveal by `kerstel sync --reveal` or `kerstel move --to plaintext`.
- Synced devices pull changes every five minutes on their own, through a launchd agent on macOS or a systemd user timer on Linux, so `kerstel sync` is needed only to settle a conflict. `sync setup` and `sync join` add it, a device that already syncs gets it on its next sync, and `sync off` and `uninstall` remove it. `sync status` and `doctor` show it, and where it can't be scheduled (no systemd user session, or a Mac nobody is logged in to), `kerstel sync` says why. See [Sync](https://kerstel.dev/docs/sync).

### Changed

- `kerstel-server --enroll-token-file` creates the file with a new token when it doesn't exist, instead of failing to start, and logs that it did without printing the token.
- `kerstel run` and `exec` start a background sync when none has started in the last minute (five minutes after a failed one), instead of when none had finished in the last five.
- `kerstel resolve` is now recorded as a reveal, not a resolve, since a person asked to see the value.

### Fixed

- `kerstel sync off` turns sync off on a device whose sync settings are damaged or incomplete. Before, it failed with the same advice to run `kerstel sync off`.

## 0.3.0 (2026-11-11)

### Added

- `kerstel sync`, the first part of end-to-end encrypted sync between your own devices through a `kerstel-server` you run: `sync setup <url>` uploads the vault, encrypted on this device with a key the server never sees; `sync` pulls and pushes changes, keeps a value changed on two devices as a conflict until you choose (`--keep local|remote`), and backs up any value it replaces; `sync status`, `sync devices` and `sync off` report on and leave the vault.
- `kerstel sync add-device` and `kerstel sync join <url> <code>` pair another device with a one-time code. You confirm the new device by its name and key fingerprint on a device already in the vault, and the new device refuses a sync key that device did not confirm, so a server cannot slip in a key of its own. A device that joins with secrets of its own merges them in: a key held on both with different values is a conflict to settle, never overwritten. `kerstel sync remove-device <name>` removes a device and replaces the sync key, and `kerstel uninstall` on a synced device leaves the vault first.
- Sync runs in the background once it is on. A command that writes the vault (`set`, `rm`, `init`, `move`, `ui`) pushes in the background, and `run` and `exec` pull when no sync has finished in five minutes, without waiting for the network or failing when the server can't be reached. While a conflict is open, every command prints one line on stderr saying to run `kerstel sync`. `kerstel doctor` gains a Sync row with the server, the last successful sync, changes waiting to be pushed and open conflicts, and warns after seven days without a sync. A new [Sync guide](https://kerstel.dev/docs/sync) covers running the server, pairing, and conflicts.
- `kerstel-server`, the sync server, ships with each release: a binary for Linux and macOS next to the CLI, checked by the same `SHA256SUMS`, and an image, `ghcr.io/alilibx/kerstel-server`, for `linux/amd64` and `linux/arm64`. It stores only ciphertext, keeps everything in one SQLite file, and speaks plain HTTP for a proxy that terminates TLS. An optional enroll token limits who can create a vault on it.

### Security

- The diffs `kerstel init` and `kerstel uninstall` print, including `init --dry-run`, now mask comment text in env files, where an old key is often commented out, and the values a `package.json` script sets inline: `NAME=value` assignments, the value of a flag named for a credential (`--token`, `--api-key`, `--password` and the like), and the password in a URL. Before, both were printed as written. The files themselves are written unchanged.

## 0.2.0 (2026-11-09)

### Added

- `kerstel ui` opens a full-screen view of the vault in the terminal: a **Secrets** screen with every secret masked, and a **References** screen that shows which project files use each one, with a jump from a reference to its secret. On the Secrets screen, `r` reveals a value until your next key (recorded in the audit log), `a` adds a secret, `e` edits one, and `d` deletes one after saying how many project files use it. It needs no daemon, listens on nothing, and restores the terminal however it exits.
- `kerstel refs` shows which project files reference which secrets, across every project `init` set up, and marks references the vault doesn't hold, projects it can't read, and secrets nothing references. `--by-key` lists each secret with the files that use it, so you can see what a rotation or `ks rm` touches. It reads only key names, never values, and needs no Keychain access.
- `kerstel init` at a monorepo root (a `package.json` with `workspaces`, or a `pnpm-workspace.yaml`) sets up every package with `.env` files in one run. It asks which packages to include, shows one overview with a section per package, asks **Look right?** and the `.gitignore` question once, and applies package by package. A key two packages hold with the same value is suggested for the shared vault; one they hold with different values stays with each package, and `init` stops before writing anything if two packages would store different values under one reference. `--from-stdin` accepts values nested by package path.
- `kerstel scan [path]` finds every env file under a folder, a monorepo, or your home folder (`kerstel scan ~`), and reports what each holds without printing a value: secrets still in plain text, lines it can't classify, references this vault lacks, backup copies like `.env.bak`, templates like `.env.example` with real keys in them, and files git tracks. The summary says what to do with each, `--keys` names the keys and line numbers, `--json` gives scripts the same report, and it exits `1` when it finds a secret, so it can run in CI.

### Changed

- References are shorter. `kerstel init` and `ks move` now write `OPENAI_API_KEY=ks:global` when the variable and the vault key share a name, and `ks:global/OPENAI_API_KEY` when they don't, or when another line of your env files copies the variable with `${OPENAI_API_KEY}`. References in the `kerstel://global/OPENAI_API_KEY` form keep working everywhere and are never rewritten for you. Messages show references as `ks:<scope>/<KEY>`, and `ks get`, `set`, `rm` and `resolve` accept every form. A project with `ks:` references needs this version of Kerstel on every machine that runs it, because older versions pass `ks:global` to the app as text; `kerstel doctor` shows how many references a project has in each form. If a short reference reaches a variable with another name and finds nothing, the error says which key it looked for and how to write the line.

### Fixed

- `kerstel uninstall` now waits for the daemon to finish shutting down before deleting `~/.kerstel`, and says so if the folder could not be deleted. Before, it could report the folder deleted while the daemon's last writes kept it in place.
- Before offering to remove the `.env` lines from `.gitignore`, `kerstel init` now also names the plaintext keys in env files those lines hide but `init` doesn't rewrite, such as a nested `docker/.env` or a `.env.bak` backup, so the question no longer calls the files safe to commit when they aren't.

## 0.1.5 (2026-11-08)

### Changed

- When a key's value in your `.env` differs from the one already in the vault, `kerstel init` now asks which one stays instead of overwriting the vault's. The vault's value stays by default and under `--yes`, and whichever value loses is kept in the encrypted backup, so `kerstel uninstall` names it before deleting the backups. A plain key already stored in this project's vault now points at that entry instead of being stored again, and so does one the vault shared by all your projects holds with the same value. A shared value that differs is left alone and the key stays with this project, so a project is never pointed at another project's account or database without asking; pass `--global KEY` to choose the shared value.

### Fixed

- Two checkouts of one package, such as git worktrees, are now registered separately. Running `init` in the second no longer replaces the first, a value the vault already holds is reused rather than stored again, and `kerstel uninstall` restores both. `ks move` keeps a project copy while any registered checkout still reads it. If a different package already uses the scope `init` would derive, `init` stops and names that package instead of sharing its secrets by accident.

## 0.1.4 (2026-09-25)

### Added

- `kerstel move` changes where a key lives after `init`: between this project's vault, the vault shared by all your projects, and plain text. Run it with no arguments to pick keys from a list, or `ks move KEY --to global|project|plaintext --yes` from a script. The env files are backed up first, and a vault value it removes or replaces, or a plain value that loses to the vault's, is saved in the backup; `uninstall` names any such value that exists nowhere else before it deletes the backups. A value with no plain-text spelling that fits its line's quoting stays in the vault, named, instead of being written back changed. `init` now points you to it after it finishes, so changing your mind about a key later doesn't mean re-running `init`.

### Security

- When no OS credential store answers and Kerstel falls back to keeping the vault key in `~/.kerstel/vault.key`, every command that opens the vault now warns about it on stderr, not only `kerstel doctor`. Setting `KERSTEL_KEYCHAIN_BACKEND=file` yourself says the file is intended and turns the warning off. The command that creates a vault key also says so, and where it put it.
- `kerstel update`, `--version`, `doctor` and `install.sh` refuse a `KERSTEL_RELEASES_URL` or `KERSTEL_DOWNLOAD_BASE` that is not `https://`, naming the variable, and a download that redirects away from `https://`. Over plain HTTP a mirror's binary and checksum could both be swapped in transit. `http://` to `127.0.0.1` or `localhost` still works for local mirrors. `update` now says which mirror it uses, and `install.sh` rejects a `KERSTEL_VERSION` that is not a version like `0.1.0`.
- `kerstel init` no longer prints a credential in full because its name starts with `PUBLIC_`, `VITE_` or `NEXT_PUBLIC_`. Those prefixes are bundler namespaces, not a promise that the value is public, so a key whose name says it is a secret (`VITE_SUPABASE_KEY`, `NEXT_PUBLIC_API_KEY`), a value with a known token prefix (`sk_`, `AIza`, `ghp_`, and the like), and a URL with a password, a credential-named query parameter or a token-like path segment in it are now shown only as their length, whatever the key is called. `PORT=3000` and other configuration values still show as they are.

## 0.1.3 (2026-09-21)

### Added

- Wired scripts now work on deploy hosts. `kerstel init` writes a small launcher at `.kerstel/exec.cjs`, meant to be committed, and wires each command as `node .kerstel/exec.cjs -- <command>`. On your machine the launcher runs `kerstel exec`; on Vercel, Netlify, Railway, Fly, Heroku, a Docker build, or any other host with no Kerstel, it prints `kerstel: not installed here, running without it: <command>` and runs the command unchanged, so `npm run build` and `npm start` no longer fail with `kerstel: command not found`. It never picks a `kerstel` from `node_modules/.bin`. Re-running `init` converts scripts wired by an older Kerstel, rewrites a launcher that is out of date or edited, and warns when `.gitignore` hides `.kerstel/`. `kerstel doctor` gains a Launcher row and names scripts still in the old form; `kerstel uninstall` deletes the launcher. The new [Deploying](https://kerstel.dev/docs/deploying) page covers what each host runs, where the values come from, Turborepo's pass-through list, and Docker.

### Changed

- `kerstel update` shows a progress bar while the binary downloads, with the size received over the total, and names each step: downloading, verifying the checksum, installing. Before, it printed one line and then nothing until the swap was done. Piped, it prints plain lines, as the installer does.

### Fixed

- `kerstel init` now wires every command of a script, not only the first. Before, `node copy.mjs && next dev` became `kerstel exec -- node copy.mjs && next dev`, so `next dev` started without the hook and read the literal `kerstel://` reference, and a script starting with `NODE_ENV=x` broke because the assignment became the command. Now each command gets the wrapper after its leading `NAME=value` words, commands that never run JavaScript (`rm`, `echo`, `mkdir`, and the like) are left alone, and a script `init` cannot wire safely (one with `cd`, a redirection, a subshell, or an unbalanced quote) is skipped and named with the reason. Re-running `init` finishes a script that was wired only in part. `kerstel doctor` names partly wired and skipped scripts instead of counting them as wired, and `kerstel uninstall` unwraps every command.
- Under Bun, `Bun.env` now returns the real value of a `kerstel://` reference, as `process.env` already did. `Bun.env` is the raw environment object and cannot be wrapped, so the runtime hook resolves every reference in the environment when a Bun process starts and writes the value back; `process.env` keeps resolving lazily, so a reference assigned later still works. A reference the daemon cannot resolve is left in place with one warning naming the variable, and reading it through `process.env` fails the way it did before. Under Node nothing changes.
- `kerstel exec` and `kerstel run` now say what to do when the command they were given is not on `PATH`: they name the executable, and in a project they name the install command for its package manager (`bun install`, `npm install`, `pnpm install`, or `yarn install`), saying outright when `node_modules` is missing altogether. They exit `127`, as a shell does. Before, a wired `npm run dev` in a fresh clone failed with Bun's own `Executable not found in $PATH` and exit `1`.

## 0.1.2 (2026-09-20)

### Security

- Kerstel no longer takes its own settings from the project it is protecting. Kerstel is a Bun binary, so it loads the `.env` of the directory you run it in, and Kerstel's model is that this file is committed: a repository you cloned could set `KERSTEL_HOME` to a directory inside itself, force the weaker key-file credential store, or stop the daemon ever relocking. Any `KERSTEL_*` that an env file there names is now ignored and named on stderr, whatever its value, so a setting you made yourself is ignored too while that line is in the file. The resolver daemon runs from `~/.kerstel`, so no env file reaches it. Set these in your shell or shell profile instead.
- The daemon's session token no longer travels in any environment. `kerstel exec` now gives a wired script `KERSTEL_TOKEN_FILE`, the path of the `0600` token file, instead of `KERSTEL_TOKEN`, and the runtime hook reads the file when it needs it. Before, the token sat in every hooked process's environment and every child's, where `console.log(process.env)`, a crash reporter, or `ps -E` could show it, and it was never rotated. The daemon now mints a fresh token every time it starts and deletes it when it stops, so no valid token exists while nothing is listening. A running app keeps working across a daemon restart. A `KERSTEL_TOKEN` inherited from a process an older Kerstel had hooked is dropped rather than passed on.
- The resolver daemon now starts with a minimal environment of its own (`PATH`, `HOME`, locale, the Linux session bus, and Kerstel's `KERSTEL_*` settings) instead of inheriting the caller's, and a `kerstel daemon serve` run by hand re-executes itself through the same list before opening the vault. Before, `BUN_OPTIONS` set in your shell could run a preload inside the process that holds the vault key, and under a nested `kerstel exec` the daemon inherited every already-resolved secret in its environment. `kerstel doctor` now warns when `BUN_OPTIONS` is set.
- `kerstel init` and `kerstel exec` refuse, and `kerstel doctor` reports a problem, when `node_modules/.bin` in the project or any parent directory holds a `kerstel` or `ks`. npm and bun put that directory first on `PATH` when they run a script, so a dependency declaring such a `bin` would run in place of Kerstel for every wired script, with access to the vault. The message names the file and how to find the dependency that installs it.
- The OS credential-store helpers (`security` on macOS, `secret-tool` on Linux) are now run only from a fixed list of system directories, and only when the directory and the file are owned by root and writable by nobody else, never from the caller's `PATH`. `npm run` and `bun run` put `node_modules/.bin` first on `PATH`, so before this a dependency could ship a fake `security` and read the vault's data key the next time a wired script opened the vault. If the tool is missing from those directories, the error says how to install it there or switch to the key file.

### Changed

- The [changelog](https://kerstel.dev/changelog) page keeps the unreleased section collapsed until you expand it, and marks the newest release as the latest.

### Fixed

- `kerstel init` no longer mistakes key material for a variable name. An unquoted multi-line PEM block is left untouched as one value and named by its key; a base64 line, or a name too long to be a variable, is reported by line number and never printed; and every other line that is not `KEY=value` now counts as plaintext remaining. Before, the last line of a pasted private key became a key name that was printed, stored, and written back, while the wizard called the file safe to commit.
- Kerstel never creates a new vault key while a vault sealed with one exists. Before, on Linux, a Secret Service that failed to answer for a moment (a D-Bus hiccup, an agent still starting, a session with no bus) read as "no key stored", a fresh key was minted and `secret-tool store` silently replaced the real one, and every secret and backup became unreadable. Now a lookup that fails for any reason other than "not found" counts as "a key is stored", a vault with a key check or any secrets refuses to mint at all, and `init` seals its backup with the key the vault is already open with instead of fetching it a second time.
- `kerstel init` no longer treats backup copies such as `.env.bak`, `.env.orig`, `.env.swp`, or `.env.local~` as env files. Before, a stale value in `.env.bak` outranked the live one in `.env` and went into the vault, and a Vim swap file was rewritten in place. Each skipped copy is now named, with a reminder that it may still hold plaintext, and to rename it if it is a real env file.

## 0.1.1 (2026-09-19)

### Added

- `kerstel update` installs the latest release in place: it downloads the binary for your platform, verifies its checksum against the release's `SHA256SUMS`, confirms the new binary reports the expected version, and then swaps it in. `--check` only tells you whether a newer release exists.
- `kerstel --version` on a terminal says whether you're up to date, and names the newer release when there is one. Piped, it still prints only the version and never touches the network.
- `kerstel doctor` starts with a version row: up to date, a newer release with `Fix: kerstel update`, or a note that the release page could not be reached.

### Changed

- The [changelog](https://kerstel.dev/changelog) on kerstel.dev is a timeline, one entry per release, with the 0.1.0 release video at the top.
- The installer shows a progress bar while downloading, names your platform, ticks off each step, and ends with a short note on what Kerstel does and the three commands to run next. Piped output stays plain, and `NO_COLOR` is respected.
- `kerstel doctor` no longer tells you to start the daemon by hand. An idle daemon is normal, since it starts on its own the first time a script needs a secret, so `doctor` now reports it as information rather than a warning. Outside a project, or in one that isn't set up yet, `doctor` ends with a short "How it works" note.

### Fixed

- The `kerstel init` overview strips Unicode bidi and zero-width characters from the config values it shows, so a value can no longer reorder or hide the text around it in the terminal. Secret values were never shown.
- When a session's credential store is not the one holding the vault key, the error now gives advice for the store that actually holds it. A vault keyed in a file names the key file and says to run with `KERSTEL_KEYCHAIN_BACKEND=file`, instead of telling you to unlock the Keychain.
- `kerstel uninstall` removes every `kerstel` and `ks` link that points at the binary, wherever they are on `PATH` or in the folder it was run from. Before, when `kerstel` on your `PATH` was itself a link to the binary, both it and the `ks` shortcut beside it were left dangling.

## 0.1.0 (2026-09-19)

The first release: a local-first secrets manager for Node and Bun projects.

### Added

- Encrypted local vault at `~/.kerstel/vault.db`. Every value is sealed with AES-256-GCM and its own random nonce.
- Vault data key kept in the OS credential store: the Keychain on macOS and Secret Service on Linux. Linux machines without a Secret Service provider fall back to a `0600` key file, with a warning.
- `kerstel://<scope>/<KEY>` references, so `.env` files hold nothing secret and are safe to commit.
- `kerstel set`, `get`, `ls`, and `rm` to manage secrets. `get` prints plaintext only with `--reveal`.
- `kerstel run -- <command>` to run any command with every reference resolved up front.
- `kerstel resolve` to print one resolved value.
- Resolver daemon (`kerstel daemon serve|start|stop|status`) that unlocks the vault once and serves resolutions over a local socket.
- Runtime hook for Node and Bun that resolves references lazily from `process.env`, with no wrapper command.
- `kerstel doctor` to diagnose the vault, the credential store, the daemon, and the hook assets. Inside a project it also reports the scope, the runtime, how many scripts are wired, and how many references this vault can resolve.
- `kerstel init`, a setup wizard that moves a project's `.env` values into the vault. It sums up what will change in each file, shows the full masked diff on request, asks once before writing, and backs up the originals encrypted. It rewrites only the values, keeping comments, order, and quoting intact. Then it wires the runtime hook into your `package.json` scripts, so `npm run dev` stays `npm run dev`.
- `kerstel init` on a cloned project that already uses Kerstel prompts for each key your vault is missing, with the echo turned off. Nothing is stored until you apply the plan.
- `kerstel init` flags for scripts and CI: `--dry-run` (writes nothing, not even to `~/.kerstel`), `--yes`, `--scope`, `--global`, `--keep`, `--non-interactive`, and `--from-stdin`. `--keep` or `--global` naming a key no env file defines gets a warning.
- `kerstel init` suggests the vault for any key whose name marks a credential, such as `PASSWORD`, `PASS`, `PWD`, `PIN`, `PASSPHRASE`, `TOKEN`, `SECRET`, or any `*_KEY`, even when the value is a number like `PIN=4821`.
- `kerstel exec -- <command>`, which runs one command with the runtime hook wired in. `kerstel init` writes it into your scripts.
- [kerstel.dev](https://kerstel.dev) with getting-started, CLI, resolution, teams, and security docs, plus the changelog and the [roadmap](https://kerstel.dev/roadmap).
- `kerstel --version`.
- `kerstel uninstall`, which restores every project's `.env` values in their original quoting, package scripts, and `.gitignore`, then removes `~/.kerstel`, the vault key, and the binary. It refuses, naming each one, if any secret would be lost, including a value `init` kept only in its encrypted backup. Afterwards it names every restored `.env` file git still tracks.
- Release binaries for macOS and Linux (x64 and arm64), with SHA-256 checksums.
- `curl -fsSL https://kerstel.dev/install.sh | bash`, which verifies the checksum and installs to `~/.local/bin` without `sudo`.
- `ks`, a shortcut for `kerstel`, installed by `install.sh` when nothing else is called `ks`, and removed by `uninstall`.
- `kerstel doctor --verbose` shows the paths and permissions behind each check.

### Changed

- `kerstel init` shows every variable and where it would go, then lets you accept the suggestions with Enter, change a few, or go one by one, with arrow-key menus. Values appear only as their length, except configuration like `PORT=3000` that stays in plain text.
- `kerstel doctor` groups its checks, shows how to fix each warning and problem, and exits 1 when something is wrong.
- Bare `kerstel` lists the commands and exits 0.
