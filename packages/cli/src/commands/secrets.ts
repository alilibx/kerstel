import { openContext, type CliContext } from "../context";
import { machineRefusal } from "../sync/machine";
import { chooseEnvironment, environmentFor, issueTicket, lookupFailure, machineEndedProblem, noRevealProblem, takeEnvFlag } from "../environment";
import { currentDir } from "../current-dir";
import { vaultPath } from "../paths";
import { readEnvironmentFacts } from "../vault/projects";
import { createBackup } from "../init/backup";
import { renderTable } from "../ui/table";
import { KeyModeError } from "../vault/store";
import { DaemonError, ensureDaemon } from "../daemon/client";
import { valueProblem } from "../secret-value";
import { bold, dim, fail, info, mask, ok, yellow } from "../output";
import { REFERENCE_PROTOCOL, SHORT_PROTOCOL, formatReference, isShorthand, parseReference, type SecretRef } from "../reference";
import { cliName } from "../ui/cli-name";

/**
 * Accepts `scope/KEY`, `ks:scope/KEY`, or `kerstel://scope/KEY`. A typed
 * argument has no variable to name the key, so the shorthand `ks:scope` is
 * refused here; `targetHint` says what to type instead.
 */
export function parseTarget(input: string): SecretRef | null {
  if (input.startsWith(REFERENCE_PROTOCOL) || input.slice(0, SHORT_PROTOCOL.length).toLowerCase() === SHORT_PROTOCOL) {
    return parseReference(input);
  }
  return parseReference(`${SHORT_PROTOCOL}${input}`);
}

/** Extra advice for a target that failed to parse, or "" when there is none. */
export function targetHint(input: string | undefined): string {
  if (input === undefined || !isShorthand(input)) return "";
  return ` ${input} names no key on its own. Add one: ${input}/<KEY>.`;
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c)))).replace(/\n$/, "");
}

/**
 * The value that follows `--value`, or undefined when the flag is absent or
 * the next token is another flag.
 *
 * `args[indexOf("--value") + 1]` alone silently swallows the NEXT FLAG as the
 * secret: `kerstel set global/K --value --reveal` would store the string
 * "--reveal". A value that genuinely starts with `--` has to come in on stdin.
 */
function valueFlag(args: string[]): { present: boolean; value: string | undefined } {
  const index = args.indexOf("--value");
  if (index === -1) return { present: false, value: undefined };
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) return { present: true, value: undefined };
  return { present: true, value: next };
}

export async function setCommand(rawArgs: string[]): Promise<number> {
  const flags = takeEnvFlag(rawArgs);
  if (flags.error) {
    fail(flags.error);
    return 2;
  }
  const args = flags.rest;
  const target = args[0];
  if (!target) {
    fail(`Usage: ${cliName()} set <scope>/<KEY> [--env <name> [--per-env] | --shared]   (pipe the secret on stdin)`);
    return 2;
  }
  const shared = args.includes("--shared");
  const perEnv = args.includes("--per-env");
  if (shared && flags.env !== undefined) {
    fail("--shared sets one value for every environment, so it takes no --env.");
    return 2;
  }
  if (perEnv && flags.env === undefined) {
    fail("--per-env goes with --env <name>: the environment whose value you're setting.");
    return 2;
  }

  const ref = parseTarget(target);
  if (!ref) {
    fail(
      targetHint(target)
        ? `Invalid reference "${target}".${targetHint(target)}`
        : `Invalid reference "${target}". Use a lowercase scope and an ENV_STYLE key, e.g. global/API_KEY.`,
    );
    return 2;
  }

  const flag = valueFlag(args);
  let value: string | undefined;
  if (flag.present) {
    // The value is already in this process's argv, and therefore in the shell
    // history and in `ps` output for every user on the machine. We cannot undo
    // that here -- the only honest thing is to say so. The flag stays because
    // non-interactive scripting needs it.
    console.error(
      "warning: --value puts the secret in your shell history and in `ps` output. " +
        `Pipe it on stdin instead: printf %s "$SECRET" | ${cliName()} set ${ref.scope}/${ref.key}`,
    );
    value = flag.value;
  } else if (process.stdin.isTTY === true) {
    // Reading stdin from a terminal blocks forever with no output, which looks
    // exactly like a hang. Say what to do instead.
    fail(
      `No value supplied. Pipe the secret on stdin, e.g. printf %s "$SECRET" | ${cliName()} set ${ref.scope}/${ref.key}`,
    );
    return 2;
  } else {
    value = await readStdin();
  }

  // Empty, or longer than the daemon could ever serve: refused at the door
  // rather than stored and guaranteed to fail at runtime. See secret-value.ts.
  const problem = valueProblem(value ?? "");
  if (problem || value === undefined) {
    fail(problem ?? "No value supplied.");
    return 2;
  }

  const ctx = await openContext();
  try {
    return storeValue(ctx, ref, value, { env: flags.env, shared, perEnv });
  } finally {
    ctx.vault.close();
  }
}

/** `set`, after the value is read. Environments and machines spec §4.1. */
function storeValue(
  ctx: CliContext,
  ref: SecretRef,
  value: string,
  options: { env?: string; shared: boolean; perEnv: boolean },
): number {
  const { vault } = ctx;
  const reference = formatReference(ref.scope, ref.key);
  const current = vault.describeSecret(ref);
  // Spec §8.3: a machine changes only one environment's value, and only where it may write.
  // A shared value, or --per-env on one, would change what every environment reads.
  const refused = machineRefusal(vault, ctx.dataKey, ref.scope, options.env !== undefined && current?.environments !== null ? options.env : "");
  if (refused) {
    fail(refused);
    return 1;
  }

  if (options.env !== undefined) {
    const environments = vault.listEnvironments();
    if (!environments.includes(options.env)) {
      fail(
        environments.length === 0
          ? `This vault has no environments. Add ${options.env} first: ${cliName()} env add ${options.env}`
          : `There is no ${options.env} environment. It has: ${environments.join(", ")}. Add one with: ${cliName()} env add ${options.env}`,
      );
      return 1;
    }
    try {
      if (current && current.environments === null) {
        if (!options.perEnv) {
          fail(
            `${reference} has one value for every environment. To give it a value per environment, add --per-env: ` +
              `its current value stays the value in ${listOthers(environments, options.env)}, and ${options.env} gets the new one.`,
          );
          return 1;
        }
        vault.transaction(() => {
          vault.makePerEnvironment(ref, environments.filter((e) => e !== options.env));
          vault.setSecret(ref, value, options.env);
        });
        ok(`Stored ${bold(reference)} in ${bold(options.env)}`);
        info(`${reference} now has a value per environment. The others kept its old value.`);
        return 0;
      }
      vault.setSecret(ref, value, options.env);
    } catch (error) {
      fail((error as Error).message);
      return 1;
    }
    ok(`Stored ${bold(reference)} in ${bold(options.env)}`);
    const missing = environments.filter((e) => e !== options.env && !(current?.environments ?? []).includes(e));
    if (missing.length > 0) {
      info(`It has no value in ${missing.join(", ")} yet, and code there won't fall back to this one.`);
    }
    return 0;
  }

  if (current && current.environments !== null) {
    if (!options.shared) {
      fail(
        `${reference} has a value per environment (${current.environments.join(", ")}). ` +
          `Set one with --env <name>, or replace them all with one value for every environment with --shared.`,
      );
      return 1;
    }
    // The values being replaced go to the encrypted backup, as with init and
    // move. They are read inside the write, so one set meanwhile is not missed.
    const saved: { dir?: string } = {};
    vault.makeShared(ref, value, (old) => {
      saved.dir = createBackup({ scope: ref.scope, dataKey: ctx.dataKey, files: [], vault: old }).dir;
    });
    ok(`Stored ${bold(reference)} for every environment`);
    if (saved.dir) info(`The per-environment values it replaced are in the encrypted backup at ${saved.dir}.`);
    return 0;
  }

  try {
    vault.setSecret(ref, value);
  } catch (error) {
    if (error instanceof KeyModeError) {
      fail(error.message);
      return 1;
    }
    throw error;
  }
  ok(`Stored ${bold(reference)}`);
  return 0;
}

function listOthers(environments: string[], except: string): string {
  const others = environments.filter((e) => e !== except);
  return others.length === 0 ? "no other environment" : others.join(", ");
}

export async function getCommand(rawArgs: string[]): Promise<number> {
  const flags = takeEnvFlag(rawArgs);
  if (flags.error) {
    fail(flags.error);
    return 2;
  }
  const args = flags.rest;
  const target = args[0];
  if (!target) {
    fail(`Usage: ${cliName()} get <scope>/<KEY> [--env <name>] [--reveal]`);
    return 2;
  }

  const ref = parseTarget(target);
  if (!ref) {
    fail(`Invalid reference "${target}".${targetHint(target)}`);
    return 2;
  }

  const ctx = await openContext();
  try {
    const choice = environmentFor(ctx.vault, { flag: flags.env });
    if (!choice.ok) {
      fail(choice.message);
      return 1;
    }
    const found = ctx.vault.lookupSecret(ref, choice.environment);
    if (!found.found) {
      fail(lookupFailure(ref, found));
      return 1;
    }
    if (args.includes("--reveal")) {
      const refused = noRevealProblem(ctx.vault) ?? machineEndedProblem(ctx.vault);
      if (refused) {
        fail(refused);
        return 1;
      }
      // This is one of only two places a plaintext value leaves the vault
      // without passing through the daemon (the other is `run`), so the audit
      // row the daemon would have written has to be written here. A reveal
      // that is not recorded is a reveal the audit log denies happened.
      ctx.vault.record("reveal", ref, choice.environment);
      console.log(found.value);
    } else {
      const where = found.environment ? `the ${found.environment} value; ` : "";
      console.log(`${mask()}  ${dim(`(${where}pass --reveal to print it)`)}`);
    }
    return 0;
  } finally {
    ctx.vault.close();
  }
}

export async function lsCommand(rawArgs: string[]): Promise<number> {
  const flags = takeEnvFlag(rawArgs);
  if (flags.error) {
    fail(flags.error);
    return 2;
  }
  const args = flags.rest;
  const scopeIndex = args.indexOf("--scope");
  const scope = scopeIndex !== -1 ? args[scopeIndex + 1] : undefined;

  const ctx = await openContext();
  try {
    const secrets = ctx.vault.listSecrets(scope);
    const environments = ctx.vault.listEnvironments();
    if (flags.env !== undefined && !environments.includes(flags.env)) {
      fail(`There is no ${flags.env} environment.${environments.length > 0 ? ` It has: ${environments.join(", ")}.` : ""}`);
      return 1;
    }
    if (args.includes("--json")) {
      // For programs such as Kerstel Terminal. References, times and which
      // environments have a value, never a value. `environments` is null for
      // a key with one value for every environment.
      const rows = flags.env === undefined ? secrets : secrets.filter((s) => s.environments === null || s.environments.includes(flags.env!));
      console.log(
        JSON.stringify(
          rows.map((s) => ({
            scope: s.scope,
            key: s.key,
            reference: formatReference(s.scope, s.key),
            updatedAt: s.updatedAt,
            environments: s.environments,
          })),
        ),
      );
      return 0;
    }
    if (secrets.length === 0) {
      info(scope ? `No secrets in scope "${scope}".` : `No secrets stored yet. Add one with \`${cliName()} set\`.`);
      return 0;
    }
    if (environments.length === 0) {
      for (const secret of secrets) {
        console.log(`${formatReference(secret.scope, secret.key)}  ${dim(new Date(secret.updatedAt).toISOString())}`);
      }
      return 0;
    }

    // Spec §4.1: a column per environment. No value is printed.
    const columns = flags.env === undefined ? environments : [flags.env];
    const cell = (secret: (typeof secrets)[number], environment: string): string =>
      secret.environments === null ? dim("shared") : secret.environments.includes(environment) ? "·" : yellow("missing");
    const rows = [
      ["", ...columns].map((h) => dim(h)),
      ...secrets.map((secret) => [formatReference(secret.scope, secret.key), ...columns.map((e) => cell(secret, e))]),
    ];
    for (const line of renderTable(rows)) console.log(line);
    const missing = secrets.filter((s) => s.environments !== null && columns.some((e) => !s.environments!.includes(e)));
    if (missing.length > 0) {
      console.log("");
      info(
        `${missing.length} key${missing.length === 1 ? " is" : "s are"} missing a value. Code in that environment ` +
          `fails to read ${missing.length === 1 ? "it" : "them"}, and never falls back. Set one with ${cliName()} set <scope>/<KEY> --env <name>.`,
      );
    }
    return 0;
  } finally {
    ctx.vault.close();
  }
}

export async function rmCommand(rawArgs: string[]): Promise<number> {
  const flags = takeEnvFlag(rawArgs);
  if (flags.error) {
    fail(flags.error);
    return 2;
  }
  const args = flags.rest;
  const target = args[0];
  if (!target) {
    fail(`Usage: ${cliName()} rm <scope>/<KEY> [--env <name>] --yes`);
    return 2;
  }

  const ref = parseTarget(target);
  if (!ref) {
    fail(`Invalid reference "${target}".${targetHint(target)}`);
    return 2;
  }
  const reference = formatReference(ref.scope, ref.key);
  if (!args.includes("--yes")) {
    fail(
      `Deleting a secret cannot be undone. Re-run with --yes to remove ${reference}` +
        `${flags.env === undefined ? "" : ` in ${flags.env}`}.`,
    );
    return 2;
  }

  const ctx = await openContext();
  try {
    const current = ctx.vault.describeSecret(ref);
    const refused = machineRefusal(ctx.vault, ctx.dataKey, ref.scope, flags.env ?? (current?.environments === null ? "" : null));
    if (refused) {
      fail(refused);
      return 1;
    }
    if (flags.env !== undefined) {
      if (current?.environments === null) {
        fail(`${reference} has one value for every environment, so there is no ${flags.env} value to remove on its own. Remove it everywhere without --env.`);
        return 1;
      }
      if (!ctx.vault.removeSecret(ref, flags.env)) {
        fail(current ? `${reference} has no value in ${flags.env}.` : `No secret at ${reference}`);
        return 1;
      }
      ok(`Removed ${reference} in ${flags.env}`);
      return 0;
    }
    if (!ctx.vault.removeSecret(ref)) {
      fail(`No secret at ${reference}`);
      return 1;
    }
    ok(`Removed ${reference}${current?.environments && current.environments.length > 1 ? " in every environment" : ""}`);
    return 0;
  } finally {
    ctx.vault.close();
  }
}

/**
 * Prints one resolved value.
 *
 * Deliberately goes THROUGH the daemon rather than opening the vault directly,
 * which is what every other command here does. Two things follow from that, and
 * both are the point:
 *
 *  - it is the command that gives `ensureDaemon` a real caller, so a machine
 *    with no daemon running starts one on first use, as spec §7 promises;
 *  - the daemon writes an `audit_log` row for every resolution it serves, so
 *    this command -- which prints plaintext to a terminal -- is audited without
 *    a second, parallel audit path that could drift from the daemon's.
 */
export async function resolveCommand(rawArgs: string[]): Promise<number> {
  const flags = takeEnvFlag(rawArgs);
  if (flags.error) {
    fail(flags.error);
    return 2;
  }
  const args = flags.rest;
  const target = args[0];
  const ref = target ? parseTarget(target) : null;
  if (!ref) {
    fail(`Usage: ${cliName()} resolve ks:<scope>/<KEY> [--env <name>].${targetHint(target)}`);
    return 2;
  }

  // The CLI picks the environment, as for run and exec, and hands the daemon
  // a ticket for it: the daemon has no flag or shell setting to read. Read
  // without the data key, which only the daemon needs here.
  const choice = chooseEnvironment({ flag: flags.env, env: process.env, ...readEnvironmentFacts(vaultPath(), currentDir()) });
  if (!choice.ok) {
    fail(choice.message);
    return 1;
  }
  const ticket = choice.environment === null ? undefined : issueTicket(choice.environment);

  let client;
  try {
    client = await ensureDaemon();
  } catch (error) {
    fail((error as Error).message);
    return 1;
  }

  try {
    console.log(await client.resolve(ref.scope, ref.key, { processName: "kerstel", purpose: "reveal", ticket }));
    return 0;
  } catch (error) {
    if (error instanceof DaemonError && error.code === "not_found") {
      fail(error.message);
      return 1;
    }
    fail((error as Error).message);
    return 1;
  } finally {
    client.close();
  }
}
