import type { AccessEntry } from "../../../server/src/access-list";
import { copyToClipboard } from "../clipboard";
import { openContext, type CliContext } from "../context";
import { bold, dim, fail, info, ok, yellow } from "../output";
import { newPairingSecret, pairingIdOf, verifiedName } from "../sync/crypto";
import type { SyncContext } from "../sync/engine";
import { changeMachines, ensureSlice, refreshTrust, trustedList } from "../sync/engine2";
import { emptyReport } from "../sync/engine";
import { parseSliceName, sliceName } from "../sync/format2";
import { encodeJoinValue } from "../sync/join-value";
import { sshMachineJoin } from "../sync/remote";
import {
  completeJoin,
  listMachines,
  type MachineView,
  grantedSliceNames,
  grantLabel,
  keysInGrant,
  keysInSlices,
  rotateAdvice,
  sliceNamesOf,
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
  ${cliName()} machine add <name> --grant <project:env>[,…] [--write] [--expires <when>] [--no-reveal] [--valid <time>] [--ssh <host>]
                                       Show a one-time line that adds a machine, or join it over SSH
  ${cliName()} machine join [<value> | -]   On the machine: join with that line (- reads it from stdin)
  ${cliName()} machine ls [--json]          Machines, their grants, end times and last sync
  ${cliName()} machine show <name>          One machine, with the keys its grants cover
  ${cliName()} machine grant <name> <project:env>… [--write]
                                       Give it more, or write where it reads
  ${cliName()} machine revoke <name> <project:env>… [--write]
                                       Take grants away (--write: only write)
  ${cliName()} machine extend <name> --expires <when|never>
                                       Move its end time
  ${cliName()} machine remove <name>        Remove it, and replace the keys it could read`;

export async function machineCommand(args: string[], deps: SyncDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  const plain = deps.context ?? (() => openContext());
  const open = lockedOpen(plain);
  if (sub === "add") return add(rest, deps, open);
  if (sub === "join") return join(rest, deps, open, "machine");
  if (sub === "ls" || sub === "list") return list(rest, deps, plain);
  if (sub === "show") return show(rest, deps, plain);
  if (sub === "grant" || sub === "revoke") return regrant(sub, rest, deps, open);
  if (sub === "extend") return extend(rest, deps, open);
  if (sub === "remove" || sub === "rm") return remove(rest, deps, open);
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
  ssh?: string;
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
    } else if (arg === "--ssh" || arg.startsWith("--ssh=")) {
      const v = value("--ssh");
      if (v === null || v === "" || v.startsWith("-")) return { error: "--ssh needs a host you can already reach with ssh, such as --ssh deploy@203.0.113.7." };
      out.ssh = v;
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

    const value = encodeJoinValue({ urls: sync.config.servers, pin: sync.config.pin, secret, machine: true });
    const line = `${cliName()} machine join ${value}`;
    console.log(`${bold(flags.name)} will be able to ${flags.write ? "read and write" : "read"} ${grants.map(grantLabel).join(", ")}${expiresAt ? ` until ${new Date(expiresAt).toLocaleString()}` : ""}.`);
    // Spec §8.1: over SSH the line goes on the session's stdin, never on screen.
    let sshExit: number | null = null;
    let sshRun: Promise<number> | null = null;
    if (flags.ssh !== undefined) {
      console.log(`Joining ${flags.name} over SSH to ${flags.ssh}. Kerstel is installed there first if it isn't already.`);
      sshRun = (deps.sshJoin ?? sshMachineJoin)(flags.ssh, value).then(
        (code) => (sshExit = code),
        (error: Error) => {
          fail(error.message);
          return (sshExit = 255);
        },
      );
    } else {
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
    }
    if (flags.noReveal) {
      console.log(
        yellow(
          `!  --no-reveal stops Kerstel on ${flags.name} from printing a value. A program running as the same user can still read its ` +
            "keys and values, and an app can print its own environment: run an agent as another user where you can.",
        ),
      );
    }
    if (sshRun === null) console.log(dim(`Waiting for ${flags.name}. You can stop waiting: this device's next sync adds it once it joins.`));

    let outcome: JoinOutcome | { state: "ssh_failed" } | null;
    try {
      outcome = await waitFor(
        async () => {
          // A session that ended without joining never will: stop waiting.
          if (sshExit !== null && sshExit !== 0) return { state: "ssh_failed" as const };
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
    if (outcome?.state === "ssh_failed") {
      // The line was never shown, so nobody else can use it: close it.
      await sync.client.closePairing(pairingId).catch(() => undefined);
      fail(`Joining ${flags.name} over SSH failed (${sshExit === 255 ? "ssh couldn't connect" : `exit ${sshExit}`}), so nothing was added. Check that ssh ${flags.ssh} works, then run machine add again.`);
      return 1;
    }
    // The host prints what it can read once it has its keys.
    if (sshRun !== null && outcome?.state === "added") await sshRun;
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
      views = await listMachines(sync);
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
      views = await listMachines(sync);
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

// ---- grant, revoke, extend, remove ---------------------------------------------------------

/** The machine called `wanted`, joined, with its current entry. Null after saying why not. */
async function machineNamed(sync: SyncContext, wanted: string): Promise<MachineView | null> {
  const views = await listMachines(sync);
  const m = views.find((v) => v.name.toLowerCase() === wanted.toLowerCase());
  if (m) return m;
  if (pendingJoins(sync.vault, sync.dataKey).some((p) => p.name.toLowerCase() === wanted.toLowerCase())) {
    fail(`${wanted} hasn't joined yet. Remove it with ${cliName()} machine remove ${wanted}, then add it again as you want it.`);
  } else {
    fail(`No machine is called ${wanted}. ${cliName()} machine ls lists them.`);
  }
  return null;
}

/** Runs `change` against one of your devices' sync, reporting a failure as `what`. */
async function withOwner(
  deps: SyncDeps,
  open: () => Promise<CliContext>,
  what: string,
  change: (sync: SyncContext) => Promise<number>,
): Promise<number> {
  const ctx = await open();
  try {
    const sync = ownerSync(ctx, deps);
    if (!sync) return 1;
    try {
      return await change(sync);
    } catch (error) {
      fail(`Could not ${what}: ${explain(error)}`);
      return 1;
    }
  } finally {
    ctx.vault.close();
  }
}

/**
 * `machine grant` and `machine revoke` (spec §8.4). A grant adds the slices it
 * names, with the project's shared values, or adds write to ones it reads; it
 * changes no key. A revoke takes them away, and the shared values with the
 * project's last grant, replacing the keys of what it loses; with --write it
 * takes away write only, and the records it signed there are signed again.
 */
async function regrant(sub: "grant" | "revoke", args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  const write = args.includes("--write");
  const unknown = args.find((a) => a.startsWith("-") && a !== "--write");
  const [name, ...values] = args.filter((a) => !a.startsWith("-"));
  if (unknown || name === undefined || values.length === 0) {
    if (unknown) fail(`Unknown option ${unknown}.`);
    fail(`Usage: ${cliName()} machine ${sub} <name> <project:env>… [--write]`);
    return 2;
  }
  return withOwner(deps, open, `change ${name}'s access`, async (sync) => {
    const grants = parseGrants(values, sync.vault, write ? "write" : "read");
    if ("error" in grants) {
      fail(grants.error);
      return 2;
    }
    const m = await machineNamed(sync, name);
    if (!m) return 1;
    const before = entryFor(sync, m.id);
    // Slices by name, created when a grant names one that has no values yet (plan decision 7).
    const ids = new Map<string, string>();
    if (sub === "grant") for (const g of grantedSliceNames(grants)) ids.set(g.name, (await ensureSlice(sync, g.name)).id);
    const idOf = (sliceName: string) => ids.get(sliceName) ?? sync.config.v2!.slices.find((s) => s.name === sliceName)?.id;
    const nextGrants = (entry: AccessEntry): AccessEntry["grants"] => {
      const out = new Map((entry.grants ?? []).map((g) => [g.slice, g.access]));
      if (sub === "grant") {
        for (const g of grantedSliceNames(grants)) {
          const id = idOf(g.name)!;
          out.set(id, out.get(id) === "write" || g.access === "write" ? "write" : "read");
        }
      } else {
        for (const g of grants) {
          const id = idOf(sliceName(g.scope, g.environment));
          if (id === undefined || !out.has(id)) continue;
          if (write) out.set(id, "read");
          else out.delete(id);
        }
        if (!write) {
          // A project's shared values go with its last grant.
          const where = (id: string) => parseSliceName(sync.config.v2!.slices.find((s) => s.id === id)?.name ?? "");
          for (const id of [...out.keys()]) {
            const shared = where(id);
            if (!shared || shared.environment !== "") continue;
            const kept = [...out.keys()].some((other) => {
              const w = where(other);
              return w !== null && w.scope === shared.scope && w.environment !== "";
            });
            if (!kept) out.delete(id);
          }
        }
      }
      return [...out].map(([slice, access]) => ({ slice, access }));
    };
    const changed = JSON.stringify(nextGrants(before)) !== JSON.stringify(before.grants ?? []);
    if (!changed) {
      info(sub === "grant" ? `${m.name} already has that.` : `${m.name} has none of that to take away.`);
      return 0;
    }
    const report = emptyReport();
    const result = await changeMachines(
      sync,
      { devices: (list) => list.devices.map((d) => (d.id === m.id ? { ...d, grants: nextGrants(d) } : d)), remove: () => [] },
      report,
    );
    // The slices it no longer reads, and their keys, from after the change, which pulled first.
    const now = entryFor(sync, m.id);
    const lostNames = sliceNamesOf(sync, result.before.devices.find((d) => d.id === m.id)).filter(
      (n) => !(now.grants ?? []).some((g) => g.slice === idOf(n)),
    );
    const keys = keysInSlices(sync.vault, lostNames);
    const after = ownGrants(sync.config, now);
    ok(`${m.name} now has ${after.length === 0 ? "no grants" : after.map(grantLabel).join(", ")}.`);
    if (result.rotated.length > 0) info(`Replaced the keys of ${result.rotated.join(", ")}, so ${m.name} can't read what's set there from now on.`);
    if (result.resigned > 0) info(`Signed ${plural(result.resigned, "value")} ${m.name} wrote again, so your devices keep accepting ${result.resigned === 1 ? "it" : "them"}.`);
    const advice = rotateAdvice(m.name, keys);
    if (advice) info(advice);
    return 0;
  });
}

/** `machine extend <name> --expires <when|never>`: a new end time, with no new key. */
async function extend(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  let expires: string | undefined;
  const names: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--expires") expires = args[++i];
    else if (arg.startsWith("--expires=")) expires = arg.slice("--expires=".length);
    else if (arg.startsWith("-")) names.push("");
    else names.push(arg);
  }
  if (names.length !== 1 || names[0] === "" || expires === undefined) {
    fail(`Usage: ${cliName()} machine extend <name> --expires <8h|7d|2027-01-31|never>`);
    return 2;
  }
  const now = (deps.now ?? Date.now)();
  let expiresAt: number | null = null;
  if (expires !== "never") {
    const parsed = parseExpiry(expires, now);
    if (typeof parsed !== "number") {
      fail(`${parsed.error} To take the end time away, use --expires never.`);
      return 2;
    }
    expiresAt = parsed;
  }
  const name = names[0]!;
  return withOwner(deps, open, `change ${name}'s end time`, async (sync) => {
    const m = await machineNamed(sync, name);
    if (!m) return 1;
    await changeMachines(
      sync,
      {
        devices: (list) =>
          list.devices.map((d) => {
            if (d.id !== m.id) return d;
            const { expiresAt: _old, ...rest } = d;
            void _old;
            return expiresAt === null ? rest : { ...rest, expiresAt };
          }),
        remove: () => [],
      },
      emptyReport(),
    );
    ok(expiresAt === null ? `${m.name} has no end time now.` : `${m.name}'s access ends ${new Date(expiresAt).toLocaleString()}.`);
    return 0;
  });
}

/**
 * `machine remove <name>` (spec §8.5): out of the list, and new keys for every
 * slice it could read. A machine still waiting to join is forgotten, and its
 * pairing slot closed.
 */
async function remove(args: string[], deps: SyncDeps, open: () => Promise<CliContext>): Promise<number> {
  if (args.length !== 1 || args[0]!.startsWith("-")) {
    fail(`Usage: ${cliName()} machine remove <name>`);
    return 2;
  }
  const name = args[0]!;
  return withOwner(deps, open, `remove ${name}`, async (sync) => {
    const waiting = pendingJoins(sync.vault, sync.dataKey);
    const pending = waiting.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (pending) {
      // Closing an already closed slot succeeds, so a failure here is the
      // network's: the join is kept, to try again.
      await sync.client.closePairing(pending.pairingId);
      savePendingJoins(sync.vault, sync.dataKey, waiting.filter((p) => p !== pending));
      ok(`Forgot ${pending.name}, which hadn't joined: its line no longer works.`);
      return 0;
    }
    const m = await machineNamed(sync, name);
    if (!m) return 1;
    const result = await changeMachines(sync, { devices: (list) => list.devices, remove: () => [m.id] }, emptyReport());
    // From this device's values after the change, which pulled first.
    const keys = keysInSlices(sync.vault, sliceNamesOf(sync, result.before.devices.find((d) => d.id === m.id)));
    ok(`Removed ${m.name}.${result.rotated.length > 0 ? ` The keys of ${result.rotated.join(", ")} were replaced, so it can't read what's set from now on.` : ""}`);
    const advice = rotateAdvice(m.name, keys);
    if (advice) info(advice);
    return 0;
  });
}

function entryFor(sync: SyncContext, id: string): AccessEntry {
  const entry = trustedList(sync).list.devices.find((d) => d.id === id);
  if (!entry) throw new Error("That machine is no longer in this vault.");
  return entry;
}
