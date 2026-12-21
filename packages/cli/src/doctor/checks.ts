import { LAUNCHER_FORMAT, LAUNCHER_RELATIVE_PATH } from "../init/launcher";
import { SKIP_REASON_TEXT } from "../init/script-shell";
import type { ProjectStatus } from "../init/status";
import { printable } from "../output";
import { STALE_SYNC_MS, type SyncGlance } from "../sync/background";
import type { MachineAccess } from "../sync/machine";
import type { TimerStatus } from "../sync/timer";
import { compareVersions, isOlderRelease } from "../update/versions";

/** A path as the shell needs it pasted: unchanged when safe, single-quoted otherwise. */
function shellQuote(path: string): string {
  return /^[A-Za-z0-9_\/.~:@%+=,-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`;
}

/** Spec §6: ✓ / ! / ✗, plus `·` for a fact that needs no action, like an idle daemon. */
export type CheckStatus = "pass" | "warn" | "problem" | "info";

export interface Check {
  /** "machine" is this computer; "machines" the machines your vault holds (machines spec §8.4). */
  group: "machine" | "machines" | "project";
  status: CheckStatus;
  label: string;
  detail: string;
  /** The exact command (or instruction) that resolves this check. Omitted on pass. */
  fix?: string;
}

/**
 * Everything `gatherChecks` needs, already gathered. Kept separate from the
 * gathering itself so the rules above -- what counts as a pass, a warning, or
 * a problem -- can be unit tested against plain data, with no vault, daemon,
 * or filesystem in the loop.
 */
export interface DoctorFacts {
  backend: string;
  secretCount: number;
  daemonRunning: boolean;
  hook: { installed: boolean; error?: string };
  modes: { path: string; actual: number | null; expected: number }[];
  shortcut: "linked" | "missing" | "other" | "not-applicable";
  project: ProjectStatus | null;
  cli: "ks" | "kerstel";
  /** `process.platform`, as a fact so each platform's wording is testable anywhere. */
  platform: NodeJS.Platform;
  /** Kerstel's home as the user should read it: `~/.kerstel` when it is the default. */
  home: string;
  /** This binary's version. */
  version: string;
  /** The newest release on GitHub, or null when the check could not reach it. */
  latestVersion: string | null;
  /** Why the release source was refused (an unsafe KERSTEL_RELEASES_URL), if it was. */
  releaseProblem?: string | null;
  /** `BUN_OPTIONS` as this process saw it, or null when unset. */
  bunOptions: string | null;
  /** Sync, as `vault.db` records it. Omitted: the row is left out. */
  sync?: SyncGlance;
  /** The scheduled pull, gathered only when sync is on. */
  timer?: TimerStatus;
  /** The time `sync` is judged against. */
  now?: number;
  /** The version the sync server this device installed answers with. Gathered only with an install record and sync on; null when it did not answer. */
  serverVersion?: string | null;
  /** On a machine: what it was granted, from the access list it trusts. Omitted elsewhere. */
  machine?: MachineAccess | null;
  /** On one of your devices: the vault's machines. Omitted, or null when the server didn't answer. */
  machines?: { name: string; expiresAt: number | null; lastSeen: number | null; version: string | null; offline?: boolean }[] | null;
}

/** "macos" -> "macOS Keychain", etc. Falls back to the raw name if new. */
export function backendLabel(backend: string): string {
  switch (backend) {
    case "macos":
      return "macOS Keychain";
    case "linux":
      return "Secret Service";
    case "windows":
      return "Windows Credential Manager";
    case "file":
      return "a key file";
    default:
      return backend;
  }
}

/** The credential store Kerstel would use on `platform`, or `null` if it has none. */
function nativeStore(platform: NodeJS.Platform): string | null {
  switch (platform) {
    case "darwin":
      return "the macOS Keychain";
    case "linux":
      return "Secret Service";
    case "win32":
      return "Windows Credential Manager";
    default:
      return null;
  }
}

/**
 * `·` rather than `!` when the release page was unreachable: an offline
 * machine is not a fault in Kerstel, and `doctor` must never fail for it.
 * A build newer than the latest release (a dev build, or a release whose
 * page has not propagated yet) counts as up to date.
 */
function versionCheck(facts: DoctorFacts): Check {
  // A refused override is a setting to fix, not an offline machine.
  if (facts.releaseProblem) {
    return {
      group: "machine",
      status: "warn",
      label: "Version",
      detail: `${facts.version} (could not check for updates: ${facts.releaseProblem})`,
    };
  }
  if (facts.latestVersion === null) {
    return {
      group: "machine",
      status: "info",
      label: "Version",
      detail: `${facts.version} (could not check for updates)`,
    };
  }
  if (compareVersions(facts.version, facts.latestVersion) < 0) {
    return {
      group: "machine",
      status: "warn",
      label: "Version",
      detail: `${facts.version}, ${facts.latestVersion} available`,
      fix: `${facts.cli} update`,
    };
  }
  return { group: "machine", status: "pass", label: "Version", detail: `${facts.version}, up to date` };
}

function vaultCheck(facts: DoctorFacts): Check {
  const secrets = `${facts.secretCount} secret${facts.secretCount === 1 ? "" : "s"}`;
  if (facts.backend === "file") {
    // The file backend is in use because KERSTEL_KEYCHAIN_BACKEND=file asked
    // for it, or because the native store was unreachable (a locked login
    // Keychain over SSH, no secret-tool) when the vault was first opened.
    // Either way vault_meta has recorded "file" by now, and context.ts refuses
    // to open this vault with any other backend -- so "unlock the Keychain" or
    // "install secret-tool" would turn this warning into a vault that won't
    // open. The truthful fix is to pin the backend, which keeps every session,
    // including one that CAN reach the native store, on this key.
    const store = nativeStore(facts.platform);
    return {
      group: "machine",
      status: "warn",
      label: "Vault",
      detail: `${secrets}, key kept in a file`,
      fix: store
        ? `keep KERSTEL_KEYCHAIN_BACKEND=file set in your shell profile; Kerstel can't move this key into ${store}`
        : `keep ${facts.home} private; a key file is the only store Kerstel supports here`,
    };
  }
  return {
    group: "machine",
    status: "pass",
    label: "Vault",
    detail: `${secrets}, unlocked with your ${backendLabel(facts.backend)}`,
  };
}

function daemonCheck(facts: DoctorFacts): Check {
  if (facts.daemonRunning) {
    return { group: "machine", status: "pass", label: "Daemon", detail: "running" };
  }
  // Not running is the normal resting state: the daemon starts on its own the
  // first time a wired script or `resolve` needs a secret, and after a reboot
  // it simply has not been needed yet. Telling the user to start it by hand
  // made an idle daemon look like a fault.
  return {
    group: "machine",
    status: "info",
    label: "Daemon",
    detail: "idle — starts on its own the first time a script needs a secret",
  };
}

/** "3 minutes ago", for a time in the past. */
export function ago(ms: number, now: number): string {
  const minutes = Math.floor((now - ms) / 60_000);
  if (minutes < 1) return "just now";
  const unit = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"} ago`;
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return unit(hours, "hour");
  return unit(Math.floor(hours / 24), "day");
}

/** Sync spec §10: off; or the server, the last successful sync, pending pushes and open conflicts. */
function syncCheck(facts: DoctorFacts): Check | null {
  const sync = facts.sync;
  if (!sync) return null;
  if (!sync.on) return { group: "machine", status: "info", label: "Sync", detail: "off" };
  const now = facts.now ?? Date.now();
  const parts = [
    sync.server ?? "unknown server",
    sync.lastOk === null ? "never synced" : `last synced ${ago(sync.lastOk, now)}`,
  ];
  if (sync.pending > 0) parts.push(`${sync.pending} change${sync.pending === 1 ? "" : "s"} to push`);
  if (sync.conflicts > 0) parts.push(`${sync.conflicts} conflict${sync.conflicts === 1 ? "" : "s"}`);
  const timer = facts.timer;
  if (timer?.state === "installed") {
    parts.push(sync.lastTimer === null ? "pulls every 5 minutes" : `pulls every 5 minutes, last ran ${ago(sync.lastTimer, now)}`);
  } else if (timer?.state === "missing") {
    parts.push("pulls not scheduled");
  } else if (timer?.state === "unavailable") {
    parts.push(`pulls not scheduled (${timer.reason})`);
  }
  const fix = `${facts.cli} sync`;
  const detail = parts.join(" · ");
  if (sync.conflicts > 0) {
    return { group: "machine", status: "warn", label: "Sync", detail, fix: `${fix}, to choose which value stays` };
  }
  // A failure only matters while it is the latest word: one a later sync got past is history.
  if (sync.lastError !== null) {
    return { group: "machine", status: "warn", label: "Sync", detail: `${detail} · the last sync failed: ${sync.lastError}`, fix };
  }
  if (sync.lastOk === null || now - sync.lastOk > STALE_SYNC_MS) {
    return { group: "machine", status: "warn", label: "Sync", detail: `${detail} · more than 7 days without a sync`, fix };
  }
  if (timer?.state === "missing") {
    return { group: "machine", status: "warn", label: "Sync", detail, fix: `${fix}, to schedule them` };
  }
  if (timer?.state === "installed" && !timer.current) {
    return {
      group: "machine",
      status: "warn",
      label: "Sync",
      detail: `${detail} · the scheduled pull's settings differ from this shell's`,
      fix: `${fix}, to update it`,
    };
  }
  if (facts.serverVersion && isOlderRelease(facts.serverVersion, facts.version)) {
    return {
      group: "machine",
      status: "warn",
      label: "Sync",
      detail: `${detail} · the server runs ${printable(facts.serverVersion)}, older than this Kerstel`,
      fix: `${facts.cli} sync server update`,
    };
  }
  return { group: "machine", status: "pass", label: "Sync", detail };
}

function runtimeHookCheck(facts: DoctorFacts): Check {
  if (facts.hook.installed) {
    return { group: "machine", status: "pass", label: "Runtime hook", detail: "installed" };
  }
  return {
    group: "machine",
    status: "warn",
    label: "Runtime hook",
    detail: `not installed: ${facts.hook.error ?? "unknown error"}`,
    fix: `${facts.cli} run -- <command> works without it`,
  };
}

/**
 * Reports the first path that is looser than Kerstel intends, if any. One
 * problem line is enough to point at `doctor --verbose` for the rest --
 * stacking every offending path here would just repeat what the fix already
 * says to do for each of them, one chmod at a time.
 */
function permissionsCheck(facts: DoctorFacts): Check {
  const offending = facts.modes.find(
    (mode) => mode.actual !== null && (mode.actual & ~mode.expected) !== 0,
  );
  if (!offending || offending.actual === null) {
    return {
      group: "machine",
      status: "pass",
      label: "Permissions",
      detail: `${facts.home}, token, and socket are private`,
    };
  }
  const actualOctal = offending.actual.toString(8).padStart(4, "0");
  const expectedOctal = offending.expected.toString(8).padStart(4, "0");
  return {
    group: "machine",
    status: "problem",
    label: "Permissions",
    detail: `${offending.path} is ${actualOctal}, should be ${expectedOctal}`,
    fix: `chmod ${expectedOctal} ${shellQuote(offending.path)}`,
  };
}

/**
 * The compiled `kerstel` is a Bun runtime and honours `BUN_OPTIONS`, so a
 * `--preload` there runs inside every Kerstel process, including the ones that
 * hold the vault key, before any Kerstel code does. The daemon is started with
 * a scrubbed environment, so this reaches only the one-shot commands, but a
 * developer who set it for their own Bun projects should know it reaches
 * Kerstel too. Only reported when set: an unset variable is not a check.
 */
function environmentCheck(facts: DoctorFacts): Check | null {
  if (facts.bunOptions === null) return null;
  return {
    group: "machine",
    status: "warn",
    label: "Environment",
    detail: `BUN_OPTIONS is set, and Kerstel's own process honours it`,
    fix: `unset BUN_OPTIONS before running ${facts.cli}; the daemon already ignores it`,
  };
}

function shortcutCheck(facts: DoctorFacts): Check | null {
  switch (facts.shortcut) {
    case "not-applicable":
      return null;
    case "linked":
      return { group: "machine", status: "pass", label: "Shortcut", detail: "ks runs this Kerstel" };
    case "missing":
      return {
        group: "machine",
        status: "warn",
        label: "Shortcut",
        detail: "ks isn't on your PATH",
        fix: "re-run the installer",
      };
    case "other":
      return {
        group: "machine",
        status: "warn",
        label: "Shortcut",
        detail: "ks on your PATH is a different program",
        fix: "use kerstel, or remove the other ks from your PATH",
      };
  }
}

/**
 * Omitted entirely when the scope was derived: the scope already names the
 * project group ("This project · whasal"), so a passing check here would
 * just repeat that header.
 */
function scopeCheck(project: ProjectStatus, cli: "ks" | "kerstel"): Check | null {
  if (project.scope !== null) return null;
  return {
    group: "project",
    status: "warn",
    label: "Scope",
    detail: "could not be derived from package.json",
    fix: `${cli} init --scope <name>`,
  };
}

/**
 * Spec 2026-09-21 §6. A script the wirer refuses (a `cd`, a redirection, ...)
 * is named with its reason but does not count against the pass: `init` would
 * refuse it too, so there is nothing a re-run could fix.
 */
function scriptsCheck(project: ProjectStatus, cli: "ks" | "kerstel"): Check {
  const { wired, wrappable, oldForm, partlyWired, skipped } = project.scripts;
  const notes: string[] = [];
  if (oldForm.length > 0) notes.push(`old form: ${oldForm.join(", ")}`);
  if (partlyWired.length > 0) notes.push(`partly wired: ${partlyWired.join(", ")}`);
  if (skipped.length > 0) {
    notes.push(`skipped: ${skipped.map((skip) => `${skip.name} (${SKIP_REASON_TEXT[skip.reason]})`).join(", ")}`);
  }
  const detail = `${wired} of ${wrappable} go through Kerstel${notes.length > 0 ? `; ${notes.join("; ")}` : ""}`;
  if (wired === wrappable) {
    return { group: "project", status: "pass", label: "Scripts", detail };
  }
  return { group: "project", status: "warn", label: "Scripts", detail, fix: `${cli} init` };
}

/**
 * Spec 2026-09-21 §6: the committed launcher, judged against the text this
 * Kerstel writes. Only shown once something is wired, since until then there
 * is nothing for it to launch.
 */
function launcherCheck(project: ProjectStatus, cli: "ks" | "kerstel"): Check | null {
  const status = project.launcher;
  if (status === null) return null;
  const label = "Launcher";
  const file = LAUNCHER_RELATIVE_PATH;
  const fix = `${cli} init`;
  switch (status.kind) {
    case "current":
      return { group: "project", status: "pass", label, detail: `${file} is current` };
    case "missing":
      return { group: "project", status: "problem", label, detail: `${file} is missing`, fix };
    case "stale":
      return {
        group: "project",
        status: "warn",
        label,
        detail: `${file} is format ${status.format}, current is ${LAUNCHER_FORMAT}`,
        fix,
      };
    case "edited":
      return { group: "project", status: "warn", label, detail: `${file} differs from what ${cli} init writes`, fix };
    case "foreign":
      return { group: "project", status: "warn", label, detail: `${file} is not Kerstel's (no marker line)`, fix };
  }
}

/**
 * `(9 ks:, 3 kerstel://)`: how many env file lines use each spelling.
 * Kerstel 0.1 reads only `kerstel://`, so a project with any `ks:` line needs
 * Kerstel 0.2.0 on every machine that runs it (short-references spec §5.2).
 */
function referenceForms(short: number, long: number): string {
  const forms = [short > 0 ? `${short} ks:` : "", long > 0 ? `${long} kerstel://` : ""].filter(Boolean);
  return forms.length === 0 ? "" : ` (${forms.join(", ")})`;
}

function referencesCheck(project: ProjectStatus, cli: "ks" | "kerstel"): Check {
  const { total, resolvable, unresolved, short, long } = project.references;
  const forms = referenceForms(short, long);
  if (unresolved.length === 0) {
    return { group: "project", status: "pass", label: "References", detail: `${resolvable} of ${total} resolve${forms}` };
  }
  return {
    group: "project",
    status: "problem",
    label: "References",
    detail: `${unresolved.length} of ${total} can't be found: ${unresolved.join(", ")}`,
    fix: `${cli} init`,
  };
}

/** Checkouts spec §6.4: a fact, not a problem. */
function checkoutsCheck(project: ProjectStatus): Check | null {
  if (project.otherCheckouts.length === 0) return null;
  return {
    group: "project",
    status: "info",
    label: "Checkouts",
    detail: `Also checked out at ${project.otherCheckouts.join(", ")}`,
  };
}

/**
 * A `kerstel` under node_modules/.bin runs instead of Kerstel for every wired
 * script (npm puts that directory first on PATH), so it is a problem, not a
 * warning: `exec` refuses in that project until the file is gone. Omitted when
 * there is none. See init/shadow.ts.
 */
function shadowCheck(project: ProjectStatus): Check | null {
  if (project.shadowed.length === 0) return null;
  return {
    group: "project",
    status: "problem",
    label: "Wrapper",
    detail: `${project.shadowed.join(", ")} would run in place of Kerstel`,
    fix: "remove the dependency that installs it, then delete the file",
  };
}

/** Omitted entirely when every env file was readable -- nothing to warn about. */
function envFilesCheck(project: ProjectStatus): Check | null {
  if (project.unreadable.length === 0) return null;
  return {
    group: "project",
    status: "warn",
    label: "Env files",
    detail: `${project.unreadable.join(", ")} could not be read`,
    fix: "check the file permissions",
  };
}

/** Machines spec §8: what this machine may read, and when that ends. Only on a machine. */
function accessCheck(facts: DoctorFacts): Check | null {
  const machine = facts.machine;
  if (!machine) return null;
  const parts = [`a machine · ${machine.grants.length === 0 ? "no grants" : machine.grants.join(", ")}`];
  if (machine.noReveal) parts.push("no reveal");
  const fix = `on one of your own devices: ${facts.cli} machine extend <name> --expires <when>`;
  if (machine.expiresAt === null) return { group: "machine", status: "info", label: "Access", detail: parts.join(" · ") };
  const now = facts.now ?? Date.now();
  const at = new Date(machine.expiresAt).toLocaleString();
  if (machine.expiresAt <= now) {
    return { group: "machine", status: "problem", label: "Access", detail: `${parts.join(" · ")} · ended ${at}`, fix };
  }
  parts.push(`until ${at}`);
  if (machine.expiresAt - now < 86_400_000) return { group: "machine", status: "warn", label: "Access", detail: `${parts.join(" · ")}, in under a day`, fix };
  return { group: "machine", status: "info", label: "Access", detail: parts.join(" · ") };
}

/**
 * Machines spec §8.4: on one of your devices, a line per machine: its last
 * sync, an end time passed with the machine still there, or an older Kerstel.
 */
function machinesChecks(facts: DoctorFacts): Check[] {
  const now = facts.now ?? Date.now();
  return (facts.machines ?? []).map((m): Check => {
    const label = printable(m.name);
    const parts = [m.offline ? "the server didn't answer, so its name and last sync are unknown" : m.lastSeen === null ? "hasn't synced yet" : `last synced ${ago(m.lastSeen, now)}`];
    if (m.version) parts.push(`Kerstel ${printable(m.version)}`);
    if (m.expiresAt !== null && m.expiresAt <= now) {
      return {
        group: "machines",
        status: "problem",
        label,
        detail: `${parts.join(" · ")} · its access ended ${new Date(m.expiresAt).toLocaleString()}, and it is still in the vault, so only the server keeps new values from it`,
        fix: `${facts.cli} sync, which removes it and replaces the keys it could read`,
      };
    }
    if (m.version && isOlderRelease(m.version, facts.version)) {
      return { group: "machines", status: "warn", label, detail: `${parts.join(" · ")}, older than this Kerstel`, fix: `on ${label}: ${facts.cli} update` };
    }
    if (m.expiresAt !== null) parts.push(`until ${new Date(m.expiresAt).toLocaleString()}`);
    return { group: "machines", status: "info", label, detail: parts.join(" · ") };
  });
}

/** Spec §6. Order matches the mockup: machine checks, then project checks. */
export function gatherChecks(facts: DoctorFacts): Check[] {
  const checks: Check[] = [
    versionCheck(facts),
    vaultCheck(facts),
    daemonCheck(facts),
    runtimeHookCheck(facts),
    permissionsCheck(facts),
  ];

  const sync = syncCheck(facts);
  if (sync) checks.push(sync);

  const access = accessCheck(facts);
  if (access) checks.push(access);

  const environment = environmentCheck(facts);
  if (environment) checks.push(environment);

  const shortcut = shortcutCheck(facts);
  if (shortcut) checks.push(shortcut);

  checks.push(...machinesChecks(facts));

  if (facts.project) {
    const scope = scopeCheck(facts.project, facts.cli);
    if (scope) checks.push(scope);
    checks.push(scriptsCheck(facts.project, facts.cli));
    const launcher = launcherCheck(facts.project, facts.cli);
    if (launcher) checks.push(launcher);
    const shadow = shadowCheck(facts.project);
    if (shadow) checks.push(shadow);
    checks.push(referencesCheck(facts.project, facts.cli));
    const checkouts = checkoutsCheck(facts.project);
    if (checkouts) checks.push(checkouts);
    const envFiles = envFilesCheck(facts.project);
    if (envFiles) checks.push(envFiles);
  }

  return checks;
}

/** 1 when anything is `✗`; warnings alone still exit 0. */
export function exitCode(checks: Check[]): 0 | 1 {
  return checks.some((check) => check.status === "problem") ? 1 : 0;
}
