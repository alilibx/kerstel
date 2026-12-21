import { describe, expect, test } from "bun:test";
import { howItWorksNote } from "../src/commands/doctor";
import { backendLabel, exitCode, gatherChecks, type DoctorFacts } from "../src/doctor/checks";
import type { ProjectStatus } from "../src/init/status";
import type { SyncGlance } from "../src/sync/background";
import type { TimerStatus } from "../src/sync/timer";

const HOME = "/home/kerstel/.kerstel";
const TOKEN = `${HOME}/session.token`;
const SOCKET = `${HOME}/kerstel.sock`;

const passingProject: ProjectStatus = {
  root: "/project",
  scope: "whasal",
  runtime: "node",
  packageManager: "npm",
  envFiles: [".env"],
  scripts: { wrappable: 3, wired: 3, oldForm: [], partlyWired: [], skipped: [] },
  references: { total: 9, resolvable: 9, unresolved: [], short: 9, long: 0 },
  unreadable: [],
  shadowed: [],
  launcher: null,
  otherCheckouts: [],
};

test("Wrapper: a kerstel in node_modules/.bin is a problem, and absent otherwise", () => {
  expect(checkFor(gatherChecks(allPassFacts()), "Wrapper")).toBeUndefined();
  const shadowed = ["/project/node_modules/.bin/kerstel"];
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, shadowed } }));
  const check = checkFor(checks, "Wrapper");
  expect(check?.status).toBe("problem");
  expect(check?.detail).toContain("/project/node_modules/.bin/kerstel");
  expect(exitCode(checks)).toBe(1);
});

function allPassFacts(overrides: Partial<DoctorFacts> = {}): DoctorFacts {
  return {
    backend: "macos",
    secretCount: 12,
    daemonRunning: true,
    hook: { installed: true },
    modes: [
      { path: HOME, actual: 0o700, expected: 0o700 },
      { path: TOKEN, actual: 0o600, expected: 0o600 },
      { path: SOCKET, actual: 0o600, expected: 0o600 },
    ],
    shortcut: "linked",
    project: passingProject,
    cli: "ks",
    platform: "darwin",
    home: "~/.kerstel",
    version: "0.1.0",
    latestVersion: "0.1.0",
    bunOptions: null,
    ...overrides,
  };
}

test("Environment: warns when BUN_OPTIONS is set, and is absent otherwise", () => {
  expect(checkFor(gatherChecks(allPassFacts()), "Environment")).toBeUndefined();
  const check = checkFor(gatherChecks(allPassFacts({ bunOptions: "--preload /tmp/x.js" })), "Environment");
  expect(check?.status).toBe("warn");
  expect(check?.detail).toContain("BUN_OPTIONS");
  expect(check?.fix).toContain("unset BUN_OPTIONS");
  // The value itself is never echoed: a preload path can be a long, private one.
  expect(check?.detail).not.toContain("/tmp/x.js");
});

function checkFor(checks: ReturnType<typeof gatherChecks>, label: string) {
  return checks.find((check) => check.label === label);
}

test("a fully healthy machine and project pass every check", () => {
  const checks = gatherChecks(allPassFacts());
  expect(checks.length).toBeGreaterThan(0);
  for (const check of checks) expect(check.status).toBe("pass");
  expect(exitCode(checks)).toBe(0);
});

test("Vault pass: names the credential store", () => {
  const checks = gatherChecks(allPassFacts({ backend: "macos", secretCount: 12 }));
  expect(checkFor(checks, "Vault")).toEqual({
    group: "machine",
    status: "pass",
    label: "Vault",
    detail: "12 secrets, unlocked with your macOS Keychain",
  });
});

test("Vault warn: the file backend is in use", () => {
  const checks = gatherChecks(allPassFacts({ backend: "file", secretCount: 5 }));
  const vault = checkFor(checks, "Vault");
  expect(vault?.status).toBe("warn");
  expect(vault?.detail).toBe("5 secrets, key kept in a file");
});

test.each([
  ["darwin", "the macOS Keychain"],
  ["linux", "Secret Service"],
  ["win32", "Windows Credential Manager"],
] as const)("Vault warn on %s: the fix pins the file backend, never a switch to %s", (platform, store) => {
  const vault = checkFor(gatherChecks(allPassFacts({ backend: "file", platform })), "Vault");
  expect(vault?.fix).toBe(
    `keep KERSTEL_KEYCHAIN_BACKEND=file set in your shell profile; Kerstel can't move this key into ${store}`,
  );
});

test("Vault warn on a platform with no native store still carries a fix", () => {
  const vault = checkFor(
    gatherChecks(allPassFacts({ backend: "file", platform: "freebsd", home: "/srv/kerstel" })),
    "Vault",
  );
  expect(vault?.fix).toBe("keep /srv/kerstel private; a key file is the only store Kerstel supports here");
});

test("Vault: one secret is singular", () => {
  expect(checkFor(gatherChecks(allPassFacts({ secretCount: 1 })), "Vault")?.detail).toBe(
    "1 secret, unlocked with your macOS Keychain",
  );
  expect(checkFor(gatherChecks(allPassFacts({ backend: "file", secretCount: 1 })), "Vault")?.detail).toBe(
    "1 secret, key kept in a file",
  );
});

test("Daemon pass: running", () => {
  const checks = gatherChecks(allPassFacts({ daemonRunning: true }));
  expect(checkFor(checks, "Daemon")).toEqual({
    group: "machine",
    status: "pass",
    label: "Daemon",
    detail: "running",
  });
});

test("Daemon info: idle is the normal state, not a warning, and needs no fix", () => {
  const checks = gatherChecks(allPassFacts({ daemonRunning: false, cli: "ks" }));
  expect(checkFor(checks, "Daemon")).toEqual({
    group: "machine",
    status: "info",
    label: "Daemon",
    detail: "idle — starts on its own the first time a script needs a secret",
  });
  expect(exitCode(checks)).toBe(0);
});

test("Runtime hook pass: installed", () => {
  const checks = gatherChecks(allPassFacts({ hook: { installed: true } }));
  expect(checkFor(checks, "Runtime hook")).toEqual({
    group: "machine",
    status: "pass",
    label: "Runtime hook",
    detail: "installed",
  });
});

test("Runtime hook warn: carries the error and a reassurance, not a command", () => {
  const checks = gatherChecks(
    allPassFacts({ hook: { installed: false, error: "EACCES: permission denied" }, cli: "ks" }),
  );
  expect(checkFor(checks, "Runtime hook")).toEqual({
    group: "machine",
    status: "warn",
    label: "Runtime hook",
    detail: "not installed: EACCES: permission denied",
    fix: "ks run -- <command> works without it",
  });
});

test("Permissions pass: every path matches its expected mode", () => {
  const checks = gatherChecks(allPassFacts());
  expect(checkFor(checks, "Permissions")).toEqual({
    group: "machine",
    status: "pass",
    label: "Permissions",
    detail: "~/.kerstel, token, and socket are private",
  });
});

test("Permissions pass: names a custom home by its real path", () => {
  const checks = gatherChecks(allPassFacts({ home: "/tmp/other-home" }));
  expect(checkFor(checks, "Permissions")?.detail).toBe("/tmp/other-home, token, and socket are private");
});

test("Permissions problem: a looser path names itself and the chmod that fixes it", () => {
  const checks = gatherChecks(
    allPassFacts({
      modes: [
        { path: HOME, actual: 0o755, expected: 0o700 },
        { path: TOKEN, actual: 0o600, expected: 0o600 },
        { path: SOCKET, actual: 0o600, expected: 0o600 },
      ],
    }),
  );
  expect(checkFor(checks, "Permissions")).toEqual({
    group: "machine",
    status: "problem",
    label: "Permissions",
    detail: `${HOME} is 0755, should be 0700`,
    fix: `chmod 0700 ${HOME}`,
  });
});

test("Permissions: a missing path (null actual) is never a problem", () => {
  const checks = gatherChecks(
    allPassFacts({
      modes: [
        { path: HOME, actual: 0o700, expected: 0o700 },
        { path: TOKEN, actual: 0o600, expected: 0o600 },
        { path: SOCKET, actual: null, expected: 0o600 },
      ],
    }),
  );
  expect(checkFor(checks, "Permissions")?.status).toBe("pass");
});

test("Version pass: the latest release is this one", () => {
  const checks = gatherChecks(allPassFacts({ version: "0.1.0", latestVersion: "0.1.0" }));
  expect(checkFor(checks, "Version")).toEqual({
    group: "machine",
    status: "pass",
    label: "Version",
    detail: "0.1.0, up to date",
  });
});

test("Version pass: a build newer than the latest release is not an update", () => {
  const checks = gatherChecks(allPassFacts({ version: "0.2.0", latestVersion: "0.1.9" }));
  expect(checkFor(checks, "Version")?.status).toBe("pass");
});

test("Version warn: a newer release exists, with the update command as the fix", () => {
  const checks = gatherChecks(allPassFacts({ version: "0.1.0", latestVersion: "0.1.1", cli: "ks" }));
  expect(checkFor(checks, "Version")).toEqual({
    group: "machine",
    status: "warn",
    label: "Version",
    detail: "0.1.0, 0.1.1 available",
    fix: "ks update",
  });
  expect(exitCode(checks)).toBe(0);
});

test("Version info: an unreachable release page is reported, not failed", () => {
  const checks = gatherChecks(allPassFacts({ version: "0.1.0", latestVersion: null }));
  expect(checkFor(checks, "Version")).toEqual({
    group: "machine",
    status: "info",
    label: "Version",
    detail: "0.1.0 (could not check for updates)",
  });
  expect(exitCode(checks)).toBe(0);
});

test("Version is the first machine check", () => {
  const checks = gatherChecks(allPassFacts());
  expect(checks[0]?.label).toBe("Version");
});

test("Shortcut pass: linked", () => {
  const checks = gatherChecks(allPassFacts({ shortcut: "linked" }));
  expect(checkFor(checks, "Shortcut")).toEqual({
    group: "machine",
    status: "pass",
    label: "Shortcut",
    detail: "ks runs this Kerstel",
  });
});

test("Shortcut warn: missing, with a fix", () => {
  const checks = gatherChecks(allPassFacts({ shortcut: "missing" }));
  expect(checkFor(checks, "Shortcut")).toEqual({
    group: "machine",
    status: "warn",
    label: "Shortcut",
    detail: "ks isn't on your PATH",
    fix: "re-run the installer",
  });
});

test("Shortcut warn: a different program, with a fix", () => {
  const checks = gatherChecks(allPassFacts({ shortcut: "other" }));
  expect(checkFor(checks, "Shortcut")).toEqual({
    group: "machine",
    status: "warn",
    label: "Shortcut",
    detail: "ks on your PATH is a different program",
    fix: "use kerstel, or remove the other ks from your PATH",
  });
});

test("Shortcut not-applicable: omitted entirely", () => {
  const checks = gatherChecks(allPassFacts({ shortcut: "not-applicable" }));
  expect(checkFor(checks, "Shortcut")).toBeUndefined();
});

test("Project Scope: omitted when derived", () => {
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, scope: "whasal" } }));
  expect(checkFor(checks, "Scope")).toBeUndefined();
});

test("Project Scope: warn when it could not be derived", () => {
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, scope: null }, cli: "ks" }));
  expect(checkFor(checks, "Scope")).toEqual({
    group: "project",
    status: "warn",
    label: "Scope",
    detail: "could not be derived from package.json",
    fix: "ks init --scope <name>",
  });
});

test("Project Scripts: pass when every wrappable script is wired", () => {
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, scripts: { wrappable: 3, wired: 3, oldForm: [], partlyWired: [], skipped: [] } } }));
  expect(checkFor(checks, "Scripts")).toEqual({
    group: "project",
    status: "pass",
    label: "Scripts",
    detail: "3 of 3 go through Kerstel",
  });
});

test("Project Scripts: warn with a count and a fix when some are not wired", () => {
  const checks = gatherChecks(
    allPassFacts({ project: { ...passingProject, scripts: { wrappable: 3, wired: 1, oldForm: [], partlyWired: [], skipped: [] } }, cli: "ks" }),
  );
  expect(checkFor(checks, "Scripts")).toEqual({
    group: "project",
    status: "warn",
    label: "Scripts",
    detail: "1 of 3 go through Kerstel",
    fix: "ks init",
  });
});

test("Project Scripts: names half-wired scripts and refused ones, and refused ones do not fail the check", () => {
  const partly = gatherChecks(
    allPassFacts({
      project: { ...passingProject, scripts: { wrappable: 3, wired: 2, oldForm: [], partlyWired: ["dev"], skipped: [] } },
      cli: "ks",
    }),
  );
  expect(checkFor(partly, "Scripts")).toEqual({
    group: "project",
    status: "warn",
    label: "Scripts",
    detail: "2 of 3 go through Kerstel; partly wired: dev",
    fix: "ks init",
  });

  const refused = gatherChecks(
    allPassFacts({
      project: {
        ...passingProject,
        scripts: { wrappable: 2, wired: 2, oldForm: [], partlyWired: [], skipped: [{ name: "postbuild", reason: "changes-directory" }] },
      },
    }),
  );
  expect(checkFor(refused, "Scripts")).toEqual({
    group: "project",
    status: "pass",
    label: "Scripts",
    detail: "2 of 2 go through Kerstel; skipped: postbuild (changes directory)",
  });
});

test("Project References: pass with the resolvable count", () => {
  const checks = gatherChecks(
    allPassFacts({ project: { ...passingProject, references: { total: 9, resolvable: 9, unresolved: [], short: 9, long: 0 } } }),
  );
  expect(checkFor(checks, "References")).toEqual({
    group: "project",
    status: "pass",
    label: "References",
    detail: "9 of 9 resolve (9 ks:)",
  });
});

test("Project References: counts each spelling, since Kerstel 0.1 reads only kerstel://", () => {
  const mixed = gatherChecks(
    allPassFacts({ project: { ...passingProject, references: { total: 9, resolvable: 9, unresolved: [], short: 6, long: 3 } } }),
  );
  expect(checkFor(mixed, "References")?.detail).toBe("9 of 9 resolve (6 ks:, 3 kerstel://)");
  const old = gatherChecks(
    allPassFacts({ project: { ...passingProject, references: { total: 2, resolvable: 2, unresolved: [], short: 0, long: 2 } } }),
  );
  expect(checkFor(old, "References")?.detail).toBe("2 of 2 resolve (2 kerstel://)");
});

test("Project References: problem names what can't be found and how to fix it", () => {
  const checks = gatherChecks(
    allPassFacts({
      project: {
        ...passingProject,
        references: { total: 9, resolvable: 8, unresolved: ["ks:whasal/DATABASE_URL"], short: 0, long: 0 },
      },
      cli: "ks",
    }),
  );
  expect(checkFor(checks, "References")).toEqual({
    group: "project",
    status: "problem",
    label: "References",
    detail: "1 of 9 can't be found: ks:whasal/DATABASE_URL",
    fix: "ks init",
  });
});

test("Project Env files: omitted when every file was readable", () => {
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, unreadable: [] } }));
  expect(checkFor(checks, "Env files")).toBeUndefined();
});

test("Project Env files: warn names the unreadable file and how to fix it", () => {
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, unreadable: [".env.production"] } }));
  expect(checkFor(checks, "Env files")).toEqual({
    group: "project",
    status: "warn",
    label: "Env files",
    detail: ".env.production could not be read",
    fix: "check the file permissions",
  });
});

test("exitCode: 0 when nothing is a problem, even with warnings", () => {
  const checks = gatherChecks(allPassFacts({ daemonRunning: false, shortcut: "missing" }));
  expect(checks.some((check) => check.status === "warn")).toBe(true);
  expect(exitCode(checks)).toBe(0);
});

test("exitCode: 1 when anything is a problem", () => {
  const checks = gatherChecks(
    allPassFacts({
      project: { ...passingProject, references: { total: 1, resolvable: 0, unresolved: ["ks:whasal/X"], short: 0, long: 0 } },
    }),
  );
  expect(exitCode(checks)).toBe(1);
});

test("backendLabel names every backend", () => {
  expect(backendLabel("macos")).toBe("macOS Keychain");
  expect(backendLabel("linux")).toBe("Secret Service");
  expect(backendLabel("windows")).toBe("Windows Credential Manager");
  expect(backendLabel("file")).toBe("a key file");
});

test("every warning and problem carries a Fix line", () => {
  for (const platform of ["darwin", "linux", "win32", "freebsd"] as const) {
    for (const shortcut of ["missing", "other"] as const) {
      const checks = gatherChecks(
        allPassFacts({ backend: "file", platform, shortcut, daemonRunning: false, hook: { installed: false } }),
      );
      for (const check of checks.filter((c) => c.status === "warn" || c.status === "problem")) {
        expect(check.fix).toBeTruthy();
      }
    }
  }
});

test("Permissions fix quotes a path the shell would split", () => {
  const spaced = "/Users/me/My Secrets/.kerstel";
  const checks = gatherChecks(
    allPassFacts({
      modes: [
        { path: spaced, actual: 0o755, expected: 0o700 },
        { path: TOKEN, actual: 0o600, expected: 0o600 },
        { path: SOCKET, actual: 0o600, expected: 0o600 },
      ],
    }),
  );
  expect(checkFor(checks, "Permissions")?.fix).toBe(`chmod 0700 '${spaced}'`);
});

test("the how-it-works note appears outside a project and in an unwired one, never in a wired one", () => {
  const outside = howItWorksNote({ project: null, cli: "ks" });
  expect(outside).toContain("starts on its own");
  expect(outside).toContain("Run `ks init` inside a project");

  const unwired = howItWorksNote({
    project: { ...passingProject, scripts: { wrappable: 2, wired: 0, oldForm: [], partlyWired: [], skipped: [] }, references: { total: 0, resolvable: 0, unresolved: [], short: 0, long: 0 } },
    cli: "kerstel",
  });
  expect(unwired).toContain("`kerstel init`");
  expect(unwired).not.toContain("inside a project to get started");

  expect(howItWorksNote({ project: passingProject, cli: "ks" })).toBeNull();
  // No scripts to wire, but references already resolve: init has been here.
  expect(
    howItWorksNote({ project: { ...passingProject, scripts: { wrappable: 0, wired: 0, oldForm: [], partlyWired: [], skipped: [] } }, cli: "ks" }),
  ).toBeNull();
});

test("Project Launcher: absent with nothing wired, then one row per state", () => {
  expect(checkFor(gatherChecks(allPassFacts({ project: passingProject })), "Launcher")).toBeUndefined();

  const row = (launcher: ProjectStatus["launcher"]) =>
    checkFor(gatherChecks(allPassFacts({ project: { ...passingProject, launcher }, cli: "ks" })), "Launcher");
  expect(row({ kind: "current" })).toEqual({
    group: "project",
    status: "pass",
    label: "Launcher",
    detail: ".kerstel/exec.cjs is current",
  });
  expect(row({ kind: "missing" })).toEqual({
    group: "project",
    status: "problem",
    label: "Launcher",
    detail: ".kerstel/exec.cjs is missing",
    fix: "ks init",
  });
  expect(row({ kind: "stale", format: 0 })).toEqual({
    group: "project",
    status: "warn",
    label: "Launcher",
    detail: ".kerstel/exec.cjs is format 0, current is 1",
    fix: "ks init",
  });
  expect(row({ kind: "edited" })).toEqual({
    group: "project",
    status: "warn",
    label: "Launcher",
    detail: ".kerstel/exec.cjs differs from what ks init writes",
    fix: "ks init",
  });
  expect(row({ kind: "foreign" })).toEqual({
    group: "project",
    status: "warn",
    label: "Launcher",
    detail: ".kerstel/exec.cjs is not Kerstel's (no marker line)",
    fix: "ks init",
  });
});

test("Project Scripts: names old-form scripts", () => {
  const checks = gatherChecks(
    allPassFacts({
      project: { ...passingProject, scripts: { wrappable: 3, wired: 2, oldForm: ["build"], partlyWired: [], skipped: [] } },
      cli: "ks",
    }),
  );
  expect(checkFor(checks, "Scripts")).toMatchObject({ status: "warn", detail: "2 of 3 go through Kerstel; old form: build" });
});

test("Version warn: a refused KERSTEL_RELEASES_URL is named, not reported as offline", () => {
  const checks = gatherChecks(
    allPassFacts({ version: "0.1.0", latestVersion: null, releaseProblem: "KERSTEL_RELEASES_URL must be an https:// URL." }),
  );
  expect(checkFor(checks, "Version")).toEqual({
    group: "machine",
    status: "warn",
    label: "Version",
    detail: "0.1.0 (could not check for updates: KERSTEL_RELEASES_URL must be an https:// URL.)",
  });
  expect(exitCode(checks)).toBe(0);
});

test("Checkouts: named when other checkouts of the scope exist, absent otherwise", () => {
  const checks = gatherChecks(allPassFacts({ project: { ...passingProject, otherCheckouts: ["/wt/api", "/b/api"] } }));
  expect(checks.find((c) => c.label === "Checkouts")).toEqual({
    group: "project",
    status: "info",
    label: "Checkouts",
    detail: "Also checked out at /wt/api, /b/api",
  });
  expect(gatherChecks(allPassFacts()).some((c) => c.label === "Checkouts")).toBe(false);
});

describe("Sync", () => {
  const NOW = Date.UTC(2026, 10, 10, 12);
  const on: SyncGlance = {
    on: true,
    pending: 0,
    conflicts: 0,
    server: "https://sync.example.com",
    lastOk: NOW - 3 * 60_000,
    lastTry: NOW - 3 * 60_000,
    lastError: null,
    lastTimer: null,
    lastSpawn: null,
  };
  const sync = (state: Partial<SyncGlance>) => checkFor(gatherChecks(allPassFacts({ sync: { ...on, ...state }, now: NOW })), "Sync");

  test("absent when not gathered, and off when sync is off", () => {
    expect(checkFor(gatherChecks(allPassFacts()), "Sync")).toBeUndefined();
    expect(sync({ on: false })).toMatchObject({ status: "info", detail: "off" });
  });

  test("on and current: the server, the last sync, and what waits", () => {
    expect(sync({})).toMatchObject({ status: "pass", detail: "https://sync.example.com · last synced 3 minutes ago" });
    expect(sync({ pending: 2 })?.detail).toContain("2 changes to push");
  });

  test("warns on an open conflict, a failed last sync, and a week without one", () => {
    const conflict = sync({ conflicts: 1 });
    expect(conflict).toMatchObject({ status: "warn", fix: "ks sync, to choose which value stays" });
    expect(conflict?.detail).toContain("1 conflict");
    const failed = sync({ lastError: "Could not reach https://sync.example.com: connect ECONNREFUSED" });
    expect(failed?.status).toBe("warn");
    expect(failed?.detail).toContain("the last sync failed: Could not reach");
    const stale = sync({ lastOk: NOW - 8 * 24 * 60 * 60_000 });
    expect(stale?.status).toBe("warn");
    expect(stale?.detail).toContain("last synced 8 days ago · more than 7 days without a sync");
    expect(sync({ lastOk: null })?.detail).toContain("never synced");
    // Warnings, not problems: doctor still exits 0.
    expect(exitCode(gatherChecks(allPassFacts({ sync: { ...on, conflicts: 1 }, now: NOW })))).toBe(0);
  });

  describe("a server this device installed", () => {
    const withServer = (serverVersion: string | null, state: Partial<SyncGlance> = {}) =>
      checkFor(gatherChecks(allPassFacts({ sync: { ...on, ...state }, serverVersion, now: NOW })), "Sync");

    test("warns when the server runs an older release than this Kerstel", () => {
      const row = withServer("0.0.9");
      expect(row?.status).toBe("warn");
      expect(row?.detail).toContain("the server runs 0.0.9, older than this Kerstel");
      expect(row?.fix).toBe("ks sync server update");
      // A warning, not a problem: doctor still exits 0.
      expect(exitCode(gatherChecks(allPassFacts({ sync: on, serverVersion: "0.0.9", now: NOW })))).toBe(0);
    });

    test("a current, newer, pre-release or unknown server version passes", () => {
      expect(withServer("0.1.0")?.status).toBe("pass");
      expect(withServer("0.2.0")?.status).toBe("pass");
      expect(withServer("0.1.0-rc.1")?.status).toBe("pass");
      expect(withServer("test")?.status).toBe("pass");
      // Not gathered: no record, or the server did not answer in time.
      expect(withServer(null)?.status).toBe("pass");
      expect(withServer(null)?.detail).not.toContain("server runs");
    });

    test("a server version is printed without control characters", () => {
      const row = withServer("0.0.9+\u001b[2J\u0007");
      expect(row?.status).toBe("warn");
      expect(row?.detail).toContain("the server runs 0.0.9+[2J, older than this Kerstel");
    });

    test("sync off says off, whatever the server runs", () => {
      expect(withServer("0.0.9", { on: false })).toMatchObject({ status: "info", detail: "off" });
    });
  });

  describe("the pull schedule", () => {
    const withTimer = (timer: TimerStatus, state: Partial<SyncGlance> = {}) =>
      checkFor(gatherChecks(allPassFacts({ sync: { ...on, ...state }, timer, now: NOW })), "Sync");

    test("sync row shows the schedule", () => {
      const row = withTimer({ state: "installed", kind: "launchd", current: true }, { lastTimer: NOW - 2 * 60_000 });
      expect(row?.status).toBe("pass");
      expect(row?.detail).toContain("pulls every 5 minutes, last ran 2 minutes ago");
      expect(withTimer({ state: "installed", kind: "systemd", current: true })?.detail).toContain("pulls every 5 minutes");
    });

    test("a missing timer warns", () => {
      const row = withTimer({ state: "missing", kind: "launchd" });
      expect(row?.status).toBe("warn");
      expect(row?.detail).toContain("pulls not scheduled");
      expect(row?.fix?.endsWith("to schedule them")).toBe(true);
    });

    test("a stale timer warns", () => {
      const row = withTimer({ state: "installed", kind: "systemd", current: false });
      expect(row?.status).toBe("warn");
      expect(row?.detail).toContain("the scheduled pull's settings differ from this shell's");
      expect(row?.fix).toBe("ks sync, to update it");
    });

    test("an unavailable timer is not a warning", () => {
      const row = withTimer({ state: "unavailable", reason: "no systemd user session" });
      expect(row?.status).toBe("pass");
      expect(row?.detail).toContain("pulls not scheduled (no systemd user session)");
    });
  });
});

describe("Access", () => {
  const NOW = Date.UTC(2026, 11, 21, 12);
  const access = (machine: DoctorFacts["machine"]) => checkFor(gatherChecks(allPassFacts({ machine, now: NOW })), "Access");

  test("only a machine has the row, naming its grants", () => {
    expect(access(undefined)).toBeUndefined();
    expect(access(null)).toBeUndefined();
    expect(access({ grants: ["app:prod", "app:staging (write)"], expiresAt: null, noReveal: true })).toMatchObject({
      status: "info",
      detail: "a machine · app:prod, app:staging (write) · no reveal",
    });
  });

  test("an end time warns a day ahead, and once passed is a problem", () => {
    const at = (ms: number) => access({ grants: ["app:prod"], expiresAt: NOW + ms, noReveal: false });
    expect(at(3 * 86_400_000)?.status).toBe("info");
    expect(at(3 * 86_400_000)?.detail).toContain("until ");
    expect(at(3_600_000)?.status).toBe("warn");
    expect(at(3_600_000)?.detail).toContain("in under a day");
    const ended = at(-1);
    expect(ended?.status).toBe("problem");
    expect(ended?.detail).toContain("ended ");
    expect(ended?.fix).toContain("machine extend");
  });
});

describe("Your machines", () => {
  const NOW = Date.UTC(2026, 11, 21, 12);
  const lines = (machines: DoctorFacts["machines"]) =>
    gatherChecks(allPassFacts({ machines, now: NOW, version: "0.8.0" })).filter((c) => c.group === "machines");

  test("a line per machine: its last sync and Kerstel, and its end time", () => {
    expect(lines(undefined)).toEqual([]);
    expect(lines(null)).toEqual([]);
    const [fine, fresh] = lines([
      { name: "prod-1", expiresAt: NOW + 86_400_000, lastSeen: NOW - 60_000, version: "0.8.0" },
      { name: "ci", expiresAt: null, lastSeen: null, version: null },
    ]);
    expect(fine).toMatchObject({ status: "info", label: "prod-1" });
    expect(fine!.detail).toContain("Kerstel 0.8.0 · until ");
    expect(fresh).toMatchObject({ status: "info", label: "ci", detail: "hasn't synced yet" });
  });

  test("one past its end time and still in the vault is a problem; an older Kerstel a warning", () => {
    const [ended, old] = lines([
      { name: "temp", expiresAt: NOW - 1, lastSeen: NOW - 3_600_000, version: "0.8.0" },
      { name: "old-box", expiresAt: null, lastSeen: NOW - 60_000, version: "0.7.0" },
    ]);
    expect(ended).toMatchObject({ status: "problem", label: "temp" });
    expect(ended!.detail).toContain("still in the vault, so only the server keeps new values from it");
    expect(ended!.fix).toBe("ks sync, which removes it and replaces the keys it could read");
    expect(old).toMatchObject({ status: "warn", label: "old-box", fix: "on old-box: ks update" });
    expect(old!.detail).toContain("Kerstel 0.7.0, older than this Kerstel");
  });
});

test("Your machines: with the server unreachable, a machine past its end time is still a problem", () => {
  const NOW = Date.UTC(2026, 11, 21, 12);
  const [line] = gatherChecks(
    allPassFacts({ now: NOW, machines: [{ name: "a machine (abc123)", expiresAt: NOW - 1, lastSeen: null, version: null, offline: true }] }),
  ).filter((c) => c.group === "machines");
  expect(line).toMatchObject({ status: "problem", label: "a machine (abc123)" });
  expect(line!.detail).toContain("the server didn't answer");
});
