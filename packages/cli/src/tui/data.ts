import { scanProjectRefs, type ProjectRefs } from "../project-refs";
import { formatReference, type SecretRef } from "../reference";
import { rotationCheck } from "../audit/report";
import type { AuditAction, AuditCounts, AuditRow, Vault } from "../vault/store";
import { machineEndedProblem, noRevealProblem } from "../environment";

/**
 * What the UI reads from and writes to the vault. Terminal UI spec §4.2: the
 * only module that touches `Vault`, and so the only place a value is
 * decrypted, by `reveal`, which records the reveal first.
 */

export interface SecretRow {
  scope: string;
  key: string;
  /** `ks:<scope>/<KEY>`. */
  reference: string;
  updatedAt: number;
}

export interface Loaded {
  secrets: SecretRow[];
  refs: ProjectRefs;
}

export interface AuditView {
  counts: AuditCounts;
  entries: { row: AuditRow; rotate: boolean }[];
  /** Another page exists beyond the rows loaded. */
  more: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export interface UiData {
  load(): Loaded;
  /** Counts over the last 7 days; entries newest first, every retained row; `more` when another page exists. */
  audit(query: { action: AuditAction | null; limit: number }): AuditView;
  /** The value, after writing the `reveal` audit row; null when the secret is gone. */
  reveal(ref: SecretRef): string | null;
  /**
   * Stores the value and returns true, unless `replace` is false and the
   * secret exists: one created elsewhere since the list loaded is never
   * overwritten without the replace question. Then it stores nothing.
   */
  store(ref: SecretRef, value: string, replace: boolean): boolean;
  /** Whether there was a secret to remove. */
  remove(ref: SecretRef): boolean;
}

/** `global` first, then each project scope alphabetically, then keys. Spec §4.4. */
export function sortSecrets(rows: SecretRow[]): SecretRow[] {
  const rank = (scope: string) => (scope === "global" ? 0 : 1);
  return [...rows].sort(
    (a, b) =>
      rank(a.scope) - rank(b.scope) ||
      (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0) ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
  );
}

/**
 * `environment` is the one `ks ui` opened in (environments and machines spec
 * §4.2): a key with a value per environment reveals and stores that
 * environment's value. Null for a vault with no environments.
 */
export function vaultData(vault: Vault, environment: string | null = null): UiData {
  return {
    load() {
      const summaries = vault.listSecrets();
      const secrets = sortSecrets(
        summaries.map((s) => ({
          scope: s.scope,
          key: s.key,
          reference: formatReference(s.scope, s.key),
          updatedAt: s.updatedAt,
        })),
      );
      const refs = scanProjectRefs(vault.listProjects(), new Set(summaries.map((s) => `${s.scope}/${s.key}`)));
      return { secrets, refs };
    },
    audit({ action, limit }) {
      const counts = vault.auditCounts({ since: Date.now() - 7 * DAY_MS });
      // One row more than asked for says whether another page exists.
      const rows = vault.listAudit({ limit: limit + 1, events: action ? [action] : undefined });
      const rotate = rotationCheck(vault);
      return {
        counts,
        entries: rows.slice(0, limit).map((row) => ({ row, rotate: rotate(row) })),
        more: rows.length > limit,
      };
    },
    reveal(ref) {
      // Shown as the UI's status line: the message names no value.
      const refused = noRevealProblem(vault) ?? machineEndedProblem(vault);
      if (refused) throw new Error(refused);
      if (!vault.lookupSecret(ref, environment).found) return null;
      // Written before the value is read for display, as `get --reveal` does:
      // a reveal that is not recorded is one the audit log denies happened.
      vault.record("reveal", ref, environment);
      const found = vault.lookupSecret(ref, environment);
      return found.found ? found.value : null;
    },
    store(ref, value, replace) {
      // By name, without decrypting anything.
      const current = vault.describeSecret(ref);
      if (!replace && current) return false;
      // A key with a value per environment gets this environment's value.
      if (current?.environments && environment !== null) vault.setSecret(ref, value, environment);
      else vault.setSecret(ref, value);
      return true;
    },
    remove(ref) {
      return vault.removeSecret(ref);
    },
  };
}
