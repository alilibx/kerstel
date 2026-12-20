# Kerstel — Local-First Secrets Manager for JS Projects

**Status:** Approved design, pre-implementation
**Date:** 2026-09-17
**Replaces:** the Swift menu bar app that previously lived in this repo. It is an unrelated product, not an earlier version: Kerstel's version history starts at 0.1.0. The Swift code is removed from the working tree; git history preserves it.

## 1. Problem

`.env` and `.env.local` files hold secrets in plaintext. Anything that can read files — AI coding agents, editor plugins, accidental commits, backup tools — can read the secrets. Existing solutions (Doppler, Infisical, 1Password CLI) solve this with cloud accounts and explicit wrapper commands (`op run -- ...`). Both are friction Kerstel rejects.

## 2. Product statement

Kerstel is a local-first secrets manager for Node and Bun projects. Secrets live in an encrypted vault on the developer's machine, unlocked via the OS credential store. `.env` files hold only references (`kerstel://<scope>/<KEY>`) — safe to read, grep, and commit. A setup wizard migrates projects without changing how the developer works: `npm run dev` stays `npm run dev`. A terminal UI, `kerstel ui`, manages the vault. No account, no cloud, no telemetry, no AI — fully deterministic, and offline apart from the update check that `update`, `--version` on a terminal, and `doctor` make against GitHub Releases (added in 0.1.1), and sync if you turn it on (0.3.0, see the [sync spec](2026-11-08-sync-between-devices-design.md)).

**Non-goals for the first release (0.1.0):** cloud sync, team sharing, environments (dev/staging/prod), per-process access approval. All are roadmap items the first release's architecture must not block (see §10).

## 3. Threat model

Two protection levels; the first release ships level 1, the architecture reserves level 2.

- **Level 1 — file-level protection (first release).** No plaintext secret ever sits in a project file. Reading `.env`, committing it, or grepping the repo yields only references. A process that *runs code* in the project can still read resolved values from `process.env`.
- **Level 2 — access-level protection (next).** The resolver daemon gates each resolution: an unrecognized process asking for a key triggers an approval prompt (macOS-Keychain-style: "allow `node (myapp)` to read `OPENAI_API_KEY`?"). This is why resolution is lazy and daemon-mediated from day one — the daemon already sees which process asks for which key.

Out of scope at any level: an attacker with root, a compromised OS keychain, or malicious code running *after* it has been granted a secret.

## 4. Architecture

One TypeScript codebase. One compiled artifact per platform via `bun build --compile` — installing Kerstel requires neither Node nor Bun.

```
┌─────────────┐   spawns/wires    ┌──────────────────┐
│ kerstel CLI │──────────────────▶│  app process      │
│ (wizard, ui,│                   │  (node/bun)       │
│  vault ops) │                   │  + runtime hook   │
└──────┬──────┘                   └────────┬─────────┘
       │ unix socket / named pipe          │ resolve(ref)
       ▼                                   ▼
┌─────────────────────────────────────────────────────┐
│ resolver daemon (auto-started, one per user)        │
│  · unlocks vault once via OS keychain               │
│  · serves resolutions; logs audit entries           │
│  · next: approval gate lives here                   │
└──────────────────────┬──────────────────────────────┘
                       ▼
        ~/.kerstel/vault.db  (AES-256-GCM, SQLite)
        OS keychain: vault data key
```

### 4.1 Components

| Component | Package | Role |
|---|---|---|
| CLI | `packages/cli` | `init` wizard, `set/get/ls/rm`, `ui`, `run`, `doctor`, `daemon`, `uninstall` |
| Vault engine | `packages/cli` (module) | Encrypted SQLite storage, crypto, schema migrations |
| Resolver daemon | `packages/cli` (subcommand) | Unlocks vault, serves resolutions over local IPC, audit log |
| Runtime hook | `packages/hook` | JS preload; `process.env` Proxy that resolves references lazily |
| Terminal UI | `packages/cli` (module) | `kerstel ui`, a full-screen view of the vault in the terminal. See the [terminal UI spec](2026-09-19-terminal-ui-design.md). |
| Website | `apps/website` | kerstel.dev — marketing + docs |

## 5. Vault

- **File:** `~/.kerstel/vault.db`, SQLite.
- **Crypto:** AES-256-GCM per value, random 96-bit nonce per encryption. The 256-bit data key is generated at first run and stored only in the OS credential store:
  - macOS: Keychain (via `security` / Security.framework bindings)
  - Linux: Secret Service API (libsecret); fallback to a key file with `0600` perms plus a loud warning when no secret service exists. `secret-tool lookup` exiting 1 with an empty stderr is the only answer read as "no key stored"; any other failure counts as "stored", because `secret-tool store` overwrites silently and a transient bus failure must not mint a replacement.
  - A key is minted only when the vault file has neither a `key_check` nor any secret. Otherwise "no key readable" is an error naming the store, decided before any fetch, so a lost or unreachable store never causes a fresh key to be written over the real one.
  - Windows: a DPAPI-sealed blob at `~/.kerstel/vault.key.dpapi`, not Credential Manager as first designed. Only that Windows account can unseal it, so a copy taken off the machine is useless. Windows is unsupported either way until its binaries ship.
- **Schema (versioned, `schema_version` pragma):**
  - `projects(id, name, root_path UNIQUE, package_name NULL, created_at)` — one row per checkout; `name` is the scope, shared by every checkout of one package. See the [monorepo and checkouts spec](2026-09-19-monorepo-and-checkouts-design.md).
  - `secrets(id, scope, project_id NULL, key, value_ciphertext, nonce, environment TEXT NULL /* reserved, unused for now */, created_at, updated_at)`
  - `audit_log(id, ts, event, scope, key, pid, process_name, project_id)`
  - Unique on `(scope, key)` as built — `project_id` was designed into the constraint but the scope name already identifies the project, so the shipped schema leaves it out. The first release ignores `environment`; adding it later extends the unique key without data migration.
- **Settings never come from the project.** The compiled binary is a Bun runtime and loads the working directory's `.env` before any Kerstel code runs, and §8's model is that this file is committed — so a cloned repository could otherwise set `KERSTEL_HOME`, `KERSTEL_KEYCHAIN_BACKEND`, `KERSTEL_IDLE_MS` or `KERSTEL_RELEASES_URL`. Every `KERSTEL_*` that an env file in the working directory NAMES is deleted from `process.env` before a command runs, and named once on stderr. The test is the name, not the value: a value match would have to reproduce Bun's loader exactly, and it does not — `KERSTEL_IDLE_MS=$ATTACK` expands and `"…\r"` decodes (both measured on 1.4.2), while the wizard's parser does neither, because it must round-trip a file it rewrites. Each difference is a smuggling route, so the check does not depend on the two agreeing. The cost is a setting the user made themselves being ignored while a project file names it; the warning says which file. The daemon is spawned with `~/.kerstel` as its cwd — Kerstel's own `0700` directory, not the user's home, which anyone's tooling may drop a `.env` into — and skips this check, since its environment is an allowlist built by an already-sanitised parent.
- **Reference syntax:** `kerstel://global/<KEY>` or `kerstel://<project-name>/<KEY>`. Explicit scoping — a reference names exactly one scope, no fallback chain. The wizard makes pointing a project at a global key a one-keystroke choice.

## 6. Runtime resolution

### 6.1 The hook

A small dependency-free JS file (CommonJS + ESM builds) loaded before app code. It replaces `process.env` with a Proxy:

- A `get` whose stored value matches `^kerstel://` resolves through the daemon and returns the plaintext. Resolved values are memoized per process, keyed by name and checked against the reference. Under Bun the hook also resolves every reference in the environment at startup and writes the values back into the raw object, because `Bun.env` is that object and cannot be wrapped; see §8 of the [deploy hosts and script wiring spec](2026-09-21-deploy-hosts-and-script-wiring-design.md).
- It never cares how the reference entered the env — dotenv, Next.js env loading, Bun's native `.env` loader, or the parent shell. It intercepts the *read*.
- **Child processes:** the hook injects the preload into `NODE_OPTIONS` (and Bun equivalents) in the env it exposes, so spawned node/bun children are covered and can resolve references of their own. Variables already present in the environment are handed to any child already resolved: building a child's envp reads `process.env` through the same trap application code uses, so the hook cannot tell the two apart, and a non-Node child (python, git, curl, ...) could not resolve a reference anyway. This matches level 1's stated boundary — a child is a process that runs code.
  - **Consequence, today, not a future concern:** envp construction enumerates *every* variable, so a single spawn resolves **every reference in the environment**, not only the ones the app actually reads — one audit row per secret, whether or not that secret was ever used. (Measured: the hook's per-process memo means that is once per secret per *process*, not per spawn, so the audit log undercounts spawns rather than the secrets exposed.) A `git` invocation in a dev server's file watcher resolves the whole vault slice the project references. The planned per-process approval gate has to account for this directly: an approval prompt per key per spawn is unusable, so the gate needs either resolution that is lazy *across* the envp boundary (a child env that still carries references, with the child's own hook resolving on read) or approvals scoped to a process tree rather than a single read.
- Resolution failure (daemon unreachable, key missing, locked vault) throws a clear, actionable error naming the reference and the fix (`kerstel doctor`). It never silently returns the reference string to app code.

### 6.2 Wiring (owned by the wizard, never by the user's fingers)

- **Bun projects:** wired through `kerstel exec`, which passes `--preload <hook>` on the `bun` command line because Bun ignores `NODE_OPTIONS`.
- **Node projects:** the wizard rewrites `package.json` scripts to inject the preload (approach: prefix scripts through a `kerstel exec` shim that sets `NODE_OPTIONS=--require <hook>` and execs the original command verbatim). The user approves the diff.
- **The launcher and compound scripts:** as built, the prefix is `node .kerstel/exec.cjs -- `, a committed launcher that runs `kerstel exec` where the binary exists and the command unchanged where it does not, so a deploy host that runs `npm run build` needs no Kerstel. Each simple command of a compound script is wired on its own, after its leading `NAME=value` words. See the [deploy hosts and script wiring spec](2026-09-21-deploy-hosts-and-script-wiring-design.md).
- **Universal fallback:** `kerstel run -- <cmd>` resolves all references up front and injects plaintext into the child env — for anything outside package scripts (IDE runners, other languages).
- **Shadowed wrapper:** the shim is `kerstel` by name, and package managers put `node_modules/.bin` (of the package and every ancestor) first on `PATH` when running a script, so a dependency declaring `"bin": {"kerstel": …}` would run instead of Kerstel with the full command line. `init` and `exec` refuse when `node_modules/.bin/kerstel` or `ks` (or a Windows shim) exists in the project or an ancestor, before opening the vault or starting the daemon, and `doctor` reports it as a problem in the project group. Known gaps: Yarn Plug'n'Play has no `node_modules/.bin` and resolves bins from `.pnp.cjs`, which this file-based check cannot see; and the check inside `exec` runs after the package manager has already executed whatever `kerstel` it found, so a shim that deletes itself before delegating passes it. `init` and `doctor` run from the user's shell, where `node_modules/.bin` is not on `PATH`, and are the authoritative checks; `exec`'s is a tripwire for the cheap version of the attack. The self-erasing shim is the general malicious-dependency case level 1 does not defend against. Level 2 must not treat a CLI invocation as "the user" for the same reason.

### 6.3 Known edge cases (documented, diagnosed by `doctor`)

- Build-time env snapshotting (e.g. `NEXT_PUBLIC_*` inlined into client bundles) works only when the build runs under the hook. The wizard wires build scripts too, through the launcher, so the same `build` runs hooked on the developer's machine and unchanged on a host that has no Kerstel and no references.
- Processes spawned via absolute-path exec that scrubs env fall back to `kerstel run`.

## 7. The daemon

- One per user, auto-started by the CLI on first use; socket at `~/.kerstel/kerstel.sock` (Windows: named pipe), `0600`. It is started with an allowlisted environment of its own (`PATH`, `HOME`, locale, the Linux session bus and display, the Windows system variables, and Kerstel's `KERSTEL_*` settings), never the caller's: the compiled binary is a Bun runtime and honours `BUN_OPTIONS`, and under a nested `exec` the caller's environment already holds resolved plaintext, so neither may reach the process that holds the data key. A `daemon serve` run by hand re-executes itself through the same allowlist before opening the vault, so the foreground path is no exception. The one-shot commands cannot be protected the same way (a preload has run before any Kerstel code can check), so `doctor` warns when `BUN_OPTIONS` is set. Hook-side auto-start arrives with the setup wizard, which is what teaches the hook where the `kerstel` binary lives.
- **Access boundary:** a bearer token per daemon lifetime, minted by `daemon serve` on every start, kept at `~/.kerstel/session.token` (`0600`), deleted when the daemon stops, and compared in constant time on every request. The token value never enters any environment: `kerstel exec` hands the child `KERSTEL_TOKEN_FILE`, the file's path, and the hook's worker reads the file per request (retrying once on an unauthorized reply, so a daemon restart under a long-running app is transparent). Combined with the `0600` socket inside the `0700` home, that means only the owning user can read the token and only a caller holding it is served. The daemon does **not** verify peer UID: `node:net` exposes no peer credentials, and obtaining them would require a native module, which the single-self-contained-binary constraint rules out.
- Unlocks the vault once per session via the OS keychain.
- **Windows:** the POSIX mode bits above are inert on NTFS — Node does not translate them into ACLs, so `0700`/`0600` are no-ops there. What protects `~/.kerstel` on Windows is the user profile directory's inherited ACL, and the named pipe carries libuv's default security descriptor. `kerstel doctor` prints this caveat on `win32`. Tightening it (an explicit pipe DACL, an explicit directory ACL) is open work, not something the first release claims.
- Protocol: newline-delimited JSON — `resolve`, `status`, `lock`, `shutdown`. Versioned envelope so access gating can add `approve`. `lock` drops the key by shutting the daemon down — the key is resident in its memory for as long as it serves, so a flag would leave it there — and the next resolution restarts it.
- Writes an `audit_log` row per resolution (key, pid, process name, project).
- Idles out after a configurable period and relocks.

## 8. CLI & wizard UX

`curl -fsSL https://kerstel.dev/install.sh | bash` → downloads the platform binary to `~/.kerstel/bin`, symlinks into PATH, runs first-time setup (creates vault, stores key in keychain).

`kerstel init` (in a project) — every step shows what it will do and asks:

1. Detect runtime + package manager (npm/pnpm/yarn/bun).
2. Parse `.env`, `.env.local` (and variants). Two kinds of `.env*` name are not env files and are skipped: templates (`.env.example`, `.sample`, `.template`, `.dist`, with or without `.local`), silently; and backup copies (`.bak`, `.orig`, `.old`, `.save`, `.backup`, `.swp`, `.swo`, `.tmp`, `.rej`, or a trailing `~`), each named in the output with a note that it may still hold plaintext and should be deleted, or renamed if it is a real env file. A backup copy would otherwise outrank `.env` in the precedence below and put its stale value in the vault. Within a file, every line that is neither blank, a comment, nor a parseable `KEY=value` is recorded as unsupported and counts as plaintext remaining: named by its key when the text before `=` looks like a variable name, by line number otherwise (prose, a base64 line, a name over 64 characters), so key material is never reprinted. An unquoted PEM block (`KEY=-----BEGIN ...-----` through `-----END ...-----`) is one unsupported value named by its key. Show findings. Per key: → project scope / → existing or new global key / leave plaintext (fine for non-secret URLs).
3. Encrypted backup of originals to `~/.kerstel/backups/<project>/<ts>/`, then rewrite files with references.
4. Wire the hook (§6.2): write the `.kerstel/exec.cjs` launcher and prefix each script's commands with it; show the `package.json` diff and the new file for approval. Every printed diff is masked: values in env files, comment text in env files (where old keys get commented out), and the values a `package.json` script sets inline (`NAME=value` assignments, the value of a flag named for a credential, a URL's password).
5. Offer `.gitignore` update (making committing `.env` possible — user's call).
6. Run a self-check: spawn a probe process through the wired scripts, confirm resolution works.
7. Offer a note for coding agents (added 2026-12-20). When the project, or a monorepo's root, has an `AGENTS.md` or `CLAUDE.md`, ask whether to add a short section to it (to `AGENTS.md` when both exist; default yes) telling agents to run code through Kerstel, never to print a value, and how to get a new secret stored without pasting it into a chat. A project with neither file is not asked, and init never creates one. The section sits between `<!-- kerstel:agent-notes:start -->` and `<!-- kerstel:agent-notes:end -->`, so a re-run finds it: it brings an older wording up to date without asking, and a re-run of a project with nothing else to change still offers it. `--dry-run` neither asks nor writes it. `uninstall` takes it out of the file it is in, in the project or any folder above it up to the repository root, and leaves the rest of the file as it was. The note is advice: it does not stop an agent that ignores it, and the [coding agents page](https://kerstel.dev/docs/coding-agents) says so.

When one key appears in several files with different values, `init` stores the highest-precedence one (`.env.<x>.local` > `.env.local` > `.env.<x>` > `.env`), rewrites every occurrence to that single reference, keeps the losing values only in the encrypted backup, and names the affected files — Kerstel has no environments yet, so one key resolves to exactly one value.

**Teammate flow:** clone → `kerstel init` reads committed references, lists keys the local vault lacks, prompts for values. References double as a living `.env.example`. Values are held in memory as they are entered and stored when the user applies the plan, so declining leaves the vault untouched and "nothing is written before the user says yes" holds without exception. If nothing else in the project needs changing, there is no plan to approve, and the values are stored straight away. `--dry-run` asks for no values and writes nothing, not even to `~/.kerstel`.

**Monorepos:** at a workspace root (`workspaces` in `package.json`, or `pnpm-workspace.yaml`), `init` lists every package with `.env` files, preselected, and runs one overview and one apply for the selection, registering each package on its own. See the [monorepo and checkouts spec](2026-09-19-monorepo-and-checkouts-design.md).

Other commands: `set/get/ls/rm` (get requires a `--reveal` flag to print plaintext), `ui`, `refs`, `audit`, `run`, `doctor` (wiring + daemon + keychain diagnostics), `daemon start|stop|status`, `uninstall` (restores plaintext `.env` from vault before removing itself, with confirmation).

## 9. Terminal UI

`kerstel ui` opens a full-screen view of the vault in the terminal: secrets by scope with values masked and a per-value, audited reveal; which project files reference which keys; and, once audit ships (Next), the audit log. It runs in the same process model as `kerstel set` and opens no network socket. The original plan, a web page on `127.0.0.1` served by the daemon, was dropped because a loopback port is reachable by every local process and every open browser tab, and because the daemon's `lock` exits the process on purpose. Design: [terminal UI spec](2026-09-19-terminal-ui-design.md).

## 10. Roadmap

The public, tick-box version of this roadmap is the repo-root `ROADMAP.md`, published at kerstel.dev/roadmap.


- **First release, 0.1.0:** everything above except the terminal UI (§9).
- **0.1.1 — update in place:** `kerstel update`.
- **0.1.2 — security hardening:** Kerstel's settings never come from the project's env files, the session token leaves every environment, the daemon runs with a scrubbed environment, credential-store helpers run only from system directories, and `init` refuses a shadowed `kerstel` in `node_modules/.bin`.
- **0.2.0 — terminal UI and monorepos:** `kerstel ui` as described in §9, `kerstel refs`, `init` at a workspace root, one registration per checkout, the shorter `ks:` references, and `kerstel scan`.
- **Next — access gating:** audit rows for every write with `kerstel audit` and the Audit screen, daemon approval prompts per unknown process/key, allowlists, proof of user presence for sensitive ops (Touch ID, polkit, Windows Hello, with the data key bound to presence where the platform allows), and vault lock/unlock once unlock can ask for one of those.
- **0.3.0 — sync between your devices:** opt-in, end-to-end encrypted sync of one user's vault through a self-hostable server that stores only ciphertext, device pairing, and conflicts asked about. See the [sync spec](2026-11-08-sync-between-devices-design.md).
- **0.6.0 — environments, and 0.8.0 — machines:** per-environment values, and servers, CI runners and agent sandboxes with limited grants. See the [environments and machines spec](2026-12-20-environments-and-machines-design.md).
- **0.7.0 — Kerstel Terminal tabs, splits and windows:** tabs, split panes, more than one window, find, links, and everyday tools in the desktop app. See the [terminal sessions spec](2026-12-20-terminal-sessions-design.md).
- **Later — teams and Windows:** shared vaults (built on sync), Windows binaries.

## 11. Repo & open source

Bun workspace monorepo, MIT license:

```
packages/cli  packages/hook  apps/website
docs/   (this spec, roadmap, SECURITY.md threat model, CONTRIBUTING.md)
```

- The Swift menu bar app removed in the first implementation commit (history retained). `install.sh`/`uninstall.sh` rewritten for the binary flow.
- **Website:** kerstel.dev rebuilt for the new product — futuristic design, animated plaintext→reference hero, one-liner install front and center, security-model page, docs.
- **CI:** GitHub Actions — test matrix (macOS, Linux; Node + Bun), release workflow building binaries for macOS arm64/x64, Linux x64/arm64, Windows x64; checksums published; `install.sh` picks the right asset.

## 12. Testing

- **Vault:** unit tests for crypto round-trips, wrong-key failure, schema migration, concurrent access.
- **Hook:** integration tests spawning real Node and Bun processes — dotenv load, Bun native env, child-process propagation, Next.js-style build-time reads, failure modes.
- **Wizard:** fixture projects (npm/pnpm/yarn/bun, messy multi-file `.env`s) run through `init` non-interactively; assert file rewrites, backups, wiring, and self-check pass.
- **Daemon:** protocol tests, bad-token rejection, relock-on-idle.
- **E2E:** install-script smoke test in CI containers.

## 13. Risks

| Risk | Mitigation |
|---|---|
| Hook edge cases (env snapshotting, exotic spawns) | `kerstel run` always works; `doctor` diagnoses; edge cases documented |
| Linux machines without a secret service | Explicit degraded mode (key file + warning), never silent |
| Wizard rewrites user files | Diff + consent per step, encrypted backups, `uninstall` restores |
| `bun build --compile` platform quirks | Release CI builds and smoke-tests every target from day one |
