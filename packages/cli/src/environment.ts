import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentDir } from "./current-dir";
import { ensureHome, kerstelHome } from "./paths";
import { formatReference, type SecretRef } from "./reference";
import { cliName } from "./ui/cli-name";
import { canonicalRoot } from "./vault/projects";
import type { Lookup, Vault } from "./vault/store";
import { entryOf, parseAccessList, type SignedAccessList } from "../../server/src/access-list";
import { SYNC_META } from "./sync/state";

/**
 * Environments: which value of a per-environment key code reads. Environments
 * and machines spec §4.
 *
 * A reference never names an environment. Where the code runs decides it, in
 * this order (§4.2):
 *
 *   1. `--env <name>` on the command;
 *   2. the environment of the `kerstel exec` or `kerstel run` this process was
 *      started under, carried in a ticket (below);
 *   3. `KERSTEL_ENV` in the shell's environment;
 *   4. the checkout's `ks env use`;
 *   5. the default, `dev`.
 *
 * The ticket outranks KERSTEL_ENV so that `ks run --env staging -- npm run
 * dev` stays in staging through every wired script it starts, even in a shell
 * that exports KERSTEL_ENV=dev.
 */

/** The environment your devices use unless something picks another. */
export const DEFAULT_ENVIRONMENT = "dev";

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isEnvironmentName(name: string): boolean {
  return NAME_RE.test(name);
}

export function environmentNameProblem(name: string): string | null {
  if (isEnvironmentName(name)) return null;
  return `"${name}" is not an environment name. Use lowercase letters, digits and -, up to 32 characters, such as staging.`;
}

/** The variable that carries the ticket. Never set by hand: `exec` and `run` write it. */
export const TICKET_VARIABLE = "KERSTEL_ENV_TICKET";

/** The shell setting. Ignored when a project's env file names it, like every KERSTEL_* setting. */
export const ENV_VARIABLE = "KERSTEL_ENV";

const TICKET_INFO = "kerstel env-ticket v1\0";
const TICKET_KEY_BYTES = 32;

export function ticketKeyPath(): string {
  return join(kerstelHome(), "env-ticket.key");
}

/**
 * The key that MACs tickets, created on first use. It sits in the 0700 home
 * at 0600, so a project's files can't forge a ticket: a cloned repository
 * whose `.env` says `KERSTEL_ENV_TICKET=prod.<anything>` names an environment
 * Kerstel never issued, and the read fails rather than picking prod.
 */
function ticketKey(create: boolean): Buffer | null {
  const file = ticketKeyPath();
  try {
    if (process.platform !== "win32") chmodSync(file, 0o600);
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64url");
    if (key.length === TICKET_KEY_BYTES) return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!create) return null;
  ensureHome();
  try {
    // Exclusive create: two processes minting at once keep the first key, and
    // the loser reads it back below instead of overwriting it, which would
    // invalidate a ticket the winner has already handed out.
    writeFileSync(file, randomBytes(TICKET_KEY_BYTES).toString("base64url"), { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return ticketKey(false);
}

function mac(key: Buffer, environment: string): string {
  return createHmac("sha256", key).update(TICKET_INFO + environment).digest("base64url").slice(0, 32);
}

/** `<environment>.<mac>`, for the environment of a process `exec` or `run` starts. */
export function issueTicket(environment: string): string {
  return `${environment}.${mac(ticketKey(true)!, environment)}`;
}

export type TicketCheck = { ok: true; environment: string } | { ok: false };

/** The environment a ticket names, if Kerstel issued it on this machine. */
export function checkTicket(ticket: string): TicketCheck {
  const dot = ticket.lastIndexOf(".");
  if (dot <= 0) return { ok: false };
  const environment = ticket.slice(0, dot);
  if (!isEnvironmentName(environment)) return { ok: false };
  const key = ticketKey(false);
  if (!key) return { ok: false };
  const given = Buffer.from(ticket.slice(dot + 1));
  const expected = Buffer.from(mac(key, environment));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false };
  return { ok: true, environment };
}

export function forgedTicketMessage(): string {
  return (
    `${TICKET_VARIABLE} holds an environment Kerstel did not issue on this machine. ` +
    "Something set it by hand, or copied it from another machine. Unset it, and pick an environment with --env."
  );
}

/** Where the environment came from, for messages and `ks env`. */
export type EnvironmentSource = "flag" | "ticket" | "shell" | "checkout" | "default" | "machine";

export type EnvironmentChoice =
  /** The vault has no environments: every value is shared, and none is chosen. */
  | { ok: true; environment: null }
  | { ok: true; environment: string; source: EnvironmentSource; checkout?: string }
  | { ok: false; message: string };

export interface ChooseInput {
  /** `--env`, when given. */
  flag?: string;
  /** The process environment to read the ticket and KERSTEL_ENV from. */
  env: NodeJS.ProcessEnv;
  /** The environments the vault has. */
  environments: string[];
  /** The deepest registered checkout containing the working directory, and its `ks env use`. */
  checkout?: { rootPath: string; environment: string | null } | null;
  /**
   * This device is a machine (spec §8.3). Its environments are the ones it
   * was granted, and with nothing picked it uses its only one, never `dev`.
   */
  machine?: boolean;
}

/**
 * Picks the environment code runs in (spec §4.2). Never reads NODE_ENV, and
 * never reads anything a project's files could set: KERSTEL_ENV named in an
 * env file was already deleted from process.env by project-env.ts, and a
 * ticket has to carry a MAC only this machine can make.
 */
export function chooseEnvironment(input: ChooseInput): EnvironmentChoice {
  const known = new Set(input.environments);
  const unknown = (name: string, where: string): EnvironmentChoice => ({
    ok: false,
    message:
      known.size === 0
        ? `${where} asks for the ${name} environment, but this vault has no environments. Add one with: ks env add ${name}`
        : `${where} asks for the ${name} environment, which this vault doesn't have. It has: ${[...known].sort().join(", ")}.`,
  });

  if (input.flag !== undefined) {
    const problem = environmentNameProblem(input.flag);
    if (problem) return { ok: false, message: problem };
    if (!known.has(input.flag)) return unknown(input.flag, "--env");
    return { ok: true, environment: input.flag, source: "flag" };
  }

  const ticket = input.env[TICKET_VARIABLE];
  if (ticket) {
    const checked = checkTicket(ticket);
    if (!checked.ok) return { ok: false, message: forgedTicketMessage() };
    // An environment removed since the run started: say so rather than
    // quietly switching to another one under a running app.
    if (!known.has(checked.environment)) return unknown(checked.environment, "The command that started this process");
    return { ok: true, environment: checked.environment, source: "ticket" };
  }

  if (known.size === 0) return { ok: true, environment: null };

  const shell = input.env[ENV_VARIABLE];
  if (shell) {
    const problem = environmentNameProblem(shell);
    if (problem) return { ok: false, message: `${ENV_VARIABLE}: ${problem}` };
    if (!known.has(shell)) return unknown(shell, ENV_VARIABLE);
    return { ok: true, environment: shell, source: "shell" };
  }

  const picked = input.checkout?.environment;
  if (picked) {
    if (!known.has(picked)) return unknown(picked, `ks env use in ${input.checkout!.rootPath}`);
    return { ok: true, environment: picked, source: "checkout", checkout: input.checkout!.rootPath };
  }

  if (input.machine) {
    if (known.size === 1) return { ok: true, environment: [...known][0]!, source: "machine" };
    return {
      ok: false,
      message:
        `This machine can read more than one environment (${[...known].sort().join(", ")}), and nothing picks one here. ` +
        "Pick one for this checkout with: ks env use <name>",
    };
  }

  // No dev and nothing picked one: no environment, rather than an error, so
  // keys with one value for every environment still read. A per-environment
  // key fails on the read, saying to pass --env (lookupFailure).
  if (!known.has(DEFAULT_ENVIRONMENT)) return { ok: true, environment: null };
  return { ok: true, environment: DEFAULT_ENVIRONMENT, source: "default" };
}

/** "the default", "--env", ... for `ks env` and messages. */
export function describeSource(choice: Extract<EnvironmentChoice, { ok: true; environment: string }>): string {
  switch (choice.source) {
    case "flag":
      return "picked with --env";
    case "ticket":
      return "inherited from the kerstel run or exec that started this shell";
    case "shell":
      return `set by ${ENV_VARIABLE}`;
    case "checkout":
      return `picked with ks env use in ${choice.checkout}`;
    case "default":
      return "the default";
    case "machine":
      return "this machine's only environment";
  }
}

/**
 * Takes `--env <name>` (or `--env=<name>`) out of a command's own arguments,
 * which stop at the first `--`. Returns the rest unchanged.
 */
export function takeEnvFlag(args: string[]): { env?: string; rest: string[]; error?: string } {
  const separator = args.indexOf("--");
  const own = separator === -1 ? args : args.slice(0, separator);
  const tail = separator === -1 ? [] : args.slice(separator);
  const rest: string[] = [];
  let env: string | undefined;
  for (let i = 0; i < own.length; i++) {
    const arg = own[i]!;
    if (arg === "--env") {
      const next = own[i + 1];
      if (next === undefined || next.startsWith("-")) return { rest: args, error: "--env needs an environment name, such as --env staging." };
      env = next;
      i++;
    } else if (arg.startsWith("--env=")) {
      env = arg.slice("--env=".length);
      if (env === "") return { rest: args, error: "--env needs an environment name, such as --env staging." };
    } else {
      rest.push(arg);
    }
  }
  return { env, rest: [...rest, ...tail] };
}

/** The environment code started from `dir` reads in. Spec §4.2. */
export function environmentFor(
  vault: Vault,
  options: { flag?: string; env?: NodeJS.ProcessEnv; cwd?: string | null } = {},
): EnvironmentChoice {
  const cwd = options.cwd === undefined ? currentDir() : options.cwd;
  const checkout = cwd ? vault.checkoutFor(canonicalRoot(cwd)) : null;
  return chooseEnvironment({
    flag: options.flag,
    env: options.env ?? process.env,
    environments: vault.listEnvironments(),
    checkout: checkout ? { rootPath: checkout.rootPath, environment: checkout.environment ?? null } : null,
    machine: isMachineVault(vault),
  });
}

/** The vault_meta flag a machine sets when it joins (machines plan decision 5), readable without the data key. */
export const MACHINE_META = "sync_machine";

export function isMachineVault(vault: Pick<Vault, "getMeta">): boolean {
  return vault.getMeta(MACHINE_META) === "1";
}

/**
 * On a machine, its end time and `--no-reveal`, from its own entry in the
 * access list it trusts. Read without the data key, so the daemon, `run` and
 * `resolve` can ask. Null on one of your devices, or with no list to read.
 */
export function machineLimits(vault: Pick<Vault, "getMeta">): MachineLimits | null {
  if (!isMachineVault(vault)) return null;
  try {
    const signed = JSON.parse(vault.getMeta(SYNC_META.accessList) ?? "null") as SignedAccessList | null;
    const deviceId = vault.getMeta(SYNC_META.deviceId);
    const entry = signed && deviceId ? entryOf(parseAccessList(signed.body), deviceId) : undefined;
    if (entry?.role === "machine") return { expiresAt: entry.expiresAt ?? null, noReveal: entry.noReveal === true };
  } catch {
    // Fall through to what `sync off` kept.
  }
  // A machine that turned sync off keeps its limits (`keepMachineLimits`).
  try {
    const kept = JSON.parse(vault.getMeta(MACHINE_LIMITS_META) ?? "null") as MachineLimits | null;
    if (kept && typeof kept === "object") return { expiresAt: typeof kept.expiresAt === "number" ? kept.expiresAt : null, noReveal: kept.noReveal === true };
  } catch {
    // A garbled row: the most careful reading.
    return { expiresAt: 0, noReveal: true };
  }
  return null;
}

export interface MachineLimits {
  expiresAt: number | null;
  noReveal: boolean;
}

/**
 * The vault_meta row a machine's end time and `--no-reveal` stay in after
 * `sync off`, which deletes the access list: the values it pulled stay, and
 * so do the limits on them. Not a sync setting, so `forgetSync` keeps it.
 */
export const MACHINE_LIMITS_META = "machine_limits";

/** Before `sync off` on a machine: keeps its flag and limits once the sync settings are gone. Call after `forgetSync`, with what `machineLimits` read before it. */
export function keepMachineLimits(vault: Pick<Vault, "setMeta">, limits: MachineLimits | null): void {
  vault.setMeta(MACHINE_META, "1");
  if (limits) vault.setMeta(MACHINE_LIMITS_META, JSON.stringify(limits));
}

/**
 * A vault a machine left with `sync off`: it holds what that machine was
 * granted, under its limits, so `sync setup` and `sync join` refuse to make
 * it a vault of your own. Null elsewhere.
 */
export function leftMachineProblem(vault: Pick<Vault, "getMeta">): string | null {
  if (!isMachineVault(vault)) return null;
  return (
    "This vault belonged to a machine that turned sync off. It holds what that machine was granted, so it can't become a vault of your own. " +
    "Start one in another folder: KERSTEL_HOME=<folder> kerstel sync join …"
  );
}

/**
 * Spec §8.5: a machine past its end time stops handing out values. A
 * courtesy, not enforcement: the server refuses it, and your devices remove
 * it. Null while it may.
 */
export function machineEndedProblem(vault: Pick<Vault, "getMeta">, now: number = Date.now()): string | null {
  const limits = machineLimits(vault);
  if (limits?.expiresAt == null || limits.expiresAt > now) return null;
  return (
    `This machine's access ended ${new Date(limits.expiresAt).toLocaleString()}, so Kerstel here no longer hands out values. ` +
    `To give it more time, run on one of your own devices: ${cliName()} machine extend <its name> --expires <when>`
  );
}

/**
 * Spec §10: on a machine added with `--no-reveal`, why Kerstel won't print a
 * value. Null where it may. Apps still get theirs through `exec` and `run`.
 */
export function noRevealProblem(vault: Pick<Vault, "getMeta">): string | null {
  if (!machineLimits(vault)?.noReveal) return null;
  return (
    "This machine was added with --no-reveal, so Kerstel here doesn't print, copy or write out values. " +
    `Apps still get theirs through ${cliName()} exec and ${cliName()} run.`
  );
}

/** Why a lookup found nothing, and what to type. Spec §4.2: it names the environment, and never falls back. */
export function lookupFailure(ref: SecretRef, lookup: Exclude<Lookup, { found: true }>): string {
  const reference = formatReference(ref.scope, ref.key);
  if (lookup.reason === "missing") return `No secret at ${reference}`;
  if (lookup.environment === null) {
    return (
      `${reference} has a value per environment (${lookup.environments.join(", ")}), and nothing picked one here. ` +
      `Pass --env, set KERSTEL_ENV, or run ${cliName()} env use <name> in the project.`
    );
  }
  return (
    `${reference} has no value for ${lookup.environment}. ` +
    `Set one with: ${cliName()} set ${ref.scope}/${ref.key} --env ${lookup.environment}`
  );
}

/** Common environment suffixes in env file names, and the names `ks env` suggests for them. */
const SUFFIX_ALIASES: Record<string, string> = {
  development: "dev",
  develop: "dev",
  production: "prod",
  stage: "staging",
};

/**
 * The environment part of an env file's name: `production` for
 * `.env.production` and `.env.production.local`, lowercased. Null for `.env`
 * and `.env.local`, which every environment loads.
 */
export function envFileSuffix(fileName: string): string | null {
  // Lazy, so `.env.prod.eu.local` is suffix `prod.eu` (which no environment
  // can be named, so init skips it) rather than a file every environment loads.
  const match = /^\.env\.(.+?)(\.local)?$/.exec(fileName);
  return match && match[1] !== "local" ? match[1]!.toLowerCase() : null;
}

/**
 * The environment name to suggest for an env file suffix: an environment the
 * vault already has under that name or its usual short form, else the short
 * form (`production` → `prod`), else the suffix as written. Null when the
 * suffix can't be an environment name.
 */
export function suggestEnvironmentName(suffix: string, environments: string[]): string | null {
  const known = new Set(environments);
  const alias = SUFFIX_ALIASES[suffix];
  if (known.has(suffix)) return suffix;
  if (alias && known.has(alias)) return alias;
  const name = alias ?? suffix;
  return isEnvironmentName(name) ? name : null;
}

/**
 * The environment an env file's values belong to. `files` is where `init`
 * put each suffix's values (`ProjectRecord.envFiles`), and wins: a file the
 * user renamed (`.env.production` → `live`) maps to that name, and one it
 * skipped to the default. Otherwise `.env.<name>` and `.env.<name>.local`
 * map to `<name>`, or to its usual short form (`production` → `prod`), when
 * the vault has that environment. Every other file, `.env` and `.env.local`
 * included, holds what code reads on your devices: the default environment,
 * or null when there is none.
 */
export function environmentForEnvFile(
  fileName: string,
  environments: string[],
  files: Record<string, string | null> = {},
): string | null {
  const known = new Set(environments);
  const suffix = envFileSuffix(fileName);
  if (suffix) {
    const chosen = Object.hasOwn(files, suffix) ? files[suffix] : undefined;
    if (chosen && known.has(chosen)) return chosen;
    if (chosen === undefined && known.has(suffix)) return suffix;
    const alias = SUFFIX_ALIASES[suffix];
    if (chosen === undefined && alias && known.has(alias)) return alias;
  }
  return known.has(DEFAULT_ENVIRONMENT) ? DEFAULT_ENVIRONMENT : null;
}
