import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { openContext, type CliContext } from "../context";
import { CancelledError, ClackPrompter, DefaultsPrompter, type Prompter } from "../init/prompts";
import { bold, dim, fail, info, ok, yellow } from "../output";
import {
  fingerprint,
  generateDeviceKeys,
  generateSyncKey,
  newPairingSecret,
  openName,
  verifiedName,
  openPairingAnswer,
  openSyncKey,
  pairingConfirmation,
  pairingIdOf,
  publicKeyOf,
  same,
  sealName,
  sealPairingAnswer,
  sealSyncKey,
} from "../sync/crypto";
import {
  conflictValue,
  describe,
  openConflicts,
  pull,
  push,
  rotateKey,
  settle,
  syncOnce,
  type SyncContext,
  type SyncReport,
} from "../sync/engine";
import { leaveSyncNotice, syncLockPath, tryLockSync, waitForSyncLock } from "../sync/background";
import { SYNC_FORMAT, sealDirectory } from "../sync/format2";
import {
  addedDevice,
  firstAccessList,
  freshState,
  joinedAccessList,
  leave2,
  openDirectoryKey,
  outdatedDevices,
  refreshTrust,
  sealDirectoryKey,
  upgradeVault,
} from "../sync/engine2";
import { PIN_NEEDS_HTTPS, SyncHttpError, pairingClient, syncClient, type Fetch, type SyncClient } from "../sync/http";
import { encodeJoinValue, parseJoinInput } from "../sync/join-value";
import { copyToClipboard } from "../clipboard";
import {
  forgetSync,
  isSafeServerUrl,
  lastResult,
  loadSync,
  normaliseServerUrl,
  recordResult,
  setFullPull,
  shownAddress,
  SYNC_META,
  SyncSettingsError,
  triedOrder,
  writeSync,
  type SyncConfig,
} from "../sync/state";
import { syncTimer, type EnsureResult, type SyncTimer, type TimerStatus } from "../sync/timer";
import type { SecretRef } from "../reference";
import { vaultPath } from "../paths";
import { cliName } from "../ui/cli-name";
import type { SyncKey, Vault } from "../vault/store";
import { TIMING, isId, isPublicKey, newId } from "../../../server/src/protocol";
import { entryOf, parseAccessList } from "../../../server/src/access-list";
import { MACHINE_META, keepMachineLimits, leftMachineProblem, machineLimits, noRevealProblem } from "../environment";
import { machineSelf, machineSummary, rotateAdvice } from "../sync/machine";
import { formatPin, isHttps, parsePin } from "../../../server/src/pin";
import { parseServerValue } from "../sync/server-value";
import { runWizard } from "../sync/wizard";
import { manageLine, serverUsageLines, syncServerCommand } from "./sync-server";
import { readInstallRecord } from "../sync/install-record";

/**
 * `ks sync`: end-to-end encrypted sync of the vault between your own
 * devices, through a `kerstel-server` you run. Sync spec §7, §8 and §10.
 */

export interface SyncDeps {
  fetch?: Fetch;
  prompter?: Prompter;
  /** Whether stdin and stdout are a terminal, for conflict questions. */
  interactive?: boolean;
  context?: () => Promise<CliContext>;
  /** For tests: the clock requests are signed with. */
  now?: () => number;
  /** For tests: how pairing waits between polls. */
  sleep?: (ms: number) => Promise<void>;
  /** For tests: this device's name, in place of the host name. */
  deviceName?: string;
  /** For tests: the pull timer, in place of the real launchd agent or systemd timer. */
  timer?: SyncTimer;
  /** Copies the join line for `add-device`; true when it did. Defaults to the system clipboard. */
  clipboard?: (text: string) => boolean;
  /** For tests: what `--server-value -` reads, in place of standard input. */
  stdin?: () => Promise<string>;
  /** Whether standard input is a terminal, where `--server-value -` asks at a hidden prompt. Defaults to the real stream. */
  stdinIsTerminal?: boolean;
  /** For tests: `machine add --ssh`'s join on the host, in place of the system `ssh`. Its exit code. */
  sshJoin?: (target: string, value: string) => Promise<number>;
}

/** How often each side of a pairing asks the server for news. The new device's polls count against a per-address limit of 30 a minute. */
export const POLL_MS = { addDevice: 2_000, join: 3_000 } as const;

const usage = () => `Usage:
  ${cliName()} sync setup <url> [--pin <pin>] [--yes]
                                       Turn sync on and upload this vault
  ${cliName()} sync setup                     Set up a server and this device, step by step
  ${cliName()} sync setup --server-value -    Read a server value from stdin
  ${cliName()} sync [--keep local|remote] [--reveal]
                                       Pull, push, and settle conflicts
  ${cliName()} sync status [--json]         Server, pending changes, conflicts, last sync
  ${cliName()} sync devices [--json]        List the devices in this vault
  ${cliName()} sync add-device              Show a one-time line to pair another device
  ${cliName()} sync join [<value>]          Join a synced vault from this device
  ${cliName()} sync remove-device <name>    Remove a device and replace the sync key
  ${cliName()} sync upgrade                 Move this vault to the sync format that carries environments
  ${cliName()} sync off [--delete-vault]    Stop syncing this device
${serverUsageLines()}`;

function thisDevice(deps: SyncDeps): { name: string; platform: string } {
  const platform = process.platform === "darwin" ? "macOS" : process.platform === "linux" ? "Linux" : process.platform;
  return { name: deps.deviceName ?? (hostname() || "this device"), platform };
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function when(ms: number | null): string {
  if (ms === null) return "never";
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16);
}

/** The server no longer knows this device: another device removed it, or the vault was deleted. */
function isUnknownDevice(error: unknown): boolean {
  return error instanceof SyncHttpError && error.code === "unauthorized" && error.message.startsWith("Unknown device");
}

/** One line for a failure: the server's own message, which never carries a value. */
export function explain(error: unknown): string {
  if (isUnknownDevice(error)) {
    return (
      "The server no longer knows this device: another device removed it, or the vault was deleted. " +
      `Run ${cliName()} sync off, then pair it again with ${cliName()} sync join.`
    );
  }
  return (error as Error).message;
}

/**
 * A pin mismatch before sync is on: the pin given is not this server's, or
 * something answers in its place. Unlike `PIN_MISMATCH`, there is no sync to turn off.
 */
export const PIN_DOES_NOT_MATCH = (server: string): string =>
  `${server} presented a key that does not match the pin. Check the pin kerstel-server printed when it started (sha256/…). ` +
  "Otherwise, something between you and the server is answering in its place.";

/**
 * A pin mismatch while joining: the pin came in the join line, so the person
 * never saw it. The server may have been set up again since the line was made.
 */
export const JOIN_PIN_DOES_NOT_MATCH = (server: string): string =>
  `${server} presented a key that does not match the one in this join line. If the server was set up again, ` +
  "set sync up again on the other device and run sync add-device there for a new line. " +
  "Otherwise, something between you and the server is answering in its place.";

/** `explain`, for `setup` and `join` before they turn sync on; `mismatch` words a pin mismatch. */
function explainBeforeSync(error: unknown, server: string, mismatch: (server: string) => string = PIN_DOES_NOT_MATCH): string {
  if (error instanceof SyncHttpError && error.code === "pin_mismatch") return mismatch(server);
  return explain(error);
}

/** The codes Bun gives for a self-signed certificate that nothing trusts. */
const SELF_SIGNED_CODES = new Set(["DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN"]);

/**
 * The server's certificate is self-signed and nothing pinned it: likely
 * `kerstel-server --tls self`. With several addresses, any one that failed so
 * counts, even when the last failed another way.
 */
function isUnpinnedSelfSigned(error: unknown): boolean {
  if (!(error instanceof SyncHttpError) || error.code !== "unreachable") return false;
  if ([error.tlsCode, ...error.earlierTlsCodes].some((code) => SELF_SIGNED_CODES.has(code ?? ""))) return true;
  return /self[- ]signed/i.test(error.message);
}

const emptyReport = (): SyncReport => ({ applied: [], pushed: [], conflicts: [], backups: [], refused: [], machines: [], expired: [] });

export const isInteractive = (deps: SyncDeps) => deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);

/**
 * Asks `check` until it returns something, for as long as a pairing slot
 * lives. Null when the slot is gone: it expired, or the other device said no.
 * A dropped connection or the rate limit only slows it down.
 */
export async function waitFor<T>(
  check: () => Promise<T | null>,
  everyMs: number,
  deps: SyncDeps,
  ttlMs: number = TIMING.pairingTtlMs,
): Promise<T | null> {
  const sleep = deps.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + ttlMs + 30_000;
  while (Date.now() < deadline) {
    try {
      const found = await check();
      if (found !== null) return found;
    } catch (error) {
      if (!(error instanceof SyncHttpError)) throw error;
      if (error.code === "not_found") return null;
      if (error.code === "rate_limited") {
        await sleep(everyMs * 5);
        continue;
      }
      if (error.code !== "unreachable") throw error;
    }
    await sleep(everyMs);
  }
  return null;
}

/** How long a sync you started, or `uninstall`, waits for a background one to finish. */
export const LOCK_WAIT_MS = 30_000;
/** How long a background sync waits for the one before it, which may be a pairing that takes minutes. */
const BACKGROUND_LOCK_WAIT_MS = 2 * 60_000;

/**
 * Opens the vault and takes the sync lock beside it (§8.1), so this sync and a
 * background one never pull, push or rotate at the same time. Closing the
 * vault releases the lock.
 */
export function lockedOpen(open: () => Promise<CliContext>): () => Promise<CliContext> {
  return async () => {
    const ctx = await open();
    const lock = syncLockPath(ctx.vault.file);
    const release = await waitForSyncLock(lock, LOCK_WAIT_MS);
    if (!release) {
      ctx.vault.close();
      throw new Error(`Another sync is still running on this device. Try again in a moment, or delete ${lock} if none is.`);
    }
    const close = ctx.vault.close;
    ctx.vault.close = () => {
      try {
        close();
      } finally {
        release();
      }
    };
    return ctx;
  };
}

export async function syncCommand(args: string[], deps: SyncDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  const plain = deps.context ?? (() => openContext());
  const open = lockedOpen(plain);

  if (sub === "--background") return background(rest, deps, plain);
  if (sub === "setup") return setup(rest, deps, open);
  if (sub === "status") return status(rest, deps, plain);
  if (sub === "devices") return devices(rest, deps, plain);
  if (sub === "off") return off(rest, deps, open);
  if (sub === "add-device") return addDevice(rest, deps, open);
  if (sub === "join") return join(rest, deps, open);
  if (sub === "remove-device") return removeDevice(rest, deps, open);
  if (sub === "upgrade") return upgrade(rest, deps, open);
  if (sub === "server") return syncServerCommand(rest, deps);
  if (sub === "--help" || sub === "help") {
    console.log(usage());
    return 0;
  }
  if (sub !== undefined && !sub.startsWith("-")) {
    fail(`Unknown sync command "${sub}".`);
    console.log(usage());
    return 2;
  }
  return run(args, deps, open);
}

const SETUP_USAGE = () => `Usage: ${cliName()} sync setup <url> [--pin <pin>] [--yes], or ${cliName()} sync setup --server-value - [--yes]`;

/**
 * A server value from standard input, trimmed: so it is never an argument.
 * On a terminal it is asked at a hidden prompt, since it holds the enroll token.
 */
async function readServerValue(deps: SyncDeps): Promise<string> {
  if (deps.stdin === undefined && (deps.stdinIsTerminal ?? process.stdin.isTTY === true)) {
    return (await (deps.prompter ?? new ClackPrompter()).text("Paste the server value", { secret: true })).trim();
  }
  const text = await (deps.stdin ?? (() => Bun.stdin.text()))();
  return (text.split(/\r?\n/).find((line) => line.trim() !== "") ?? "").trim();
}

async function setup(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  let yes = false;
  let pinText: string | null = null;
  let valueFromStdin = false;
  const urls: string[] = [];
  let usageError = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--yes") yes = true;
    // Only `-` (stdin): a server value holds the enroll token, so it is never an argument.
    else if (arg === "--server-value" && !valueFromStdin && args[i + 1] === "-") {
      valueFromStdin = true;
      i += 1;
    }
    // `--pin --yes` is a missing pin, not a pin spelled "--yes". A single dash
    // can start a pin's base64url body, so only `--` marks the next flag.
    else if (arg === "--pin" && pinText === null && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) pinText = args[++i]!;
    else if (arg.startsWith("-")) usageError = true;
    else urls.push(arg);
  }
  // A bare `setup` on a terminal is the wizard; without one, it is the usage line.
  if (args.length === 0 && isInteractive(deps)) return runWizard(await open(), deps);
  if (usageError || (valueFromStdin && (urls.length > 0 || pinText !== null)) || (!valueFromStdin && urls.length !== 1)) {
    fail(SETUP_USAGE());
    return 2;
  }

  if (valueFromStdin) {
    const target = serverValueTarget(await readServerValue(deps));
    if (target === null) return 2;
    return enableSync(await open(), { ...target, yes, deps });
  }

  const server = normaliseServerUrl(urls[0]!);
  if (!isSafeServerUrl(server)) {
    fail(`${urls[0]} is not a server Kerstel will send your vault to. Use https://, or http:// to this machine.`);
    return 2;
  }
  const pin = pinText === null ? null : parsePin(pinText);
  if (pinText !== null && pin === null) {
    fail(
      "That is not a certificate pin. It looks like sha256/ followed by 43 letters, digits, - and _, as kerstel-server prints when it starts.",
    );
    return 2;
  }
  if (pin && !isHttps(server)) {
    fail(PIN_NEEDS_HTTPS);
    return 2;
  }
  return enableSync(await open(), { servers: [server], pin, token: null, yes, deps });
}

/**
 * The servers, pin and enroll token in a server value (`ks-server1-…`), or
 * null after saying why it cannot be used. Never prints the value or its token.
 */
export function serverValueTarget(text: string): { servers: string[]; pin: Buffer | null; token: string } | null {
  const value = parseServerValue(text);
  if (value === "newer") {
    fail(`That server value is from a newer Kerstel. Update this device with ${cliName()} update, then run it again.`);
    return null;
  }
  if (value === "malformed") {
    fail(`That is not a server value, or it was cut short. Copy the whole ks-server1-… value the server printed.`);
    return null;
  }
  const servers = value.urls.map(normaliseServerUrl);
  const unsafe = servers.find((url) => !isSafeServerUrl(url));
  if (unsafe !== undefined) {
    fail(`${unsafe} is not a server Kerstel will send your vault to. Use https://, or http:// to this machine.`);
    return null;
  }
  if (value.pin && !servers.every(isHttps)) {
    fail(PIN_NEEDS_HTTPS);
    return null;
  }
  return { servers, pin: value.pin, token: value.token };
}

/**
 * Turns sync on for this vault against `servers`: the summary, the upload
 * question, registering the vault, the first push and the pull timer. `token`
 * is the server's enroll token, or null to use `KERSTEL_SYNC_ENROLL_TOKEN`.
 * Takes the opened context and closes its vault. The setup wizard calls it too.
 */
export async function enableSync(
  ctx: CliContext,
  o: { servers: string[]; pin: Buffer | null; token: string | null; yes: boolean; deps: SyncDeps },
): Promise<number> {
  const { servers, pin, yes, deps } = o;
  let client: SyncClient | null = null;
  try {
    if (loadSync(ctx.vault, ctx.dataKey)) {
      fail(`Sync is already on for this vault. Run ${cliName()} sync status to see where.`);
      return 1;
    }
    const left = leftMachineProblem(ctx.vault);
    if (left) {
      fail(left);
      return 1;
    }
    const vaultId = newId();
    const deviceId = newId();
    const keys = generateDeviceKeys();
    const syncKey = generateSyncKey();
    client = syncClient({ servers, vaultId, deviceId, sign: keys.sign, fetch: deps.fetch, now: deps.now, pin });
    // Plan decision 3: a server that speaks format 2 gets a format-2 vault,
    // which syncs environments. An older one gets format 1, as before.
    const v2 = ((await client.health()).formats ?? [1]).includes(SYNC_FORMAT);
    if (!v2 && environmentsBlockSync(ctx.vault)) return 1;
    const secrets = ctx.vault.listSecrets();
    const scopes = new Set(secrets.map((s) => s.scope));
    const device = thisDevice(deps);
    console.log("Kerstel sync, end-to-end encrypted. The server stores ciphertext only.");
    console.log(`  Server       ${servers.join(", ")}`);
    if (pin) console.log(`  Certificate  pinned (${formatPin(pin)})`);
    console.log(`  Vault        new, ${plural(secrets.length, "secret")} in ${plural(scopes.size, "scope")}`);
    console.log(`  This device  ${device.name} ${dim("(the name is sealed; the server never sees it)")}`);

    if (!yes && !isInteractive(deps)) {
      fail(`${cliName()} sync setup asks before uploading. Re-run with --yes to upload without asking.`);
      return 2;
    }
    const prompter = deps.prompter ?? (yes ? new DefaultsPrompter() : new ClackPrompter());
    const answer = await prompter.select(
      "Upload the vault?",
      [
        { value: "yes", label: "Yes, upload it" },
        { value: "no", label: "No" },
      ],
      "yes",
    );
    if (answer !== "yes") {
      info("Nothing was uploaded.");
      return 0;
    }

    const me = { id: deviceId, signPub: publicKeyOf(keys.sign), encPub: publicKeyOf(keys.enc) };
    const accessList = v2 ? firstAccessList(vaultId, me, keys.sign) : null;
    const environments = ctx.vault.listEnvironments();
    await client.createVault(
      {
        vaultId,
        ...(accessList
          ? {
              format: SYNC_FORMAT,
              accessList,
              directory: sealDirectory(syncKey, vaultId, 1, 1, { v: 1, environments }, { deviceId, key: keys.sign }),
            }
          : {}),
        device: {
          id: deviceId,
          signPub: publicKeyOf(keys.sign),
          encPub: publicKeyOf(keys.enc),
          sealedName: sealName(syncKey, vaultId, deviceId, {
            ...device,
            signPub: publicKeyOf(keys.sign),
            encPub: publicKeyOf(keys.enc),
          }),
        },
        sealedKey: accessList
          ? sealDirectoryKey(syncKey, vaultId, 1, { id: deviceId, encPub: me.encPub }, { deviceId, key: keys.sign })
          : sealSyncKey(syncKey, publicKeyOf(keys.enc), { vaultId, deviceId, epoch: 1 }),
      },
      o.token ?? (process.env.KERSTEL_SYNC_ENROLL_TOKEN || null),
    );

    const config: SyncConfig = {
      servers,
      pin,
      vaultId,
      deviceId,
      epoch: 1,
      syncKey,
      keys,
      head: 0,
      v2: accessList ? freshState(accessList, { rev: 1, environments }) : null,
    };
    // Checked again where sync turns on: an environment added in another
    // terminal while this waited would otherwise sync without its values.
    ctx.vault.transaction(() => {
      if (!accessList) refuseEnvironments(ctx.vault);
      writeSync(ctx.vault, ctx.dataKey, config);
    });
    ctx.vault.sync.trackAll();
    const sync: SyncContext = { vault: ctx.vault, dataKey: ctx.dataKey, config, client };
    const report = accessList ? await syncOnce(sync) : emptyReport();
    if (!accessList) await push(sync, report);
    recordResult(ctx.vault, null, client.address());
    ok(`Synced ${plural(report.pushed.length, "secret")}. Add another device with: ${cliName()} sync add-device`);
    schedule(ctx.vault, deps);
    return 0;
  } catch (error) {
    // The address that answered, or failed with a pin mismatch: not always the first.
    fail(`Sync setup failed: ${explainBeforeSync(error, client?.address() ?? servers[0]!)}`);
    if (!pin && isUnpinnedSelfSigned(error)) {
      info("If this server pins its own certificate, pass --pin with the pin kerstel-server printed (sha256/…).");
    }
    return 1;
  } finally {
    ctx.vault.close();
  }
}

/**
 * A signed client for this device's vault. It tries `last`, the address that
 * answered the last sync, first, while it is still one of the server's.
 */
export function clientFor(config: SyncConfig, deps: Pick<SyncDeps, "fetch" | "now"> = {}, last: string | null = null) {
  return syncClient({
    servers: triedOrder(config.servers, last),
    vaultId: config.vaultId,
    deviceId: config.deviceId,
    sign: config.keys.sign,
    fetch: deps.fetch,
    now: deps.now,
    pin: config.pin,
  });
}

export function contextFor(ctx: CliContext, deps: SyncDeps): SyncContext | null {
  const config = loadSync(ctx.vault, ctx.dataKey);
  if (!config) return null;
  return {
    vault: ctx.vault,
    dataKey: ctx.dataKey,
    config,
    client: clientFor(config, deps, ctx.vault.getMeta(SYNC_META.lastAddress)),
    ...(deps.now ? { now: deps.now } : {}),
  };
}

export const notOn = () =>
  info(`Sync is off for this vault. Turn it on with ${cliName()} sync setup, or ${cliName()} sync setup <url> for a server you already run.`);

// ---- The pull timer ---------------------------------------------------------
// Every call goes through these, so a timer that throws never fails a sync.

/** The one place the real timer is built, and only when a command needs it. */
function timerOf(deps: SyncDeps): SyncTimer {
  return deps.timer ?? syncTimer();
}

function ensureTimer(deps: SyncDeps, rewrite: boolean): EnsureResult {
  try {
    return timerOf(deps).ensure({ rewrite });
  } catch {
    return "unavailable";
  }
}

function timerStatus(deps: SyncDeps): TimerStatus {
  try {
    return timerOf(deps).status();
  } catch (error) {
    return { state: "unavailable", reason: (error as Error).message };
  }
}

function removeTimer(deps: SyncDeps): void {
  try {
    timerOf(deps).remove();
  } catch {
    // Nothing to report: a timer left behind on a vault with sync off removes itself on its next run.
  }
}

/** Why pulls can't be scheduled here, for a message. */
function unavailableReason(deps: SyncDeps): string {
  const status = timerStatus(deps);
  if (status.state === "unavailable") return status.reason;
  return `${status.kind} would not load it`;
}

const cantSchedule = (reason: string) =>
  `Can't schedule pulls here (${reason}). Kerstel still pulls when you run, exec, or change a secret.`;

/** Marks this device as told that pulls can't be scheduled. False when it already was. */
function noteOnce(vault: Vault): boolean {
  try {
    if (vault.getMeta(SYNC_META.timerNoted) !== null) return false;
    vault.setMeta(SYNC_META.timerNoted, "1");
    return true;
  } catch {
    return false;
  }
}

/** After `setup` or `join`: schedule pulls, and say whether they are. */
function schedule(vault: Vault, deps: SyncDeps): void {
  if (ensureTimer(deps, true) !== "unavailable") {
    ok("Pulls changes every five minutes on its own.");
    return;
  }
  noteOnce(vault);
  info(cantSchedule(unavailableReason(deps)));
}

/**
 * After a sync you ran: bring the timer up to date with this shell's settings.
 * One that can't be scheduled says so every time: you asked for this sync, and
 * it is the one place the reason shows.
 */
function refreshTimer(vault: Vault, deps: SyncDeps): void {
  const result = ensureTimer(deps, true);
  if (result === "updated") console.log(dim("Updated the scheduled pull to match this shell's settings."));
  else if (result === "installed") {
    ok("Pulls changes every five minutes on its own.");
    console.log(dim(`Run \`${cliName()} sync off\` to stop syncing this device.`));
  } else if (result === "unavailable") {
    // Marked, so a background sync does not leave the same line for the next command.
    noteOnce(vault);
    info(cantSchedule(unavailableReason(deps)));
  }
}

/**
 * Whether this vault still syncs. A background sync asks after it released the
 * lock and took it again: `uninstall` or `sync off` may have removed the vault
 * or turned sync off meanwhile, and installing the timer then would bring it back.
 */
function stillSynced(vault: Vault): boolean {
  try {
    return existsSync(vault.file) && vault.getMeta(SYNC_META.vaultId) !== null;
  } catch {
    return false;
  }
}

/**
 * After a background sync: install a missing timer, and leave a line for the
 * next command. Never throws. Under the sync lock, which `sync off` and
 * `uninstall` hold to remove the timer, so one can't come back after they
 * removed it. When the lock is taken, the next run schedules.
 */
function backgroundTimer(vault: Vault, deps: SyncDeps): void {
  const release = tryLockSync(syncLockPath(vault.file));
  if (!release) return;
  try {
    scheduleFromBackground(vault, deps);
  } finally {
    release();
  }
}

function scheduleFromBackground(vault: Vault, deps: SyncDeps): void {
  const home = dirname(vault.file);
  if (!stillSynced(vault)) return;
  const result = ensureTimer(deps, false);
  if (result === "installed") {
    leaveSyncNotice(
      `kerstel: sync now pulls changes every five minutes on its own. Run \`${cliName()} sync off\` to stop syncing this device.`,
      home,
    );
  } else if (result === "unavailable" && noteOnce(vault)) {
    leaveSyncNotice(
      `kerstel: can't schedule sync pulls here (${unavailableReason(deps)}). Kerstel still pulls when you run, exec, or change a secret.`,
      home,
    );
  }
}

async function run(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  let keep: "local" | "remote" | null = null;
  let reveal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--reveal") reveal = true;
    else if (arg === "--keep" && (args[i + 1] === "local" || args[i + 1] === "remote")) keep = args[++i] as "local" | "remote";
    else {
      fail(`Unknown option ${arg}.`);
      console.log(usage());
      return 2;
    }
  }

  const ctx = await open();
  try {
    const sync = contextFor(ctx, deps);
    if (!sync) {
      notOn();
      return 1;
    }
    const refused = reveal ? noRevealProblem(ctx.vault) : null;
    if (refused) {
      fail(refused);
      return 2;
    }
    let report: SyncReport | null = null;
    try {
      report = await syncOnce(sync);
    } catch (error) {
      recordResult(ctx.vault, explain(error));
      fail(`Sync failed: ${explain(error)}`);
    }
    const code = report === null ? 1 : await finish(sync, report, { keep, reveal, deps });
    refreshTimer(ctx.vault, deps);
    return code;
  } finally {
    ctx.vault.close();
  }
}

/**
 * `kerstel sync --background`, started detached after a write and before
 * `run` or `exec` (§8.1). Nobody sees its output, so it prints nothing: the
 * result goes to `vault_meta` for `sync status` and `doctor`, and a conflict
 * is kept, never chosen (§8.4), for the line every command prints. When
 * another sync holds the lock, that one does the work.
 *
 * `--timer` marks a run the pull timer started. One that finds sync off
 * removes its own timer: `sync off` may not have been able to. One that finds
 * no vault file does nothing and keeps its timer: the home may be on a volume
 * that isn't mounted yet, and opening a vault there would create a vault and
 * a new key. `uninstall` and `sync off` remove the timer.
 *
 * Once the vault is open and syncs, the run installs a missing timer whatever
 * the sync's outcome, so a device whose server is briefly down still gets it.
 */
async function background(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const fromTimer = args.includes("--timer");
  if (args.some((a) => a !== "--timer")) return 2;
  if (fromTimer && !existsSync(vaultPath())) return 0;
  const started = Date.now();
  const ctx = await open();
  try {
    if (ctx.vault.getMeta(SYNC_META.vaultId) === null) {
      if (fromTimer) removeTimer(deps);
      return 0;
    }
    if (fromTimer) {
      try {
        ctx.vault.setMeta(SYNC_META.lastTimer, String(started));
      } catch {
        // Only `sync status` reads it: never a reason to skip the pull.
      }
    }
    const code = await backgroundSync(ctx, deps, started);
    try {
      backgroundTimer(ctx.vault, deps);
    } catch {
      // The timer never changes what a sync returns.
    }
    return code;
  } finally {
    ctx.vault.close();
  }
}

/** The sync half of `background`: its exit code. */
async function backgroundSync(ctx: CliContext, deps: SyncDeps, started: number): Promise<number> {
  // Waits rather than leaving the work to the holder: it may have collected
  // its changes before the write that started this sync.
  const release = await waitForSyncLock(syncLockPath(ctx.vault.file), BACKGROUND_LOCK_WAIT_MS);
  if (!release) return 0;
  try {
    // Read after the wait: the holder may have replaced the key, or turned sync off.
    const sync = contextFor(ctx, deps);
    if (!sync) return 0;
    // A sync that finished after this one started, and left nothing to push, did its work.
    const lastTry = Number(ctx.vault.getMeta(SYNC_META.lastTry) ?? "0");
    const pending = ctx.vault.sync.rows().some((row) => row.dirty && row.conflict === null);
    if (lastTry >= started && !pending) return 0;
    const report = await syncOnce(sync);
    // Nobody reads a background sync's output: a machine it removed, with the
    // keys to rotate, waits for the next command, and a removal that failed
    // shows in `sync status` and `doctor`.
    const home = dirname(ctx.vault.file);
    for (const m of report.expired) {
      const advice = rotateAdvice(m.name, m.keys);
      leaveSyncNotice(`kerstel: removed ${m.name}: its access ended, and the keys it could read were replaced.${advice ? ` ${advice}` : ""}`, home);
    }
    if (report.expiredProblem) {
      recordResult(ctx.vault, `A machine's access ended, but removing it failed: ${report.expiredProblem}`);
      return 1;
    }
    recordResult(ctx.vault, null, sync.client.address());
    return 0;
  } catch (error) {
    recordResult(ctx.vault, explain(error));
    return 1;
  } finally {
    release();
  }
}

/** A failed audit write must not turn a finished pairing or removal into a failure. */
export function recordDevice(vault: Vault): void {
  try {
    vault.record("device", null);
  } catch (error) {
    process.stderr.write(`Could not write the audit row for this device change: ${explain(error)}\n`);
  }
}

/** Reports a sync, settles its conflicts, and pushes what was settled. The exit code. */
async function finish(
  sync: SyncContext,
  report: SyncReport,
  options: { keep: "local" | "remote" | null; reveal: boolean; deps: SyncDeps },
): Promise<number> {
  for (const name of report.machines) ok(`Added the machine ${name}. It pulls what it was granted as it finishes joining.`);
  for (const m of report.expired) {
    ok(`Removed ${m.name}: its access ended, and the keys it could read were replaced.`);
    const advice = rotateAdvice(m.name, m.keys);
    if (advice) info(advice);
  }
  if (report.expiredProblem) console.log(yellow(`!  A machine's access ended, but removing it failed: ${report.expiredProblem} The next sync tries again.`));
  if (report.applied.length > 0) ok(`Pulled ${plural(report.applied.length, "change")} from your other devices.`);
  if (report.pushed.length > 0) ok(`Pushed ${plural(report.pushed.length, "change")}.`);
  for (const dir of report.backups) info(`Values a pull replaced are in the encrypted backup at ${dir}`);
  if (report.refused.length > 0) {
    // Spec §7.2: never applied, and never a reason to stop syncing the rest.
    console.log(
      yellow(
        `!  ${plural(report.refused.length, "record was", "records were")} not applied, because ${report.refused.length === 1 ? "it fails" : "they fail"} a check. ` +
          "Another device, or the server, may be misbehaving:",
      ),
    );
    for (const line of report.refused) console.log(`  ${line}`);
  }

  if (report.conflicts.length > 0) {
    const settled = await settleConflicts(sync, report, options);
    if (settled === null) {
      recordResult(sync.vault, null, sync.client.address());
      return 1;
    }
    // Push what was kept here.
    try {
      const after = emptyReport();
      await push(sync, after);
      if (after.pushed.length > 0) ok(`Pushed ${plural(after.pushed.length, "settled value")}.`);
      // Another device may have changed a key again while you were choosing.
      const still = openConflicts(sync.vault);
      if (still.length > 0) {
        fail(`${plural(still.length, "key was", "keys were")} changed on another device again while you chose:`);
        for (const ref of still) console.log(`  ${describe(ref)}`);
        console.log(`Run ${cliName()} sync again to choose.`);
        recordResult(sync.vault, null, sync.client.address());
        return 1;
      }
    } catch (error) {
      recordResult(sync.vault, explain(error));
      fail(`Sync failed: ${explain(error)}`);
      return 1;
    }
  }
  if (report.applied.length + report.pushed.length + report.conflicts.length === 0) ok("Up to date.");
  recordResult(sync.vault, null, sync.client.address());
  return 0;
}

/**
 * Sync spec §8.4: ask which value stays for each conflict, naming the other
 * device's change only by its length unless --reveal. Without a terminal,
 * --keep decides; with neither, list them and stop. Null when some stay open.
 */
async function settleConflicts(
  sync: SyncContext,
  report: SyncReport,
  options: { keep: "local" | "remote" | null; reveal: boolean; deps: SyncDeps },
): Promise<number | null> {
  const conflicts = openConflicts(sync.vault);
  if (options.keep) {
    const keep = options.keep;
    settle(sync, conflicts.map((ref) => ({ ref, keep })), report);
    ok(`Kept the ${options.keep === "local" ? "value on this device" : "other device's value"} for ${plural(conflicts.length, "conflict")}.`);
    return conflicts.length;
  }
  if (!isInteractive(options.deps)) {
    fail(`${plural(conflicts.length, "key was", "keys were")} changed on this device and another one:`);
    for (const ref of conflicts) console.log(`  ${describe(ref)}`);
    console.log(`Run ${cliName()} sync in a terminal to choose, or ${cliName()} sync --keep local|remote.`);
    return null;
  }
  const prompter = options.deps.prompter ?? new ClackPrompter();
  const shown = (value: string | null) =>
    value === null ? "deleted" : options.reveal ? value : `${plural(value.length, "character")}`;
  // Every answer first; then one backup of every losing value, then the changes.
  const choices: { ref: SyncKey; keep: "local" | "remote" }[] = [];
  const keptRevealed: number[] = [];
  for (const ref of conflicts) {
    const row = sync.vault.sync.row(ref)!;
    const environment = ref.environment ?? "";
    const local = sync.vault.getSecret({ scope: ref.scope, key: ref.key }, environment);
    const remote = conflictValue(sync, ref, row.conflict!);
    // --reveal puts values in the labels below: log the reveal before it is on screen.
    // One row per conflict, however many of its two values are shown.
    const revealRow = options.reveal && (local !== null || remote !== null) ? sync.vault.record("reveal", ref, environment || null) : null;
    const where = environment ? `${ref.scope}, in ${environment}` : ref.scope;
    const answer = await prompter.select(
      `${bold(ref.key)} (${where}) was changed on this device and another one. Which value stays?`,
      [
        { value: "local", label: `This device (${shown(local)})` },
        { value: "remote", label: `The other device (${shown(remote)})` },
      ],
      "local",
    );
    choices.push({ ref, keep: answer as "local" | "remote" });
    if (revealRow !== null && answer === "remote" && remote !== null) keptRevealed.push(revealRow);
  }
  settle(sync, choices, report);
  // Keeping the other device's value rewrites the secret after the reveal was
  // logged. Move the row past that write, or the rotation hint would read the
  // revealed value as already changed.
  for (const id of keptRevealed) sync.vault.restampAudit(id);
  ok(`Settled ${plural(conflicts.length, "conflict")}. The value that lost is in the sync backup.`);
  return conflicts.length;
}

/** The `Pulls` value in `sync status`. */
function pullsLine(vault: Vault, deps: SyncDeps): string {
  const timer = timerStatus(deps);
  if (timer.state === "unavailable") return dim(`not scheduled (${timer.reason})`);
  if (timer.state === "missing") return yellow("not scheduled yet: added on the next sync");
  const last = vault.getMeta(SYNC_META.lastTimer);
  return `every 5 minutes (${timer.kind}), last ran ${when(last === null ? null : Number(last))}`;
}

async function status(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const json = args.length === 1 && args[0] === "--json";
  if (args.length > 0 && !json) {
    fail(`Usage: ${cliName()} sync status [--json]`);
    return 2;
  }
  const ctx = await open();
  try {
    const config = loadSync(ctx.vault, ctx.dataKey);
    if (!config) {
      if (json) console.log(JSON.stringify({ on: false }));
      else notOn();
      return 0;
    }
    const rows = ctx.vault.sync.rows();
    const pending = rows.filter((r) => r.dirty && !r.conflict).length;
    const conflicts = rows.filter((r) => r.conflict).length;
    const { lastOk, lastError } = lastResult(ctx.vault);
    const shown = shownAddress(config.servers, ctx.vault.getMeta(SYNC_META.lastAddress));
    const others = config.servers.filter((url) => url !== shown);
    if (json) {
      console.log(
        JSON.stringify({
          on: true,
          server: shown,
          servers: config.servers,
          pinned: config.pin !== null,
          lastSync: lastOk,
          pending,
          conflicts,
          lastError: lastError ?? null,
        }),
      );
      return 0;
    }
    console.log(`Server        ${shown}${others.length > 0 ? ` (also ${others.join(", ")})` : ""}`);
    if (config.pin) console.log(`Certificate   pinned (${formatPin(config.pin)})`);
    console.log(`Last sync     ${when(lastOk)}`);
    console.log(`Pulls         ${pullsLine(ctx.vault, deps)}`);
    console.log(`Pending       ${plural(pending, "change")} to push`);
    console.log(`Conflicts     ${conflicts === 0 ? "none" : yellow(`${conflicts} open: run ${cliName()} sync to settle`)}`);
    if (lastError) console.log(yellow(`Last error    ${lastError}`));
    return 0;
  } finally {
    ctx.vault.close();
  }
}

async function devices(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const json = args.length === 1 && args[0] === "--json";
  if (args.length > 0 && !json) {
    fail(`Usage: ${cliName()} sync devices [--json]`);
    return 2;
  }
  const ctx = await open();
  try {
    const sync = contextFor(ctx, deps);
    if (!sync) {
      notOn();
      return 1;
    }
    let list;
    try {
      // The newest access list first: a machine added since this device last
      // synced is in it, and its role comes from it, never from the server.
      if (sync.config.v2) await refreshTrust(sync);
      list = (await sync.client.devices()).devices;
    } catch (error) {
      fail(`Could not list devices: ${explain(error)}`);
      return 1;
    }
    // Spec §8.4: your devices and machines together, with a role.
    const trusted = sync.config.v2 ? parseAccessList(sync.config.v2.accessList.body) : null;
    const roleOf = (id: string) => (trusted ? (entryOf(trusted, id)?.role ?? null) : "owner");
    if (json) {
      console.log(
        JSON.stringify(
          list.map((d) => {
            const name = verifiedName(sync.config.syncKey, sync.config.vaultId, d);
            return {
              role: roleOf(d.id),
              name: name?.name ?? null,
              platform: name?.platform ?? null,
              verified: Boolean(name),
              fingerprint: fingerprint(d.signPub),
              addedAt: d.addedAt,
              lastSeen: d.lastSeen,
              thisDevice: d.id === sync.config.deviceId,
            };
          }),
        ),
      );
      return 0;
    }
    for (const d of list) {
      const name = verifiedName(sync.config.syncKey, sync.config.vaultId, d);
      // A name this key cannot open was sealed after a rotation elsewhere: a sync picks up the new key.
      // A name it opens whose keys differ from the listed ones is a real mismatch.
      const label = name
        ? `${name.name}${name.platform ? ` (${name.platform})` : ""}`
        : openName(sync.config.syncKey, sync.config.vaultId, d.id, d.sealedName)
          ? yellow("(unverified: its keys do not match its sealed name)")
          : dim(`(name sealed with a newer key: run ${cliName()} sync to read it)`);
      const me = d.id === sync.config.deviceId ? `  ${dim("this device")}` : "";
      const role = roleOf(d.id) === "machine" ? `  ${dim("machine")}` : "";
      console.log(
        `${label}${role}  ${dim(fingerprint(d.signPub))}  added ${when(d.addedAt)}  last seen ${when(d.lastSeen)}${me}`,
      );
    }
    return 0;
  } finally {
    ctx.vault.close();
  }
}

/**
 * After `sync off` on the device that installed the server: the server keeps
 * running, and this device keeps its record, so it names how another device
 * takes it over. Easy-sync spec §9.
 */
function nameManage(): void {
  const record = readInstallRecord();
  if (record !== null) info(manageLine(record));
}

async function off(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const deleteVault = args.includes("--delete-vault");
  if (args.some((a) => a !== "--delete-vault")) {
    fail(`Usage: ${cliName()} sync off [--delete-vault]`);
    return 2;
  }
  const ctx = await open();
  try {
    let sync: SyncContext | null;
    try {
      sync = contextFor(ctx, deps);
    } catch (error) {
      // Any other failure, reading the vault say, leaves sync as it is.
      if (!(error instanceof SyncSettingsError)) throw error;
      // Damaged settings name no server or key to leave with. Every other
      // sync command says to run this one, so it must still turn sync off.
      forgetSync(ctx.vault);
      removeTimer(deps);
      info(
        "This device's sync settings could not be read, so it could not leave the vault on the server. " +
          "Sync is off here; your secrets stay here.",
      );
      nameManage();
      return 0;
    }
    if (!sync) {
      notOn();
      return 0;
    }
    if (machineSelf(sync)) {
      // Only your own devices sign the access list, so a machine can't take
      // itself out: it stops syncing here, and stays listed until removed.
      if (deleteVault) {
        fail("A machine can't delete the vault. Turn sync off without --delete-vault.");
        return 2;
      }
      // What it pulled stays, and so do its end time and --no-reveal.
      const limits = machineLimits(ctx.vault);
      ctx.vault.transaction(() => {
        forgetSync(ctx.vault);
        keepMachineLimits(ctx.vault, limits);
      });
      removeTimer(deps);
      ok("Sync is off for this machine. What it pulled stays here, with its end time and --no-reveal.");
      info(`It stays in the vault, with its grants, until one of your own devices removes it: ${cliName()} machine remove <name>`);
      return 0;
    }
    try {
      if (deleteVault) await sync.client.deleteVault();
      else if (sync.config.v2) {
        // Format 2: this device signs the access list without itself (plan decision 12).
        await leave2(sync);
      } else await sync.client.removeSelf();
    } catch (error) {
      if (isUnknownDevice(error)) {
        // Already out of the vault: there is nothing to leave on the server.
        forgetSync(ctx.vault);
        removeTimer(deps);
        ok("This device was no longer in the synced vault. Sync is off for it; your secrets stay here.");
        nameManage();
        return 0;
      }
      if (error instanceof SyncHttpError && error.code === "pin_mismatch") {
        // Another key answers at the server's address: a server that started again with
        // new data, or something in its place. Neither can take this device out of the
        // vault, so leaving waits for nothing.
        forgetSync(ctx.vault);
        removeTimer(deps);
        info(
          deleteVault
            ? "The server answered with a key this device does not trust, so the vault on the server was not deleted. " +
                "Sync is off here; your secrets stay here."
            : "The server answered with a key this device does not trust, so this device could not remove itself from the vault there. " +
                `Sync is off here; your secrets stay here. To sync again, run ${cliName()} sync setup and pair your other devices again.`,
        );
        nameManage();
        return 0;
      }
      if (error instanceof SyncHttpError && error.code === "last_device") {
        fail(
          `This is the vault's last device. Run ${cliName()} sync off --delete-vault to delete the vault on the server too, ` +
            "or keep syncing.",
        );
        return 1;
      }
      fail(`Could not leave the vault: ${explain(error)}. Sync stays on.`);
      return 1;
    }
    recordDevice(ctx.vault);
    forgetSync(ctx.vault);
    removeTimer(deps);
    ok(deleteVault ? "Deleted the vault on the server. Sync is off; your secrets stay here." : "Sync is off for this device. Your secrets stay here.");
    nameManage();
    return 0;
  } finally {
    ctx.vault.close();
  }
}

/**
 * Sync spec §7.1, on a device already in the vault: open a pairing slot,
 * show the line that joins it, wait for the new device's answer, and add that
 * device only once someone here says yes. The answer is sealed with the
 * pairing's secret, so one the server wrote itself does not open.
 */
async function addDevice(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  if (args.length > 0) {
    fail(`Usage: ${cliName()} sync add-device`);
    return 2;
  }
  // The question cannot be answered ahead of time: there is no --yes for it.
  if (!isInteractive(deps)) {
    fail(`${cliName()} sync add-device asks you to confirm the new device, so it needs a terminal.`);
    return 2;
  }
  const ctx = await open();
  try {
    const sync = contextFor(ctx, deps);
    if (!sync) {
      notOn();
      return 1;
    }
    const secret = newPairingSecret();
    const pairingId = pairingIdOf(secret);
    try {
      // The key a new device receives must be the current one.
      await pull(sync, emptyReport());
      await sync.client.openPairing(pairingId);
    } catch (error) {
      fail(`Could not start pairing: ${explain(error)}`);
      return 1;
    }

    let added = false;
    /** False while the server may have added the device without saying so. */
    let settled = true;
    let answerId: string | null = null;
    try {
      // The value is a secret while the slot is open: it goes to the terminal
      // and the clipboard's stdin, never to a log or another command's argv.
      const line = `${cliName()} sync join ${encodeJoinValue({ urls: sync.config.servers, pin: sync.config.pin, secret })}`;
      console.log("On the new device, run:");
      console.log("");
      console.log(`  ${line}`);
      console.log(dim(`  If the new device runs an older Kerstel, update it first with: ${cliName()} update`));
      console.log("");
      const copied = (deps.clipboard ?? copyToClipboard)(line);
      console.log(
        dim(`${copied ? "Copied to the clipboard. " : ""}It works once and expires in 10 minutes. Waiting for the new device…`),
      );

      const payload = await waitFor(async () => (await sync.client.readPairing(pairingId)).payload, POLL_MS.addDevice, deps);
      if (payload === null) {
        fail(`The pairing expired before a device used it. Run ${cliName()} sync add-device for a new one.`);
        return 1;
      }
      const answer = openPairingAnswer(secret, payload);
      if (!answer || !isId(answer.deviceId) || !isPublicKey(answer.signPub) || !isPublicKey(answer.encPub)) {
        fail("A device answered without this pairing's secret, so it was not added. Nothing was changed.");
        return 1;
      }
      answerId = answer.deviceId;
      const label = `${answer.name}${answer.platform ? ` (${answer.platform})` : ""}`;
      console.log(`New device: ${bold(label)}, key fingerprint ${fingerprint(answer.signPub)}`);
      const prompter = deps.prompter ?? new ClackPrompter();
      const choice = await prompter.select(
        "Add it? It will be able to read every secret in this vault.",
        [
          { value: "no", label: "No" },
          { value: "yes", label: "Yes, add it" },
        ],
        "no",
      );
      if (choice !== "yes") {
        info("The device was not added.");
        return 0;
      }

      const send = async () => {
        // Format 2: the access list and keys this device trusts now, so the
        // version that adds the new device follows the latest one.
        if (sync.config.v2) await refreshTrust(sync);
        const { vaultId, epoch, syncKey } = sync.config;
        const v2 = sync.config.v2 ? addedDevice(sync, { id: answer.deviceId, signPub: answer.signPub, encPub: answer.encPub }) : null;
        const sealedKey = v2 ? v2.sealedKey : sealSyncKey(syncKey, answer.encPub, { vaultId, deviceId: answer.deviceId, epoch });
        // Past this point a failure may not mean the device was refused: the
        // server may have added it and lost the answer. The slot then holds the
        // confirmation the new device is waiting for, so it stays unless the
        // device is known not to be in the vault.
        settled = false;
        await sync.client.addDevice({
          device: {
            id: answer.deviceId,
            signPub: answer.signPub,
            encPub: answer.encPub,
            sealedName: sealName(syncKey, vaultId, answer.deviceId, {
              name: answer.name,
              platform: answer.platform,
              signPub: answer.signPub,
              encPub: answer.encPub,
            }),
          },
          epoch,
          sealedKey,
          pairingId,
          ...(v2 ? { accessList: v2.accessList, sliceKeys: v2.sliceKeys } : {}),
          confirmation: pairingConfirmation(secret, { vaultId, deviceId: answer.deviceId, epoch, sealedKey, accessListHash: v2?.hash }),
        });
      };
      // Another owner changed the access list meanwhile: sign the next version again.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await send();
          break;
        } catch (error) {
          const moved = error instanceof SyncHttpError && error.code === "vault_moved" && sync.config.v2 !== null;
          if (!moved || attempt >= 5) throw error;
        }
      }
      added = true;
      recordDevice(ctx.vault);
      ok(`Added ${label}. It pulls the vault as it finishes joining.`);
      return 0;
    } catch (error) {
      if (!settled) {
        const refused = error instanceof SyncHttpError && error.status >= 400 && error.status < 500;
        if (refused) settled = true;
        else {
          try {
            const listed = (await sync.client.devices()).devices.some((d) => d.id === answerId);
            if (listed) {
              added = true;
              recordDevice(ctx.vault);
              ok("Added the device. It pulls the vault as it finishes joining.");
              return 0;
            }
            settled = true;
          } catch {
            // Still unknown: leave the slot to expire, so a device that was added can finish joining.
          }
        }
      }
      if (error instanceof SyncHttpError && error.code === "epoch_mismatch") {
        fail(`The sync key changed while you were pairing. Run ${cliName()} sync add-device again.`);
      } else {
        fail(`Could not add the device: ${explain(error)}`);
      }
      return 1;
    } finally {
      // Declined, expired or refused: the slot goes, and the new device's wait ends.
      if (!added && settled) await sync.client.closePairing(pairingId).catch(() => undefined);
    }
  } finally {
    ctx.vault.close();
  }
}

/**
 * Sync spec §7.1 and §10, on the new device: answer the pairing slot, wait
 * for the other device to confirm, check that the sealed key is the one it
 * confirmed, then pull the vault and merge this vault's own secrets into it.
 * It takes the `ks1-…` value from `add-device` (on the command line or pasted
 * at a hidden prompt), or the older `<url> <code>` pair.
 */
export async function join(
  args: string[],
  deps: SyncDeps,
  open: () => Promise<CliContext>,
  mode: "device" | "machine" = "device",
): Promise<number> {
  const machine = mode === "machine";
  const usage = () => {
    fail(machine ? `Usage: ${cliName()} machine join [<value> | -]` : `Usage: ${cliName()} sync join [<value>]`);
    return 2;
  };
  // `machine join -` reads the value from stdin, so it never shows in a process list (spec §8.1).
  const fromStdin = machine && args.length === 1 && args[0] === "-";
  if (args[0]?.startsWith("-") && !fromStdin) return usage();
  let words = args;
  if (fromStdin) words = (await (deps.stdin ?? (() => Bun.stdin.text()))()).split(/\s+/);
  if (words.length === 0) {
    if (!isInteractive(deps)) return usage();
    try {
      const from = machine ? "machine add" : "sync add-device";
      const pasted = await (deps.prompter ?? new ClackPrompter()).text(`Paste the line from ${from}`, { secret: true });
      words = pasted.split(/\s+/);
    } catch (error) {
      if (error instanceof CancelledError) {
        fail(error.message);
        return 130;
      }
      throw error;
    }
  }
  const input = parseJoinInput(words);
  if ("error" in input) {
    if (input.error === "empty") return usage();
    if (input.error === "bad-url") {
      fail(`${input.url} is not a server Kerstel will send your vault to. Use https://, or http:// to this machine.`);
    } else if (input.error === "bad-code") {
      fail(`That is not a pairing code. Copy the whole KS-… code that ${cliName()} sync add-device shows.`);
    } else if (input.error === "newer") {
      fail(`That join value is from a newer Kerstel. Update this device with ${cliName()} update, then run it again.`);
    } else {
      fail(`That is not a join value, or it was cut short. Copy the whole line that ${cliName()} sync add-device shows.`);
    }
    return 2;
  }
  if (input.machine && !machine) {
    fail(`That join value is for a machine. On the machine, run: ${cliName()} machine join`);
    return 2;
  }
  if (machine && !input.machine) {
    fail(`That join value is for one of your own devices: run ${cliName()} sync join. To add a machine, run ${cliName()} machine add on one of your devices.`);
    return 2;
  }
  const servers = input.urls.map(normaliseServerUrl);
  const unsafe = servers.find((url) => !isSafeServerUrl(url));
  if (unsafe !== undefined) {
    fail(`${unsafe} is not a server Kerstel will send your vault to. Use https://, or http:// to this machine.`);
    return 2;
  }
  // The older `<url> <code>` form carries no pin. A `ks1-` value may be wrapped over several words.
  const { pin, secret } = input;
  const codeForm = !words.some((word) => /^ks\d/i.test(word));
  if (pin && !servers.every(isHttps)) {
    fail(PIN_NEEDS_HTTPS);
    return 2;
  }

  const ctx = await open();
  try {
    if (loadSync(ctx.vault, ctx.dataKey)) {
      fail(`Sync is already on for this vault. To join another one, run ${cliName()} sync off first.`);
      return 1;
    }
    const left = leftMachineProblem(ctx.vault);
    if (left) {
      fail(left);
      return 1;
    }
    // A machine's vault holds what it was granted and nothing else: anything
    // here would stay on the machine, outside what your devices can see.
    if (machine && (ctx.vault.listSecrets().length > 0 || ctx.vault.listEnvironments().length > 0)) {
      fail(
        "This vault already holds secrets or environments, and a machine's vault holds only what it was granted. " +
          "Join from an empty vault, such as one for another user or another KERSTEL_HOME.",
      );
      return 1;
    }
    const keys = generateDeviceKeys();
    const deviceId = newId();
    const me = thisDevice(deps);
    const signPub = publicKeyOf(keys.sign);
    const pairingId = pairingIdOf(secret);
    const sealedAnswer = sealPairingAnswer(secret, { v: 1, deviceId, signPub, encPub: publicKeyOf(keys.enc), ...me });
    // The value may name several addresses for one server. The pairing client
    // moves on only from an address that can't be reached; the first that
    // answers is the one this device polls and joins through.
    let tried = servers[0]!;
    let attempts = 0;
    const pairing = pairingClient(servers, deps.fetch, pin, (url) => {
      tried = url;
      attempts += 1;
      // Named before the request, so the person sees which server each attempt goes to.
      console.log(`Joining the vault on ${url}.`);
    });
    try {
      await pairing.answer(pairingId, sealedAnswer);
    } catch (error) {
      const code = error instanceof SyncHttpError ? error.code : null;
      if (code === "pairing_used" && attempts > 1) {
        // An address before this one may have delivered the answer and then timed out.
        fail("That pairing may already have been answered. On the other device, check whether this device was added.");
      } else if (code === "not_found" || code === "pairing_used") {
        fail(`That pairing expired or was already used. Run ${cliName()} sync add-device on the other device for a new one.`);
      } else {
        fail(`Could not join: ${explainBeforeSync(error, tried, JOIN_PIN_DOES_NOT_MATCH)}`);
        if (codeForm && isUnpinnedSelfSigned(error)) {
          info(`If this server pins its own certificate, pair with the ks1- line from ${cliName()} sync add-device instead.`);
        }
      }
      return 1;
    }
    const server = pairing.address() ?? tried;
    if (machine) {
      console.log(dim(`Waiting for your device to add this machine. ${cliName()} machine add adds it as soon as it sees this, or that device's next sync does…`));
    } else {
      console.log(`This device: ${bold(me.name)}, key fingerprint ${fingerprint(signPub)}`);
      console.log(dim("Confirm it on the other device, and check that it shows the same fingerprint. Waiting…"));
    }

    let accepted;
    try {
      accepted = await waitFor(
        async () => {
          const state = await pairing.state(pairingId);
          return state.state === "accepted" ? state : null;
        },
        POLL_MS.join,
        deps,
        // The server ends the wait when the slot closes; a machine's may be open a day.
        machine ? TIMING.pairingMaxTtlMs : TIMING.pairingTtlMs,
      );
    } catch (error) {
      fail(`Could not join: ${explainBeforeSync(error, server, JOIN_PIN_DOES_NOT_MATCH)}`);
      return 1;
    }
    if (!accepted) {
      fail("The pairing expired, or the other device said no. Nothing was changed.");
      return 1;
    }

    // The address that answered, alone: the rest of this process goes there, as a client's would.
    const client = syncClient({ servers: [server], vaultId: accepted.vaultId, deviceId, sign: keys.sign, fetch: deps.fetch, now: deps.now, pin });
    let sealed;
    let joined: Awaited<ReturnType<typeof joinedAccessList>> = null;
    // The other device made this HMAC with the pairing's secret over the key it
    // sealed. A key the server sealed itself, or a vault it swapped in, fails here.
    const confirms = (sealedKey: string, epoch: number, accessListHash?: string) =>
      same(
        Buffer.from(pairingConfirmation(secret, { vaultId: accepted.vaultId, deviceId, epoch, sealedKey, accessListHash })),
        Buffer.from(String(accepted.confirmation ?? "")),
      );
    let confirmed: boolean;
    try {
      sealed = await client.keysV2();
      if (machine) {
        // A machine holds no directory key: the confirmation covers the access
        // list alone, which must list this device as a machine.
        joined =
          sealed.sealedKey === null && sealed.slices !== undefined
            ? await joinedAccessList(client, accepted.vaultId, deviceId, (hash) => confirms("", sealed!.epoch, hash), {
                signPub: publicKeyOf(keys.sign),
                encPub: publicKeyOf(keys.enc),
              })
            : null;
        confirmed = joined !== null && entryOf(parseAccessList(joined.accessList.body), deviceId)?.role === "machine";
      } else if (sealed.sealedKey === null) confirmed = false;
      else if (sealed.slices === undefined) confirmed = confirms(sealed.sealedKey, sealed.epoch);
      else {
        // Format 2: the confirmation also covers the access list that adds this
        // device (plan decision 13), and every later version must follow it.
        const sealedKey = sealed.sealedKey;
        joined = await joinedAccessList(client, accepted.vaultId, deviceId, (hash) => confirms(sealedKey, sealed!.epoch, hash), {
          signPub: publicKeyOf(keys.sign),
          encPub: publicKeyOf(keys.enc),
        });
        confirmed = joined !== null;
      }
    } catch (error) {
      fail(`Could not join: ${explainBeforeSync(error, server, JOIN_PIN_DOES_NOT_MATCH)}`);
      return 1;
    }
    if (!confirmed) {
      fail(
        machine
          ? "What the server sent is not what your device confirmed, so this machine did not join and nothing was saved. " +
              `On your device, remove it (${cliName()} machine remove <its name>), then add it again. If it happens again, do not trust this server.`
          : "The key the server sent is not the one the other device confirmed, so this device did not join and nothing " +
              `was saved. On the other device, remove this one (${cliName()} sync remove-device "${me.name}"), then pair again. ` +
              "If it happens again, do not trust this server.",
      );
      return 1;
    }
    // Only now is the vault's format known. A format-1 vault can't carry this
    // vault's environments: leave it again, so the other device lists nobody.
    if (!joined && ctx.vault.listEnvironments().length > 0) {
      try {
        await client.removeSelf();
      } catch {
        // Listed until the other device removes it; the message below says how.
      }
      environmentsBlockSync(ctx.vault, "vault");
      return 1;
    }
    const config: SyncConfig = {
      // Every address in the value, in order: another network may reach another one.
      servers,
      pin,
      vaultId: accepted.vaultId,
      deviceId,
      epoch: sealed.epoch,
      // A machine never uses one: a random key stands in, opening nothing.
      syncKey: machine
        ? randomBytes(32)
        : joined
        ? openDirectoryKey(sealed.sealedKey!, keys.enc, { vaultId: accepted.vaultId, deviceId, epoch: sealed.epoch }, (id) => joined!.sealers[id]).key
        : openSyncKey(sealed.sealedKey!, keys.enc, { vaultId: accepted.vaultId, deviceId, epoch: sealed.epoch }),
      keys,
      head: 0,
      v2: joined,
    };
    // One transaction: the settings, every secret here marked to merge, and a
    // full pull owed. An interrupted join finishes on the next sync.
    ctx.vault.transaction(() => {
      if (!joined) refuseEnvironments(ctx.vault, "vault");
      writeSync(ctx.vault, ctx.dataKey, config);
      if (machine) ctx.vault.setMeta(MACHINE_META, "1");
      else ctx.vault.sync.trackAll();
      setFullPull(ctx.vault, true);
    });
    recordDevice(ctx.vault);
    ok(machine ? `Joined the vault on ${server} as a machine.` : `Joined the vault on ${server}.`);

    const sync: SyncContext = { vault: ctx.vault, dataKey: ctx.dataKey, config, client };
    let report: SyncReport | null = null;
    try {
      report = await syncOnce(sync);
    } catch (error) {
      recordResult(ctx.vault, explain(error));
      fail(`The first sync failed: ${explain(error)}. Run ${cliName()} sync to finish it.`);
    }
    const code = report === null ? 1 : await finish(sync, report, { keep: null, reveal: false, deps });
    if (machine && report !== null) for (const line of machineSummary(sync)) info(line);
    // The device has joined either way: its pulls finish a first sync that failed.
    schedule(ctx.vault, deps);
    return code;
  } finally {
    ctx.vault.close();
  }
}

/** Sync spec §7.3: remove another device, which replaces the sync key. */
/**
 * Environments spec §11: moves a format-1 vault to format 2, which carries
 * environments. One request, from this device, once every device in the
 * vault runs a Kerstel that reads format 2 and has synced with it.
 */
async function upgrade(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  if (args.length > 0) {
    fail(`Usage: ${cliName()} sync upgrade`);
    return 2;
  }
  const ctx = await open();
  try {
    const sync = contextFor(ctx, deps);
    if (!sync) {
      notOn();
      return 1;
    }
    if (sync.config.v2) {
      ok("This vault already uses the sync format that carries environments.");
      return 0;
    }
    const report = emptyReport();
    try {
      const health = await sync.client.health();
      if (!(health.formats ?? [1]).includes(SYNC_FORMAT)) {
        fail(`The server runs a kerstel-server too old for environments. Update it first, then run ${cliName()} sync upgrade again.`);
        return 1;
      }
      // Brings this copy up to date and sends what changed here, so the upgrade starts from the server's latest.
      const first = await syncOnce(sync);
      if (first.conflicts.length > 0) {
        fail(`Settle the open sync conflicts first: run ${cliName()} sync.`);
        return 1;
      }
      const outdated = await outdatedDevices(sync);
      if (outdated.length > 0) {
        fail(
          `${plural(outdated.length, "device runs", "devices run")} a Kerstel that can't read the new format yet: ${outdated.join(", ")}. ` +
            `Update Kerstel there and run ${cliName()} sync once, then run ${cliName()} sync upgrade again.`,
        );
        return 1;
      }
      await upgradeVault(sync, report, (c, r) => pull(c, r));
      recordResult(ctx.vault, null, sync.client.address());
    } catch (error) {
      recordResult(ctx.vault, explain(error));
      fail(`Could not upgrade the vault: ${explain(error)}`);
      return 1;
    }
    ok(`Upgraded. This vault now syncs environments. Add one with ${cliName()} env add <name>.`);
    return 0;
  } finally {
    ctx.vault.close();
  }
}

async function removeDevice(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  if (args.length !== 1 || args[0]!.startsWith("-")) {
    fail(`Usage: ${cliName()} sync remove-device <name>`);
    return 2;
  }
  const wanted = args[0]!;
  const ctx = await open();
  try {
    const sync = contextFor(ctx, deps);
    if (!sync) {
      notOn();
      return 1;
    }
    const report = emptyReport();
    let list;
    try {
      // Names are sealed with the current key: after a rotation elsewhere, only a pull can read them.
      await pull(sync, report);
      list = (await sync.client.devices()).devices;
    } catch (error) {
      recordResult(ctx.vault, explain(error));
      fail(`Could not list devices: ${explain(error)}`);
      return 1;
    }
    // A name, or a fingerprint for two devices with the same name.
    const compact = (s: string) => s.replace(/\s/g, "").toUpperCase();
    const matches = list
      .map((d) => ({ device: d, name: verifiedName(sync.config.syncKey, sync.config.vaultId, d) }))
      .filter((d) => d.name?.name === wanted || compact(fingerprint(d.device.signPub)) === compact(wanted));
    if (matches.length === 0) {
      fail(`No device in this vault is called "${wanted}". Run ${cliName()} sync devices to see their names.`);
      return 1;
    }
    if (matches.length > 1) {
      fail(`${matches.length} devices are called "${wanted}". Name one by its fingerprint, from ${cliName()} sync devices.`);
      return 1;
    }
    const target = matches[0]!;
    if (target.device.id === sync.config.deviceId) {
      fail(`That is this device. To stop syncing it, run ${cliName()} sync off.`);
      return 1;
    }

    const fp = fingerprint(target.device.signPub);
    const label = target.name ? `${target.name.name} (${fp})` : fp;
    try {
      await rotateKey(sync, [target.device.id], report);
      // Changes made here before the rotation go out under the new key.
      await push(sync, report);
    } catch (error) {
      recordResult(ctx.vault, explain(error));
      fail(`Could not remove ${label}: ${explain(error)}`);
      return 1;
    }
    recordResult(ctx.vault, null, sync.client.address());
    recordDevice(ctx.vault);
    if (report.applied.length > 0) ok(`Pulled ${plural(report.applied.length, "change")} from your other devices.`);
    ok(`Removed ${label} and replaced the sync key. Your other devices pick up the new key on their next sync.`);
    console.log(
      yellow(
        `${label} already had every value in this vault. Rotate any secret it should no longer hold, at its provider: ` +
          "Kerstel cannot do that for you.",
      ),
    );
    return 0;
  } finally {
    ctx.vault.close();
  }
}

/**
 * Environments don't sync until sync carries them (environments and machines
 * spec §11): sync payloads have no environment, so a per-environment value
 * would arrive elsewhere as the key's only value. Refused, and says so.
 */
function environmentsBlockSync(vault: Vault, why: "server" | "vault" = "server"): boolean {
  const environments = vault.listEnvironments();
  if (environments.length === 0) return false;
  fail(environmentsBlockMessage(environments, why));
  return true;
}

function environmentsBlockMessage(environments: string[], why: "server" | "vault" = "server"): string {
  const reason =
    why === "server"
      ? "the server runs a kerstel-server too old to sync them. Update the server first"
      : `the synced vault uses the older sync format, which can't carry them. On a device that already syncs it, run ${cliName()} sync upgrade, then join again`;
  return (
    `This vault has environments (${environments.join(", ")}), and ${reason}. ` +
    `Or, to sync now without them, give each key one value again with ${cliName()} set <scope>/<KEY> --shared, then remove the environments with ${cliName()} env rm.`
  );
}

/** `environmentsBlockSync` inside the transaction that turns sync on: throws, so nothing is written. */
function refuseEnvironments(vault: Vault, why: "server" | "vault" = "server"): void {
  const environments = vault.listEnvironments();
  if (environments.length > 0) throw new Error(environmentsBlockMessage(environments, why));
}
