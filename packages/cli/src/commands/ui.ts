import { openContext } from "../context";
import { environmentFor, takeEnvFlag } from "../environment";
import { fail } from "../output";
import { vaultData } from "../tui/data";
import { runUi } from "../tui/run";
import { processTerminal, type Terminal } from "../tui/terminal";
import { cliName } from "../ui/cli-name";
import { detectTheme, makeTheme } from "../ui/theme";

/**
 * `kerstel ui`: a full-screen view of the vault in the terminal. Terminal UI
 * spec §4. It opens the vault the way `kerstel set` does and talks to nothing
 * else: no daemon call, and nothing listening anywhere.
 */
export async function uiCommand(
  args: string[],
  deps: { terminal?: Terminal; interactive?: boolean } = {},
): Promise<number> {
  const flags = takeEnvFlag(args);
  if (flags.error) {
    fail(flags.error);
    return 2;
  }
  if (flags.rest.length > 0) {
    fail(`${cliName()} ui takes no arguments other than --env <name>.`);
    return 2;
  }
  const interactive =
    deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true && process.env.TERM !== "dumb");
  if (!interactive) {
    fail(`${cliName()} ui needs an interactive terminal. Use ${cliName()} ls and ${cliName()} refs in a pipe.`);
    return 2;
  }
  const ctx = await openContext();
  try {
    const choice = environmentFor(ctx.vault, { flag: flags.env });
    if (!choice.ok) {
      fail(choice.message);
      return 1;
    }
    await runUi(
      deps.terminal ?? processTerminal(),
      vaultData(ctx.vault, choice.environment),
      makeTheme(detectTheme(process.stdout)),
    );
    return 0;
  } finally {
    ctx.vault.close();
  }
}
