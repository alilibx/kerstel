import type { AccessEntry } from "../../../server/src/access-list";
import type { DeviceOut } from "../../../server/src/protocol";
import { copyToClipboard } from "../clipboard";
import { openContext, type CliContext } from "../context";
import { bold, dim, fail, info, ok, yellow } from "../output";
import { newPairingSecret, pairingIdOf, verifiedName } from "../sync/crypto";
import type { SyncContext } from "../sync/engine";
import { refreshTrust, trustedList } from "../sync/engine2";
import { encodeJoinValue } from "../sync/join-value";
import {
  completeJoin,
  grantLabel,
  keysInGrant,
  machineSelf,
  machineSummary,
  ownGrants,
  parseExpiry,
  parseGrants,
  parseValid,
  pendingJoins,
  savePendingJoins,
  type JoinOutcome,
  type NamedGrant,
  type PendingJoin,
} from "../sync/machine";
import { cliName } from "../ui/cli-name";
import { TIMING } from "../../../server/src/protocol";
import { POLL_MS, contextFor, explain, join, lockedOpen, notOn, plural, waitFor, when, type SyncDeps } from "./sync";

/**
 * `kerstel machine`: servers, CI runners and agent sandboxes that get only
 * what you grant them. Environments and machines spec §8, machines plan C2.
 */

const usage = () => `Usage:
  ${cliName()} machine add <name> --grant <project:env>[,…] [--write] [--expires <when>] [--valid <time>]
                                       Show a one-time line that adds a machine
  ${cliName()} machine join [<value> | -]   On the machine: join with that line (- reads it from stdin)
  ${cliName()} machine ls [--json]          Machines, their grants, end times and last sync
  ${cliName()} machine show <name>          One machine, with the keys its grants cover`;

export async function machineCommand(args: string[], deps: SyncDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  const plain = deps.context ?? (() => openContext());
  const open = lockedOpen(plain);
  if (sub === "add") return add(rest, deps, open);
  if (sub === "join") return join(rest, deps, open, "machine");
  if (sub === "ls" || sub === "list") return list(rest, deps, plain);
  if (sub === "show") return show(rest, deps, plain);
  if (sub === undefined || sub === "--help" || sub === "help") {
    console.log(usage());
    return sub === undefined ? 2 : 0;
  }
  fail(`Unknown machine command "${sub}".`);
  console.log(usage());
  return 2;
}

/** A machine's name, as you give it to `machine add`: the server never sees it. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** One of your devices with sync on in format 2, or null after saying why not. */
function ownerSync(ctx: CliContext, deps: SyncDeps): SyncContext | null {
  const sync = contextFor(ctx, deps);
  if (!sync) {
    notOn();
    return null;
  }
  if (!sync.config.v2) {
    fail(`Machines need the sync format that carries environments. Move this vault to it with: ${cliName()} sync upgrade`);
    return null;
  }
  if (machineSelf(sync)) {
    fail("This is a machine. Add and look after machines from one of your own devices.");
    return null;
  }
  return sync;
}

interface AddFlags {
  name: string;
  grants: string[];
  write: boolean;
  expires?: string;
  noReveal: boolean;
  valid?: string;
}

function addFlags(args: string[]): AddFlags | { error: string } {
  const out: AddFlags = { name: "", grants: [], write: false, noReveal: false };
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const value = (flag: string): string | null => {
      if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("-")) return null;
      i++;
      return next;
    };
    if (arg === "--grant" || arg.startsWith("--grant=")) {
      const v = value("--grant");
      if (v === null) return { error: "--grant needs a project and an environment, such as --grant myapp:prod." };
      out.grants.push(v);
    } else if (arg === "--expires" || arg.startsWith("--expires=")) {
      const v = value("--expires");
      if (v === null) return { error: "--expires needs a time, such as 8h or 2027-01-31." };
      out.expires = v;
    } else if (arg === "--valid" || arg.startsWith("--valid=")) {
      const v = value("--valid");
      if (v === null) return { error: "--valid needs a time, such as 24h." };
      out.valid = v;
    } else if (arg === "--write") out.write = true;
    else if (arg === "--no-reveal") out.noReveal = true;
    else if (arg.startsWith("-")) return { error: `Unknown option ${arg}.` };
    else names.push(arg);
  }
  if (names.length !== 1) return { error: "Name the machine, such as: machine add prod-1 --grant myapp:prod" };
  out.name = names[0]!;
  return out;
}

/** Every name in use: your devices', the machines', and those still waiting to join. */
async function namesInUse(sync: SyncContext): Promise<Set<string>> {
  const { devices } = await sync.client.devices();
  const names = new Set<string>();
  for (const d of devices) {
    const name = verifiedName(sync.config.syncKey, sync.config.vaultId, d);
    if (name) names.add(name.name.toLowerCase());
  }
  for (const p of pendingJoins(sync.vault, sync.dataKey)) names.add(p.name.toLowerCase());
  return names;
}

/**
 * Spec §8.1: opens a pairing slot, keeps the join on this device until the
 * machine answers (plan decision 6), prints `kerstel machine join ks1-…`, and
 * waits. Stopping the wait leaves the join to this device's next sync.
 */
async function add(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const flags = addFlags(args);
  if ("error" in flags) {
    fail(flags.error);
    console.log(usage());
    return 2;
  }
  if (flags.noReveal) {
    // Not until every reveal path honours it (plan, C4): a flag that promised it and didn't would be worse than none.
    fail("--no-reveal isn't available yet: Kerstel can't keep a machine from printing a value until a coming release.");
    return 2;
  }
  if (!NAME.test(flags.name)) {
    fail(`${flags.name} can't be a machine's name. Use letters, digits, ".", "_" and "-", up to 64 characters.`);
    return 2;
  }
  const now = (deps.now ?? Date.now)();
  let expiresAt: number | undefined;
  if (flags.expires !== undefined) {
    const parsed = parseExpiry(flags.expires, now);
    if (typeof parsed !== "number") {
      fail(parsed.error);
      return 2;
    }
    expiresAt = parsed;
  }
  let validMs = TIMING.pairingTtlMs;
  if (flags.valid !== undefined) {
    const parsed = parseValid(flags.valid);
    if (typeof parsed !== "number") {
      fail(parsed.error);
      return 2;
    }
    validMs = parsed;
  }

  const ctx = await open();
  try {
    const sync = ownerSync(ctx, deps);
    if (!sync) return 1;
    const grants = parseGrants(flags.grants, ctx.vault, flags.write ? "write" : "read");
    if ("error" in grants) {
      fail(grants.error);
      return 2;
    }
    const secret = newPairingSecret();
    const pairingId = pairingIdOf(secret);
    let until: number;
    try {
      await refreshTrust(sync);
      if ((await namesInUse(sync)).has(flags.name.toLowerCase())) {
        fail(`A device or machine is already called ${flags.name}. Pick another name.`);
        return 1;
      }
      until = (await sync.client.openPairing(pairingId, flags.valid === undefined ? undefined : validMs)).expiresAt;
    } catch (error) {
      fail(`Could not start adding the machine: ${explain(error)}`);
      return 1;
    }
    const pending: PendingJoin = {
      pairingId,
      secret: secret.toString("base64url"),
      name: flags.name,
      grants,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(flags.noReveal ? { noReveal: true } : {}),
      until,
    };
    // Kept before the line is shown: a machine that joins after this command
    // stops waiting is added by this device's next sync.
    ctx.vault.transaction(() => savePendingJoins(ctx.vault, ctx.dataKey, [...pendingJoins(ctx.vault, ctx.dataKey), pending]));

    const line = `${cliName()} machine join ${encodeJoinValue({ urls: sync.config.servers, pin: sync.config.pin, secret, machine: true })}`;
    console.log(`${bold(flags.name)} will be able to ${flags.write ? "read and write" : "read"} ${grants.map(grantLabel).join(", ")}${expiresAt ? ` until ${new Date(expiresAt).toLocaleString()}` : ""}.`);
    console.log(`On ${flags.name}, run:`);
    console.log("");
    console.log(`  ${line}`);
    console.log("");
    const copied = (deps.clipboard ?? copyToClipboard)(line);
    const lasts = flags.valid === undefined ? "10 minutes" : flags.valid;
    console.log(
      dim(
        `${copied ? "Copied to the clipboard. " : ""}It works once, for ${lasts}, and anyone who has it can join as ${flags.name}: ` +
          "send it privately, over SSH or pasted into a terminal.",
      ),
    );
    if (flags.noReveal) {
      console.log(
        yellow(
          `!  --no-reveal stops Kerstel on ${flags.name} from printing a value. A program running as the same user can still read its ` +
            "keys and values, and an app can print its own environment: run an agent as another user where you can.",
        ),
      );
    }
    console.log(dim(`Waiting for ${flags.name}. You can stop waiting: this device's next sync adds it once it joins.`));

    let outcome: JoinOutcome | null;
    try {
      outcome = await waitFor(
        async () => {
          const o = await completeJoin(sync, pending);
          return o.state === "waiting" ? null : o;
        },
        POLL_MS.addDevice,
        deps,
        validMs,
      );
    } catch (error) {
      fail(`Could not add ${flags.name}: ${explain(error)}. This device's next sync tries again while the line works.`);
      return 1;
    }
    const left = pendingJoins(ctx.vault, ctx.dataKey).filter((p) => p.pairingId !== pairingId);
    savePendingJoins(ctx.vault, ctx.dataKey, left);
    if (outcome === null || outcome.state === "expired") {
      fail(`The line expired before ${flags.name} used it. Run ${cliName()} machine add again for a new one.`);
      return 1;
    }
    if (outcome.state === "refused") {
      fail("Something answered without the line's secret, so nothing was added. Run machine add again for a new line.");
      return 1;
    }
    ok(`Added ${flags.name}. It can ${flags.write ? "read and write" : "read"} ${grants.map(grantLabel).join(", ")}.`);
    return 0;
  } finally {
    ctx.vault.close();
  }
}

// ---- ls and show ----------------------------------------------------------------------------

interface MachineView {
  name: string;
  id: string;
  grants: NamedGrant[];
  expiresAt: number | null;
  noReveal: boolean;
  lastSeen: number | null;
  version: string | null;
}

async function machines(sync: SyncContext): Promise<MachineView[]> {
  await refreshTrust(sync);
  const list = trustedList(sync).list;
  const { devices } = await sync.client.devices();
  const byId = new Map<string, DeviceOut>(devices.map((d) => [d.id, d]));
  return list.devices
    .filter((d) => d.role === "machine")
    .map((entry) => {
      const d = byId.get(entry.id);
      const name = d ? verifiedName(sync.config.syncKey, sync.config.vaultId, d)?.name : undefined;
      return {
        name: name ?? `(unnamed ${entry.id.slice(0, 6)})`,
        id: entry.id,
        grants: ownGrants(sync.config, entry),
        expiresAt: entry.expiresAt ?? null,
        noReveal: entry.noReveal === true,
        lastSeen: d?.lastSeen ?? null,
        version: d?.version ?? null,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function ends(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return "no end time";
  return expiresAt <= now ? yellow(`ended ${when(expiresAt)}`) : `ends ${when(expiresAt)}`;
}

async function list(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const json = args.length === 1 && args[0] === "--json";
  if (args.length > 0 && !json) {
    fail(`Usage: ${cliName()} machine ls [--json]`);
    return 2;
  }
  const ctx = await open();
  try {
    const self = contextFor(ctx, deps);
    const me = self ? machineSelf(self) : null;
    if (self && me) {
      // On a machine: what it can read, from what it trusts here. Its name is
      // sealed with the directory key, which only your own devices hold.
      if (json) {
        console.log(
          JSON.stringify([
            {
              name: null,
              grants: ownGrants(self.config, me).map((g) => ({ project: g.scope, environment: g.environment, access: g.access })),
              expiresAt: me.expiresAt ?? null,
              noReveal: me.noReveal === true,
              lastSeen: null,
              version: null,
              joined: true,
              thisMachine: true,
            },
          ]),
        );
      } else for (const line of machineSummary(self)) console.log(line);
      return 0;
    }
    const sync = ownerSync(ctx, deps);
    if (!sync) return 1;
    let views: MachineView[];
    try {
      views = await machines(sync);
    } catch (error) {
      fail(`Could not list machines: ${explain(error)}`);
      return 1;
    }
    const waiting = pendingJoins(ctx.vault, ctx.dataKey);
    const now = (deps.now ?? Date.now)();
    if (json) {
      console.log(
        JSON.stringify([
          ...views.map((m) => ({
            name: m.name,
            grants: m.grants.map((g) => ({ project: g.scope, environment: g.environment, access: g.access })),
            expiresAt: m.expiresAt,
            noReveal: m.noReveal,
            lastSeen: m.lastSeen,
            version: m.version,
            joined: true,
          })),
          ...waiting.map((p) => ({
            name: p.name,
            grants: p.grants.map((g) => ({ project: g.scope, environment: g.environment, access: g.access })),
            expiresAt: p.expiresAt ?? null,
            noReveal: p.noReveal === true,
            lastSeen: null,
            version: null,
            joined: false,
          })),
        ]),
      );
      return 0;
    }
    if (views.length === 0 && waiting.length === 0) {
      info(`No machines yet. Add one with: ${cliName()} machine add <name> --grant <project:env>`);
      return 0;
    }
    for (const m of views) {
      const flags = m.noReveal ? `  ${dim("no reveal")}` : "";
      console.log(
        `${bold(m.name)}  ${m.grants.map(grantLabel).join(", ") || dim("no grants")}  ${ends(m.expiresAt, now)}  ` +
          `last sync ${when(m.lastSeen)}${m.version ? `  ${dim(`Kerstel ${m.version}`)}` : ""}${flags}`,
      );
    }
    for (const p of waiting) {
      console.log(`${bold(p.name)}  ${p.grants.map(grantLabel).join(", ")}  ${dim(`waiting to join until ${when(p.until)}`)}`);
    }
    return 0;
  } finally {
    ctx.vault.close();
  }
}

async function show(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  if (args.length !== 1 || args[0]!.startsWith("-")) {
    fail(`Usage: ${cliName()} machine show <name>`);
    return 2;
  }
  const wanted = args[0]!;
  const ctx = await open();
  try {
    const sync = ownerSync(ctx, deps);
    if (!sync) return 1;
    let views: MachineView[];
    try {
      views = await machines(sync);
    } catch (error) {
      fail(`Could not read the machines: ${explain(error)}`);
      return 1;
    }
    const m = views.find((v) => v.name.toLowerCase() === wanted.toLowerCase());
    const pending = pendingJoins(ctx.vault, ctx.dataKey).find((p) => p.name.toLowerCase() === wanted.toLowerCase());
    if (!m && !pending) {
      fail(`No machine is called ${wanted}. ${cliName()} machine ls lists them.`);
      return 1;
    }
    const now = (deps.now ?? Date.now)();
    const grants = m ? m.grants : pending!.grants;
    console.log(bold(m ? m.name : pending!.name));
    if (m) {
      console.log(`  ${ends(m.expiresAt, now)}, last sync ${when(m.lastSeen)}${m.version ? `, Kerstel ${m.version}` : ""}`);
      if (m.noReveal) console.log("  Kerstel there won't print a value. Apps still get theirs.");
    } else {
      console.log(`  ${dim(`Waiting to join until ${when(pending!.until)}.`)}`);
    }
    for (const g of grants) {
      const keys = keysInGrant(ctx.vault, g.scope, g.environment);
      console.log(`  ${grantLabel(g)}: ${keys.length === 0 ? dim("no keys yet") : `${plural(keys.length, "key")}: ${keys.join(", ")}`}`);
    }
    return 0;
  } finally {
    ctx.vault.close();
  }
}
