import { readFileSync } from "node:fs";
import { envFileSuffix } from "../environment";
import { parseReference, type SecretRef } from "../reference";
import type { EnvFileInfo } from "./detect";
import { entries, lookup, parseDotenv, type DotenvFile } from "./dotenv-file";

export interface LoadedEnvFile {
  info: EnvFileInfo;
  /** The file's bytes as read. The backup and every diff start from this. */
  original: string;
  file: DotenvFile;
}

export interface CollectedKey {
  key: string;
  /** The winning value: the one from the highest-precedence file. */
  value: string;
  /** The file that supplied it. */
  source: string;
  /** Every file this key appears in, highest precedence first. */
  files: string[];
  /** Lower-precedence files whose value DIFFERS from the winner. */
  conflicts: string[];
  /** Set when the winning value is already a kerstel:// reference. */
  reference: SecretRef | null;
  /**
   * The value in each environment, when the environments `init` maps the
   * files to load different values (spec 2026-12-20 §4.3). Null for a key
   * with one value everywhere, which is stored shared, as `value`.
   */
  environments: Record<string, string> | null;
}

export function loadEnvFiles(files: EnvFileInfo[]): LoadedEnvFile[] {
  return files.map((info) => {
    const original = readFileSync(info.path, "utf8");
    return { info, original, file: parseDotenv(original) };
  });
}

/**
 * Merges every `.env*` file into one key list, highest precedence first.
 *
 * A key defined in several files collapses to ONE vault entry: the value from
 * the highest-precedence file. The other values survive only in the encrypted
 * backup, and `init` warns about every one of them by name -- silently
 * dropping a value the developer wrote would be the single worst thing this
 * wizard could do. `splitByEnvironment` then gives a key a value per
 * environment when the files map to environments that load different values.
 */
export function collectKeys(loaded: LoadedEnvFile[]): CollectedKey[] {
  const byKey = new Map<string, CollectedKey>();

  for (const entry of loaded) {
    for (const pair of entries(entry.file)) {
      // Within one file the LAST assignment wins, which is what lookup() gives.
      const value = lookup(entry.file, pair.key) ?? pair.value;
      const existing = byKey.get(pair.key);

      if (!existing) {
        byKey.set(pair.key, {
          key: pair.key,
          value,
          source: entry.info.name,
          files: [entry.info.name],
          conflicts: [],
          reference: parseReference(value, pair.key),
          environments: null,
        });
        continue;
      }

      // A key assigned twice inside one file is one occurrence of that file.
      if (existing.files.includes(entry.info.name)) continue;
      existing.files.push(entry.info.name);
      if (value !== existing.value) existing.conflicts.push(entry.info.name);
    }
  }

  return [...byKey.values()];
}

/**
 * Which environment each env file suffix maps to (`production` → `prod`), or
 * null for a suffix the user skipped. A skipped file's keys are handled as
 * if there were no environments: its value can still win the shared value.
 */
export type EnvironmentMapping = Map<string, string | null>;

/** One file's value for each key, by file name. */
function fileValues(loaded: LoadedEnvFile[]): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const entry of loaded) {
    const values = new Map<string, string>();
    for (const pair of entries(entry.file)) values.set(pair.key, lookup(entry.file, pair.key) ?? pair.value);
    out.set(entry.info.name, values);
  }
  return out;
}

/**
 * Spec 2026-12-20 §4.3: what each environment would load for each key, the
 * way the frameworks do it: `.env.<env>.local`, then `.env.local`, then
 * `.env.<env>`, then `.env`. `environments` lists every environment to
 * compute, mapped or not (`dev` loads `.env.local` and `.env` even when no
 * `.env.development` exists). A key an environment doesn't load is absent.
 */
export function environmentValues(
  loaded: LoadedEnvFile[],
  mapping: EnvironmentMapping,
  environments: string[],
): Map<string, Map<string, string>> {
  const byFile = fileValues(loaded);
  const rank = (name: string): number => {
    if (name === ".env") return 0;
    if (name === ".env.local") return 2;
    return name.endsWith(".local") ? 3 : 1;
  };
  const out = new Map<string, Map<string, string>>();
  for (const environment of environments) {
    // Highest precedence first; files of equal rank in name order, as detect sorts them.
    const files = loaded
      .map((entry) => entry.info.name)
      .filter((name) => {
        const suffix = envFileSuffix(name);
        return suffix === null || mapping.get(suffix) === environment;
      })
      .sort((a, b) => rank(b) - rank(a) || a.localeCompare(b));
    const values = new Map<string, string>();
    for (const name of files) {
      for (const [key, value] of byFile.get(name)!) if (!values.has(key)) values.set(key, value);
    }
    out.set(environment, values);
  }
  return out;
}

/**
 * Gives each plaintext key that loads differently in two environments a value
 * per environment, and points a key that loads the same everywhere at that
 * one value. Keys only skipped files define keep the shared winner
 * `collectKeys` chose. `conflicts` is recomputed: the files whose value no
 * environment keeps. References are left alone: a reference names where a
 * value is, not the value. Returns the keys that got a value per environment.
 */
export function splitByEnvironment(
  keys: CollectedKey[],
  loaded: LoadedEnvFile[],
  mapping: EnvironmentMapping,
  environments: string[],
): CollectedKey[] {
  if (environments.length < 2) return [];
  const perEnvironment = environmentValues(loaded, mapping, environments);
  const byFile = fileValues(loaded);
  const split: CollectedKey[] = [];
  for (const key of keys) {
    if (key.reference !== null) continue;
    const values: Record<string, string> = {};
    for (const environment of environments) {
      const value = perEnvironment.get(environment)!.get(key.key);
      if (value !== undefined) values[environment] = value;
    }
    const loadedIn = Object.keys(values);
    if (loadedIn.length === 0) continue;
    // A file already migrated holds a reference, not a value: the key keeps
    // the one value `collectKeys` chose, and every file points at it. Every
    // file counts, not only those whose value some environment loads: a
    // reference in `.env` under a `.env.local` override is still one.
    if (key.files.some((name) => parseReference(byFile.get(name)!.get(key.key)!, key.key) !== null)) continue;
    const distinct = new Set(Object.values(values));
    const kept = new Set(distinct);
    if (distinct.size === 1 && loadedIn.length === environments.length) {
      key.value = [...distinct][0]!;
    } else {
      key.environments = values;
      // The value code reads where no environment is picked, for the
      // classifier and the overview's length column.
      key.value = values[environments[0]!] ?? Object.values(values)[0]!;
      split.push(key);
    }
    key.source = key.files.find((name) => kept.has(byFile.get(name)!.get(key.key)!)) ?? key.source;
    key.conflicts = key.files.filter((name) => !kept.has(byFile.get(name)!.get(key.key)!));
  }
  return split;
}
