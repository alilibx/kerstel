import { openContext } from "../context";
import { machineRefusesCommand } from "../sync/machine";
import { currentDir } from "../current-dir";
import { DEFAULT_ENVIRONMENT, describeSource, environmentFor, environmentNameProblem, isMachineVault } from "../environment";
import { detectProject } from "../init/detect";
import { deriveScope } from "../init/project-name";
import { createBackup } from "../init/backup";
import { bold, dim, fail, info, ok } from "../output";
import { cliName } from "../ui/cli-name";
import { canonicalRoot } from "../vault/projects";
import { EnvironmentNotEmptyError } from "../vault/store";

/**
 * `ks env`: the vault's environments, and which one this folder uses.
 * Environments and machines spec §4.
 */

const USAGE = `Usage:
  ${cliName()} env                         List environments, and the one this folder uses
  ${cliName()} env add <name>...           Add environments
  ${cliName()} env rm <name> [--force]     Remove an environment
  ${cliName()} env rename <old> <new>      Rename an environment
  ${cliName()} env use <name> | --reset    Pick the environment for this project's checkout`;

export async function envCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
    case "ls":
    case "list":
      return await listEnvironments();
    case "add":
      return await addEnvironments(rest);
    case "rm":
    case "remove":
      return await removeEnvironment(rest);
    case "rename":
      return await renameEnvironment(rest);
    case "use":
      return await useEnvironment(rest);
    case "--help":
    case "-h":
    case "help":
      console.log(USAGE);
      return 0;
    default:
      fail(`Unknown env command "${sub}".`);
      console.log(USAGE);
      return 2;
  }
}

async function listEnvironments(): Promise<number> {
  const ctx = await openContext();
  try {
    const environments = ctx.vault.listEnvironments();
    if (environments.length === 0) {
      info(`No environments. Every key has one value. Add one with: ${cliName()} env add prod`);
      return 0;
    }
    const choice = environmentFor(ctx.vault);
    const current = choice.ok && choice.environment !== null ? choice.environment : null;
    const counts = new Map<string, number>();
    for (const secret of ctx.vault.listSecrets()) {
      for (const environment of secret.environments ?? []) counts.set(environment, (counts.get(environment) ?? 0) + 1);
    }
    for (const environment of environments) {
      const values = counts.get(environment) ?? 0;
      const marker = environment === current ? bold("● ") : "  ";
      console.log(`${marker}${environment === current ? bold(environment) : environment}  ${dim(`${values} per-environment value${values === 1 ? "" : "s"}`)}`);
    }
    console.log("");
    if (!choice.ok) fail(choice.message);
    else if (choice.environment !== null) info(`This folder uses ${bold(choice.environment)}, ${describeSource(choice)}.`);
    else info(`Nothing picks an environment here, and there is no ${DEFAULT_ENVIRONMENT}. Keys with a value per environment need --env, KERSTEL_ENV or ${cliName()} env use.`);
    return choice.ok ? 0 : 1;
  } finally {
    ctx.vault.close();
  }
}

async function addEnvironments(names: string[]): Promise<number> {
  if (names.length === 0) {
    fail(`Usage: ${cliName()} env add <name>...`);
    return 2;
  }
  for (const name of names) {
    const problem = environmentNameProblem(name);
    if (problem) {
      fail(problem);
      return 2;
    }
  }
  const ctx = await openContext();
  try {
    const refused = machineRefusesCommand(ctx.vault, "ks env add");
    if (refused) {
      fail(refused);
      return 1;
    }
    const before = new Set(ctx.vault.listEnvironments());
    // Spec §4.1: the first environment brings the default with it, so code
    // on your devices always has one to read without anyone picking.
    const adding = [...new Set(before.size === 0 && !names.includes(DEFAULT_ENVIRONMENT) ? [DEFAULT_ENVIRONMENT, ...names] : names)];
    const fresh = adding.filter((name) => !before.has(name));
    if (fresh.length === 0) {
      info(`${names.join(", ")} already ${names.length === 1 ? "exists" : "exist"}.`);
      return 0;
    }
    try {
      ctx.vault.transaction(() => {
        for (const name of fresh) ctx.vault.addEnvironment(name);
      });
    } catch (error) {
      fail((error as Error).message);
      return 1;
    }
    for (const name of fresh) ok(`Added ${bold(name)}`);
    if (before.size === 0 && fresh.includes(DEFAULT_ENVIRONMENT) && !names.includes(DEFAULT_ENVIRONMENT)) {
      info(`Your devices use ${DEFAULT_ENVIRONMENT} unless you pick another: ${cliName()} env use <name>, or --env <name> on run and exec.`);
    }
    info(
      `Every key still has one value for every environment. Give a key a value per environment with: ` +
        `${cliName()} set <scope>/<KEY> --env ${fresh.find((n) => n !== DEFAULT_ENVIRONMENT) ?? fresh[0]} --per-env`,
    );
    return 0;
  } finally {
    ctx.vault.close();
  }
}

async function removeEnvironment(args: string[]): Promise<number> {
  const names = args.filter((a) => !a.startsWith("--"));
  const force = args.includes("--force");
  if (names.length !== 1) {
    fail(`Usage: ${cliName()} env rm <name> [--force]`);
    return 2;
  }
  const name = names[0]!;
  const ctx = await openContext();
  try {
    const refused = machineRefusesCommand(ctx.vault, "ks env rm");
    if (refused) {
      fail(refused);
      return 1;
    }
    if (!ctx.vault.listEnvironments().includes(name)) {
      fail(`There is no ${name} environment.`);
      return 1;
    }
    const refuse = (holding: string[]): number => {
      fail(
        `${plural(holding.length, "key")} ${holding.length === 1 ? "has a value" : "have values"} in ${name}: ` +
          `${holding.join(", ")}. ` +
          `Re-run with --force to remove ${name} and ${holding.length === 1 ? "that value" : "those values"}. ` +
          "They're kept in an encrypted backup.",
      );
      return 1;
    };
    // The check and the backup both happen inside the removal's own write,
    // so a value set in another terminal meanwhile is never lost unsaved.
    let backupDir: string | null = null;
    let removed: string[];
    try {
      removed = ctx.vault.removeEnvironment(name, {
        onlyIfEmpty: !force,
        keep: (values) => {
          backupDir = createBackup({ scope: `environment-${name}`, dataKey: ctx.dataKey, files: [], vault: values }).dir;
        },
      });
    } catch (error) {
      if (error instanceof EnvironmentNotEmptyError) return refuse(error.holding);
      throw error;
    }
    ok(`Removed ${bold(name)}${removed.length > 0 ? ` and ${plural(removed.length, "value")} in it` : ""}`);
    if (backupDir) info(`The values are in the encrypted backup at ${backupDir}.`);
    const orphans = ctx.vault.listSecrets().filter((s) => s.environments !== null && s.environments.length === 0);
    if (orphans.length > 0) info(dim(`${orphans.length} keys no longer have any value.`));
    return 0;
  } finally {
    ctx.vault.close();
  }
}

async function renameEnvironment(args: string[]): Promise<number> {
  const [from, to] = args;
  if (!from || !to || args.length !== 2) {
    fail(`Usage: ${cliName()} env rename <old> <new>`);
    return 2;
  }
  const problem = environmentNameProblem(to);
  if (problem) {
    fail(problem);
    return 2;
  }
  const ctx = await openContext();
  try {
    const refused = machineRefusesCommand(ctx.vault, "ks env rename");
    if (refused) {
      fail(refused);
      return 1;
    }
    const environments = ctx.vault.listEnvironments();
    if (!environments.includes(from)) {
      fail(`There is no ${from} environment.`);
      return 1;
    }
    if (environments.includes(to)) {
      fail(`${to} already exists.`);
      return 1;
    }
    ctx.vault.renameEnvironment(from, to);
    ok(`Renamed ${bold(from)} to ${bold(to)}`);
    if (from === DEFAULT_ENVIRONMENT) {
      info(`Your devices use ${DEFAULT_ENVIRONMENT} by default, and there is none now. Pick one per project with ${cliName()} env use <name>, or add ${DEFAULT_ENVIRONMENT} again.`);
    }
    return 0;
  } finally {
    ctx.vault.close();
  }
}

async function useEnvironment(args: string[]): Promise<number> {
  const reset = args.includes("--reset");
  const names = args.filter((a) => !a.startsWith("--"));
  if (reset ? names.length !== 0 : names.length !== 1) {
    fail(`Usage: ${cliName()} env use <name> | --reset`);
    return 2;
  }
  const cwd = currentDir();
  if (!cwd) {
    fail("This folder no longer exists.");
    return 1;
  }
  const ctx = await openContext();
  try {
    let checkout = ctx.vault.checkoutFor(canonicalRoot(cwd));
    if (!checkout && isMachineVault(ctx.vault) && !reset) {
      // A machine can't run init, which imports values: env use is how a
      // checkout there picks its environment, so it registers this folder.
      const root = canonicalRoot(cwd);
      let scope: string;
      try {
        scope = deriveScope({ packageName: detectProject(root).packageName, rootPath: root }).scope;
      } catch (error) {
        void error;
        fail("Kerstel can't name a project after this folder. Run it from the project's own folder.");
        return 1;
      }
      if (!ctx.vault.listEnvironments().includes(names[0]!)) {
        fail(`This machine has no ${names[0]} environment. It has: ${ctx.vault.listEnvironments().join(", ")}.`);
        return 1;
      }
      ctx.vault.registerProject(scope, root, detectProject(root).packageName);
      checkout = ctx.vault.checkoutFor(root);
    }
    if (!checkout) {
      fail(`This folder isn't inside a project Kerstel knows. Run ${cliName()} init in the project first.`);
      return 1;
    }
    if (reset) {
      ctx.vault.setCheckoutEnvironment(checkout.rootPath, null);
      ok(`${checkout.rootPath} uses the default environment again.`);
      return 0;
    }
    const name = names[0]!;
    if (!ctx.vault.listEnvironments().includes(name)) {
      fail(`There is no ${name} environment. Add it with: ${cliName()} env add ${name}`);
      return 1;
    }
    ctx.vault.setCheckoutEnvironment(checkout.rootPath, name);
    ok(`${checkout.rootPath} uses ${bold(name)}.`);
    info(dim(`--env and ${"KERSTEL_ENV"} still pick another for one command. Undo with: ${cliName()} env use --reset`));
    return 0;
  } finally {
    ctx.vault.close();
  }
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}
