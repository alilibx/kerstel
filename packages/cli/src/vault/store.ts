import { cliName } from "../ui/cli-name";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { cliActor, type AuditActor } from "../audit/actor";
import { ensureHome, vaultPath } from "../paths";
import type { SecretRef } from "../reference";
import { decrypt, encrypt } from "./crypto";
import { SCHEMA_VERSION, migrate } from "./schema";

export { SCHEMA_VERSION };

/** A key's single value, used in every environment. Environments and machines spec §3. */
export const SHARED = "";

export interface SecretSummary {
  scope: string;
  key: string;
  /** The newest write to any of the key's values. */
  updatedAt: number;
  /** The environments the key has a value in, sorted; null for a key with one shared value. */
  environments: string[] | null;
}

/** What a lookup in one environment found. Spec §4.2: a per-environment key never falls back. */
export type Lookup =
  | { found: true; value: string; /** SHARED or the environment read. */ environment: string; /** When this value was last written. */ updatedAt: number }
  | { found: false; reason: "missing" }
  | { found: false; reason: "no-value-here"; environment: string | null; environments: string[] };

/** One value in one environment, as `makeShared` and `removeEnvironment` hand it to `keep`. */
export interface EnvironmentValue {
  scope: string;
  key: string;
  environment: string;
  value: string;
}

/** `removeEnvironment` with `onlyIfEmpty` found values in the environment. */
export class EnvironmentNotEmptyError extends Error {
  constructor(readonly holding: string[]) {
    super(`The environment holds values: ${holding.join(", ")}.`);
  }
}

/** A write that would give a key both a shared value and per-environment values. */
export class KeyModeError extends Error {
  constructor(
    message: string,
    readonly mode: "shared" | "per-environment",
  ) {
    super(message);
  }
}

export interface ProjectRecord {
  name: string;
  rootPath: string;
  /** The package.json name when `init` last ran here, or null (no name, or registered before schema 3). */
  packageName: string | null;
  createdAt: number;
  /** The checkout's `ks env use`, or null. Absent where only the other fields were read. */
  environment?: string | null;
  /**
   * Where `init` put each `.env.<suffix>` file's values: suffix to
   * environment, null for a file it skipped. Empty when it split nothing.
   * Absent where only the other fields were read.
   */
  envFiles?: Record<string, string | null>;
}

export type AuditAction = "resolve" | "run" | "reveal" | "set" | "remove" | "sync" | "device";
export const AUDIT_ACTIONS: readonly AuditAction[] = ["resolve", "run", "reveal", "set", "remove", "sync", "device"];

export interface AuditEntry {
  ts: number;
  event: AuditAction;
  /** '' for a keyless row. */
  scope: string;
  /** '' for a keyless row. */
  key: string;
  pid: number | null;
  processName: string | null;
  /** The caller's parent process names, stored as JSON text. */
  chain?: string[] | null;
  /** Only selects `project_id` (deepest registered checkout containing it); never stored. */
  cwd?: string | null;
  /** The environment the value was read or written in; null where none applies. */
  environment?: string | null;
}

export interface AuditRow {
  id: number;
  ts: number;
  event: AuditAction;
  scope: string;
  key: string;
  pid: number | null;
  processName: string | null;
  chain: string[] | null;
  project: { name: string; rootPath: string } | null;
  /** The environment the value was read or written in; null or absent where none applies. */
  environment?: string | null;
}

export interface AuditFilter {
  limit: number;
  scope?: string;
  key?: string;
  /** An empty list is the same as none: every action. */
  events?: AuditAction[];
  /** Rows at or after this timestamp. */
  since?: number;
}

export interface AuditCounts {
  reveals: number;
  appReads: number;
  processes: number;
  projects: number;
  changes: number;
}

export interface AppReadGroup {
  project: string | null;
  process: string;
  keys: string[];
  processes: number;
}

/**
 * A value sync tracks: a key in one environment, "" (or absent) for its
 * shared value. Format-1 vaults only ever use "".
 */
export interface SyncKey {
  scope: string;
  key: string;
  environment?: string;
}

/** One value's sync bookkeeping. Sync spec §6.3; environments spec §7.4 for `counter`. */
export interface SyncRow {
  scope: string;
  key: string;
  /** "" for the shared value. */
  environment: string;
  /** The highest write counter seen or sent for this value. Format 2 only. */
  counter: number;
  /** The server revision this copy is based on; 0 if it was never pushed. */
  baseRev: number;
  /** Changed here and not yet accepted by the server. */
  dirty: boolean;
  /** Raised by every local set or remove of this key. */
  change: number;
  /** The other device's record while a conflict is open. */
  conflict: { rev: number; blob: string | null; counter?: number } | null;
}

/** Marks a vault as synced: present once `ks sync setup` or `join` has run. */
export const SYNC_VAULT_META = "sync_vault_id";
/** The sync format a synced vault uses: "2", or no row for format 1. */
export const SYNC_FORMAT_META = "sync_format";

export interface SyncTable {
  enabled(): boolean;
  /** Turns tracking on: every stored value becomes dirty, to be pushed. */
  trackAll(): void;
  rows(): SyncRow[];
  row(ref: SyncKey): SyncRow | null;
  /**
   * Writes a pulled value, or deletes it for a pulled deletion, without
   * marking it dirty, and records `rev` (and `counter`, format 2). Only if
   * the value has not changed here since `expectedChange` was read:
   * otherwise it does nothing and returns false, and the next sync sees the
   * local change. A per-environment value is written even while the key
   * still has a shared one, or the other way round (plan decision 11).
   */
  applyRemote(ref: SyncKey, value: string | null, rev: number, expectedChange: number, counter?: number): boolean;
  /** The server holds `rev` for this value; clears `dirty` only if `change` is still `expectedChange`. */
  adopt(ref: SyncKey, rev: number, expectedChange: number, counter?: number): void;
  /**
   * Opens a conflict, or closes it with null. Format 2: the row's counter
   * rises to the other device's, so this device's next write goes past it.
   */
  setConflict(ref: SyncKey, conflict: { rev: number; blob: string | null; counter?: number } | null): void;
  /**
   * Keep this device's value over an open conflict: based on the other
   * device's revision, still dirty, and past its write counter (format 2).
   */
  keepLocal(ref: SyncKey, rev: number, counter?: number): void;
  /** Moves a row to the revision a key rotation gave its record, leaving `dirty` as it is; the counter rises to `counter`. */
  rebase(ref: SyncKey, rev: number, counter?: number): void;
  /**
   * Format 2: adds and removes environments as the synced directory says. A
   * name that goes takes its values with it, untracked: the device that
   * removed it sends the deletions. Their sync rows keep their counters. One holding a change not
   * yet sent, or an open conflict, stays: checked inside the transaction, so
   * a write made meanwhile is never lost. `keep` gets the values first,
   * inside the transaction, so a backup that fails changes nothing.
   */
  applyEnvironments(change: { add: string[]; remove: string[] }, keep?: (removed: EnvironmentValue[]) => void): void;
  /** Forget every row: sync is off. */
  clear(): void;
}

export interface Vault {
  /**
   * Stores one value: the shared value by default, or the value in
   * `environment`. Throws KeyModeError when that would give the key both a
   * shared value and per-environment values; `makePerEnvironment` and
   * `makeShared` convert a key from one to the other.
   */
  setSecret(ref: SecretRef, value: string, environment?: string): void;
  /** One stored value exactly: the shared one by default. No fallback. Null when there is none. */
  getSecret(ref: SecretRef, environment?: string): string | null;
  /**
   * The value code reads in `environment`: the shared value if the key has
   * one, else its value in `environment`. Null `environment` means none was
   * chosen (a vault with no environments).
   */
  lookupSecret(ref: SecretRef, environment: string | null): Lookup;
  /** One row per key. */
  listSecrets(scope?: string): SecretSummary[];
  /** One key's row, as listSecrets gives it, or null. */
  describeSecret(ref: SecretRef): SecretSummary | null;
  /** Removes every value of the key, or only its value in `environment`. Whether anything was removed. */
  removeSecret(ref: SecretRef, environment?: string): boolean;
  /** Copies a key's shared value into each of `environments` and removes the shared value, in one transaction. */
  makePerEnvironment(ref: SecretRef, environments: string[]): void;
  /**
   * Replaces every per-environment value of a key with one shared value, in
   * one transaction. `keep` gets the values being replaced, read inside that
   * transaction, before they go: a backup written there misses no write.
   */
  makeShared(ref: SecretRef, value: string, keep?: (replaced: EnvironmentValue[]) => void): void;
  /** Replaces every value of a key, shared or not, with these per-environment values, in one transaction. */
  setPerEnvironment(ref: SecretRef, values: Record<string, string>): void;
  /** Sorted. */
  listEnvironments(): string[];
  addEnvironment(name: string): void;
  /**
   * Removes an environment and every value in it. The values removed, as
   * `scope/KEY`. `keep` gets them first, inside the transaction. With
   * `onlyIfEmpty`, an environment that holds any value is left alone and
   * EnvironmentNotEmptyError names the keys, so a value added after the
   * caller's own check is never lost.
   */
  removeEnvironment(name: string, options?: { keep?: (removed: EnvironmentValue[]) => void; onlyIfEmpty?: boolean }): string[];
  /** Renames an environment, its values and every checkout's `ks env use` of it. */
  renameEnvironment(from: string, to: string): void;
  /** Sets or clears (null) a registered checkout's `ks env use`. False when no checkout is registered at `rootPath`. */
  setCheckoutEnvironment(rootPath: string, environment: string | null): boolean;
  /** Records where `init` put each `.env.<suffix>` file's values for a registered checkout. */
  setEnvFiles(rootPath: string, files: Record<string, string | null>): void;
  /** The deepest registered checkout containing `dir`, or null. */
  checkoutFor(dir: string): ProjectRecord | null;
  registerProject(name: string, rootPath: string, packageName?: string | null): void;
  listProjects(): ProjectRecord[];
  appendAudit(entry: AuditEntry): void;
  /**
   * Writes an audit row stamped with this vault's actor. A null ref writes an
   * empty scope and key. `environment` is the one the value was read or
   * written in. The row's id.
   */
  record(event: AuditAction, ref: SecretRef | null, environment?: string | null): number;
  /** Moves a row's time to now. For a reveal whose value only became the stored one after the row was written. */
  restampAudit(id: number): void;
  /** Newest first. A number means `{ limit: n }`. */
  listAudit(filter: number | AuditFilter): AuditRow[];
  auditCounts(filter: Omit<AuditFilter, "limit">): AuditCounts;
  /** `resolve` and `run` rows grouped by project and process, largest group first; `limit` bounds the groups. */
  appReadGroups(filter: AuditFilter): AppReadGroup[];
  /** Deletes rows with `ts` before the cutoff; returns how many. */
  pruneAudit(before: number): number;
  /** Reads a `vault_meta` row. Not secret -- see meta.ts. */
  getMeta(key: string): string | null;
  /** Writes a `vault_meta` row, replacing any existing value. */
  setMeta(key: string, value: string): void;
  /** Removes a `vault_meta` row. */
  deleteMeta(key: string): void;
  /** Runs `work` in one SQLite transaction: every write in it lands, or none does. */
  transaction<T>(work: () => T): T;
  sync: SyncTable;
  /** The vault file, so a sync can take the lock beside it. */
  readonly file: string;
  close(): void;
}

/** The WHERE clause and bindings for an audit filter; `extra` is ANDed on. */
function auditWhere(
  f: Omit<AuditFilter, "limit">,
  extra?: string,
): { where: string; params: Record<string, string | number> } {
  const clauses: string[] = extra ? [extra] : [];
  const params: Record<string, string | number> = {};
  if (f.scope !== undefined) {
    clauses.push("a.scope = $scope");
    params.$scope = f.scope;
  }
  if (f.key !== undefined) {
    clauses.push("a.key = $key");
    params.$key = f.key;
  }
  if (f.events && f.events.length > 0) {
    clauses.push(`a.event IN (${f.events.map((_, i) => `$ev${i}`).join(", ")})`);
    f.events.forEach((e, i) => (params[`$ev${i}`] = e));
  }
  if (f.since !== undefined) {
    clauses.push("a.ts >= $since");
    params.$since = f.since;
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", params };
}

/**
 * Opens (creating and migrating as needed) the encrypted vault.
 * `dataKey` comes from the OS credential store and is held in memory only.
 */
export function openVault(dataKey: Buffer, file?: string, options: { actor?: AuditActor } = {}): Vault {
  const actor = options.actor ?? cliActor();
  const target = file ?? vaultPath();
  if (!file) ensureHome();

  const db = new Database(target, { create: true });
  // Mode 0600 is asserted on every open, not only on creation, and before
  // migrate() runs. A crash between file creation and this point (or an
  // older build that only chmod'd on creation) can strand the vault at the
  // umask default (typically 0644); re-asserting here every time makes a
  // stranded vault repair itself on its next open instead of staying wrong
  // forever. Do not gate this behind an "isNew" check.
  //
  // Guarded on existence for the same reason the sidecar loop below is: this
  // assumes SQLite materialized the file during `new Database(..., {create:
  // true})`, which it does today but is not contractually obliged to do (a
  // deferred first write would leave nothing to chmod and throw ENOENT here,
  // failing every command on a fresh machine).
  if (process.platform !== "win32" && existsSync(target)) chmodSync(target, 0o600);
  migrate(db);
  if (process.platform !== "win32") {
    // WAL mode (set inside migrate()) creates these sidecar files. They never
    // hold plaintext values, but they carry the same scope/key metadata as
    // the main file, so they get the same permissions. SQLite may not have
    // created them yet on a fresh vault, so guard on existence.
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${target}${suffix}`;
      if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
    }
  }

  const now = (): number => Date.now();

  const insertAudit = (entry: AuditEntry): number => {
    const project = entry.cwd
      ? db
          .query<{ id: number }, { $cwd: string }>(
            `SELECT id FROM projects
             WHERE $cwd = root_path OR substr($cwd, 1, length(root_path) + 1) = root_path || '/'
             ORDER BY length(root_path) DESC LIMIT 1`,
          )
          .get({ $cwd: entry.cwd })
      : null;
    return Number(db.query(
      `INSERT INTO audit_log (ts, event, scope, key, pid, process_name, chain, project_id, environment)
       VALUES ($ts, $event, $scope, $key, $pid, $proc, $chain, $project, $env)`,
    ).run({
      $env: entry.environment ?? null,
      $ts: entry.ts,
      $event: entry.event,
      $scope: entry.scope,
      $key: entry.key,
      $pid: entry.pid,
      $proc: entry.processName,
      $chain: entry.chain ? JSON.stringify(entry.chain) : null,
      $project: project?.id ?? null,
    }).lastInsertRowid);
  };

  /** One row for this vault's actor; runs inside the caller's transaction when there is one. */
  const record = (event: AuditAction, ref: SecretRef | null, environment: string | null = null): number =>
    insertAudit({
      ts: now(),
      event,
      scope: ref?.scope ?? "",
      key: ref?.key ?? "",
      pid: actor.pid,
      processName: actor.processName,
      chain: actor.chain(),
      cwd: actor.cwd,
      environment: environment || null,
    });

  const syncOn = (): boolean =>
    db.query<{ value: string }, [string]>("SELECT value FROM vault_meta WHERE key = ?").get(SYNC_VAULT_META) !== null;

  /** Format 2 syncs environments (environments spec part B); format 1, which a vault without the row uses, can't. */
  const syncFormat = (): number => Number(
    db.query<{ value: string }, [string]>("SELECT value FROM vault_meta WHERE key = ?").get(SYNC_FORMAT_META)?.value ?? "1",
  );

  /** Sync spec §6.3: a local write marks the value dirty and raises `change`, in the writer's transaction. */
  const touch = (ref: SecretRef, environment: string = SHARED): void => {
    if (!syncOn()) return;
    db.query(
      `INSERT INTO sync_state (scope, key, environment, base_rev, dirty, change, conflict)
       VALUES ($scope, $key, $env, 0, 1, 1, NULL)
       ON CONFLICT(scope, key, environment) DO UPDATE SET dirty = 1, change = change + 1`,
    ).run({ $scope: ref.scope, $key: ref.key, $env: environment });
  };

  /** The environments a key has values in: [SHARED] for a shared key, [] for none. Unsorted. */
  const rowsOf = (ref: SecretRef): string[] =>
    db
      .query<{ environment: string }, { $scope: string; $key: string }>(
        "SELECT environment FROM secrets WHERE scope = $scope AND key = $key",
      )
      .all({ $scope: ref.scope, $key: ref.key })
      .map((r) => r.environment);

  const label = (ref: SecretRef): string => `${ref.scope}/${ref.key}`;

  /** Spec §4.1: shared or per-environment, never both. Checked inside the writer's transaction. */
  const checkMode = (ref: SecretRef, environment: string): void => {
    const existing = rowsOf(ref);
    if (existing.length === 0) return;
    const shared = existing.includes(SHARED);
    if (environment === SHARED && !shared) {
      throw new KeyModeError(
        `${label(ref)} has a value per environment, so it has no single value to set. Set one environment's value with --env, or replace them all with --shared.`,
        "per-environment",
      );
    }
    if (environment !== SHARED && shared) {
      throw new KeyModeError(
        `${label(ref)} has one value for every environment. Give it a value per environment first.`,
        "shared",
      );
    }
  };

  const writeSecret = (ref: SecretRef, value: string, environment: string = SHARED): void => {
    const { ciphertext, nonce } = encrypt(value, dataKey);
    const ts = now();
    db.query(
      `INSERT INTO secrets (scope, key, value_ciphertext, nonce, environment, created_at, updated_at)
       VALUES ($scope, $key, $ct, $nonce, $env, $ts, $ts)
       ON CONFLICT(scope, key, environment) DO UPDATE SET
         value_ciphertext = excluded.value_ciphertext,
         nonce            = excluded.nonce,
         updated_at       = excluded.updated_at`,
    ).run({ $scope: ref.scope, $key: ref.key, $ct: ciphertext, $nonce: nonce, $env: environment, $ts: ts });
  };

  /** Every value of the key, or only the one in `environment`. */
  const deleteSecret = (ref: SecretRef, environment?: string): boolean =>
    environment === undefined
      ? db.query("DELETE FROM secrets WHERE scope = $scope AND key = $key").run({ $scope: ref.scope, $key: ref.key })
          .changes > 0
      : db
          .query("DELETE FROM secrets WHERE scope = $scope AND key = $key AND environment = $env")
          .run({ $scope: ref.scope, $key: ref.key, $env: environment }).changes > 0;

  const updatedAt = (ref: SecretRef, environment: string): number =>
    db
      .query<{ updated_at: number }, { $scope: string; $key: string; $env: string }>(
        "SELECT updated_at FROM secrets WHERE scope = $scope AND key = $key AND environment = $env",
      )
      .get({ $scope: ref.scope, $key: ref.key, $env: environment })?.updated_at ?? 0;

  const readValue = (ref: SecretRef, environment: string): string | null => {
    const row = db
      .query<{ value_ciphertext: Uint8Array; nonce: Uint8Array }, { $scope: string; $key: string; $env: string }>(
        "SELECT value_ciphertext, nonce FROM secrets WHERE scope = $scope AND key = $key AND environment = $env",
      )
      .get({ $scope: ref.scope, $key: ref.key, $env: environment });
    if (!row) return null;
    return decrypt({ ciphertext: Buffer.from(row.value_ciphertext), nonce: Buffer.from(row.nonce) }, dataKey);
  };

  type SummaryRow = { scope: string; key: string; updated_at: number; envs: string };
  const toSummary = (r: SummaryRow): SecretSummary => {
    const envs = (JSON.parse(r.envs) as string[]).sort();
    return {
      scope: r.scope,
      key: r.key,
      updatedAt: r.updated_at,
      environments: envs.includes(SHARED) ? null : envs,
    };
  };
  const SUMMARY_SELECT = `SELECT scope, key, MAX(updated_at) AS updated_at, json_group_array(environment) AS envs FROM secrets`;

  const syncRefuses = (what: string): void => {
    // Environments and machines spec §11: payload format 1 can't carry an
    // environment, so a synced vault gets environments only with signed,
    // sliced sync. Until then a per-environment value would be pushed as the
    // key's only value, or not at all.
    if (syncOn() && syncFormat() < 2) {
      throw new Error(
        `${what}: this vault syncs in the older sync format, which can't carry environments. ` +
          `Run ${cliName()} sync upgrade to move it to the one that can.`,
      );
    }
  };

  type RawProject = {
    name: string;
    root_path: string;
    package_name: string | null;
    created_at: number;
    environment: string | null;
    env_files: string | null;
  };
  const parseEnvFiles = (text: string | null): Record<string, string | null> => {
    if (text === null) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const out: Record<string, string | null> = {};
      for (const [suffix, name] of Object.entries(parsed)) {
        if (typeof name === "string" || name === null) out[suffix] = name;
      }
      return out;
    } catch {
      return {};
    }
  };
  const toProject = (r: RawProject): ProjectRecord => ({
    name: r.name,
    rootPath: r.root_path,
    packageName: r.package_name,
    createdAt: r.created_at,
    environment: r.environment,
    envFiles: parseEnvFiles(r.env_files),
  });
  /** Rewrites every checkout's env-file map through `change`, for env rename and rm. */
  const rewriteEnvFiles = (change: (name: string | null) => string | null): void => {
    const rows = db
      .query<{ root_path: string; env_files: string }, []>("SELECT root_path, env_files FROM projects WHERE env_files IS NOT NULL")
      .all();
    for (const row of rows) {
      const files = parseEnvFiles(row.env_files);
      for (const suffix of Object.keys(files)) files[suffix] = change(files[suffix]!);
      db.query("UPDATE projects SET env_files = $files WHERE root_path = $root").run({
        $files: JSON.stringify(files),
        $root: row.root_path,
      });
    }
  };

  type RawSyncRow = {
    scope: string;
    key: string;
    environment: string;
    base_rev: number;
    dirty: number;
    change: number;
    counter: number;
    conflict: string | Uint8Array | null;
  };
  const toRow = (r: RawSyncRow): SyncRow => ({
    scope: r.scope,
    key: r.key,
    environment: r.environment,
    counter: r.counter,
    baseRev: r.base_rev,
    dirty: r.dirty === 1,
    change: r.change,
    conflict: r.conflict === null ? null : JSON.parse(typeof r.conflict === "string" ? r.conflict : Buffer.from(r.conflict).toString("utf8")),
  });
  const SYNC_COLUMNS = "scope, key, environment, base_rev, dirty, change, counter, conflict";
  const where = (ref: SyncKey) => ({ $scope: ref.scope, $key: ref.key, $env: ref.environment ?? SHARED });
  const MATCH = "scope = $scope AND key = $key AND environment = $env";

  const sync: SyncTable = {
    enabled: syncOn,
    trackAll() {
      // Immediate, as every read-then-write here: a deferred one that upgrades
      // to a write lock fails at once with SQLITE_BUSY instead of waiting.
      db.transaction(() => {
        db.exec(
          `INSERT INTO sync_state (scope, key, environment, base_rev, dirty, change, conflict)
           SELECT scope, key, environment, 0, 1, 1, NULL FROM secrets WHERE true
           ON CONFLICT(scope, key, environment) DO UPDATE SET dirty = 1, change = change + 1`,
        );
      }).immediate();
    },
    rows() {
      return db
        .query<RawSyncRow, []>(`SELECT ${SYNC_COLUMNS} FROM sync_state ORDER BY scope, key, environment`)
        .all()
        .map(toRow);
    },
    row(ref) {
      const r = db.query<RawSyncRow, ReturnType<typeof where>>(`SELECT ${SYNC_COLUMNS} FROM sync_state WHERE ${MATCH}`).get(where(ref));
      return r ? toRow(r) : null;
    },
    applyRemote(ref, value, rev, expectedChange, counter = 0) {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      const environment = ref.environment ?? SHARED;
      const secret = { scope: ref.scope, key: ref.key };
      // Immediate: the change check and the write must see the same row.
      return db.transaction(() => {
        const current = sync.row(ref);
        if ((current?.change ?? 0) !== expectedChange) return false;
        if (value === null) deleteSecret(secret, environment);
        else {
          // A value in an environment this vault doesn't list yet: the
          // directory that names it may arrive after the value does.
          if (environment !== SHARED) {
            db.query("INSERT OR IGNORE INTO environments (name, created_at) VALUES ($name, $ts)").run({ $name: environment, $ts: now() });
          }
          writeSecret(secret, value, environment);
        }
        db.query(
          `INSERT INTO sync_state (scope, key, environment, base_rev, dirty, change, counter, conflict)
           VALUES ($scope, $key, $env, $rev, 0, 0, $counter, NULL)
           ON CONFLICT(scope, key, environment) DO UPDATE SET base_rev = $rev, dirty = 0, conflict = NULL,
             counter = MAX(counter, $counter)`,
        ).run({ ...where(ref), $rev: rev, $counter: counter });
        record("sync", secret, environment || null);
        return true;
      }).immediate();
    },
    adopt(ref, rev, expectedChange, counter = 0) {
      // One statement: a write that raised `change` meanwhile keeps the row dirty.
      db.query(
        `UPDATE sync_state SET base_rev = $rev, dirty = CASE WHEN change = $change THEN 0 ELSE 1 END,
           counter = MAX(counter, $counter)
         WHERE ${MATCH}`,
      ).run({ ...where(ref), $rev: rev, $change: expectedChange, $counter: counter });
    },
    setConflict(ref, conflict) {
      db.query(`UPDATE sync_state SET conflict = $c, counter = MAX(counter, $counter) WHERE ${MATCH}`).run({
        ...where(ref),
        $c: conflict === null ? null : JSON.stringify(conflict),
        $counter: conflict?.counter ?? 0,
      });
    },
    keepLocal(ref, rev, counter = 0) {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      db.transaction(() => {
        db.query(
          `UPDATE sync_state SET base_rev = $rev, dirty = 1, conflict = NULL, counter = MAX(counter, $counter) WHERE ${MATCH}`,
        ).run({ ...where(ref), $rev: rev, $counter: counter });
        record("sync", { scope: ref.scope, key: ref.key }, ref.environment || null);
      }).immediate();
    },
    rebase(ref, rev, counter = 0) {
      db.query(`UPDATE sync_state SET base_rev = $rev, counter = MAX(counter, $counter) WHERE ${MATCH}`).run({
        ...where(ref),
        $rev: rev,
        $counter: counter,
      });
    },
    applyEnvironments(change, keep) {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      db.transaction(() => {
        const current = db.query<{ name: string }, []>("SELECT name FROM environments").all().map((r) => r.name);
        for (const name of change.add) {
          db.query("INSERT OR IGNORE INTO environments (name, created_at) VALUES ($name, $ts)").run({ $name: name, $ts: now() });
        }
        const busy = (name: string) =>
          db.query("SELECT 1 FROM sync_state WHERE environment = $env AND (dirty = 1 OR conflict IS NOT NULL)").get({ $env: name }) !== null;
        const removing = change.remove.filter((n) => current.includes(n) && !busy(n));
        if (keep) {
          keep(
            removing.flatMap((name) =>
              db
                .query<{ scope: string; key: string }, { $env: string }>("SELECT scope, key FROM secrets WHERE environment = $env")
                .all({ $env: name })
                .map((row) => ({ ...row, environment: name, value: readValue(row, name)! })),
            ),
          );
        }
        for (const name of removing) {
          const rows = db
            .query<{ scope: string; key: string }, { $env: string }>("SELECT scope, key FROM secrets WHERE environment = $env")
            .all({ $env: name });
          for (const row of rows) {
            deleteSecret(row, name);
            record("remove", row, name);
          }
          // The rows stay, clean, so their write counters do: a value set in
          // this environment again later must count past the deletions the
          // other device sent, or that device would refuse it as older.
          db.query("DELETE FROM environments WHERE name = $name").run({ $name: name });
          db.query("UPDATE projects SET environment = NULL WHERE environment = $name").run({ $name: name });
          rewriteEnvFiles((env) => (env === name ? null : env));
        }
      }).immediate();
    },
    clear() {
      db.exec("DELETE FROM sync_state");
    },
  };

  return {
    file: target,
    sync,

    setSecret(ref: SecretRef, value: string, environment: string = SHARED): void {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      db.transaction(() => {
        if (environment !== SHARED) syncRefuses(`Can't set ${label(ref)} in ${environment}`);
        checkMode(ref, environment);
        writeSecret(ref, value, environment);
        touch(ref, environment);
        record("set", ref, environment);
      }).immediate();
    },

    getSecret(ref: SecretRef, environment: string = SHARED): string | null {
      return readValue(ref, environment);
    },

    lookupSecret(ref: SecretRef, environment: string | null): Lookup {
      const envs = rowsOf(ref);
      if (envs.length === 0) return { found: false, reason: "missing" };
      if (envs.includes(SHARED)) {
        return { found: true, value: readValue(ref, SHARED)!, environment: SHARED, updatedAt: updatedAt(ref, SHARED) };
      }
      if (environment !== null && envs.includes(environment)) {
        return { found: true, value: readValue(ref, environment)!, environment, updatedAt: updatedAt(ref, environment) };
      }
      return { found: false, reason: "no-value-here", environment, environments: envs.sort() };
    },

    listSecrets(scope?: string): SecretSummary[] {
      const rows = scope
        ? db
            .query<SummaryRow, { $scope: string }>(`${SUMMARY_SELECT} WHERE scope = $scope GROUP BY scope, key ORDER BY key`)
            .all({ $scope: scope })
        : db.query<SummaryRow, []>(`${SUMMARY_SELECT} GROUP BY scope, key ORDER BY scope, key`).all();
      return rows.map(toSummary);
    },

    describeSecret(ref: SecretRef): SecretSummary | null {
      const row = db
        .query<SummaryRow, { $scope: string; $key: string }>(
          `${SUMMARY_SELECT} WHERE scope = $scope AND key = $key GROUP BY scope, key`,
        )
        .get({ $scope: ref.scope, $key: ref.key });
      return row ? toSummary(row) : null;
    },

    removeSecret(ref: SecretRef, environment?: string): boolean {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      return db.transaction(() => {
        const gone = environment === undefined ? rowsOf(ref) : [environment];
        const removed = deleteSecret(ref, environment);
        // A removal syncs as a deletion; removing nothing changes nothing.
        if (removed) {
          for (const env of gone) touch(ref, env);
          record("remove", ref, environment ?? null);
        }
        return removed;
      }).immediate();
    },

    makePerEnvironment(ref: SecretRef, environments: string[]): void {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      db.transaction(() => {
        syncRefuses(`Can't give ${label(ref)} a value per environment`);
        const value = readValue(ref, SHARED);
        if (value === null) throw new Error(`${label(ref)} has no shared value to copy.`);
        deleteSecret(ref, SHARED);
        touch(ref);
        record("remove", ref, null);
        for (const environment of environments) {
          writeSecret(ref, value, environment);
          touch(ref, environment);
          record("set", ref, environment);
        }
      }).immediate();
    },

    makeShared(ref: SecretRef, value: string, keep?: (replaced: EnvironmentValue[]) => void): void {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      db.transaction(() => {
        const replaced = rowsOf(ref)
          .filter((environment) => environment !== SHARED)
          .sort()
          .map((environment) => ({ ...ref, environment, value: readValue(ref, environment)! }));
        if (replaced.length > 0) keep?.(replaced);
        for (const environment of rowsOf(ref)) {
          if (environment === SHARED) continue;
          deleteSecret(ref, environment);
          touch(ref, environment);
          record("remove", ref, environment);
        }
        writeSecret(ref, value, SHARED);
        touch(ref);
        record("set", ref, null);
      }).immediate();
    },

    setPerEnvironment(ref: SecretRef, values: Record<string, string>): void {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      db.transaction(() => {
        syncRefuses(`Can't give ${label(ref)} a value per environment`);
        for (const environment of rowsOf(ref)) {
          if (environment in values) continue;
          deleteSecret(ref, environment);
          touch(ref, environment);
          record("remove", ref, environment === SHARED ? null : environment);
        }
        for (const [environment, value] of Object.entries(values)) {
          writeSecret(ref, value, environment);
          touch(ref, environment);
          record("set", ref, environment);
        }
      }).immediate();
    },

    listEnvironments(): string[] {
      return db
        .query<{ name: string }, []>("SELECT name FROM environments ORDER BY name")
        .all()
        .map((r) => r.name);
    },

    addEnvironment(name: string): void {
      db.transaction(() => {
        syncRefuses(`Can't add ${name}`);
        db.query("INSERT OR IGNORE INTO environments (name, created_at) VALUES ($name, $ts)").run({
          $name: name,
          $ts: now(),
        });
      }).immediate();
    },

    removeEnvironment(name: string, options: { keep?: (removed: EnvironmentValue[]) => void; onlyIfEmpty?: boolean } = {}): string[] {
      actor.chain(); // spawns ps on first use: never while holding the write lock
      return db.transaction(() => {
        const rows = db
          .query<{ scope: string; key: string }, { $env: string }>(
            "SELECT scope, key FROM secrets WHERE environment = $env ORDER BY scope, key",
          )
          .all({ $env: name });
        if (options.onlyIfEmpty && rows.length > 0) throw new EnvironmentNotEmptyError(rows.map((r) => `${r.scope}/${r.key}`));
        if (rows.length > 0) {
          options.keep?.(rows.map((r) => ({ scope: r.scope, key: r.key, environment: name, value: readValue(r, name)! })));
        }
        for (const row of rows) {
          deleteSecret(row, name);
          touch(row, name);
          record("remove", row, name);
        }
        db.query("DELETE FROM environments WHERE name = $name").run({ $name: name });
        db.query("UPDATE projects SET environment = NULL WHERE environment = $name").run({ $name: name });
        rewriteEnvFiles((env) => (env === name ? null : env));
        return rows.map((r) => `${r.scope}/${r.key}`);
      }).immediate();
    },

    renameEnvironment(from: string, to: string): void {
      db.transaction(() => {
        // Synced, the values move as records do: deleted in `from`, written in `to`.
        const moved = db
          .query<{ scope: string; key: string }, { $env: string }>("SELECT scope, key FROM secrets WHERE environment = $env")
          .all({ $env: from });
        for (const row of moved) {
          touch(row, from);
          touch(row, to);
        }
        db.query("UPDATE environments SET name = $to WHERE name = $from").run({ $from: from, $to: to });
        db.query("UPDATE secrets SET environment = $to WHERE environment = $from").run({ $from: from, $to: to });
        db.query("UPDATE projects SET environment = $to WHERE environment = $from").run({ $from: from, $to: to });
        rewriteEnvFiles((env) => (env === from ? to : env));
      }).immediate();
    },

    setCheckoutEnvironment(rootPath: string, environment: string | null): boolean {
      return (
        db
          .query("UPDATE projects SET environment = $env WHERE root_path = $root")
          .run({ $env: environment, $root: rootPath }).changes > 0
      );
    },

    setEnvFiles(rootPath: string, files: Record<string, string | null>): void {
      db.query("UPDATE projects SET env_files = $files WHERE root_path = $root").run({
        $files: Object.keys(files).length > 0 ? JSON.stringify(files) : null,
        $root: rootPath,
      });
    },

    checkoutFor(dir: string): ProjectRecord | null {
      const r = db
        .query<RawProject, { $dir: string }>(
          `SELECT name, root_path, package_name, created_at, environment, env_files FROM projects
           WHERE $dir = root_path OR substr($dir, 1, length(root_path) + 1) = root_path || '/'
           ORDER BY length(root_path) DESC LIMIT 1`,
        )
        .get({ $dir: dir });
      return r ? toProject(r) : null;
    },

    registerProject(name: string, rootPath: string, packageName: string | null = null): void {
      // One row per folder (checkouts spec §6.1): a second checkout adds a row,
      // and re-running in a folder updates only that folder's row.
      db.query(
        `INSERT INTO projects (name, root_path, package_name, created_at)
         VALUES ($name, $root, $pkg, $ts)
         ON CONFLICT(root_path) DO UPDATE SET
           name         = excluded.name,
           package_name = excluded.package_name`,
      ).run({ $name: name, $root: rootPath, $pkg: packageName, $ts: now() });
    },

    listProjects(): ProjectRecord[] {
      return db
        .query<RawProject, []>(
          "SELECT name, root_path, package_name, created_at, environment, env_files FROM projects ORDER BY name, root_path",
        )
        .all()
        .map(toProject);
    },

    appendAudit: insertAudit,

    record,

    listAudit(filter: number | AuditFilter): AuditRow[] {
      const f = typeof filter === "number" ? { limit: filter } : filter;
      const { where, params } = auditWhere(f);
      return db
        .query<
          {
            id: number;
            ts: number;
            event: AuditAction;
            scope: string;
            key: string;
            pid: number | null;
            process_name: string | null;
            chain: string | null;
            project_name: string | null;
            project_root: string | null;
            environment: string | null;
          },
          Record<string, string | number>
        >(
          `SELECT a.id, a.ts, a.event, a.scope, a.key, a.pid, a.process_name, a.chain, a.environment,
                  p.name AS project_name, p.root_path AS project_root
           FROM audit_log a LEFT JOIN projects p ON p.id = a.project_id
           ${where} ORDER BY a.id DESC LIMIT $limit`,
        )
        .all({ ...params, $limit: f.limit })
        .map((r) => ({
          id: r.id,
          ts: r.ts,
          event: r.event,
          scope: r.scope,
          key: r.key,
          pid: r.pid,
          processName: r.process_name,
          chain: r.chain === null ? null : (JSON.parse(r.chain) as string[]),
          project: r.project_name === null ? null : { name: r.project_name, rootPath: r.project_root! },
          environment: r.environment,
        }));
    },

    auditCounts(filter: Omit<AuditFilter, "limit">): AuditCounts {
      const { where, params } = auditWhere(filter);
      const r = db
        .query<
          { reveals: number | null; app_reads: number | null; processes: number; projects: number; changes: number | null },
          Record<string, string | number>
        >(
          `SELECT
             SUM(a.event = 'reveal') AS reveals,
             SUM(a.event IN ('resolve', 'run')) AS app_reads,
             COUNT(DISTINCT CASE WHEN a.event IN ('resolve', 'run') THEN a.pid END) AS processes,
             COUNT(DISTINCT CASE WHEN a.event IN ('resolve', 'run') THEN p.name END) AS projects,
             SUM(a.event IN ('set', 'remove', 'sync', 'device')) AS changes
           FROM audit_log a LEFT JOIN projects p ON p.id = a.project_id ${where}`,
        )
        .get(params)!;
      return {
        reveals: r.reveals ?? 0,
        appReads: r.app_reads ?? 0,
        processes: r.processes,
        projects: r.projects,
        changes: r.changes ?? 0,
      };
    },

    appReadGroups(filter: AuditFilter): AppReadGroup[] {
      const { where, params } = auditWhere(filter, "a.event IN ('resolve', 'run')");
      return db
        .query<
          { project: string | null; process: string; keys: string; processes: number },
          Record<string, string | number>
        >(
          `SELECT project, process, json_group_array(DISTINCT key) AS keys,
                  COUNT(DISTINCT pid) AS processes
           FROM (
             SELECT p.name AS project, a.key AS key, a.pid AS pid,
                    CASE WHEN a.event = 'run' THEN 'kerstel run' ELSE COALESCE(a.process_name, 'unknown') END AS process
             FROM audit_log a LEFT JOIN projects p ON p.id = a.project_id
             ${where}
           )
           GROUP BY project, process
           ORDER BY COUNT(*) DESC, project, process
           LIMIT $limit`,
        )
        .all({ ...params, $limit: filter.limit })
        .map((r) => ({
          project: r.project,
          process: r.process,
          keys: (JSON.parse(r.keys) as string[]).sort(),
          processes: r.processes,
        }));
    },

    restampAudit(id: number): void {
      db.query("UPDATE audit_log SET ts = $ts WHERE id = $id").run({ $ts: now(), $id: id });
    },

    pruneAudit(before: number): number {
      return db.query("DELETE FROM audit_log WHERE ts < $before").run({ $before: before }).changes;
    },

    getMeta(key: string): string | null {
      const row = db
        .query<{ value: string }, { $key: string }>("SELECT value FROM vault_meta WHERE key = $key")
        .get({ $key: key });
      return row?.value ?? null;
    },

    transaction<T>(work: () => T): T {
      return db.transaction(work).immediate();
    },

    deleteMeta(key: string): void {
      db.query("DELETE FROM vault_meta WHERE key = $key").run({ $key: key });
    },

    setMeta(key: string, value: string): void {
      db.query(
        `INSERT INTO vault_meta (key, value) VALUES ($key, $value)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run({ $key: key, $value: value });
    },

    close(): void {
      db.close();
    },
  };
}
