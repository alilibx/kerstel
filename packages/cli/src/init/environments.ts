import { DEFAULT_ENVIRONMENT, envFileSuffix, environmentNameProblem, suggestEnvironmentName } from "../environment";
import { dim, info, yellow } from "../output";
import { cliName } from "../ui/cli-name";
import { step } from "../ui/steps";
import { renderTable } from "../ui/table";
import { splitByEnvironment, type CollectedKey, type EnvironmentMapping, type LoadedEnvFile } from "./collect";
import type { Prompter } from "./prompts";

/** What `init` decided about environments: which file goes where. */
export interface EnvironmentPlan {
  mapping: EnvironmentMapping;
  /** Every environment the values are computed for, the default first. */
  environments: string[];
  /** The ones the vault doesn't have yet. `init` adds them when it applies. */
  added: string[];
}

/** The part of a package run this step reads. */
export interface EnvironmentRun {
  label: string;
  loaded: LoadedEnvFile[];
  keys: CollectedKey[];
}

/** The default environment, then every mapped one, in name order. */
function environmentList(mapping: EnvironmentMapping): string[] {
  const mapped = [...new Set([...mapping.values()].filter((name): name is string => name !== null))].sort();
  return [DEFAULT_ENVIRONMENT, ...mapped.filter((name) => name !== DEFAULT_ENVIRONMENT)];
}

/** The keys that would get a value per environment under `mapping`, by package. Changes nothing. */
function wouldSplit(runs: EnvironmentRun[], mapping: EnvironmentMapping): { run: EnvironmentRun; keys: string[] }[] {
  const environments = environmentList(mapping);
  return runs
    .map((run) => {
      const copies = run.keys.map((key) => ({ ...key, files: [...key.files], conflicts: [...key.conflicts] }));
      return { run, keys: splitByEnvironment(copies, run.loaded, mapping, environments).map((key) => key.key) };
    })
    .filter((entry) => entry.keys.length > 0);
}

function labelled(label: string, text: string): string {
  return label ? `${label}: ${text}` : text;
}

/**
 * Environments and machines spec §4.3: when `.env.<name>` files load values
 * that differ from what the other environments load, offer to keep a value
 * per environment. Suggests a name per suffix (`production` → `prod`, an
 * environment the vault already has, else the suffix as written), shows the
 * mapping, and lets the user rename or skip files. Null when every key loads
 * the same everywhere, when the user says no, or when the vault syncs:
 * then each key keeps one value, as it would without environments.
 */
export async function planEnvironments(
  runs: EnvironmentRun[],
  facts: { environments: string[]; syncs: boolean },
  options: { noEnvironments: boolean },
  prompter: Prompter,
): Promise<EnvironmentPlan | null> {
  const filesBySuffix = new Map<string, string[]>();
  for (const run of runs) {
    for (const entry of run.loaded) {
      const suffix = envFileSuffix(entry.info.name);
      if (suffix === null) continue;
      filesBySuffix.set(suffix, [...(filesBySuffix.get(suffix) ?? []), labelled(run.label, entry.info.name)]);
    }
  }
  if (filesBySuffix.size === 0) return null;

  const mapping: EnvironmentMapping = new Map();
  const unnamed: string[] = [];
  for (const suffix of [...filesBySuffix.keys()].sort()) {
    const name = suggestEnvironmentName(suffix, facts.environments);
    mapping.set(suffix, name);
    if (name === null) unnamed.push(...filesBySuffix.get(suffix)!);
  }

  // A suffix no environment can be named after still counts here, under a
  // stand-in name, so its differing values reach the prompt, where the user
  // can name it. `#` keeps the stand-in from matching a real environment.
  const probe: EnvironmentMapping = new Map(
    [...mapping].map(([suffix, name]) => [suffix, name ?? `#${suffix}`]),
  );
  const split = wouldSplit(runs, probe);
  if (split.length === 0) return null;
  const count = split.reduce((n, entry) => n + entry.keys.length, 0);
  const differing = `${count === 1 ? "1 key loads" : `${count} keys load`} a different value per environment`;

  if (options.noEnvironments) {
    info(`${differing}. --no-environments keeps one value per key: the highest-precedence file's.`);
    return null;
  }
  if (facts.syncs) {
    console.log(
      yellow(
        `!  ${differing}, but this vault syncs in the older sync format, which can't carry environments. ` +
          `Kerstel keeps one value per key, the highest-precedence file's. To keep a value per environment, run ${cliName()} sync upgrade, then ${cliName()} init again.`,
      ),
    );
    return null;
  }

  const show = (title: string): void => {
    const rows = [...mapping].map(([suffix, name]) => [
      filesBySuffix.get(suffix)!.join(", "),
      name === null ? dim("skipped: one value per key, as without environments") : `→ ${name}`,
    ]);
    step(title, [
      ...renderTable([...rows, [dim(".env, .env.local"), dim("→ every environment")]], { indent: 2 }),
      "",
      ...split.map((entry) => `  ${labelled(entry.run.label, entry.keys.join(", "))}`),
      dim(
        "  Every file will point at the same references, so the files no longer hold what differs: " +
          "Kerstel picks each value by environment.",
      ),
    ]);
  };

  show(`${differing}. Kerstel can keep a value per environment:`);
  if (unnamed.length > 0) {
    console.log(yellow(`!  ${unnamed.join(", ")} can't name an environment as written, so ${unnamed.length === 1 ? "it is" : "they are"} skipped. Choose a name below to use ${unnamed.length === 1 ? "it" : "them"}.`));
  }

  const answer = await prompter.select(
    "Keep a value per environment?",
    [
      { value: "yes", label: "Yes, use these environments" },
      { value: "rename", label: "Rename or skip some" },
      { value: "no", label: "No, keep one value per key", hint: "the highest-precedence file's" },
    ],
    "yes",
  );
  if (answer === "no") return null;
  if (answer === "yes" && wouldSplit(runs, mapping).length === 0) {
    info("Only the skipped files differ, so each key keeps one value. To give them an environment, run init again and choose \"Rename or skip some\".");
    return null;
  }

  if (answer === "rename") {
    for (const suffix of mapping.keys()) {
      for (;;) {
        const typed = (
          await prompter.text(`${filesBySuffix.get(suffix)!.join(", ")} → which environment? Leave empty to skip.`, {
            initial: mapping.get(suffix) ?? "",
          })
        ).trim();
        if (typed === "") {
          mapping.set(suffix, null);
          break;
        }
        const problem = environmentNameProblem(typed);
        if (problem === null) {
          mapping.set(suffix, typed);
          break;
        }
        console.log(yellow(`!  ${problem}`));
      }
    }
    if (wouldSplit(runs, mapping).length === 0) {
      info("With those choices every key loads the same value everywhere, so each keeps one value.");
      return null;
    }
    show("Kerstel will keep a value per environment:");
  }

  const environments = environmentList(mapping);
  const known = new Set(facts.environments);
  return { mapping, environments, added: environments.filter((name) => !known.has(name)) };
}

/** Splits every package's keys by the plan. Call once, after `planEnvironments`. */
export function applyEnvironmentPlan(runs: EnvironmentRun[], plan: EnvironmentPlan): void {
  for (const run of runs) splitByEnvironment(run.keys, run.loaded, plan.mapping, plan.environments);
}

/** The outro's line about environments. */
export function environmentsClosing(plan: EnvironmentPlan): string {
  const others = plan.environments.filter((name) => name !== DEFAULT_ENVIRONMENT);
  const example = others[0] ?? DEFAULT_ENVIRONMENT;
  return (
    `Values that differ are kept per environment (${plan.environments.join(", ")}), and code reads ` +
    `${DEFAULT_ENVIRONMENT} until you pick another: ${cliName()} env use ${example} in a checkout, ` +
    `or KERSTEL_ENV=${example} on a deploy host.`
  );
}

/**
 * Where the plan put each of a package's `.env.<suffix>` files, for
 * `Vault.setEnvFiles`: `uninstall` restores each file from it.
 */
export function envFilesOf(loaded: LoadedEnvFile[], plan: EnvironmentPlan): Record<string, string | null> {
  const files: Record<string, string | null> = {};
  for (const entry of loaded) {
    const suffix = envFileSuffix(entry.info.name);
    if (suffix !== null && plan.mapping.has(suffix)) files[suffix] = plan.mapping.get(suffix) ?? null;
  }
  return files;
}
