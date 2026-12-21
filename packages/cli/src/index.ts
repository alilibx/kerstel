import { daemonCommand } from "./commands/daemon";
import { doctorCommand } from "./commands/doctor";
import { envCommand } from "./commands/env";
import { execCommand } from "./commands/exec";
import { initCommand } from "./commands/init";
import { moveCommand } from "./commands/move";
import { auditCommand } from "./commands/audit";
import { refsCommand } from "./commands/refs";
import { runCommand } from "./commands/run";
import { uiCommand } from "./commands/ui";
import { scanCommand } from "./commands/scan";
import { syncCommand } from "./commands/sync";
import { machineCommand } from "./commands/machine";
import { getCommand, lsCommand, resolveCommand, rmCommand, setCommand } from "./commands/secrets";
import { uninstallCommand } from "./commands/uninstall";
import { updateCommand, versionCommand } from "./commands/update";
import { isScrubbedEnvironment } from "./daemon/env";
import { bold, fail } from "./output";
import { ignoreProjectSettings } from "./project-env";
import { conflictLine, syncAfterCommand, syncBeforeCommand, takeSyncNotice } from "./sync/background";
import { printBanner } from "./ui/banner";
import { cliName } from "./ui/cli-name";
import { detectTheme, makeTheme, theme } from "./ui/theme";
import { githubReleases } from "./update/release-source";
import { VERSION } from "./version";

const HEADER = `${bold("kerstel")} — local-first secrets for your projects`;

const COMMANDS = `Usage:
  ${cliName()} init [--yes] [--dry-run]              Migrate this project's .env files, or a monorepo's
  ${cliName()} move [KEY...] [--to global|project|plaintext] [--yes] [--replace] [--allow-tracked]
                                                Move keys between the vault and plain text
  ... | ${cliName()} set <scope>/<KEY>               Store a secret piped on stdin
  ${cliName()} set <scope>/<KEY> --value <value>     Same, but the value lands in your
                                                shell history and in \`ps\` output
  ... | ${cliName()} set <scope>/<KEY> --env <name> [--per-env] | --shared
                                                Store one environment's value, or one for all
  ${cliName()} get <scope>/<KEY> [--env <name>] [--reveal]
                                                Read a secret
  ${cliName()} ls [--scope <scope>] [--env <name>] [--json]
                                                List stored references
  ${cliName()} env [add | rm | rename | use]         Manage environments (dev, staging, prod)
  ${cliName()} refs [--by-key]                       Show which project files reference which secrets
  ${cliName()} ui                                    Browse and manage the vault full screen
  ${cliName()} rm <scope>/<KEY> [--env <name>] --yes Remove a secret
  ${cliName()} run [--env <name>] -- <command>       Run a command with references resolved
  ${cliName()} exec [--env <name>] -- <command>      Run a command with the hook wired in
  ${cliName()} resolve ks:<scope>/<KEY> [--env <name>]
                                                Print one resolved value
  ${cliName()} daemon <serve|start|stop|status>      Manage the resolver daemon
  ${cliName()} sync setup | setup <url> | status | devices | off
                                                Sync the vault between your devices
  ${cliName()} sync server [update | address <url> | manage <ssh-host> | stop | remove]
                                                Look after the server this device set up
  ${cliName()} sync add-device | join <url> <code> | remove-device <name>
                                                Pair a device, or remove one
  ${cliName()} sync [--keep local|remote]            Pull, push, and settle conflicts
  ${cliName()} machine add <name> --grant <project:env> [--write] [--expires <when>] [--no-reveal]
                                                Give a server, CI runner or agent sandbox only what it needs
  ${cliName()} machine join <value> | ls | show <name>
                                                Join as a machine, or look after machines
  ${cliName()} doctor [--verbose]                    Diagnose this machine's setup
  ${cliName()} scan [path] [--keys] [--all] [--json]
                                                Find env files that still hold secrets
  ${cliName()} audit [--scope <s>] [--key <KEY>] [--action <a>] [--since <7d|24h|date>] [--limit <n>]
                                                Show what Kerstel did with your secrets on this device
  ${cliName()} update [--check]                      Install the latest release
  ${cliName()} uninstall [--dry-run] [--yes] [--force]
                                                Restore every project and remove Kerstel
  ${cliName()} --version                             Print the version, and whether it's current

Scopes are explicit: "global" or a project name. A reference resolves in exactly
one scope — there is no fallback. In an env file, KEY=ks:<scope> reads the key
named like the variable, and ks:<scope>/<KEY> any other key. A key has one value
for every environment, or one per environment; where the code runs picks it.`;

export async function runCli(argv: string[]): Promise<number> {
  // FIRST, before any command and before anything reads a KERSTEL_* setting:
  // Bun has already loaded this directory's .env into process.env, and in
  // Kerstel's model that file is committed. See project-env.ts.
  //
  // Not in the daemon: its environment is an allowlist built by a parent that
  // has already been through this, so nothing in it came from a project, and
  // re-running the check there would let a `.env` in its own directory strip
  // the KERSTEL_HOME it was deliberately given.
  if (!isScrubbedEnvironment()) {
    for (const setting of ignoreProjectSettings()) {
      process.stderr.write(
        `Ignoring ${setting.name}: ${setting.file} names it, and Kerstel never takes its own settings ` +
          `from a project's env files. Remove that line, or set it somewhere else.\n`,
      );
    }
  }

  const [command, ...args] = argv;

  if (!command) {
    printBanner(theme, VERSION);
    console.log(COMMANDS);
    return 0;
  }

  if (command === "--help" || command === "-h" || command === "help") {
    console.log(HEADER);
    console.log("");
    console.log(COMMANDS);
    return 0;
  }

  if (command === "--version" || command === "version") {
    return versionCommand({
      isTTY: process.stdout.isTTY === true,
      source: githubReleases(),
      currentVersion: VERSION,
      cli: cliName(),
      // Styled for stderr's own terminal, and not console.error, which Bun
      // paints red on a TTY.
      stderr: (line) => process.stderr.write(`${makeTheme(detectTheme(process.stderr)).dim(line)}\n`),
    });
  }

  // Not in a background sync or the daemon: nobody reads their stderr, and they start no sync of their own.
  const background = isScrubbedEnvironment();
  if (!background) {
    const stderr = makeTheme(detectTheme(process.stderr));
    const conflicts = conflictLine(command, cliName());
    // stderr, so a value `resolve` prints on stdout stays clean.
    if (conflicts) process.stderr.write(`${stderr.yellow(conflicts)}\n`);
    // A line a background sync left, such as the pull timer being scheduled.
    const notice = takeSyncNotice();
    if (notice) process.stderr.write(`${stderr.dim(notice)}\n`);
    syncBeforeCommand(command);
  }
  try {
    return await dispatch(command, args);
  } catch (error) {
    fail((error as Error).message);
    return 1;
  } finally {
    if (!background) syncAfterCommand(command, args);
  }
}

async function dispatch(command: string, args: string[]): Promise<number> {
  switch (command) {
    case "init":
      return await initCommand(args);
    case "move":
      return await moveCommand(args);
    case "set":
      return await setCommand(args);
    case "get":
      return await getCommand(args);
    case "ls":
    case "list":
      return await lsCommand(args);
    case "ui":
      return await uiCommand(args);
    case "audit":
      return await auditCommand(args);
    case "refs":
      return await refsCommand(args);
    case "rm":
    case "remove":
      return await rmCommand(args);
    case "run":
      return await runCommand(args);
    case "exec":
      return await execCommand(args);
    case "resolve":
      return await resolveCommand(args);
    case "daemon":
      return await daemonCommand(args);
    case "doctor":
      return await doctorCommand(args);
    case "env":
      return await envCommand(args);
    case "sync":
      return await syncCommand(args);
    case "machine":
      return await machineCommand(args);
    case "scan":
      return await scanCommand(args);
    case "uninstall":
      return await uninstallCommand(args);
    case "update":
      return await updateCommand(args);
    default:
      fail(`Unknown command "${command}".`);
      console.log(COMMANDS);
      return 2;
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2));
}
