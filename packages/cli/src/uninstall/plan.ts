import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { agentNotesFilesFrom, withoutAgentNotes } from "../init/agent-notes";
import { isKerstelLauncher, launcherPath } from "../init/launcher";
import { listBackups, readBackup, readBackupVault, type BackupVaultValue } from "../init/backup";
import { collectKeys, type LoadedEnvFile } from "../init/collect";
import { envFileRank } from "../init/detect";
import { maskForDisplay, maskPackageJsonForDisplay } from "../init/display";
import { entries, parseDotenv, restoreLineValue, serializeDotenv } from "../init/dotenv-file";
import { scanProjectRefs, unreachableReason } from "../project-refs";
import { backupsDir } from "../paths";
import { environmentForEnvFile } from "../environment";
import { formatReference, parseReference, type SecretRef } from "../reference";
import type { Vault } from "../vault/store";
import { restoreGitignore, unwirePackageJson } from "./unwire";

export interface PlannedFile {
  path: string;
  /** Shown above the diff, e.g. "demo-app: .env". */
  label: string;
  after: string;
  diffBefore: string;
  diffAfter: string;
}

export interface UnreachableProject {
  name: string;
  rootPath: string;
  reason: string;
}

export interface UnresolvableReference {
  project: string;
  file: string;
  reference: string;
}

/**
 * A value that exists only in an encrypted backup, which uninstall deletes
 * along with the key that opens it. Either a key whose values differed when
 * `init` ran (across files, or twice inside one file: `init` kept one value in
 * the vault), or a vault value `ks move` saved before deleting or overwriting
 * it, or an incoming plain value that lost to a kept destination.
 */
export interface BackupOnlyValue {
  project: string;
  key: string;
  /**
   * Where in the backup the value is: the backed-up env files holding a value
   * for this key that uninstall will not restore, or `vault.enc` for the
   * saved vault section of a `ks move` backup.
   */
  files: string[];
  /** The backup directory those values live in. */
  backupDir: string;
}

/** A backup `readBackup` could not decrypt or verify. It may hold the only copy of a value. */
export interface UnreadableBackup {
  project: string;
  backupDir: string;
  reason: string;
}

export interface RestoredProject {
  name: string;
  rootPath: string;
  /** Names of the env files this plan rewrites, e.g. [".env", ".env.local"]. */
  envFiles: string[];
}

/** A committed launcher `init` wrote, to be deleted. Spec 2026-09-21 §7. */
export interface PlannedLauncher {
  path: string;
  project: string;
}

export interface UninstallPlan {
  files: PlannedFile[];
  launchers: PlannedLauncher[];
  /** A `.kerstel/exec.cjs` without Kerstel's marker line: left alone and named. */
  foreignLaunchers: PlannedLauncher[];
  restored: RestoredProject[];
  unreachable: UnreachableProject[];
  unresolvable: UnresolvableReference[];
  /** kerstel:// references for vault secrets no reachable project uses. */
  unused: string[];
  backupOnly: BackupOnlyValue[];
  unreadableBackups: UnreadableBackup[];
}

export function emptyPlan(): UninstallPlan {
  return {
    files: [],
    launchers: [],
    foreignLaunchers: [],
    restored: [],
    unreachable: [],
    unresolvable: [],
    unused: [],
    backupOnly: [],
    unreadableBackups: [],
  };
}

/**
 * Keys `init` collapsed, found in EVERY backup of a project -- not just the
 * latest: a value `init` dropped on its first run survives only in that
 * first backup, and a later run backs up files that already hold references.
 * Narrowed to the files where a backed-up value will not be back after the
 * restore: a key `init` left in plaintext (`--keep`, or a "plaintext" answer)
 * still holds every value in the live files, so it loses nothing. `restored`
 * holds, per checkout of the scope, each env file name mapped to its contents
 * after the restore: a value is lost only when no checkout gets it back.
 * Backups are decrypted in memory only; no value leaves this function.
 *
 * A `ks move` backup's vault section is read too (see `movedValues`); a
 * section that cannot be read makes the whole backup unreadable.
 */
function scanBackups(
  project: string,
  vault: Vault,
  dataKey: Buffer,
  restored: Map<string, string>[],
): { backupOnly: BackupOnlyValue[]; unreadable: UnreadableBackup[] } {
  const backupOnly: BackupOnlyValue[] = [];
  const unreadable: UnreadableBackup[] = [];
  for (const timestamp of listBackups(project)) {
    const backupDir = join(backupsDir(), project, timestamp);
    try {
      const files = readBackup(project, timestamp, dataKey);
      const saved = readBackupVault(project, timestamp, dataKey);
      backupOnly.push(...collapsedValues(project, files, backupDir, restored));
      backupOnly.push(...movedValues(project, saved, backupDir, vault, restored));
    } catch (error) {
      // A backup that cannot be read may hold the only copy of a value, so it
      // counts as a possible loss -- and, like every other one, --force passes it.
      unreadable.push({ project, backupDir, reason: (error as Error).message });
    }
  }
  return { backupOnly, unreadable };
}

/** The file name `BackupOnlyValue.files` uses for a backup's saved vault section. */
export const BACKUP_VAULT_FILE = "vault.enc";

/**
 * Vault values a `ks move` saved in its backup that are now nowhere uninstall
 * restores from: the vault no longer holds that value at that reference, and
 * no restored env file has that key with that value. A value the vault still
 * holds is either restored into a file or named as unused, so it is not a
 * backup-only loss.
 */
function movedValues(
  project: string,
  saved: BackupVaultValue[],
  backupDir: string,
  vault: Vault,
  restored: Map<string, string>[],
): BackupOnlyValue[] {
  const restoredPairs = new Set<string>();
  for (const checkout of restored) {
    for (const contents of checkout.values()) {
      for (const pair of entries(parseDotenv(contents))) restoredPairs.add(`${pair.key}\n${pair.value}`);
    }
  }
  const keys = new Set<string>();
  for (const entry of saved) {
    if (vaultHolds(vault, { scope: entry.scope, key: entry.key }, entry.value)) continue;
    if (restoredPairs.has(`${entry.key}\n${entry.value}`)) continue;
    keys.add(entry.key);
  }
  return [...keys].map((key) => ({ project, key, files: [BACKUP_VAULT_FILE], backupDir }));
}

function collapsedValues(
  project: string,
  files: { name: string; contents: string }[],
  backupDir: string,
  restored: Map<string, string>[],
): BackupOnlyValue[] {
  // The manifest lists files in the order init loaded them, highest
  // precedence first, which is the order collectKeys expects.
  const loaded: LoadedEnvFile[] = files.map((file) => ({
    info: { name: file.name, path: join(backupDir, file.name), rank: envFileRank(file.name) },
    original: file.contents,
    file: parseDotenv(file.contents),
  }));

  const flagged = new Map<string, Set<string>>();
  const flag = (key: string, names: string[]) => {
    const set = flagged.get(key) ?? new Set<string>();
    for (const name of names) set.add(name);
    flagged.set(key, set);
  };

  for (const key of collectKeys(loaded)) {
    if (key.conflicts.length > 0) flag(key.key, [key.source, ...key.conflicts]);
  }
  for (const entry of loaded) {
    const values = new Map<string, Set<string>>();
    for (const pair of entries(entry.file)) {
      const seen = values.get(pair.key) ?? new Set<string>();
      seen.add(pair.value);
      values.set(pair.key, seen);
    }
    for (const [key, seen] of values) if (seen.size > 1) flag(key, [entry.info.name]);
  }

  const valuesOf = (source: string, key: string) =>
    new Set(entries(parseDotenv(source)).filter((pair) => pair.key === key).map((pair) => pair.value));
  // A reference in a backup (from an init re-run) is not a value, so it cannot
  // be lost. A value any checkout's same-named file gets back is not lost either.
  const loses = (entry: LoadedEnvFile, key: string) => {
    const after = new Set(restored.flatMap((checkout) => [...valuesOf(checkout.get(entry.info.name) ?? "", key)]));
    return [...valuesOf(entry.original, key)].some((value) => !parseReference(value, key) && !after.has(value));
  };

  // Report files in backup (precedence) order, not discovery order.
  const result: BackupOnlyValue[] = [];
  for (const [key, names] of flagged) {
    const losing = loaded.filter((entry) => names.has(entry.info.name) && loses(entry, key));
    if (losing.length > 0) result.push({ project, key, files: losing.map((entry) => entry.info.name), backupDir });
  }
  return result;
}

/**
 * Plan-5 spec §6.1. Reads the vault and every registered project and works
 * out what uninstall would write and what it would lose. Writes nothing.
 *
 * Values come from the vault, not from the encrypted backups: a backup holds
 * what the files said when `init` ran, and restoring it would silently undo
 * every rotation since. The backups are still READ (in memory, with
 * `dataKey`), because they can hold what the vault no longer does: the
 * losing values of a key `init` collapsed, and the vault values a `ks move`
 * deleted, overwrote or discarded. See `scanBackups`.
 */
export function planUninstall(vault: Vault, dataKey: Buffer): UninstallPlan {
  const plan = emptyPlan();
  const projects = vault.listProjects();
  const environments = vault.listEnvironments();
  /** Per key, the environments some restored file took a value from. */
  const restoredIn = new Map<string, Set<string>>();
  // Unresolvable and unused come from the same scan `kerstel refs` shows, so
  // the two can never disagree about what is referenced. Terminal UI spec §3.1.
  const refs = scanProjectRefs(
    projects,
    new Set(vault.listSecrets().map((secret) => `${secret.scope}/${secret.key}`)),
  );
  // Uninstall rewrites every env file of every checkout. One it cannot read
  // is one it cannot restore, and its references are unknown: stop, as
  // reading it here always has, rather than call a secret it uses unused.
  if (refs.unreadable.length > 0) {
    const first = refs.unreadable[0]!;
    throw new Error(`Cannot read ${first.file}: ${first.reason}. Fix it, then run uninstall again.`);
  }
  plan.unresolvable = refs.unresolvable.map((u) => ({ project: u.scope, file: u.file, reference: u.reference }));
  plan.unused = refs.unused;
  const scanned = new Map(refs.checkouts.map((checkout) => [checkout.rootPath, checkout]));
  // Every checkout of a scope shares its backups, so they are scanned once per
  // scope, after all its checkouts are restored. Insertion order is row order.
  const restoredByScope = new Map<string, Map<string, string>[]>();
  const registeredScopes = new Set<string>();
  // A monorepo's note sits at its root, above every package: found once, from the first package.
  const agentNotesSeen = new Set<string>();

  for (const project of projects) {
    registeredScopes.add(project.name);
    const root = project.rootPath;
    const unreachable = (reason: string) => plan.unreachable.push({ name: project.name, rootPath: root, reason });

    const checkout = scanned.get(root);
    if (!checkout) {
      unreachable(refs.unreachable.find((u) => u.rootPath === root)?.reason ?? unreachableReason(root) ?? "it could not be read");
      continue;
    }
    const packagePath = join(root, "package.json");
    const packageSource = readFileSync(packagePath, "utf8");
    let unwired: ReturnType<typeof unwirePackageJson>;
    try {
      unwired = unwirePackageJson(packageSource);
    } catch {
      unreachable("its package.json is not valid JSON");
      continue;
    }

    const restoredEnvFiles: string[] = [];
    const restoredContents = new Map<string, string>();
    // The bytes the scan above read, so the used and unused lists describe
    // exactly the files this plan restores.
    for (const file of checkout.files) {
      const copy = parseDotenv(file.original);
      // Each file gets its own environment's value: `.env.production` the
      // prod one, `.env` the default's. Environments and machines spec §4.
      const environment = environmentForEnvFile(file.name, environments, project.envFiles);
      for (const line of file.references) {
        const found = vault.lookupSecret(line.ref, environment);
        if (found.found) {
          restoreLineValue(copy, line.index, found.value);
          const id = `${line.ref.scope}/${line.ref.key}`;
          restoredIn.set(id, (restoredIn.get(id) ?? new Set()).add(found.environment));
        }
        // A secret the vault lacks is already in `plan.unresolvable`. One with
        // no value for this file's environment is not, and restoring around
        // it would leave a reference where the value was.
        else if (found.reason === "no-value-here") {
          plan.unresolvable.push({
            project: project.name,
            file: file.name,
            reference: `${formatReference(line.ref.scope, line.ref.key)} (no value for ${environment ?? "any environment"})`,
          });
        }
      }
      const after = serializeDotenv(copy);
      restoredContents.set(file.name, after);
      if (after === file.original) continue;
      restoredEnvFiles.push(file.name);
      plan.files.push({
        path: file.path,
        label: `${project.name}: ${file.name}`,
        after,
        diffBefore: maskForDisplay(file.original),
        diffAfter: maskForDisplay(after),
      });
    }

    const launcher = launcherPath(root);
    if (existsSync(launcher)) {
      let contents: string | null = null;
      try {
        contents = readFileSync(launcher, "utf8");
      } catch {
        contents = null;
      }
      (contents !== null && isKerstelLauncher(contents) ? plan.launchers : plan.foreignLaunchers).push({
        path: launcher,
        project: project.name,
      });
    }

    // A script can set a secret inline, so package.json is masked like an
    // env file. .gitignore holds no secrets and is shown as it is.
    if (unwired.changed) {
      plan.files.push({
        path: packagePath,
        label: `${project.name}: package.json`,
        after: unwired.contents,
        diffBefore: maskPackageJsonForDisplay(packageSource),
        diffAfter: maskPackageJsonForDisplay(unwired.contents),
      });
    }

    const gitignorePath = join(root, ".gitignore");
    if (existsSync(gitignorePath)) {
      const source = readFileSync(gitignorePath, "utf8");
      const restored = restoreGitignore(source);
      if (restored.changed) {
        plan.files.push({
          path: gitignorePath,
          label: `${project.name}: .gitignore`,
          after: restored.contents,
          diffBefore: source,
          diffAfter: restored.contents,
        });
      }
    }

    // The note `init` added for coding agents tells them to use Kerstel, which is going.
    for (const path of agentNotesFilesFrom(root)) {
      if (agentNotesSeen.has(path)) continue;
      agentNotesSeen.add(path);
      const source = readFileSync(path, "utf8");
      const without = withoutAgentNotes(source);
      if (!without.changed) continue;
      plan.files.push({
        path,
        label: `${project.name}: ${relative(root, path)}`,
        after: without.contents,
        diffBefore: source,
        diffAfter: without.contents,
      });
    }

    const scopeRestored = restoredByScope.get(project.name) ?? [];
    scopeRestored.push(restoredContents);
    restoredByScope.set(project.name, scopeRestored);
    plan.restored.push({ name: project.name, rootPath: root, envFiles: restoredEnvFiles });
  }

  const scan = (scope: string, restored: Map<string, string>[]) => {
    const backups = scanBackups(scope, vault, dataKey, restored);
    plan.backupOnly.push(...backups.backupOnly);
    plan.unreadableBackups.push(...backups.unreadable);
  };
  for (const [scope, restored] of restoredByScope) scan(scope, restored);
  // A scope with backups but no row (the folder was re-scoped, or the upgrade
  // to schema 3 dropped an older row for it) still holds values: check them
  // against everything the restore puts back.
  const everyRestored = [...restoredByScope.values()].flat();
  for (const scope of orphanBackupScopes(registeredScopes)) scan(scope, everyRestored);

  // A per-environment value no restored file takes (a staging value, with no
  // .env.staging anywhere) is deleted with the vault. A key nothing references
  // is already in `unused`, whole.
  const unusedWhole = new Set(plan.unused);
  for (const secret of vault.listSecrets()) {
    if (!secret.environments) continue;
    const id = `${secret.scope}/${secret.key}`;
    if (unusedWhole.has(formatReference(secret.scope, secret.key))) continue;
    const restored = restoredIn.get(id);
    if (!restored) continue;
    for (const environment of secret.environments) {
      if (!restored.has(environment)) plan.unused.push(`${formatReference(secret.scope, secret.key)} in ${environment}`);
    }
  }
  return plan;
}

/** Backup scope directories no registered row is named after, sorted. */
function orphanBackupScopes(registered: Set<string>): string[] {
  const dir = backupsDir();
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => !registered.has(name) && statSync(join(dir, name)).isDirectory())
      .sort();
  } catch {
    return [];
  }
}

/** True when applying the plan would lose a secret. See the loss gate in spec §6.2. */
export function hasLoss(plan: UninstallPlan): boolean {
  return (
    plan.unreachable.length +
      plan.unresolvable.length +
      plan.unused.length +
      plan.backupOnly.length +
      plan.unreadableBackups.length >
    0
  );
}

/** Whether the vault holds `value` for this key, as its shared value or in any environment. */
function vaultHolds(vault: Vault, ref: SecretRef, value: string): boolean {
  const stored = vault.describeSecret(ref);
  if (!stored) return false;
  if (stored.environments === null) return vault.getSecret(ref) === value;
  return stored.environments.some((environment) => vault.getSecret(ref, environment) === value);
}
