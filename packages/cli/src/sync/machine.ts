import type { DeviceOut } from "../../../server/src/protocol";
import {
  accessListHash,
  entryOf,
  parseAccessList,
  signAccessList,
  type AccessEntry,
  type AccessList,
  type Grant,
  type SignedAccessList,
} from "../../../server/src/access-list";
import { isId, isPublicKey } from "../../../server/src/protocol";
import { environmentNameProblem, isMachineVault } from "../environment";
import type { Vault } from "../vault/store";
import { openPairingAnswer, pairingConfirmation, sealName, verifiedName } from "./crypto";
import { changeMachines, ensureSlice, refreshTrust, sealSliceKeyFor, trustedList } from "./engine2";
import { parseSliceName, SHARED_SLICE, sliceName } from "./format2";
import { SyncHttpError } from "./http";
import { SYNC_META, loadSync, sealed, unsealed, type SyncConfig } from "./state";
import type { SyncContext, SyncReport } from "./engine";

/**
 * Machines: devices with a grant (environments and machines spec §8, plan
 * `docs/superpowers/plans/2026-12-21-machines.md`). This module holds what
 * both sides share: grants by name, a pending join on the device that ran
 * `machine add`, completing it, and a machine reading its own grants.
 */

/** A grant as the CLI names it: `myapp:prod`, read or write. */
export interface NamedGrant {
  scope: string;
  environment: string;
  access: Grant["access"];
}

const SCOPE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/**
 * `--grant` values, each one or more `<scope>:<environment>` separated by
 * commas. Checked against the vault: the environment must exist, and the
 * scope must be `global` or hold a key or a project. Every grant takes
 * `access`. An error names what is wrong.
 */
export function parseGrants(values: string[], vault: Vault, access: Grant["access"]): NamedGrant[] | { error: string } {
  const environments = vault.listEnvironments();
  const scopes = new Set(["global", ...vault.listSecrets().map((s) => s.scope), ...vault.listProjects().map((p) => p.name)]);
  const out: NamedGrant[] = [];
  for (const raw of values.flatMap((v) => v.split(","))) {
    const text = raw.trim();
    if (text === "") continue;
    const at = text.lastIndexOf(":");
    if (at <= 0 || at === text.length - 1) return { error: `${text} is not a grant. Name a project and an environment, such as myapp:prod.` };
    const scope = text.slice(0, at);
    const environment = text.slice(at + 1);
    if (environment === SHARED_SLICE) {
      return { error: `${text}: grant an environment, such as ${scope}:prod. A machine reads ${scope}'s shared values with any grant in ${scope}.` };
    }
    const problem = environmentNameProblem(environment);
    if (problem) return { error: `${text}: ${problem}` };
    if (!SCOPE.test(scope)) return { error: `${text}: ${scope} is not a project name.` };
    if (environments.length === 0) {
      return { error: `This vault has no environments, so there is nothing to grant. Add one first: ks env add ${environment}` };
    }
    if (!environments.includes(environment)) {
      return { error: `${text}: this vault has no ${environment} environment. It has: ${environments.join(", ")}.` };
    }
    if (!scopes.has(scope)) return { error: `${text}: this vault has no project called ${scope}.` };
    if (!out.some((g) => g.scope === scope && g.environment === environment)) out.push({ scope, environment, access });
  }
  if (out.length === 0) return { error: "Name at least one grant, such as --grant myapp:prod." };
  return out;
}

/** `myapp:prod`, or `myapp:prod (write)`. */
export function grantLabel(g: Pick<NamedGrant, "scope" | "environment" | "access">): string {
  return `${g.scope}:${g.environment}${g.access === "write" ? " (write)" : ""}`;
}

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };

/** `--expires`: `30m`, `8h`, `7d`, or an ISO date or time in the future. The end time in ms, or an error. */
export function parseExpiry(text: string, now: number): number | { error: string } {
  const relative = /^(\d{1,5})([mhd])$/.exec(text.trim());
  if (relative) {
    const ms = Number(relative[1]) * UNITS[relative[2]!]!;
    if (ms < 60_000) return { error: "--expires must be at least a minute away." };
    return now + ms;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(text.trim())) {
    const at = Date.parse(text.trim());
    if (Number.isNaN(at)) return { error: `--expires: ${text} is not a date Kerstel can read. Use 2027-01-31 or 2027-01-31T18:00.` };
    if (at <= now) return { error: `--expires: ${text} has already passed.` };
    return at;
  }
  return { error: `--expires takes a time such as 30m, 8h or 7d, or a date such as 2027-01-31. Not: ${text}` };
}

/** `--valid`: how long the join value works, from a minute to a day. */
export function parseValid(text: string): number | { error: string } {
  const m = /^(\d{1,5})([mhd])$/.exec(text.trim());
  const ms = m ? Number(m[1]) * UNITS[m[2]!]! : NaN;
  if (!(ms >= 60_000 && ms <= 86_400_000)) return { error: "--valid takes a time from 1m to 24h, such as 30m or 24h." };
  return ms;
}

// ---- Pending joins ------------------------------------------------------------------------

/**
 * A join `machine add` opened, kept until the machine answers or the slot
 * expires (plan decision 6). Sealed with the data key: it holds the pairing
 * secret, which is all a device needs to pose as the machine.
 */
export interface PendingJoin {
  pairingId: string;
  /** The pairing secret, base64url. */
  secret: string;
  name: string;
  grants: NamedGrant[];
  expiresAt?: number;
  noReveal?: boolean;
  /** When the pairing slot closes, in ms. */
  until: number;
}

const PENDING_META = SYNC_META.machineJoins;

export function pendingJoins(vault: Vault, dataKey: Buffer): PendingJoin[] {
  const row = vault.getMeta(PENDING_META);
  if (row === null) return [];
  try {
    const parsed = JSON.parse(unsealed(row, dataKey)) as PendingJoin[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function savePendingJoins(vault: Vault, dataKey: Buffer, joins: PendingJoin[]): void {
  if (joins.length === 0) vault.deleteMeta(PENDING_META);
  else vault.setMeta(PENDING_META, sealed(JSON.stringify(joins), dataKey));
}

// ---- Completing a join, on one of your devices ------------------------------------------------

export type JoinOutcome = { state: "waiting" } | { state: "expired" } | { state: "refused" } | { state: "added"; machineName: string };

/** The slice names a set of grants covers: each `scope:env`, and `scope:*` to read its shared values. */
export function grantedSliceNames(grants: NamedGrant[]): { name: string; access: Grant["access"] }[] {
  const out = new Map<string, Grant["access"]>();
  for (const g of grants) {
    const name = sliceName(g.scope, g.environment);
    out.set(name, out.get(name) === "write" ? "write" : g.access);
    const shared = sliceName(g.scope, "");
    if (!out.has(shared)) out.set(shared, "read");
  }
  return [...out].map(([name, access]) => ({ name, access }));
}

/** The machine's access list entry: its grants by slice ID, its end time and `noReveal`. */
async function machineEntry(
  ctx: SyncContext,
  device: { id: string; signPub: string; encPub: string },
  pending: Pick<PendingJoin, "grants" | "expiresAt" | "noReveal">,
): Promise<AccessEntry> {
  const grants: Grant[] = [];
  // Every slice it may read must exist before the machine is in the list: the
  // server seals a new slice's key to exactly its readers, and the machine is
  // granted slices by ID (plan decision 7).
  for (const g of grantedSliceNames(pending.grants)) {
    const slice = await ensureSlice(ctx, g.name);
    grants.push({ slice: slice.id, access: g.access });
  }
  const entry: AccessEntry = { ...device, role: "machine", grants };
  if (pending.expiresAt !== undefined) entry.expiresAt = pending.expiresAt;
  if (pending.noReveal) entry.noReveal = true;
  return entry;
}

/**
 * Tries once to finish `pending` (spec §8.2): the machine's answer, checked
 * against the pairing secret, then the next access list with it as a
 * machine, its granted slice keys sealed to it, and the confirmation it
 * waits for. Retried after another owner moved the list meanwhile.
 */
export async function completeJoin(ctx: SyncContext, pending: PendingJoin): Promise<JoinOutcome> {
  const secret = Buffer.from(pending.secret, "base64url");
  let payload: string | null;
  try {
    payload = (await ctx.client.readPairing(pending.pairingId)).payload;
  } catch (error) {
    if (error instanceof SyncHttpError && error.code === "not_found") return { state: "expired" };
    throw error;
  }
  if (payload === null) return pending.until <= Date.now() ? { state: "expired" } : { state: "waiting" };
  const answer = openPairingAnswer(secret, payload);
  if (!answer || !isId(answer.deviceId) || !isPublicKey(answer.signPub) || !isPublicKey(answer.encPub)) {
    // Not the machine: whoever answered doesn't hold the secret. The slot goes, so it can't be tried again.
    await ctx.client.closePairing(pending.pairingId).catch(() => undefined);
    return { state: "refused" };
  }
  const device = { id: answer.deviceId, signPub: answer.signPub, encPub: answer.encPub };
  for (let attempt = 1; ; attempt += 1) {
    await refreshTrust(ctx);
    const { vaultId, epoch, syncKey } = ctx.config;
    const entry = await machineEntry(ctx, device, pending);
    const current = trustedList(ctx);
    const list: AccessList = {
      v: 1,
      version: current.list.version + 1,
      prev: current.hash,
      vaultId,
      devices: [...current.list.devices, entry],
    };
    const accessList: SignedAccessList = signAccessList(list, ctx.config.deviceId, ctx.config.keys.sign);
    const signer = { deviceId: ctx.config.deviceId, key: ctx.config.keys.sign };
    const slices = ctx.config.v2!.slices;
    const sliceKeys = Object.fromEntries(
      entry.grants!.map((g) => {
        const slice = slices.find((s) => s.id === g.slice)!;
        return [slice.id, sealSliceKeyFor(slice.key, vaultId, slice, device, signer)];
      }),
    );
    try {
      await ctx.client.addDevice({
        device: {
          ...device,
          // The name you gave it, sealed with the directory key, which only your devices hold.
          sealedName: sealName(syncKey, vaultId, device.id, { name: pending.name, platform: answer.platform, signPub: device.signPub, encPub: device.encPub }),
        },
        epoch,
        pairingId: pending.pairingId,
        accessList,
        sliceKeys,
        // A machine gets no directory key, so the confirmation covers the list alone.
        confirmation: pairingConfirmation(secret, { vaultId, deviceId: device.id, epoch, sealedKey: "", accessListHash: accessListHash(accessList.body) }),
      });
      return { state: "added", machineName: pending.name };
    } catch (error) {
      const retry = error instanceof SyncHttpError && ["vault_moved", "epoch_mismatch"].includes(error.code);
      if (!retry || attempt >= 5) throw error;
    }
  }
}

/** Every pending join, tried once: those that finished or expired are forgotten. The names added. */
export async function completePendingJoins(ctx: SyncContext): Promise<string[]> {
  const joins = pendingJoins(ctx.vault, ctx.dataKey);
  if (joins.length === 0) return [];
  const added: string[] = [];
  const left: PendingJoin[] = [];
  for (const pending of joins) {
    let outcome: JoinOutcome;
    try {
      outcome = await completeJoin(ctx, pending);
    } catch {
      // Tried again on the next sync, while the slot is open.
      outcome = pending.until <= Date.now() ? { state: "expired" } : { state: "waiting" };
    }
    if (outcome.state === "added") added.push(outcome.machineName);
    if (outcome.state === "waiting") left.push(pending);
  }
  savePendingJoins(ctx.vault, ctx.dataKey, left);
  return added;
}

// ---- On a machine -------------------------------------------------------------------------

/** This device's access list entry when it is a machine, from the list it trusts. */
export function machineSelf(ctx: SyncContext): AccessEntry | null {
  if (!ctx.config.v2) return null;
  const entry = entryOf(trustedList(ctx).list, ctx.config.deviceId);
  return entry?.role === "machine" ? entry : null;
}

/** A machine's grants by name, from the slices it holds keys for. Shared slices are left out: every grant reads its scope's. */
export function ownGrants(config: SyncConfig, entry: AccessEntry): NamedGrant[] {
  const out: NamedGrant[] = [];
  for (const g of entry.grants ?? []) {
    const slice = config.v2!.slices.find((s) => s.id === g.slice);
    const where = slice ? parseSliceName(slice.name) : null;
    if (!where || where.environment === "") continue;
    out.push({ scope: where.scope, environment: where.environment, access: g.access });
  }
  return out.sort((a, b) => grantLabel(a).localeCompare(grantLabel(b)));
}

/** The environments a machine was granted: its vault's environment list (plan decision 5). */
export function grantedEnvironments(grants: NamedGrant[]): string[] {
  return [...new Set(grants.map((g) => g.environment))].sort();
}

/** Why this machine may not change `scope`'s value in `environment` (`""` for a shared value), or null when it may. */
export function machineWriteProblem(name: string, grants: NamedGrant[], scope: string, environment: string): string | null {
  if (environment === "") {
    return `${name} can't change a value shared by every environment. Change it from one of your devices.`;
  }
  if (grants.some((g) => g.scope === scope && g.environment === environment && g.access === "write")) return null;
  const readable = grants.some((g) => g.scope === scope && g.environment === environment);
  return readable
    ? `${name} can only read ${scope}:${environment}. Change values from one of your devices.`
    : `${name} has no grant for ${scope}:${environment}. Change values from one of your devices.`;
}

/** How many keys a machine reads in `scope` and `environment`: the scope's shared values, and its values there. */
export function keysInGrant(vault: Vault, scope: string, environment: string): string[] {
  return vault
    .listSecrets(scope)
    .filter((s) => s.environments === null || s.environments.includes(environment))
    .map((s) => s.key)
    .sort();
}

/**
 * What a machine can read, as `machine join` ends (spec §8.2): `This machine
 * can read myapp in prod (12 keys). Apps here use prod.`
 */
export function machineSummary(ctx: SyncContext): string[] {
  const entry = machineSelf(ctx);
  if (!entry) return [];
  const grants = ownGrants(ctx.config, entry);
  if (grants.length === 0) return ["This machine has no grants yet."];
  const parts = grants.map((g) => {
    const n = keysInGrant(ctx.vault, g.scope, g.environment).length;
    return `${g.access === "write" ? "read and write" : "read"} ${g.scope} in ${g.environment} (${n} ${n === 1 ? "key" : "keys"})`;
  });
  const environments = grantedEnvironments(grants);
  const lines = [`This machine can ${parts.join(", and ")}.`];
  lines.push(
    environments.length === 1
      ? `Apps here use ${environments[0]}.`
      : `Each checkout here picks its environment with: ks env use <${environments.join("|")}>`,
  );
  if (entry.expiresAt !== undefined) lines.push(`Its access ends ${new Date(entry.expiresAt).toLocaleString()}.`);
  if (entry.noReveal) lines.push("Kerstel here won't print a value. Apps still get theirs.");
  return lines;
}

/**
 * On a machine: why changing `scope`'s value is refused (spec §8.3), or null
 * when it may, or when this isn't a machine. `environment` is the one being
 * changed, `""` for a value shared by every environment, and null for every
 * environment at once. Read from the access list this machine trusts.
 */
export function machineRefusal(vault: Vault, dataKey: Buffer, scope: string, environment: string | null): string | null {
  if (!isMachineVault(vault)) return null;
  const config = loadSync(vault, dataKey);
  if (!config?.v2) return null;
  const entry = entryOf(parseAccessList(config.v2.accessList.body), config.deviceId);
  if (entry?.role !== "machine") return null;
  if (environment === null) return "This machine can change only one environment's value at a time: add --env <name>.";
  const grants = ownGrants(config, entry);
  return machineWriteProblem("This machine", grants, scope, environment);
}

/** What `doctor` says of a machine: its grants, end time and no-reveal, from the access list it trusts. Null elsewhere. */
export interface MachineAccess {
  grants: string[];
  expiresAt: number | null;
  noReveal: boolean;
}

export function machineAccess(vault: Vault, dataKey: Buffer): MachineAccess | null {
  if (!isMachineVault(vault)) return null;
  const config = loadSync(vault, dataKey);
  if (!config?.v2) return null;
  const entry = entryOf(parseAccessList(config.v2.accessList.body), config.deviceId);
  if (entry?.role !== "machine") return null;
  return { grants: ownGrants(config, entry).map(grantLabel), expiresAt: entry.expiresAt ?? null, noReveal: entry.noReveal === true };
}

/** On a machine, a command that changes what the vault holds beyond one value: refused, with why. Null elsewhere. */
export function machineRefusesCommand(vault: Vault, command: string): string | null {
  if (!isMachineVault(vault)) return null;
  return `${command} runs on your own devices. A machine holds only what it was granted: change it from one of your devices.`;
}

/** A machine as `machine ls`, `show` and `doctor` show it, from the trusted list and the server's device rows. */
export interface MachineView {
  name: string;
  id: string;
  grants: NamedGrant[];
  expiresAt: number | null;
  noReveal: boolean;
  lastSeen: number | null;
  version: string | null;
}

/**
 * Every machine, by name, on one of your devices. Names open with the
 * directory key. With `refresh`, the latest list is fetched first; `doctor`
 * reads the one this device holds, and writes nothing.
 */
export async function listMachines(sync: SyncContext, refresh = true): Promise<MachineView[]> {
  if (refresh) await refreshTrust(sync);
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

// ---- Changing and removing machines, on one of your devices ------------------------------------

/** The keys a slice holds values for: `scope:env`'s per-environment values, or `scope:*`'s shared ones. */
export function keysInSlice(vault: Vault, name: string): string[] {
  const where = parseSliceName(name);
  if (!where) return [];
  return vault
    .listSecrets(where.scope)
    .filter((s) => (where.environment === "" ? s.environments === null : s.environments?.includes(where.environment)))
    .map((s) => s.key)
    .sort();
}

/** Every key the slices hold, once each, sorted: what a machine could read in them. */
export function keysInSlices(vault: Vault, names: string[]): string[] {
  return [...new Set(names.flatMap((name) => keysInSlice(vault, name)))].sort();
}

/** The names of the slices `entry` reads, from this device's slices. */
export function sliceNamesOf(ctx: SyncContext, entry: AccessEntry | undefined): string[] {
  return (entry?.grants ?? []).map((g) => ctx.config.v2!.slices.find((s) => s.id === g.slice)?.name).filter((n): n is string => n !== undefined);
}

/**
 * Removes every machine past its end time (spec §8.5): the keys of the slices
 * it could read are replaced. Each with the keys it could read, to rotate at
 * the provider. Names come from the directory key; one that doesn't open is
 * named by its ID.
 */
export async function removeExpiredMachines(ctx: SyncContext, report: SyncReport): Promise<{ name: string; keys: string[] }[]> {
  const now = (ctx.now ?? Date.now)();
  // Chosen again from the list each attempt starts from, so one another
  // owner extended meanwhile stays.
  const expired = (list: AccessList) => list.devices.filter((d) => d.role === "machine" && d.expiresAt !== undefined && d.expiresAt <= now).map((d) => d.id);
  if (expired(trustedList(ctx).list).length === 0) return [];
  // Names first: the server forgets a device it removes.
  const { devices } = await ctx.client.devices();
  const result = await changeMachines(ctx, { devices: (list) => list.devices, remove: expired }, report);
  // The keys come from this device's values after the change, which pulled first.
  return result.removed.map((id) => {
    const d = devices.find((x) => x.id === id);
    const name = d ? verifiedName(ctx.config.syncKey, ctx.config.vaultId, d)?.name : undefined;
    const entry = result.before.devices.find((x) => x.id === id);
    return { name: name ?? `a machine (${id.slice(0, 6)})`, keys: keysInSlices(ctx.vault, sliceNamesOf(ctx, entry)) };
  });
}

/** `prod-1 could read 12 keys. Rotate any it should no longer hold at the provider: …` (spec §8.5). */
export function rotateAdvice(name: string, keys: string[]): string | null {
  if (keys.length === 0) return null;
  const n = `${keys.length} ${keys.length === 1 ? "key" : "keys"}`;
  return `${name} could read ${n}, and may have kept them. Rotate any it should no longer hold at the provider: ${keys.join(", ")}`;
}
