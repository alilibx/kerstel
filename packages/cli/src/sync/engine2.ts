import {
  accessListHash,
  canWrite,
  checkAccessListChain,
  entryOf,
  parseAccessList,
  readersOf,
  signAccessList,
  type AccessList,
  type SignedAccessList,
  type TrustedAccessList,
} from "../../../server/src/access-list";
import type { KeyObject } from "node:crypto";
import type { RecordOut, SliceInput } from "../../../server/src/protocol";
import { backupTimestamp, createBackup, type BackupVaultValue } from "../init/backup";
import { cliName } from "../ui/cli-name";
import type { SyncKey } from "../vault/store";
import { generateSyncKey, openPayload, openSyncKey, recordId, sealName, sealSyncKey, verifiedName, type Payload } from "./crypto";
import {
  generateKey,
  mergeEnvironments,
  openDirectory,
  openRecord,
  openSliceKey,
  openSliceName,
  parseSliceName,
  recordIdV2,
  sealDirectory,
  sealRecord,
  sealSliceKey,
  sealSliceName,
  signatureHolds,
  sliceIdOf,
  sliceName,
  SYNC_FORMAT,
  type PayloadV2,
} from "./format2";
import { SyncHttpError } from "./http";
import { needsFullPull, saveHead, sealed, setFullPull, unsealed, writeSync, type Format2State, type SliceState } from "./state";
import type { SyncContext, SyncReport } from "./engine";

/**
 * Format 2: sliced, signed sync. Environments and machines spec §6 and §7,
 * plan `docs/superpowers/plans/2026-12-20-sliced-signed-sync.md`. The same
 * rules as format 1 (sync spec §8): a sync never chooses between two values,
 * and a value changed here and elsewhere becomes a conflict. What differs is
 * the unit, one key in one environment, and that every record is signed by
 * the device that wrote it and checked against the access list.
 */

/** A value sync tracks, with its environment spelled out: "" for a shared value. */
export interface ValueRef {
  scope: string;
  key: string;
  environment: string;
}

const SYNC_BACKUP_SCOPE = "_sync";
const PUSH_BATCH = 500;
const ATTEMPTS = 5;

const refOf = (k: SyncKey): ValueRef => ({ scope: k.scope, key: k.key, environment: k.environment ?? "" });
const idOf = (r: ValueRef) => `${r.scope}\0${r.key}\0${r.environment}`;
const secretOf = (r: ValueRef) => ({ scope: r.scope, key: r.key });

function state(ctx: SyncContext): Format2State {
  if (!ctx.config.v2) throw new Error("This vault does not use sync format 2.");
  return ctx.config.v2;
}

export function trustedList(ctx: SyncContext): TrustedAccessList {
  const signed = state(ctx).accessList;
  return { list: parseAccessList(signed.body), hash: accessListHash(signed.body) };
}

/** Saves the settings, the slices and the access list in one transaction. */
function persist(ctx: SyncContext): void {
  ctx.vault.transaction(() => writeSync(ctx.vault, ctx.dataKey, ctx.config));
}

/** Owners a list names, added to the signers this device accepts records from. */
function rememberSigners(v2: Format2State, list: AccessList): void {
  for (const d of list.devices) if (d.role === "owner") v2.signers[d.id] = d.signPub;
}

// ---- The access list and the keys ------------------------------------------------------

/**
 * Brings the trusted access list up to the server's latest, checking every
 * version on the way (spec §7.1): each must follow the last, and be signed by
 * an owner of the one before. A version that fails stops the sync.
 */
export async function refreshAccessList(ctx: SyncContext): Promise<void> {
  const v2 = state(ctx);
  let trusted = trustedList(ctx);
  const { versions } = await ctx.client.accessLists(trusted.list.version);
  if (versions.length === 0) return;
  for (const version of versions) {
    trusted = checkAccessListChain(trusted, [version], ctx.config.vaultId)!;
    v2.accessList = version;
    rememberSigners(v2, trusted.list);
  }
  if (!entryOf(trusted.list, ctx.config.deviceId)) {
    throw new Error(`This device is no longer in the vault's access list. Run ${cliName()} sync off, then pair it again.`);
  }
}

/**
 * The directory key and every slice key sealed to this device. Returns true
 * when a slice this device held has a new epoch (another device rotated):
 * its record IDs changed, so a full pull follows.
 */
export async function refreshKeys(ctx: SyncContext): Promise<boolean> {
  const v2 = state(ctx);
  const { vaultId, deviceId } = ctx.config;
  const res = await ctx.client.keysV2();
  let rotated = false;
  if (res.epoch !== ctx.config.epoch) {
    if (res.sealedKey === null) throw new Error("The server sent no directory key for this device.");
    ctx.config.syncKey = openSyncKey(res.sealedKey, ctx.config.keys.enc, { vaultId, deviceId, epoch: res.epoch });
    ctx.config.epoch = res.epoch;
    rotated = true;
  }
  const slices: SliceState[] = [];
  for (const s of res.slices ?? []) {
    const held = v2.slices.find((x) => x.id === s.id);
    if (held && held.epoch === s.epoch) {
      slices.push(held);
      continue;
    }
    if (held) rotated = true;
    const key = openSliceKey(s.sealedKey, ctx.config.keys.enc, { vaultId, deviceId, sliceId: s.id, epoch: s.epoch });
    const name = openSliceName(key, { vaultId, sliceId: s.id, epoch: s.epoch }, s.sealedName);
    if (name === null || parseSliceName(name) === null) {
      throw new Error("A slice's name does not open under its own key. The server may be misbehaving.");
    }
    slices.push({ id: s.id, name, epoch: s.epoch, key });
  }
  v2.slices = slices;
  return rotated;
}

// ---- Reading records ------------------------------------------------------------------

interface ReadRecord {
  ref: ValueRef;
  value: string | null;
  counter: number;
  payload: PayloadV2;
}

/**
 * A pulled record, opened and checked: its slice and ID match its name and
 * environment, its signer may write the slice and signed it, and its write
 * counter is not below one this device has seen. Null for a record this
 * device can't read yet (a slice it has no key for); `refused` collects one
 * that fails a check, which is never applied.
 */
function readRecord(ctx: SyncContext, record: RecordOut, refused: string[]): ReadRecord | null {
  if (record.blob === null || record.slice === undefined || record.sliceEpoch === undefined) return null;
  const v2 = state(ctx);
  const slice = v2.slices.find((s) => s.id === record.slice);
  if (!slice || slice.epoch !== record.sliceEpoch) return null;
  const context = { vaultId: ctx.config.vaultId, sliceId: slice.id, sliceEpoch: slice.epoch, recordId: record.id };
  let opened;
  try {
    opened = openRecord(slice.key, record.blob, context);
  } catch {
    refused.push(`a record in ${slice.name} that does not open`);
    return null;
  }
  const p = opened.payload;
  const where = parseSliceName(slice.name)!;
  const list = trustedList(ctx).list;
  const listed = entryOf(list, opened.signer);
  const signPub = listed?.signPub ?? v2.signers[opened.signer];
  const mayWrite = listed ? canWrite(list, listed.id, slice.id, p.env === "", Date.now()) : signPub !== undefined;
  const label = `${p.scope}/${p.key}${p.env ? ` in ${p.env}` : ""}`;
  if (
    where.scope !== p.scope ||
    where.environment !== p.env ||
    recordIdV2(slice.key, p.scope, p.key, p.env) !== record.id ||
    (p.deleted ? p.value !== null : typeof p.value !== "string")
  ) {
    refused.push(`${label}, filed under another name`);
    return null;
  }
  if (!signPub || !mayWrite || !signatureHolds(opened, context, signPub)) {
    refused.push(`${label}, not signed by a device that may write it`);
    return null;
  }
  const ref = { scope: p.scope, key: p.key, environment: p.env };
  const row = ctx.vault.sync.row(ref);
  if (row && p.counter < row.counter) {
    refused.push(`${label}, an older write than this device has seen`);
    return null;
  }
  return { ref, value: p.deleted ? null : p.value, counter: p.counter, payload: p };
}

// ---- Conflicts ------------------------------------------------------------------------

/**
 * An open conflict, stored as the other device's value sealed with the data
 * key rather than as its record: slice keys change with every rotation, and
 * the value must stay readable until someone settles it.
 */
interface StoredConflict {
  rev: number;
  blob: string | null;
  counter?: number;
}

function conflictOf(ctx: SyncContext, rev: number, value: string | null, counter: number): StoredConflict {
  return { rev, blob: value === null ? null : sealed(value, ctx.dataKey), counter };
}

/** The other device's value in an open conflict; null when the other device deleted it. */
export function conflictValue2(ctx: SyncContext, conflict: StoredConflict): string | null {
  return conflict.blob === null ? null : unsealed(conflict.blob, ctx.dataKey);
}

// ---- Plans ------------------------------------------------------------------------------

type Plan =
  | { kind: "apply"; ref: ValueRef; value: string | null; rev: number; change: number; counter: number; loser: string | null }
  | { kind: "adopt"; ref: ValueRef; rev: number; change: number; counter: number }
  | { kind: "conflict"; ref: ValueRef; conflict: StoredConflict };

/** As format 1's `planRecord`, for one value. */
function planRecord(ctx: SyncContext, read: { ref: ValueRef; value: string | null; counter: number }, rev: number, fromPush = false): Plan | null {
  const { ref, value, counter } = read;
  const row = ctx.vault.sync.row(ref);
  if (!fromPush && row && !row.conflict && rev <= row.baseRev) return null;
  const local = ctx.vault.getSecret(secretOf(ref), ref.environment);
  if (row?.conflict) return { kind: "conflict", ref, conflict: conflictOf(ctx, rev, value, counter) };
  if (!row || !row.dirty) {
    if (local === value && row?.baseRev === rev) return null;
    return { kind: "apply", ref, value, rev, change: row?.change ?? 0, counter, loser: local !== value ? local : null };
  }
  if (local === value) return { kind: "adopt", ref, rev, change: row.change, counter };
  return { kind: "conflict", ref, conflict: conflictOf(ctx, rev, value, counter) };
}

let lastBackup = 0;

function backup(ctx: SyncContext, values: BackupVaultValue[], report: SyncReport): void {
  if (values.length === 0) return;
  lastBackup = Math.max(Date.now(), lastBackup + 1);
  const result = createBackup({
    scope: SYNC_BACKUP_SCOPE,
    dataKey: ctx.dataKey,
    files: [],
    vault: values,
    timestamp: backupTimestamp(new Date(lastBackup)),
  });
  report.backups.push(result.dir);
}

const backupValue = (ref: ValueRef, value: string): BackupVaultValue =>
  ref.environment === "" ? { ...secretOf(ref), value } : { ...secretOf(ref), value, environment: ref.environment };

function applyPlans(ctx: SyncContext, plans: Plan[], report: SyncReport): void {
  backup(
    ctx,
    plans.flatMap((p) => (p.kind === "apply" && p.loser !== null ? [backupValue(p.ref, p.loser)] : [])),
    report,
  );
  for (const plan of plans) {
    if (plan.kind === "apply") {
      if (ctx.vault.sync.applyRemote(plan.ref, plan.value, plan.rev, plan.change, plan.counter)) report.applied.push(plan.ref);
    } else if (plan.kind === "adopt") {
      ctx.vault.sync.adopt(plan.ref, plan.rev, plan.change, plan.counter);
    } else {
      ctx.vault.sync.setConflict(plan.ref, plan.conflict);
    }
  }
}

// ---- Pull ---------------------------------------------------------------------------------

/** The record ID a value has under its slice's current key, or null when this device holds no key for that slice. */
function currentId(ctx: SyncContext, ref: ValueRef): string | null {
  const name = sliceName(ref.scope, ref.environment);
  const slice = state(ctx).slices.find((s) => s.name === name);
  return slice ? recordIdV2(slice.key, ref.scope, ref.key, ref.environment) : null;
}

export async function pull2(ctx: SyncContext, report: SyncReport, full = false): Promise<void> {
  if (!full && needsFullPull(ctx.vault)) full = true;
  const seen = new Set<string>();
  let since = full ? 0 : ctx.config.head;
  let head = ctx.config.head;
  for (;;) {
    let page;
    try {
      page = await ctx.client.pull(since, full);
    } catch (error) {
      if (error instanceof SyncHttpError && error.code === "full_pull_required" && !full) return pull2(ctx, report, true);
      throw error;
    }
    if (page.epoch !== ctx.config.epoch || page.records.some((r) => !sliceKnown(ctx, r))) {
      // Another device created a slice, or rotated: fetch the keys. After a
      // rotation every record ID changed, so the pull starts over, in full.
      const rotated = await refreshKeys(ctx);
      if (page.epoch !== ctx.config.epoch) throw new Error(`The server is at key epoch ${page.epoch}, but sealed another to this device.`);
      ctx.vault.transaction(() => {
        writeSync(ctx.vault, ctx.dataKey, ctx.config);
        if (rotated) setFullPull(ctx.vault, true);
      });
      if (rotated) return pull2(ctx, report, true);
    }
    const plans: Plan[] = [];
    for (const record of page.records) {
      seen.add(record.id);
      const read = readRecord(ctx, record, report.refused);
      if (!read) continue;
      const plan = planRecord(ctx, read, record.rev);
      if (plan) plans.push(plan);
    }
    applyPlans(ctx, plans, report);
    head = Math.max(head, page.head);
    since = page.records.at(-1)?.rev ?? since;
    if (!page.more) break;
  }

  if (full) {
    // Reconciles by absence, as format 1 does (plan decision 9).
    const plans: Plan[] = [];
    for (const row of ctx.vault.sync.rows()) {
      if (row.baseRev === 0 && !row.conflict) continue;
      const ref = refOf(row);
      const id = currentId(ctx, ref);
      if (id === null || seen.has(id)) continue;
      if (row.conflict || row.dirty) {
        plans.push({ kind: "conflict", ref, conflict: { rev: 0, blob: null, counter: row.counter } });
        continue;
      }
      const local = ctx.vault.getSecret(secretOf(ref), ref.environment);
      plans.push({ kind: "apply", ref, value: null, rev: 0, change: row.change, counter: row.counter, loser: local });
    }
    applyPlans(ctx, plans, report);
  }
  ctx.config.head = head;
  ctx.vault.transaction(() => {
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
    saveHead(ctx.vault, head);
    if (full) setFullPull(ctx.vault, false);
  });
}

function sliceKnown(ctx: SyncContext, record: RecordOut): boolean {
  if (record.slice === undefined) return true;
  const slice = state(ctx).slices.find((s) => s.id === record.slice);
  return slice !== undefined && slice.epoch === record.sliceEpoch;
}

// ---- The directory ------------------------------------------------------------------------

const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Plan decision 8: merges the environment list three ways, applies it here,
 * and writes it back with compare-and-swap when it changed. Values move with
 * their own records, so this changes only which environments exist.
 */
export async function syncDirectory(ctx: SyncContext): Promise<void> {
  const v2 = state(ctx);
  const { vaultId } = ctx.config;
  for (let attempt = 1; ; attempt += 1) {
    const remote = await ctx.client.readDirectory();
    const remoteList = remote.blob === null ? [] : openDirectory(ctx.config.syncKey, vaultId, ctx.config.epoch, remote.blob).environments;
    const local = ctx.vault.listEnvironments();
    const merged = mergeEnvironments(v2.directory.environments, local, remoteList);
    if (!sameList(merged, local)) ctx.vault.sync.applyEnvironments(merged);
    if (remote.blob !== null && sameList(merged, remoteList)) {
      v2.directory = { rev: remote.rev, environments: merged };
      break;
    }
    try {
      const blob = sealDirectory(ctx.config.syncKey, vaultId, ctx.config.epoch, { v: 1, environments: merged });
      const { rev } = await ctx.client.writeDirectory(remote.rev, blob);
      v2.directory = { rev, environments: merged };
      break;
    } catch (error) {
      if (!(error instanceof SyncHttpError && error.code === "vault_moved") || attempt >= ATTEMPTS) throw error;
    }
  }
  persist(ctx);
}

// ---- Push ----------------------------------------------------------------------------------

/**
 * The slice for `name`, created when no device has made it yet: a new key
 * sealed to every device the access list lets read it (plan decision 6).
 * Saved before any record goes out under it.
 */
async function ensureSlice(ctx: SyncContext, name: string): Promise<SliceState> {
  const v2 = state(ctx);
  const held = v2.slices.find((s) => s.name === name);
  if (held) return held;
  const { vaultId } = ctx.config;
  const id = sliceIdOf(ctx.config.syncKey, name);
  for (let attempt = 1; ; attempt += 1) {
    const byId = v2.slices.find((s) => s.id === id);
    if (byId) return byId;
    const list = trustedList(ctx).list;
    const key = generateKey();
    const input: SliceInput = {
      id,
      epoch: 1,
      sealedName: sealSliceName(key, { vaultId, sliceId: id, epoch: 1 }, name),
      sealedKeys: Object.fromEntries(
        readersOf(list, id).map((deviceId) => [
          deviceId,
          sealSliceKey(key, entryOf(list, deviceId)!.encPub, { vaultId, deviceId, sliceId: id, epoch: 1 }),
        ]),
      ),
    };
    try {
      await ctx.client.createSlices([input]);
      const slice = { id, name, epoch: 1, key };
      v2.slices.push(slice);
      persist(ctx);
      return slice;
    } catch (error) {
      // Another device made it first, or the access list moved: fetch both and look again.
      const retry = error instanceof SyncHttpError && (error.code === "exists" || error.code === "bad_request");
      if (!retry || attempt >= ATTEMPTS) throw error;
      await refreshAccessList(ctx);
      await refreshKeys(ctx);
      persist(ctx);
    }
  }
}

export async function push2(ctx: SyncContext, report: SyncReport): Promise<void> {
  const { vaultId, deviceId } = ctx.config;
  const pending = ctx.vault.sync.rows().filter((r) => r.dirty && !r.conflict);
  for (let i = 0; i < pending.length; i += PUSH_BATCH) {
    const batch = pending.slice(i, i + PUSH_BATCH);
    const sent = new Map<string, { ref: ValueRef; change: number; counter: number }>();
    const records = [];
    for (const row of batch) {
      const ref = refOf(row);
      const value = ctx.vault.getSecret(secretOf(ref), ref.environment);
      if (value === null && row.baseRev === 0) {
        ctx.vault.sync.adopt(ref, 0, row.change);
        continue;
      }
      const slice = await ensureSlice(ctx, sliceName(ref.scope, ref.environment));
      const id = recordIdV2(slice.key, ref.scope, ref.key, ref.environment);
      const counter = row.counter + 1;
      const payload: PayloadV2 = {
        v: 2,
        scope: ref.scope,
        key: ref.key,
        env: ref.environment,
        value,
        deleted: value === null,
        updatedAt: Date.now(),
        device: deviceId,
        counter,
      };
      const blob = sealRecord(
        slice.key,
        payload,
        { vaultId, sliceId: slice.id, sliceEpoch: slice.epoch, recordId: id },
        { deviceId, key: ctx.config.keys.sign },
      );
      records.push({ id, baseRev: row.baseRev, blob, slice: slice.id, sliceEpoch: slice.epoch, gone: value === null });
      sent.set(id, { ref, change: row.change, counter });
    }
    if (records.length === 0) continue;
    const result = await ctx.client.push({ epoch: ctx.config.epoch, records });
    for (const accepted of result.accepted) {
      const s = sent.get(accepted.id);
      if (!s) continue;
      ctx.vault.sync.adopt(s.ref, accepted.rev, s.change, s.counter);
      report.pushed.push(s.ref);
    }
    const plans: Plan[] = [];
    for (const record of result.conflicts) {
      const read = readRecord(ctx, record, report.refused);
      if (!read) continue;
      const plan = planRecord(ctx, read, record.rev, true);
      if (plan) plans.push(plan);
    }
    applyPlans(ctx, plans, report);
  }
}

// ---- One sync, and settling -------------------------------------------------------------------

/** The latest access list and keys, saved; a full pull owed when another device rotated. */
export async function refreshTrust(ctx: SyncContext): Promise<void> {
  await refreshAccessList(ctx);
  const rotated = await refreshKeys(ctx);
  ctx.vault.transaction(() => {
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
    if (rotated) setFullPull(ctx.vault, true);
  });
}

/** The access list, the keys, a pull, the environment list, then a push. */
export async function syncOnce2(ctx: SyncContext, report: SyncReport): Promise<void> {
  await refreshTrust(ctx);
  await pull2(ctx, report);
  await syncDirectory(ctx);
  await push2(ctx, report);
}

/**
 * As format 1's `settle`. Keeping a shared value here while per-environment
 * values arrived also removes those, as `set --shared` does, so the key ends
 * in one mode (plan decision 11).
 */
export function settle2(ctx: SyncContext, choices: { ref: SyncKey; keep: "local" | "remote" }[], report: SyncReport): void {
  const plans = choices.flatMap(({ ref: key, keep }) => {
    const ref = refOf(key);
    const row = ctx.vault.sync.row(ref);
    if (!row?.conflict) return [];
    const conflict = row.conflict as StoredConflict;
    const remote = conflictValue2(ctx, conflict);
    const local = ctx.vault.getSecret(secretOf(ref), ref.environment);
    return [{ ref, keep, row, conflict, remote, loser: keep === "local" ? remote : local }];
  });
  backup(
    ctx,
    plans.flatMap((p) => (p.loser === null ? [] : [backupValue(p.ref, p.loser)])),
    report,
  );
  for (const p of plans) {
    if (p.keep === "local") {
      ctx.vault.sync.keepLocal(p.ref, p.conflict.rev, p.conflict.counter ?? 0);
      const kept = ctx.vault.getSecret(secretOf(p.ref), p.ref.environment);
      if (p.ref.environment === "" && kept !== null) {
        const summary = ctx.vault.describeSecret(secretOf(p.ref));
        if (summary?.environments === null && hasPerEnvironment(ctx, p.ref)) ctx.vault.makeShared(secretOf(p.ref), kept);
      }
    } else {
      ctx.vault.sync.applyRemote(p.ref, p.remote, p.conflict.rev, p.row.change, p.conflict.counter ?? 0);
    }
  }
}

function hasPerEnvironment(ctx: SyncContext, ref: ValueRef): boolean {
  return ctx.vault.listEnvironments().some((env) => ctx.vault.getSecret(secretOf(ref), env) !== null);
}

// ---- Rotation -------------------------------------------------------------------------------

/**
 * Sync spec §7.3 in format 2: a new directory key, a new key for every slice,
 * every live record re-signed by this device and sealed under its slice's new
 * key, the next access list without `removeDevices`, and the directory sealed
 * again, in one request. Retried after a pull when another device moved the
 * vault meanwhile.
 */
export async function rotate2(ctx: SyncContext, removeDevices: string[], report: SyncReport): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rotateOnce2(ctx, removeDevices, report);
      return;
    } catch (error) {
      const moved = error instanceof SyncHttpError && (error.code === "vault_moved" || error.code === "epoch_mismatch");
      if (!moved || attempt >= ATTEMPTS) throw error;
    }
  }
}

async function rotateOnce2(ctx: SyncContext, removeDevices: string[], report: SyncReport): Promise<void> {
  await syncOnce2(ctx, report);
  if (ctx.vault.sync.rows().some((r) => r.conflict !== null)) {
    throw new Error(`Settle the open sync conflicts first: run ${cliName()} sync.`);
  }
  const v2 = state(ctx);
  const { vaultId, deviceId } = ctx.config;
  const oldKey = ctx.config.syncKey;

  // The server's live records, read and checked as a pull reads them.
  const live = new Map<string, { payload: PayloadV2; sliceId: string }>();
  let base: number | null = null;
  let since = 0;
  for (;;) {
    const page = await ctx.client.pull(since, true);
    if (page.epoch !== ctx.config.epoch) throw new SyncHttpError(409, "epoch_mismatch", "Another device replaced the keys meanwhile.");
    base ??= page.head;
    for (const record of page.records) {
      const read = record.blob === null ? null : readRecord(ctx, record, report.refused);
      if (!read || read.value === null) live.delete(record.id);
      else live.set(record.id, { payload: read.payload, sliceId: record.slice! });
    }
    since = page.records.at(-1)?.rev ?? since;
    if (!page.more) break;
  }
  if (base !== ctx.config.head) throw new SyncHttpError(409, "vault_moved", "Another device pushed meanwhile.");

  const current = trustedList(ctx);
  for (const id of removeDevices) {
    if (!entryOf(current.list, id)) throw new Error("That device is no longer in this vault.");
  }
  const devices = (await ctx.client.devices()).devices.filter((d) => !removeDevices.includes(d.id));
  const named = devices.map((d) => ({ device: d, name: verifiedName(oldKey, vaultId, d) }));
  const staying = current.list.devices.filter((d) => !removeDevices.includes(d.id));
  // Every device that stays must be one the access list vouches for, with the
  // keys it names, and the server must list no other.
  for (const entry of [...staying, ...devices.filter((d) => !entryOf(current.list, d.id))]) {
    const n = named.find((x) => x.device.id === entry.id);
    if (!n || !n.name || n.device.signPub !== entry.signPub || n.device.encPub !== entry.encPub || !entryOf(current.list, entry.id)) {
      throw new Error(
        "The server lists a device whose keys do not match the vault's access list. Nothing was changed. " +
          `Run ${cliName()} sync devices to see which one, and do not trust this server until you know why.`,
      );
    }
  }
  const nextList: AccessList = {
    v: 1,
    version: current.list.version + 1,
    prev: current.hash,
    vaultId,
    devices: staying,
  };
  const signedList = signAccessList(nextList, deviceId, ctx.config.keys.sign);

  const epoch = ctx.config.epoch + 1;
  const dirKey = generateSyncKey();
  const newSlices: SliceState[] = v2.slices.map((s) => ({ ...s, epoch: s.epoch + 1, key: generateKey() }));
  const directory = await ctx.client.readDirectory();
  const environments =
    directory.blob === null ? ctx.vault.listEnvironments() : openDirectory(oldKey, vaultId, ctx.config.epoch, directory.blob).environments;

  const records: { id: string; slice: string; blob: string; ref: ValueRef }[] = [];
  for (const { payload, sliceId } of live.values()) {
    const slice = newSlices.find((s) => s.id === sliceId)!;
    const id = recordIdV2(slice.key, payload.scope, payload.key, payload.env);
    const blob = sealRecord(slice.key, payload, { vaultId, sliceId, sliceEpoch: slice.epoch, recordId: id }, { deviceId, key: ctx.config.keys.sign });
    records.push({ id, slice: sliceId, blob, ref: { scope: payload.scope, key: payload.key, environment: payload.env } });
  }
  const owners = staying.filter((d) => d.role === "owner");
  const result = await ctx.client.rotate({
    format: 2,
    epoch,
    baseRevision: base!,
    removeDevices,
    sealedKeys: Object.fromEntries(owners.map((d) => [d.id, sealSyncKey(dirKey, d.encPub, { vaultId, deviceId: d.id, epoch })])),
    sealedNames: Object.fromEntries(named.map(({ device, name }) => [device.id, sealName(dirKey, vaultId, device.id, name!)])),
    slices: newSlices.map((s) => ({
      id: s.id,
      epoch: s.epoch,
      sealedName: sealSliceName(s.key, { vaultId, sliceId: s.id, epoch: s.epoch }, s.name),
      sealedKeys: Object.fromEntries(
        readersOf(nextList, s.id).map((id) => [
          id,
          sealSliceKey(s.key, entryOf(nextList, id)!.encPub, { vaultId, deviceId: id, sliceId: s.id, epoch: s.epoch }),
        ]),
      ),
    })),
    records: records.map(({ id, slice, blob }) => ({ id, slice, blob })),
    accessList: signedList,
    directory: sealDirectory(dirKey, vaultId, epoch, { v: 1, environments }),
    directoryRev: directory.rev,
  });

  const first = result.head - records.length;
  const revs = new Map(records.map((r, i) => [idOf(r.ref), first + 1 + i]));
  ctx.vault.transaction(() => {
    for (const row of ctx.vault.sync.rows()) ctx.vault.sync.rebase(row, revs.get(idOf(refOf(row))) ?? 0);
    ctx.config.syncKey = dirKey;
    ctx.config.epoch = result.epoch;
    ctx.config.head = result.head;
    v2.slices = newSlices;
    v2.accessList = signedList;
    v2.directory = { rev: directory.rev + 1, environments };
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
  });
}

/** The access list version a device leaving signs: the latest, without itself (`sync off`). */
export function leavingList(ctx: SyncContext): SignedAccessList {
  const current = trustedList(ctx);
  const next: AccessList = {
    v: 1,
    version: current.list.version + 1,
    prev: current.hash,
    vaultId: ctx.config.vaultId,
    devices: current.list.devices.filter((d) => d.id !== ctx.config.deviceId),
  };
  return signAccessList(next, ctx.config.deviceId, ctx.config.keys.sign);
}

// ---- Devices ------------------------------------------------------------------------------------

/** A new format-2 vault's first access list: this device, the only owner (plan decision 12). */
export function firstAccessList(vaultId: string, device: { id: string; signPub: string; encPub: string }, sign: KeyObject): SignedAccessList {
  const list: AccessList = { v: 1, version: 1, prev: null, vaultId, devices: [{ ...device, role: "owner" }] };
  return signAccessList(list, device.id, sign);
}

/** Format-2 settings for a vault this device just created or upgraded. */
export function freshState(accessList: SignedAccessList, directory: { rev: number; environments: string[] }): Format2State {
  const v2: Format2State = { slices: [], accessList, directory, signers: {} };
  rememberSigners(v2, parseAccessList(accessList.body));
  return v2;
}

/**
 * Adding a device (plan decision 14): the next access list version with it
 * as an owner, and every slice key this device holds sealed to it.
 */
export function addedDevice(
  ctx: SyncContext,
  device: { id: string; signPub: string; encPub: string },
): { accessList: SignedAccessList; hash: string; sliceKeys: Record<string, string> } {
  const v2 = state(ctx);
  const current = trustedList(ctx);
  const list: AccessList = {
    v: 1,
    version: current.list.version + 1,
    prev: current.hash,
    vaultId: ctx.config.vaultId,
    devices: [...current.list.devices, { ...device, role: "owner" }],
  };
  const accessList = signAccessList(list, ctx.config.deviceId, ctx.config.keys.sign);
  const sliceKeys = Object.fromEntries(
    v2.slices.map((s) => [
      s.id,
      sealSliceKey(s.key, device.encPub, { vaultId: ctx.config.vaultId, deviceId: device.id, sliceId: s.id, epoch: s.epoch }),
    ]),
  );
  return { accessList, hash: accessListHash(accessList.body), sliceKeys };
}

/**
 * The new device's half (spec §7.1): the access list versions the server
 * holds, starting from the one the pairing's confirmation vouches for (it
 * must list this device with the keys it made), then every later version
 * checked in order. Null when no version matches the confirmation: the
 * server swapped the list, and the device must not join.
 */
export async function joinedAccessList(
  client: SyncContext["client"],
  vaultId: string,
  deviceId: string,
  confirms: (hash: string) => boolean,
  keys: { signPub: string; encPub: string },
): Promise<{ accessList: SignedAccessList; signers: Record<string, string> } | null> {
  const { versions } = await client.accessLists(0);
  const start = versions.findIndex((v) => confirms(accessListHash(v.body)));
  if (start === -1) return null;
  const first = versions[start]!;
  const list = parseAccessList(first.body);
  const me = entryOf(list, deviceId);
  if (list.vaultId !== vaultId || !me || me.signPub !== keys.signPub || me.encPub !== keys.encPub) return null;
  const v2: Format2State = { slices: [], accessList: first, directory: { rev: 0, environments: [] }, signers: {} };
  rememberSigners(v2, list);
  let trusted: TrustedAccessList = { list, hash: accessListHash(first.body) };
  for (const version of versions.slice(start + 1)) {
    trusted = checkAccessListChain(trusted, [version], vaultId)!;
    v2.accessList = version;
    rememberSigners(v2, trusted.list);
  }
  return { accessList: v2.accessList, signers: v2.signers };
}

// ---- The upgrade from format 1 ---------------------------------------------------------------------

/** Devices on a Kerstel that can't read format 2 yet, by name: the upgrade waits for them. */
export async function outdatedDevices(ctx: SyncContext): Promise<string[]> {
  const { devices } = await ctx.client.devices();
  return devices
    .filter((d) => (d.syncFormat ?? 1) < SYNC_FORMAT)
    .map((d) => verifiedName(ctx.config.syncKey, ctx.config.vaultId, d)?.name ?? "a device whose name can't be read");
}

/**
 * Spec §11: moves a format-1 vault to format 2 in one rotation request: a
 * slice per scope (`scope:*`, since format 1 has only shared values), a new
 * directory key, every live record re-signed by this device, and access list
 * version 1 naming every device as an owner. The server refuses it while any
 * device still speaks only format 1 (409 `devices_outdated`). Retried after a
 * pull when another device moved the vault meanwhile.
 */
export async function upgradeVault(ctx: SyncContext, report: SyncReport, pullV1: (ctx: SyncContext, report: SyncReport) => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await upgradeOnce(ctx, report, pullV1);
      return;
    } catch (error) {
      const moved = error instanceof SyncHttpError && (error.code === "vault_moved" || error.code === "epoch_mismatch");
      if (!moved || attempt >= ATTEMPTS) throw error;
    }
  }
}

async function upgradeOnce(ctx: SyncContext, report: SyncReport, pullV1: (ctx: SyncContext, report: SyncReport) => Promise<void>): Promise<void> {
  if (ctx.config.v2) return;
  await pullV1(ctx, report);
  if (ctx.vault.sync.rows().some((r) => r.conflict !== null)) {
    throw new Error(`Settle the open sync conflicts first: run ${cliName()} sync.`);
  }
  const { vaultId, deviceId, syncKey: oldKey, epoch: oldEpoch } = ctx.config;

  const live = new Map<string, Payload>();
  let base: number | null = null;
  let since = 0;
  for (;;) {
    const page = await ctx.client.pull(since, true);
    if (page.epoch !== oldEpoch) throw new SyncHttpError(409, "epoch_mismatch", "Another device replaced the sync key meanwhile.");
    base ??= page.head;
    for (const record of page.records) {
      if (record.blob === null) {
        live.delete(record.id);
        continue;
      }
      const payload = openPayload(oldKey, record.blob, { vaultId, recordId: record.id, epoch: oldEpoch });
      if (recordId(oldKey, payload.scope, payload.key) !== record.id) {
        throw new Error("A sync record's name does not match its ID. Another device may be misbehaving.");
      }
      if (payload.deleted) live.delete(record.id);
      else live.set(record.id, payload);
    }
    since = page.records.at(-1)?.rev ?? since;
    if (!page.more) break;
  }
  if (base !== ctx.config.head) throw new SyncHttpError(409, "vault_moved", "Another device pushed meanwhile.");

  // Every device becomes an owner. Only devices whose sealed names vouch for their keys get any key.
  const devices = (await ctx.client.devices()).devices.map((d) => ({ device: d, name: verifiedName(oldKey, vaultId, d) }));
  if (devices.some((d) => d.name === null)) {
    throw new Error(
      "The server lists a device whose keys do not match the ones your devices sealed. Nothing was changed. " +
        `Run ${cliName()} sync devices to see which one, and do not trust this server until you know why.`,
    );
  }
  const list: AccessList = {
    v: 1,
    version: 1,
    prev: null,
    vaultId,
    devices: devices.map(({ device: d }) => ({ id: d.id, signPub: d.signPub, encPub: d.encPub, role: "owner" as const })),
  };
  const accessList = signAccessList(list, deviceId, ctx.config.keys.sign);

  const epoch = oldEpoch + 1;
  const dirKey = generateSyncKey();
  const slices = new Map<string, SliceState>();
  const sliceFor = (scope: string): SliceState => {
    const name = sliceName(scope, "");
    let slice = slices.get(name);
    if (!slice) {
      slice = { id: sliceIdOf(dirKey, name), name, epoch: 1, key: generateKey() };
      slices.set(name, slice);
    }
    return slice;
  };
  const records: { id: string; slice: string; blob: string; ref: ValueRef }[] = [];
  for (const p of live.values()) {
    const slice = sliceFor(p.scope);
    const id = recordIdV2(slice.key, p.scope, p.key, "");
    const payload: PayloadV2 = {
      v: 2,
      scope: p.scope,
      key: p.key,
      env: "",
      value: p.value,
      deleted: false,
      updatedAt: p.updatedAt,
      device: p.device || deviceId,
      counter: 1,
    };
    const blob = sealRecord(slice.key, payload, { vaultId, sliceId: slice.id, sliceEpoch: 1, recordId: id }, { deviceId, key: ctx.config.keys.sign });
    records.push({ id, slice: slice.id, blob, ref: { scope: p.scope, key: p.key, environment: "" } });
  }
  const environments = ctx.vault.listEnvironments();
  const result = await ctx.client.rotate({
    format: 2,
    epoch,
    baseRevision: base!,
    removeDevices: [],
    sealedKeys: Object.fromEntries(list.devices.map((d) => [d.id, sealSyncKey(dirKey, d.encPub, { vaultId, deviceId: d.id, epoch })])),
    sealedNames: Object.fromEntries(devices.map(({ device: d, name }) => [d.id, sealName(dirKey, vaultId, d.id, name!)])),
    slices: [...slices.values()].map((s) => ({
      id: s.id,
      epoch: 1,
      sealedName: sealSliceName(s.key, { vaultId, sliceId: s.id, epoch: 1 }, s.name),
      sealedKeys: Object.fromEntries(
        list.devices.map((d) => [d.id, sealSliceKey(s.key, d.encPub, { vaultId, deviceId: d.id, sliceId: s.id, epoch: 1 })]),
      ),
    })),
    records: records.map(({ id, slice, blob }) => ({ id, slice, blob })),
    accessList,
    directory: sealDirectory(dirKey, vaultId, epoch, { v: 1, environments }),
    directoryRev: 0,
  });

  const first = result.head - records.length;
  const revs = new Map(records.map((r, i) => [idOf(r.ref), first + 1 + i]));
  ctx.vault.transaction(() => {
    // Dirty rows stay dirty: a change not pushed yet goes out under format 2.
    // Their counter stays 0, so the next push is write 1, which no device refuses.
    for (const row of ctx.vault.sync.rows()) ctx.vault.sync.rebase(row, revs.get(idOf(refOf(row))) ?? 0);
    ctx.config.syncKey = dirKey;
    ctx.config.epoch = result.epoch;
    ctx.config.head = result.head;
    ctx.config.v2 = freshState(accessList, { rev: 1, environments });
    ctx.config.v2.slices = [...slices.values()];
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
  });
}
