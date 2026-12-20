import type { Database } from "bun:sqlite";

export const SCHEMA_VERSION = 8;

/**
 * Ordered migrations. Index 0 takes the database from version 0 to version 1.
 * Never edit a shipped migration — append a new one.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT    NOT NULL UNIQUE,
    root_path   TEXT    NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE secrets (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    scope             TEXT    NOT NULL,
    project_id        INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    key               TEXT    NOT NULL,
    value_ciphertext  BLOB    NOT NULL,
    nonce             BLOB    NOT NULL,
    -- Reserved for environments (dev/staging/prod). Unused for now; every row
    -- stores NULL so the column can join the unique index without migration.
    environment       TEXT,
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    UNIQUE(scope, key)
  );

  CREATE INDEX secrets_scope_idx ON secrets(scope);

  CREATE TABLE audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            INTEGER NOT NULL,
    event         TEXT    NOT NULL,
    scope         TEXT    NOT NULL,
    key           TEXT    NOT NULL,
    pid           INTEGER,
    process_name  TEXT,
    project_id    INTEGER REFERENCES projects(id) ON DELETE SET NULL
  );

  CREATE INDEX audit_log_ts_idx ON audit_log(ts DESC);
  `,

  // v2: unencrypted bookkeeping about the vault itself.
  //
  // Holds two rows, neither of them secret:
  //   keychain_backend -- which credential store minted the data key. Without
  //     it, a session where the native backend is unavailable (macOS over SSH
  //     with a locked login keychain) silently falls through to the file
  //     backend, finds no key, and mints a SECOND one -- leaving every existing
  //     secret undecryptable here and anything written here undecryptable
  //     everywhere else.
  //   key_check -- a fixed constant sealed with the data key, so a wrong key is
  //     caught on open rather than on whichever secret is touched first.
  //
  // Deliberately readable without the key: it has to be consulted BEFORE the
  // key is fetched, since its whole job is to decide whether fetching one is
  // safe. See meta.ts.
  `
  CREATE TABLE vault_meta (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
  );
  `,

  // v3: one row per checkout (#13, checkouts spec §6.1).
  //
  // v2 keyed projects on `name`, so a second checkout of one package (a git
  // worktree) replaced the first one's root, and `uninstall` restored only the
  // folder it happened to remember. Now `root_path` is the key and a scope can
  // hold any number of rows. `package_name` tells a second checkout of the same
  // package from an unrelated package whose name slugifies the same.
  //
  // Rebuilt rather than altered: SQLite cannot drop a UNIQUE constraint. The
  // new table is created under another name, filled, and renamed into place
  // AFTER the old one is dropped. Renaming the old table first would rewrite
  // the REFERENCES clauses in `secrets` and `audit_log` to follow it. Every
  // `id` is kept, but migrate() turns foreign keys on, so DROP TABLE's implicit
  // DELETE fires ON DELETE SET NULL: any `secrets.project_id` or
  // `audit_log.project_id` set would be cleared. No code writes either column,
  // so nothing is lost. A v2 vault can hold two rows for one folder (`init --scope a`,
  // then `--scope b`); the newest one per folder is kept.
  `
  CREATE TABLE projects_v3 (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT    NOT NULL,
    root_path     TEXT    NOT NULL UNIQUE,
    package_name  TEXT,
    created_at    INTEGER NOT NULL
  );

  INSERT INTO projects_v3 (id, name, root_path, package_name, created_at)
    SELECT id, name, root_path, NULL, created_at FROM projects p
    WHERE NOT EXISTS (
      SELECT 1 FROM projects q
      WHERE q.root_path = p.root_path
        AND (q.created_at > p.created_at OR (q.created_at = p.created_at AND q.id > p.id))
    );

  DROP TABLE projects;
  ALTER TABLE projects_v3 RENAME TO projects;
  CREATE INDEX projects_name_idx ON projects(name);
  `,

  // v4: sync between devices (sync spec §6.3). One table and no columns on
  // `secrets`, so a vault that never syncs is unchanged. A row exists only
  // once sync is on: `setSecret` and `removeSecret` mark the key dirty and
  // raise `change` in the same transaction as the write, and a push clears
  // `dirty` only if `change` is still what it read.
  `
  CREATE TABLE sync_state (
    scope      TEXT    NOT NULL,
    key        TEXT    NOT NULL,
    base_rev   INTEGER NOT NULL,
    dirty      INTEGER NOT NULL,
    change     INTEGER NOT NULL,
    -- While a conflict is open: the other device's record as JSON, {"rev", "blob"}.
    conflict   BLOB,
    PRIMARY KEY (scope, key)
  );
  `,

  // v5: the audit log learns who asked (audit log spec). WARNING: the daemon
  // and `kerstel run` now write `audit_log.project_id`. Any future rebuild of
  // `projects` (as v3 did) must keep every id, or DROP TABLE's ON DELETE SET
  // NULL clears that column and old rows lose their project. `chain` is the
  // caller's parent process names as JSON text, never a value or a path;
  // the index serves the per-action reads and counts.
  `
  ALTER TABLE audit_log ADD COLUMN chain TEXT;
  CREATE INDEX audit_log_event_ts_idx ON audit_log(event, ts DESC);
  `,

  // v6: environments (environments and machines spec §4.4). A key holds one
  // shared value (environment '') or one value per environment, never both;
  // the store enforces that, since a CHECK cannot see other rows. The unique
  // key becomes (scope, key, environment), and '' rather than NULL marks a
  // shared value, because SQLite never treats two NULLs as equal in a UNIQUE
  // index. Rebuilt rather than altered: SQLite cannot drop UNIQUE(scope, key).
  // Nothing references `secrets`, so dropping it clears no foreign key; every
  // `id` is kept anyway. `projects.environment` is a checkout's `ks env use`,
  // NULL for none. `audit_log.environment` is the environment a value was
  // read or written in, NULL where none applies (a vault with no
  // environments, a keyless row).
  `
  CREATE TABLE secrets_v6 (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    scope             TEXT    NOT NULL,
    project_id        INTEGER REFERENCES projects(id) ON DELETE SET NULL,
    key               TEXT    NOT NULL,
    value_ciphertext  BLOB    NOT NULL,
    nonce             BLOB    NOT NULL,
    environment       TEXT    NOT NULL DEFAULT '',
    created_at        INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    UNIQUE(scope, key, environment)
  );

  INSERT INTO secrets_v6 (id, scope, project_id, key, value_ciphertext, nonce, environment, created_at, updated_at)
    SELECT id, scope, project_id, key, value_ciphertext, nonce, '', created_at, updated_at FROM secrets;

  DROP TABLE secrets;
  ALTER TABLE secrets_v6 RENAME TO secrets;
  CREATE INDEX secrets_scope_idx ON secrets(scope);

  CREATE TABLE environments (
    name        TEXT    PRIMARY KEY,
    created_at  INTEGER NOT NULL
  );

  ALTER TABLE projects ADD COLUMN environment TEXT;
  ALTER TABLE audit_log ADD COLUMN environment TEXT;
  `,
  // 6 -> 7: which environment each `.env.<suffix>` file of a checkout went to
  // when `init` split its values, as a JSON object of suffix to environment
  // name (null for a file the user skipped). `uninstall` restores each file
  // from it, so a file the user renamed (`.env.production` → `live`) gets
  // that environment's value back. NULL where `init` never split anything.
  `
  ALTER TABLE projects ADD COLUMN env_files TEXT;
  `,

  // 7 -> 8: sync rows per environment (environments spec part B). A format-2
  // vault syncs each value of a key on its own, so a row is (scope, key,
  // environment), '' for a shared value, as in `secrets`. `counter` is the
  // highest write counter this device has seen or sent for the value (spec
  // §7.4): a pulled record with a lower one is refused. Format-1 vaults keep
  // using environment '' and never read `counter`.
  `
  CREATE TABLE sync_state_v8 (
    scope        TEXT    NOT NULL,
    key          TEXT    NOT NULL,
    environment  TEXT    NOT NULL DEFAULT '',
    base_rev     INTEGER NOT NULL,
    dirty        INTEGER NOT NULL,
    change       INTEGER NOT NULL,
    counter      INTEGER NOT NULL DEFAULT 0,
    conflict     BLOB,
    PRIMARY KEY (scope, key, environment)
  );
  INSERT INTO sync_state_v8 (scope, key, environment, base_rev, dirty, change, counter, conflict)
    SELECT scope, key, '', base_rev, dirty, change, 0, conflict FROM sync_state;
  DROP TABLE sync_state;
  ALTER TABLE sync_state_v8 RENAME TO sync_state;
  `,
];

export function migrate(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  // Two Kerstel processes legitimately hold the vault at once -- a `daemon
  // serve` resolving for a running app while the user types `kerstel set` in a
  // terminal. WAL lets them read concurrently, but a writer still has to wait
  // for the writer ahead of it, and SQLite's default is to not wait at all:
  // the second writer gets SQLITE_BUSY immediately, surfacing as a failed
  // command for what is a few milliseconds of contention. Wait instead.
  db.exec("PRAGMA busy_timeout = 5000");

  const row = db.query<{ user_version: number }, []>("PRAGMA user_version").get();
  const current = row?.user_version ?? 0;

  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    })();
  }
}
