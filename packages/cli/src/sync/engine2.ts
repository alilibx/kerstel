import {
  accessListHash,
  canWrite,
  checkAccessListChain,
  entryOf,
  parseAccessList,
  readersOf,
  signAccessList,
  type AccessEntry,
  type AccessList,
  type SignedAccessList,
  type TrustedAccessList,
} from "../../../server/src/access-list";
import type { KeyObject } from "node:crypto";
import type { KeysResponse, RecordOut, SliceInput } from "../../../server/src/protocol";
import { backupTimestamp, createBackup, type BackupVaultValue } from "../init/backup";
import { cliName } from "../ui/cli-name";
import type { EnvironmentValue, SyncKey } from "../vault/store";
import { generateSyncKey, openPayload, openSyncKey, publicKeyOf, recordId, same, sealName, sealSyncKey, verifiedName, type Payload } from "./crypto";
import {
  generateKey,
  mergeEnvironments,
  openDirectory,
  openRecord,
  openSignedSeal,
  openSliceKey,
  openSliceName,
  parseSliceName,
  recordIdV2,
  sealDirectory,
  sealRecord,
  sealSliceKey,
  sealSliceName,
  signatureHolds,
  signSeal,
  sliceIdOf,
  sliceName,
  SYNC_FORMAT,
  upgradeProof,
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

/** Owners a list names, added to the signers this device accepts records and key seals from. */
function rememberSigners(v2: Format2State, list: AccessList): void {
  for (const d of list.devices) {
    if (d.role !== "owner") continue;
    v2.signers[d.id] = d.signPub;
    v2.sealers[d.id] = d.signPub;
  }
}

/**
 * One more trusted version. Owners it names join the signers and sealers. An
 * owner it drops that did not sign it was removed by another owner, which
 * only a rotation does: its keys went with it, so neither its records nor
 * its key seals count any more. One that signed its own leaving (`sync off`)
 * stays a sealer until the next rotation this device sees.
 */
function rememberVersion(v2: Format2State, previous: AccessList | null, signer: string, next: AccessList): void {
  for (const d of previous?.devices ?? []) {
    if (entryOf(next, d.id) || d.id === signer) continue;
    delete v2.signers[d.id];
    delete v2.sealers[d.id];
  }
  rememberSigners(v2, next);
}

const ownersOf = (list: AccessList): Record<string, string> =>
  Object.fromEntries(list.devices.filter((d) => d.role === "owner").map((d) => [d.id, d.signPub]));

/** The signing key of an owner whose key seals and directory this device accepts: the current list's owners, and `sealers`. */
function ownerKey(ctx: SyncContext): (deviceId: string) => string | undefined {
  const v2 = state(ctx);
  const list = trustedList(ctx).list;
  return (deviceId) => {
    const entry = entryOf(list, deviceId);
    return entry ? (entry.role === "owner" ? entry.signPub : undefined) : v2.sealers[deviceId];
  };
}

export interface Signer {
  deviceId: string;
  key: KeyObject;
}

const signerOf = (ctx: SyncContext): Signer => ({ deviceId: ctx.config.deviceId, key: ctx.config.keys.sign });

/** This device's entry when it is a machine: no directory key, and only its grants (spec §8). */
function asMachine(ctx: SyncContext): AccessEntry | null {
  const entry = entryOf(trustedList(ctx).list, ctx.config.deviceId);
  return entry?.role === "machine" ? entry : null;
}

/** The directory key sealed to `recipient` and signed by `signer` (spec §7.1). */
export function sealDirectoryKey(key: Buffer, vaultId: string, epoch: number, recipient: { id: string; encPub: string }, signer: Signer): string {
  const sealed = sealSyncKey(key, recipient.encPub, { vaultId, deviceId: recipient.id, epoch });
  return signSeal(sealed, "directory-key", { vaultId, deviceId: recipient.id, sliceId: "", epoch }, signer);
}

/** A slice key sealed to `recipient` and signed by `signer`. */
export function sealSliceKeyFor(
  key: Buffer,
  vaultId: string,
  slice: { id: string; epoch: number },
  recipient: { id: string; encPub: string },
  signer: Signer,
): string {
  const sealed = sealSliceKey(key, recipient.encPub, { vaultId, deviceId: recipient.id, sliceId: slice.id, epoch: slice.epoch });
  return signSeal(sealed, "slice-key", { vaultId, deviceId: recipient.id, sliceId: slice.id, epoch: slice.epoch }, signer);
}

/** This device's copy of the directory key, and the owner who signed it, once that owner is one it trusts. */
export function openDirectoryKey(
  wrapped: string,
  encKey: KeyObject,
  context: { vaultId: string; deviceId: string; epoch: number },
  signPubOf: (deviceId: string) => string | undefined,
): { key: Buffer; signer: string; signPub: string } {
  const opened = openSignedSeal(wrapped, "directory-key", { ...context, sliceId: "" }, signPubOf);
  return { key: openSyncKey(opened.sealed, encKey, context), signer: opened.signer, signPub: opened.signPub };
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
    const previous = trusted.list;
    trusted = checkAccessListChain(trusted, [version], ctx.config.vaultId)!;
    v2.accessList = version;
    rememberVersion(v2, previous, version.signer, trusted.list);
  }
  const me = entryOf(trusted.list, ctx.config.deviceId);
  if (!me) {
    throw new Error(`This device is no longer in the vault's access list. Run ${cliName()} sync off, then pair it again.`);
  }
}

/**
 * The directory key and every slice key sealed to this device, each checked
 * to be signed by an owner this device trusts. Returns true when a slice this
 * device held has a new epoch (another device rotated): its record IDs
 * changed, so a full pull follows. So does a slice a machine is newly granted. Keys never go back to an older epoch, and
 * a slice the server leaves out keeps the key this device holds.
 */
export async function refreshKeys(ctx: SyncContext): Promise<boolean> {
  const v2 = state(ctx);
  const { vaultId, deviceId } = ctx.config;
  const res = await ctx.client.keysV2();
  let rotated = false;
  if (res.epoch < ctx.config.epoch) {
    throw new Error(`The server sent keys from epoch ${res.epoch}, older than the ${ctx.config.epoch} this device holds. The server may be misbehaving.`);
  }
  const machine = asMachine(ctx);
  if (res.epoch !== ctx.config.epoch && machine) {
    // One of your devices replaced every key. A machine never held the
    // directory key: from here on, the owners listed now hand out its keys.
    v2.sealers = ownersOf(trustedList(ctx).list);
    ctx.config.epoch = res.epoch;
    rotated = true;
  } else if (res.epoch !== ctx.config.epoch) {
    if (res.sealedKey === null) throw new Error("The server sent no directory key for this device.");
    const opened = openDirectoryKey(res.sealedKey, ctx.config.keys.enc, { vaultId, deviceId, epoch: res.epoch }, ownerKey(ctx));
    // A rotation: from here on only the owners listed now, and the owner who
    // rotated (it may have left since), hand out keys.
    v2.sealers = { ...ownersOf(trustedList(ctx).list), [opened.signer]: opened.signPub };
    ctx.config.syncKey = opened.key;
    ctx.config.epoch = res.epoch;
    rotated = true;
  }
  const signPubOf = ownerKey(ctx);
  const slices: SliceState[] = [];
  for (const s of res.slices ?? []) {
    const held = v2.slices.find((x) => x.id === s.id);
    if (held && s.epoch < held.epoch) {
      throw new Error("The server sent an older key for a slice than this device holds. The server may be misbehaving.");
    }
    if (held && held.epoch === s.epoch) {
      slices.push(held);
      continue;
    }
    // A new epoch changes every record ID. A machine granted a slice it didn't
    // read is also behind: its cursor is past the slice's older records.
    if (held || machine) rotated = true;
    const context = { vaultId, deviceId, sliceId: s.id, epoch: s.epoch };
    const key = openSliceKey(openSignedSeal(s.sealedKey, "slice-key", context, signPubOf).sealed, ctx.config.keys.enc, context);
    const name = openSliceName(key, { vaultId, sliceId: s.id, epoch: s.epoch }, s.sealedName);
    if (name === null || parseSliceName(name) === null) {
      throw new Error("A slice's name does not open under its own key. The server may be misbehaving.");
    }
    slices.push({ id: s.id, name, epoch: s.epoch, key });
  }
  // A slice the server stops listing keeps the key this device holds: the
  // server can't take a slice away by leaving it out. On a machine the access
  // list decides instead, and a slice no longer granted goes.
  const granted = machine ? new Set((machine.grants ?? []).map((g) => g.slice)) : null;
  for (const held of v2.slices) if (!slices.some((s) => s.id === held.id) && (!granted || granted.has(held.id))) slices.push(held);
  const names = new Set<string>();
  for (const slice of slices) {
    if (names.has(slice.name)) throw new Error(`The vault has two slices for ${slice.name}. The server may be misbehaving.`);
    names.add(slice.name);
  }
  const dropped = v2.slices.filter((held) => !slices.some((s) => s.id === held.id)).map((held) => held.name);
  v2.slices = slices;
  if (machine && dropped.length > 0) dropRevoked(ctx, dropped);
  return rotated;
}

/**
 * On a machine: the values of slices it was granted and no longer is,
 * deleted here without a trace to push (spec §8.5). A courtesy, as a machine
 * that ignores it keeps what it already read: the keys at the provider are
 * what to rotate.
 */
function dropRevoked(ctx: SyncContext, names: string[]): void {
  const gone = new Set(names);
  for (const row of ctx.vault.sync.rows()) {
    const ref = refOf(row);
    if (!gone.has(sliceName(ref.scope, ref.environment))) continue;
    ctx.vault.sync.applyRemote(row, null, 0, row.change, row.counter);
  }
}

// ---- Reading records ------------------------------------------------------------------

interface ReadRecord {
  ref: ValueRef;
  value: string | null;
  counter: number;
  payload: PayloadV2;
  /** The device that signed the record. */
  signer: string;
  /** Another value under a write counter this device already holds a value for: a conflict, never applied. */
  diverged?: boolean;
}

/** What reading a page of records found besides refusals. */
interface ReadNotes {
  /** Records signed by a device no access list this device holds names: worth fetching the list again. */
  unknown?: RecordOut[];
  /** A record in a slice, or a slice epoch, this device holds no key for. */
  missingKey: boolean;
}

/**
 * A pulled record, opened and checked: its slice and ID match its name and
 * environment, its signer may write the slice and signed it, and its write
 * counter is not below one this device has seen, nor equal to it with
 * another value. Null for a record this device can't read yet (a slice it has
 * no key for, noted in `notes`); `refused` collects one that fails a check,
 * which is never applied.
 */
function readRecord(ctx: SyncContext, record: RecordOut, refused: string[], notes: ReadNotes = { missingKey: false }): ReadRecord | null {
  if (record.blob === null || record.slice === undefined || record.sliceEpoch === undefined) return null;
  const v2 = state(ctx);
  const slice = v2.slices.find((s) => s.id === record.slice);
  if (!slice || slice.epoch !== record.sliceEpoch) {
    notes.missingKey = true;
    return null;
  }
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
  if (!signPub && notes.unknown) {
    notes.unknown.push(record);
    return null;
  }
  // An end time is not checked here: the server refuses an expired machine's
  // pushes, so what it signed went up while it could write. Its records stay
  // accepted until its removal signs them again (spec §7.2, §8.5).
  const mayWrite = listed ? canWrite(list, listed.id, slice.id, p.env === "", Number.NEGATIVE_INFINITY) : signPub !== undefined;
  if (!signPub || !mayWrite || !signatureHolds(opened, context, signPub)) {
    refused.push(`${label}, not signed by a device that may write it`);
    return null;
  }
  const ref = { scope: p.scope, key: p.key, environment: p.env };
  const value = p.deleted ? null : p.value;
  const row = ctx.vault.sync.row(ref);
  if (row && p.counter < row.counter) {
    refused.push(`${label}, an older write than this device has seen`);
    return null;
  }
  // The same write counter with another value: two devices that each wrote
  // under one number, as after an environment was removed and added again
  // while a deletion was pruned. Never applied on its own: you choose.
  const diverged =
    row !== null && row.counter > 0 && p.counter === row.counter && !row.dirty && !row.conflict &&
    ctx.vault.getSecret(secretOf(ref), ref.environment) !== value;
  return { ref, value, counter: p.counter, payload: p, signer: opened.signer, ...(diverged ? { diverged } : {}) };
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
function planRecord(
  ctx: SyncContext,
  read: { ref: ValueRef; value: string | null; counter: number; diverged?: boolean },
  rev: number,
  fromPush = false,
): Plan | null {
  const { ref, value, counter } = read;
  const row = ctx.vault.sync.row(ref);
  if (!fromPush && row && !row.conflict && rev <= row.baseRev) return null;
  const local = ctx.vault.getSecret(secretOf(ref), ref.environment);
  if (row?.conflict || read.diverged) return { kind: "conflict", ref, conflict: conflictOf(ctx, rev, value, counter) };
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

/** Reads a page, fetching the access list once when a record names a signer this device has not seen yet. */
async function readPage(ctx: SyncContext, records: RecordOut[], report: SyncReport, notes: ReadNotes): Promise<{ record: RecordOut; read: ReadRecord }[]> {
  const unknown: RecordOut[] = [];
  const out: { record: RecordOut; read: ReadRecord }[] = [];
  const first: ReadNotes = { unknown, missingKey: false };
  for (const record of records) {
    const read = readRecord(ctx, record, report.refused, first);
    if (read) out.push({ record, read });
  }
  if (first.missingKey) notes.missingKey = true;
  if (unknown.length > 0) {
    // A device added since this sync fetched the list: fetch it again, once.
    await refreshAccessList(ctx);
    persist(ctx);
    for (const record of unknown) {
      const read = readRecord(ctx, record, report.refused, notes);
      if (read) out.push({ record, read });
    }
  }
  return out;
}

/** A pulled value for an environment this vault doesn't have: after the directory sync, one another device removed. */
function inRemovedEnvironment(ctx: SyncContext, ref: ValueRef): boolean {
  return ref.environment !== "" && !ctx.vault.listEnvironments().includes(ref.environment);
}

export async function pull2(ctx: SyncContext, report: SyncReport, full = false): Promise<void> {
  if (!full && needsFullPull(ctx.vault)) full = true;
  const seen = new Set<string>();
  const notes: ReadNotes = { missingKey: false };
  const skipped = new Set<string>();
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
      await refreshAccessList(ctx);
      const rotated = await refreshKeys(ctx);
      if (page.epoch !== ctx.config.epoch) throw new Error(`The server is at key epoch ${page.epoch}, but sealed another to this device.`);
      ctx.vault.transaction(() => {
        writeSync(ctx.vault, ctx.dataKey, ctx.config);
        if (rotated) setFullPull(ctx.vault, true);
      });
      if (rotated) return pull2(ctx, report, true);
    }
    const plans: Plan[] = [];
    for (const record of page.records) seen.add(record.id);
    for (const { record, read } of await readPage(ctx, page.records, report, notes)) {
      // A value for an environment this vault no longer has is skipped. A
      // deletion still lands: it raises the counter, so a value set there
      // again later counts past it.
      if (read.value !== null && inRemovedEnvironment(ctx, read.ref)) {
        skipped.add(read.ref.environment);
        continue;
      }
      const plan = planRecord(ctx, read, record.rev);
      if (plan) plans.push(plan);
    }
    applyPlans(ctx, plans, report);
    head = Math.max(head, page.head);
    since = page.records.at(-1)?.rev ?? since;
    if (!page.more) break;
  }

  if (full) {
    // A value the server no longer holds. Format 1 deletes it here; format 2
    // can't tell a deletion from a record the server dropped, so one that
    // still has a value here becomes a conflict to settle.
    const plans: Plan[] = [];
    for (const row of ctx.vault.sync.rows()) {
      if (row.baseRev === 0 && !row.conflict) continue;
      const ref = refOf(row);
      // No slice for it at all is absence too: the slice holds no record.
      const id = currentId(ctx, ref);
      if (id !== null && seen.has(id)) continue;
      const local = ctx.vault.getSecret(secretOf(ref), ref.environment);
      if (!row.conflict && local === null) {
        // Gone on both sides: nothing to settle, and a deletion here has nothing left to delete.
        if (row.dirty) ctx.vault.sync.adopt(ref, 0, row.change);
        else ctx.vault.sync.rebase(ref, 0);
        continue;
      }
      plans.push({ kind: "conflict", ref, conflict: { rev: 0, blob: null, counter: row.counter } });
    }
    applyPlans(ctx, plans, report);
  }
  // Values for an environment the directory doesn't list. Most often one
  // another device removed; when another device just added it, a full pull
  // fetches them once the next sync has merged the directory.
  let again = notes.missingKey;
  if (skipped.size > 0 && !asMachine(ctx)) {
    const remote = await remoteEnvironments(ctx);
    if ([...skipped].some((e) => remote.includes(e))) again = true;
  }
  ctx.config.head = head;
  ctx.vault.transaction(() => {
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
    saveHead(ctx.vault, head);
    if (full || again) setFullPull(ctx.vault, again);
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
 * The server's directory, opened and checked: signed by an owner, and not
 * older than the one this device synced. Every format-2 vault has one from
 * the start, so a missing one is refused, not read as an empty list.
 */
async function readRemoteDirectory(ctx: SyncContext): Promise<{ rev: number; environments: string[] }> {
  const v2 = state(ctx);
  const remote = await ctx.client.readDirectory();
  if (remote.blob === null || remote.rev < 1) {
    throw new Error("The server sent no environment list for this vault. The server may be misbehaving.");
  }
  if (remote.rev < v2.directory.rev) {
    throw new Error(`The server sent directory revision ${remote.rev}, older than the ${v2.directory.rev} this device synced. The server may be misbehaving.`);
  }
  const directory = openDirectory(ctx.config.syncKey, ctx.config.vaultId, ctx.config.epoch, remote.rev, remote.blob, ownerKey(ctx));
  return { rev: remote.rev, environments: directory.environments };
}

async function remoteEnvironments(ctx: SyncContext): Promise<string[]> {
  return (await readRemoteDirectory(ctx)).environments;
}

/**
 * The list after merging three ways (plan decision 8). An environment removed
 * elsewhere stays while this device has changes in it not yet sent, or open
 * conflicts: those would be lost.
 */
function mergedEnvironments(ctx: SyncContext, remote: string[], local: string[]): string[] {
  const busy = new Set(ctx.vault.sync.rows().filter((r) => (r.dirty || r.conflict) && r.environment).map((r) => r.environment!));
  const merged = mergeEnvironments(state(ctx).directory.environments, local, remote);
  return [...new Set([...merged, ...local.filter((e) => busy.has(e))])].sort();
}

/**
 * Makes this vault's environments `environments`, from `local` as read before
 * the merge. A removed environment's values are backed up inside the same
 * transaction, and one that gained a change meanwhile stays (`applyEnvironments`).
 */
function applyEnvironmentList(ctx: SyncContext, environments: string[], local: string[], report: SyncReport): void {
  const change = { add: environments.filter((e) => !local.includes(e)), remove: local.filter((e) => !environments.includes(e)) };
  if (change.add.length === 0 && change.remove.length === 0) return;
  ctx.vault.sync.applyEnvironments(change, (values) => backup(ctx, values.map((v) => backupValue(v, v.value)), report));
}

/**
 * Plan decision 8: merges the environment list three ways, writes it back
 * with compare-and-swap when it changed, then applies it here. Values move
 * with their own records, so this changes only which environments exist.
 */
export async function syncDirectory(ctx: SyncContext, report: SyncReport): Promise<void> {
  const v2 = state(ctx);
  const machine = asMachine(ctx);
  if (machine) {
    // A machine never reads the directory (spec §5): its environments are the
    // ones its grants name, from the slice names its keys open.
    const environments = [
      ...new Set(
        (machine.grants ?? [])
          .map((g) => v2.slices.find((s) => s.id === g.slice))
          .map((s) => (s ? parseSliceName(s.name)?.environment : undefined))
          .filter((e): e is string => typeof e === "string" && e !== ""),
      ),
    ].sort();
    applyEnvironmentList(ctx, environments, ctx.vault.listEnvironments(), report);
    persist(ctx);
    return;
  }
  const { vaultId } = ctx.config;
  const local = ctx.vault.listEnvironments();
  let synced: { rev: number; environments: string[] } | null = null;
  let refreshed = false;
  for (let attempt = 1; synced === null; attempt += 1) {
    let remote;
    try {
      remote = await readRemoteDirectory(ctx);
    } catch (error) {
      // Another device may have rotated since this sync fetched the keys.
      if (refreshed || error instanceof SyncHttpError) throw error;
      refreshed = true;
      const epoch = ctx.config.epoch;
      await refreshTrust(ctx);
      if (ctx.config.epoch === epoch) throw error;
      continue;
    }
    const merged = mergedEnvironments(ctx, remote.environments, local);
    if (sameList(merged, remote.environments)) {
      synced = { rev: remote.rev, environments: merged };
      break;
    }
    try {
      const blob = sealDirectory(ctx.config.syncKey, vaultId, ctx.config.epoch, remote.rev + 1, { v: 1, environments: merged }, signerOf(ctx));
      const { rev } = await ctx.client.writeDirectory(remote.rev, blob);
      synced = { rev, environments: merged };
    } catch (error) {
      if (!(error instanceof SyncHttpError && error.code === "vault_moved") || attempt >= ATTEMPTS) throw error;
    }
  }
  applyEnvironmentList(ctx, synced.environments, local, report);
  v2.directory = synced;
  persist(ctx);
}

// ---- Push ----------------------------------------------------------------------------------

/** Another device rotated while this one was pushing: the push stops, and the next sync pulls in full. */
class RotatedMeanwhile extends Error {}

/**
 * The slice for `name`, created when no device has made it yet: a new key
 * sealed to every device the access list lets read it (plan decision 6).
 * Saved before any record goes out under it.
 */
export async function ensureSlice(ctx: SyncContext, name: string): Promise<SliceState> {
  const v2 = state(ctx);
  const { vaultId } = ctx.config;
  for (let attempt = 1; ; attempt += 1) {
    const held = v2.slices.find((s) => s.name === name);
    if (held) return held;
    // Only your devices make slices: they hold the directory key the ID comes from.
    if (asMachine(ctx)) throw new Error(`This machine has no grant for ${name}.`);
    // From the directory key of the epoch this device holds now.
    const id = sliceIdOf(ctx.config.syncKey, name);
    const list = trustedList(ctx).list;
    const key = generateKey();
    const input: SliceInput = {
      id,
      epoch: 1,
      sealedName: sealSliceName(key, { vaultId, sliceId: id, epoch: 1 }, name),
      sealedKeys: Object.fromEntries(
        readersOf(list, id).map((deviceId) => [deviceId, sealSliceKeyFor(key, vaultId, { id, epoch: 1 }, entryOf(list, deviceId)!, signerOf(ctx))]),
      ),
    };
    try {
      await ctx.client.createSlices(ctx.config.epoch, [input]);
      const slice = { id, name, epoch: 1, key };
      v2.slices.push(slice);
      persist(ctx);
      return slice;
    } catch (error) {
      // Another device made it first, the access list moved, or the keys did: fetch them and look again.
      const retry = error instanceof SyncHttpError && ["exists", "bad_request", "epoch_mismatch"].includes(error.code);
      if (!retry || attempt >= ATTEMPTS) throw error;
      await refreshAccessList(ctx);
      const rotated = await refreshKeys(ctx);
      ctx.vault.transaction(() => {
        writeSync(ctx.vault, ctx.dataKey, ctx.config);
        if (rotated) setFullPull(ctx.vault, true);
      });
      if (rotated) throw new RotatedMeanwhile();
    }
  }
}

export async function push2(ctx: SyncContext, report: SyncReport): Promise<void> {
  try {
    // Once more when the server held nothing where this device expected a
    // record: the value goes out again as a new one.
    if (await pushBatches(ctx, report)) await pushBatches(ctx, report);
  } catch (error) {
    if (!(error instanceof RotatedMeanwhile)) throw error;
  }
}

/** Returns true when some value should go out again, based on nothing. */
async function pushBatches(ctx: SyncContext, report: SyncReport): Promise<boolean> {
  let again = false;
  const { vaultId, deviceId } = ctx.config;
  // A machine pushes only values it may write: a read-only one never pushes
  // (spec §8.3). Its commands refuse such changes first; this is the backstop.
  const machine = asMachine(ctx);
  const mayPush = (row: SyncKey): boolean => {
    if (!machine) return true;
    const slice = state(ctx).slices.find((s) => s.name === sliceName(row.scope, row.environment ?? ""));
    return slice !== undefined && canWrite(trustedList(ctx).list, deviceId, slice.id, (row.environment ?? "") === "", Date.now());
  };
  const pending = ctx.vault.sync.rows().filter((r) => r.dirty && !r.conflict && mayPush(r));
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
      const s = sent.get(record.id);
      if (record.blob !== null || !s) continue;
      if (record.rev === 0) {
        // The server holds no record at all: format 2 prunes only old
        // deletions, so the one this device based its change on is gone.
        // Nothing is lost by sending the value as a new record.
        const local = ctx.vault.getSecret(secretOf(s.ref), s.ref.environment);
        if (local === null) ctx.vault.sync.adopt(s.ref, 0, s.change);
        else {
          ctx.vault.sync.rebase(s.ref, 0);
          again = true;
        }
        continue;
      }
      const plan = planRecord(ctx, { ref: s.ref, value: null, counter: s.counter - 1 }, record.rev, true);
      if (plan) plans.push(plan);
    }
    const withBlobs = result.conflicts.filter((r) => r.blob !== null);
    for (const { record, read } of await readPage(ctx, withBlobs, report, { missingKey: false })) {
      const plan = planRecord(ctx, read, record.rev, true);
      if (plan) plans.push(plan);
    }
    applyPlans(ctx, plans, report);
  }
  return again;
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

/**
 * The access list, the keys, the environment list, a pull, then a push. The
 * environment list goes before the pull, so values arrive into environments
 * that exist, and none into one another device removed.
 */
export async function syncOnce2(ctx: SyncContext, report: SyncReport): Promise<void> {
  await refreshTrust(ctx);
  await syncDirectory(ctx, report);
  await pull2(ctx, report);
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
  const backUp = (values: EnvironmentValue[]) => backup(ctx, values.map((v) => backupValue(v, v.value)), report);
  for (const p of plans) {
    if (p.keep === "local") {
      ctx.vault.sync.keepLocal(p.ref, p.conflict.rev, p.conflict.counter ?? 0);
      const kept = ctx.vault.getSecret(secretOf(p.ref), p.ref.environment);
      if (p.ref.environment === "" && kept !== null) {
        const summary = ctx.vault.describeSecret(secretOf(p.ref));
        if (summary?.environments === null && hasPerEnvironment(ctx, p.ref)) {
          // Backed up inside makeShared's transaction: a backup that fails changes nothing.
          ctx.vault.makeShared(secretOf(p.ref), kept, backUp);
        }
      }
    } else {
      const applied = ctx.vault.sync.applyRemote(p.ref, p.remote, p.conflict.rev, p.row.change, p.conflict.counter ?? 0);
      if (applied && p.ref.environment === "" && p.remote !== null && hasPerEnvironment(ctx, p.ref)) {
        // The other device's shared value won: the key is shared again, as
        // keeping a shared value here makes it, and the per-environment
        // values go, sent as deletions.
        const values = ctx.vault
          .listEnvironments()
          .flatMap((environment) => {
            const value = ctx.vault.getSecret(secretOf(p.ref), environment);
            return value === null ? [] : [{ ...secretOf(p.ref), environment, value }];
          });
        backUp(values);
        for (const v of values) ctx.vault.removeSecret(secretOf(p.ref), v.environment);
      }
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
  // A pull only, in full, so a record the server dropped shows as a conflict.
  // No push: a change made here goes out after the rotation, under keys the
  // removed device never gets (`remove-device` pushes then). Nor is the
  // environment list written under the old key: the rotation carries it.
  await refreshTrust(ctx);
  await pull2(ctx, report, true);
  if (ctx.vault.sync.rows().some((r) => r.conflict !== null)) {
    throw new Error(`Settle the open sync conflicts first: run ${cliName()} sync.`);
  }
  const v2 = state(ctx);
  const { vaultId, deviceId } = ctx.config;
  const oldKey = ctx.config.syncKey;

  // The server's live records, read and checked as a pull reads them. A
  // rotation re-signs only what this device can read and vouch for, so one
  // it can't would be dropped: it stops instead.
  const live = new Map<string, { payload: PayloadV2; sliceId: string }>();
  const refused: string[] = [];
  const cannot = (what: string) =>
    new Error(`This device can't read or check every record on the server (${what}), and replacing the keys would drop it. Nothing was changed.`);
  let base: number | null = null;
  let since = 0;
  for (;;) {
    const page = await ctx.client.pull(since, true);
    if (page.epoch !== ctx.config.epoch) throw new SyncHttpError(409, "epoch_mismatch", "Another device replaced the keys meanwhile.");
    if (base === null) {
      base = page.head;
      // Before reading: a record pushed since the pull may be in a slice this device has no key for yet.
      if (base !== ctx.config.head) throw new SyncHttpError(409, "vault_moved", "Another device pushed meanwhile.");
    }
    for (const record of page.records) {
      // Format-2 records always carry a blob, deletions included.
      if (record.blob === null) throw cannot("a record with no content");
      const read = readRecord(ctx, record, refused);
      if (!read) throw cannot(refused[0] ?? "a slice it holds no key for");
      if (read.value === null) live.delete(record.id);
      else live.set(record.id, { payload: read.payload, sliceId: record.slice! });
    }
    since = page.records.at(-1)?.rev ?? since;
    if (!page.more) break;
  }
  // Every value this device holds as the server's must be among them: the
  // server could leave one out of this second read, and the rotation would drop it.
  for (const row of ctx.vault.sync.rows()) {
    if (row.baseRev === 0 || row.dirty || row.conflict) continue;
    const ref = refOf(row);
    if (ctx.vault.getSecret(secretOf(ref), ref.environment) === null) continue;
    const id = currentId(ctx, ref);
    if (id === null || !live.has(id)) throw cannot(`${ref.scope}/${ref.key}${ref.environment ? ` in ${ref.environment}` : ""} is missing`);
  }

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
  // The environment list, merged here and carried by the rotation under the
  // new key. The server refuses it if another device writes one meanwhile.
  const directory = await readRemoteDirectory(ctx);
  const localEnvironments = ctx.vault.listEnvironments();
  const environments = mergedEnvironments(ctx, directory.environments, localEnvironments);

  const records: { id: string; slice: string; blob: string; ref: ValueRef }[] = [];
  for (const { payload, sliceId } of live.values()) {
    const slice = newSlices.find((s) => s.id === sliceId)!;
    const id = recordIdV2(slice.key, payload.scope, payload.key, payload.env);
    const blob = sealRecord(slice.key, payload, { vaultId, sliceId, sliceEpoch: slice.epoch, recordId: id }, { deviceId, key: ctx.config.keys.sign });
    records.push({ id, slice: sliceId, blob, ref: { scope: payload.scope, key: payload.key, environment: payload.env } });
  }
  const owners = staying.filter((d) => d.role === "owner");
  const signer = signerOf(ctx);
  const result = await ctx.client.rotate({
    format: 2,
    epoch,
    baseRevision: base!,
    removeDevices,
    sealedKeys: Object.fromEntries(owners.map((d) => [d.id, sealDirectoryKey(dirKey, vaultId, epoch, d, signer)])),
    sealedNames: Object.fromEntries(named.map(({ device, name }) => [device.id, sealName(dirKey, vaultId, device.id, name!)])),
    slices: newSlices.map((s) => ({
      id: s.id,
      epoch: s.epoch,
      sealedName: sealSliceName(s.key, { vaultId, sliceId: s.id, epoch: s.epoch }, s.name),
      sealedKeys: Object.fromEntries(readersOf(nextList, s.id).map((id) => [id, sealSliceKeyFor(s.key, vaultId, s, entryOf(nextList, id)!, signer)])),
    })),
    records: records.map(({ id, slice, blob }) => ({ id, slice, blob })),
    accessList: signedList,
    directory: sealDirectory(dirKey, vaultId, epoch, directory.rev + 1, { v: 1, environments }, signer),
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
    v2.sealers = ownersOf(nextList);
    for (const id of removeDevices) delete v2.signers[id];
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
  });
  applyEnvironmentList(ctx, environments, localEnvironments, report);
}

// ---- Machines: changing access ---------------------------------------------------------

/**
 * A change to machines' access: the next list's devices, and the machines to
 * remove, each made from the current list. Both are asked again on every
 * attempt, so a change another owner made meanwhile is seen.
 */
export interface MachineChange {
  devices: (current: AccessList) => AccessEntry[];
  remove: (current: AccessList) => string[];
}

export interface MachineChangeResult {
  /** The list the change was made from: what each machine could read before it. */
  before: AccessList;
  /** The machines removed. */
  removed: string[];
  /** The slices whose keys were replaced, by name. */
  rotated: string[];
  /** Records a machine signed that this device signed again, because that machine may no longer write them. */
  resigned: number;
}

/**
 * Changes machines' access (spec §8.5, plan decisions 1 and 2). When no
 * device loses read access to a slice, only the list changes: new grants
 * get their slice keys, and records a machine may no longer write are
 * signed again here. Otherwise every slice some device loses gets a new key,
 * sealed to the devices that keep it, and every record in it is encrypted
 * again and signed here. Retried when another device moved the vault meanwhile.
 */
export async function changeMachines(ctx: SyncContext, change: MachineChange, report: SyncReport): Promise<MachineChangeResult> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await changeMachinesOnce(ctx, change, report);
    } catch (error) {
      const moved = error instanceof SyncHttpError && (error.code === "vault_moved" || error.code === "epoch_mismatch");
      if (!moved || attempt >= ATTEMPTS) throw error;
    }
  }
}

async function changeMachinesOnce(ctx: SyncContext, change: MachineChange, report: SyncReport): Promise<MachineChangeResult> {
  await refreshTrust(ctx);
  await pull2(ctx, report);
  const v2 = state(ctx);
  const { vaultId, deviceId } = ctx.config;
  const current = trustedList(ctx);
  const remove = change.remove(current.list);
  for (const id of remove) {
    if (entryOf(current.list, id)?.role !== "machine") throw new Error("That machine is no longer in this vault.");
  }
  const devices = change.devices(current.list).filter((d) => !remove.includes(d.id));
  const unchanged: MachineChangeResult = { before: current.list, removed: [], rotated: [], resigned: 0 };
  if (remove.length === 0 && JSON.stringify(devices) === JSON.stringify(current.list.devices)) return unchanged;
  for (const d of devices) {
    const before = entryOf(current.list, d.id);
    if (!before || before.role !== d.role || (d.role === "owner" && JSON.stringify(before) !== JSON.stringify(d))) {
      throw new Error("Only a machine's access changes here.");
    }
    if ((d.grants ?? []).some((g) => !v2.slices.some((s) => s.id === g.slice))) throw new Error("A grant names a slice this device holds no key for.");
  }
  const next: AccessList = { v: 1, version: current.list.version + 1, prev: current.hash, vaultId, devices };
  const signed = signAccessList(next, deviceId, ctx.config.keys.sign);
  const signer = signerOf(ctx);
  const lost = v2.slices.filter((s) => readersOf(current.list, s.id).some((d) => !readersOf(next, s.id).includes(d)));

  if (lost.length === 0 && remove.length === 0) {
    // Only the list changes. A machine that now reads a slice gets its key.
    const sliceKeys: Record<string, Record<string, string>> = {};
    for (const d of devices) {
      if (d.role !== "machine") continue;
      for (const slice of v2.slices) {
        if (readersOf(current.list, slice.id).includes(d.id) || !readersOf(next, slice.id).includes(d.id)) continue;
        (sliceKeys[d.id] ??= {})[slice.id] = sealSliceKeyFor(slice.key, vaultId, slice, d, signer);
      }
    }
    // A record signed by a machine that may no longer write its slice is
    // signed again here, or every device would refuse it (spec §7.2 rule 2).
    const writes = (list: AccessList, id: string) =>
      new Set((entryOf(list, id)?.grants ?? []).filter((g) => g.access === "write").map((g) => g.slice));
    const lostWrite = new Map<string, Set<string>>();
    for (const d of devices) {
      if (d.role !== "machine") continue;
      const now = writes(next, d.id);
      const gone = [...writes(current.list, d.id)].filter((slice) => !now.has(slice));
      if (gone.length > 0) lostWrite.set(d.id, new Set(gone));
    }
    const records: { id: string; baseRev: number; slice: string; sliceEpoch: number; blob: string; gone: boolean }[] = [];
    if (lostWrite.size > 0) {
      for (const { record, read } of await serverRecords(ctx)) {
        const slices = lostWrite.get(read.signer);
        if (!slices?.has(record.slice!)) continue;
        const slice = v2.slices.find((s) => s.id === record.slice)!;
        const context = { vaultId, sliceId: slice.id, sliceEpoch: slice.epoch, recordId: record.id };
        records.push({ id: record.id, baseRev: record.rev, slice: slice.id, sliceEpoch: slice.epoch, blob: sealRecord(slice.key, read.payload, context, signer), gone: read.payload.deleted });
      }
    }
    await ctx.client.changeAccess({ accessList: signed, baseRevision: ctx.config.head, sliceKeys, records });
    v2.accessList = signed;
    rememberVersion(v2, current.list, deviceId, next);
    persist(ctx);
    // The records signed again have new revisions: take them as this device's own.
    if (records.length > 0) await pull2(ctx, report);
    return { ...unchanged, resigned: records.length };
  }

  // Some device loses a slice: new keys for exactly those slices.
  if (ctx.vault.sync.rows().some((r) => r.conflict !== null)) {
    throw new Error(`Settle the open sync conflicts first: run ${cliName()} sync.`);
  }
  const lostIds = new Set(lost.map((s) => s.id));
  const live = new Map<string, { payload: PayloadV2; sliceId: string }>();
  for (const { record, read } of await serverRecords(ctx)) {
    if (!lostIds.has(record.slice!)) continue;
    if (read.value === null) live.delete(record.id);
    else live.set(record.id, { payload: read.payload, sliceId: record.slice! });
  }
  // Every value this device holds as the server's, in those slices, must be among them.
  for (const row of ctx.vault.sync.rows()) {
    if (row.baseRev === 0 || row.dirty || row.conflict) continue;
    const ref = refOf(row);
    const slice = v2.slices.find((s) => s.name === sliceName(ref.scope, ref.environment));
    if (!slice || !lostIds.has(slice.id) || ctx.vault.getSecret(secretOf(ref), ref.environment) === null) continue;
    const id = currentId(ctx, ref);
    if (id === null || !live.has(id)) {
      throw new Error(`The server no longer holds ${ref.scope}/${ref.key}${ref.environment ? ` in ${ref.environment}` : ""}, and replacing the keys would drop it. Nothing was changed.`);
    }
  }
  const fresh: SliceState[] = lost.map((s) => ({ ...s, epoch: s.epoch + 1, key: generateKey() }));
  const records: { id: string; slice: string; blob: string; ref: ValueRef }[] = [];
  for (const { payload, sliceId } of live.values()) {
    const slice = fresh.find((s) => s.id === sliceId)!;
    const id = recordIdV2(slice.key, payload.scope, payload.key, payload.env);
    const blob = sealRecord(slice.key, payload, { vaultId, sliceId, sliceEpoch: slice.epoch, recordId: id }, signer);
    records.push({ id, slice: sliceId, blob, ref: { scope: payload.scope, key: payload.key, environment: payload.env } });
  }
  const result = await ctx.client.rotateSlices({
    accessList: signed,
    baseRevision: ctx.config.head,
    removeDevices: remove,
    slices: fresh.map((s) => ({
      id: s.id,
      epoch: s.epoch,
      sealedName: sealSliceName(s.key, { vaultId, sliceId: s.id, epoch: s.epoch }, s.name),
      sealedKeys: Object.fromEntries(readersOf(next, s.id).map((id) => [id, sealSliceKeyFor(s.key, vaultId, s, entryOf(next, id)!, signer)])),
    })),
    records: records.map(({ id, slice, blob }) => ({ id, slice, blob })),
  });
  const first = result.head - records.length;
  const revs = new Map(records.map((r, i) => [idOf(r.ref), first + 1 + i]));
  ctx.vault.transaction(() => {
    for (const row of ctx.vault.sync.rows()) {
      const ref = refOf(row);
      const slice = fresh.find((s) => s.name === sliceName(ref.scope, ref.environment));
      if (slice) ctx.vault.sync.rebase(row, revs.get(idOf(ref)) ?? 0);
    }
    v2.slices = v2.slices.map((s) => fresh.find((f) => f.id === s.id) ?? s);
    v2.accessList = signed;
    rememberVersion(v2, current.list, deviceId, next);
    for (const id of remove) delete v2.signers[id];
    ctx.config.head = result.head;
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
    saveHead(ctx.vault, result.head);
  });
  return { before: current.list, removed: remove, rotated: lost.map((s) => s.name).sort(), resigned: 0 };
}

/**
 * Every record on the server, read and checked as a pull reads them, from a
 * pull at this device's head: one this device can't read or check stops the
 * change, which would otherwise drop it or leave it unsigned.
 */
async function serverRecords(ctx: SyncContext): Promise<{ record: RecordOut; read: ReadRecord }[]> {
  const out: { record: RecordOut; read: ReadRecord }[] = [];
  const refused: string[] = [];
  let since = 0;
  let base: number | null = null;
  for (;;) {
    const page = await ctx.client.pull(since, true);
    if (page.epoch !== ctx.config.epoch) throw new SyncHttpError(409, "epoch_mismatch", "Another device replaced the keys meanwhile.");
    if (base === null) {
      base = page.head;
      if (base !== ctx.config.head) throw new SyncHttpError(409, "vault_moved", "Another device pushed meanwhile.");
    }
    for (const record of page.records) {
      if (record.blob === null) throw new Error("This device can't read every record on the server (a record with no content). Nothing was changed.");
      const read = readRecord(ctx, record, refused);
      if (!read) throw new Error(`This device can't read or check every record on the server (${refused[0] ?? "a slice it holds no key for"}). Nothing was changed.`);
      out.push({ record, read });
    }
    since = page.records.at(-1)?.rev ?? since;
    if (!page.more) break;
  }
  return out;
}

/**
 * `sync off` in format 2: this device signs the latest access list without
 * itself. Fetched again and signed again when another owner changed the list
 * meanwhile.
 */
export async function leave2(ctx: SyncContext): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    await refreshAccessList(ctx);
    try {
      await ctx.client.removeSelf(leavingList(ctx));
      return;
    } catch (error) {
      if (!(error instanceof SyncHttpError && error.code === "vault_moved") || attempt >= ATTEMPTS) throw error;
    }
  }
}

/** The access list version a device leaving signs: the latest, without itself. */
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
  const v2: Format2State = { slices: [], accessList, directory, signers: {}, sealers: {} };
  rememberSigners(v2, parseAccessList(accessList.body));
  return v2;
}

/**
 * Adding a device (plan decision 14): the next access list version with it
 * as an owner, the directory key and every slice key this device holds, each
 * sealed to it and signed by this device.
 */
export function addedDevice(
  ctx: SyncContext,
  device: { id: string; signPub: string; encPub: string },
): { accessList: SignedAccessList; hash: string; sealedKey: string; sliceKeys: Record<string, string> } {
  const v2 = state(ctx);
  const current = trustedList(ctx);
  const { vaultId, epoch } = ctx.config;
  const list: AccessList = {
    v: 1,
    version: current.list.version + 1,
    prev: current.hash,
    vaultId,
    devices: [...current.list.devices, { ...device, role: "owner" }],
  };
  const accessList = signAccessList(list, ctx.config.deviceId, ctx.config.keys.sign);
  const signer = signerOf(ctx);
  const sealedKey = sealDirectoryKey(ctx.config.syncKey, vaultId, epoch, device, signer);
  const sliceKeys = Object.fromEntries(v2.slices.map((s) => [s.id, sealSliceKeyFor(s.key, vaultId, s, device, signer)]));
  return { accessList, hash: accessListHash(accessList.body), sealedKey, sliceKeys };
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
): Promise<Format2State | null> {
  const { versions } = await client.accessLists(0);
  const start = versions.findIndex((v) => confirms(accessListHash(v.body)));
  if (start === -1) return null;
  const first = versions[start]!;
  const list = parseAccessList(first.body);
  const me = entryOf(list, deviceId);
  if (list.vaultId !== vaultId || !me || me.signPub !== keys.signPub || me.encPub !== keys.encPub) return null;
  // The directory base is empty: this device's environments and the vault's
  // are merged, none removed. Key seals are accepted from every owner from
  // the confirmed version on: the device that added this one may have left.
  const v2: Format2State = { slices: [], accessList: first, directory: { rev: 0, environments: [] }, signers: {}, sealers: {} };
  rememberSigners(v2, list);
  let trusted: TrustedAccessList = { list, hash: accessListHash(first.body) };
  for (const version of versions.slice(start + 1)) {
    const previous = trusted.list;
    trusted = checkAccessListChain(trusted, [version], vaultId)!;
    v2.accessList = version;
    rememberVersion(v2, previous, version.signer, trusted.list);
  }
  return v2;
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
  const signer = signerOf(ctx);
  const result = await ctx.client.rotate({
    format: 2,
    epoch,
    baseRevision: base!,
    removeDevices: [],
    sealedKeys: Object.fromEntries(list.devices.map((d) => [d.id, sealDirectoryKey(dirKey, vaultId, epoch, d, signer)])),
    sealedNames: Object.fromEntries(devices.map(({ device: d, name }) => [d.id, sealName(dirKey, vaultId, d.id, name!)])),
    slices: [...slices.values()].map((s) => ({
      id: s.id,
      epoch: 1,
      sealedName: sealSliceName(s.key, { vaultId, sliceId: s.id, epoch: 1 }, s.name),
      sealedKeys: Object.fromEntries(list.devices.map((d) => [d.id, sealSliceKeyFor(s.key, vaultId, s, d, signer)])),
    })),
    records: records.map(({ id, slice, blob }) => ({ id, slice, blob })),
    accessList,
    directory: sealDirectory(dirKey, vaultId, epoch, 1, { v: 1, environments }, signer),
    directoryRev: 0,
    // Devices still on format 1 check this with the key they hold (spec §11).
    upgradeProof: upgradeProof(oldKey, vaultId, epoch, accessListHash(accessList.body)),
  });

  const first = result.head - records.length;
  const revs = new Map(records.map((r, i) => [idOf(r.ref), first + 1 + i]));
  ctx.vault.transaction(() => {
    // Dirty rows stay dirty: a change not pushed yet goes out under format 2.
    // A value the upgrade sent is write 1, so the next write here is 2.
    for (const row of ctx.vault.sync.rows()) {
      const rev = revs.get(idOf(refOf(row)));
      ctx.vault.sync.rebase(row, rev ?? 0, rev === undefined ? 0 : 1);
    }
    ctx.config.syncKey = dirKey;
    ctx.config.epoch = result.epoch;
    ctx.config.head = result.head;
    ctx.config.v2 = freshState(accessList, { rev: 1, environments });
    ctx.config.v2.slices = [...slices.values()];
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
  });
}

/**
 * A format-1 device finding its vault upgraded by another device (spec §11):
 * it trusts access list version 1 only when the upgrade proof checks out
 * under the sync key it holds, so the upgrade came from one of the vault's
 * own devices and lists this one with its own keys. Every later version must
 * follow. Then it opens the directory key, converts its open conflicts, and
 * owes a full pull. Throws, changing nothing, when any check fails.
 */
export async function adoptUpgrade(ctx: SyncContext, keys: KeysResponse, report: SyncReport): Promise<void> {
  const { vaultId, deviceId, syncKey: oldKey, epoch: oldEpoch } = ctx.config;
  const refuse = (why: string) =>
    new Error(
      `Another device moved this vault to the new sync format, but ${why}. Nothing was changed. ` +
        `Run ${cliName()} sync off, then pair this device again. If it happens again, do not trust this server.`,
    );
  if (!keys.upgradeProof || keys.sealedKey === null) throw refuse("the server sent no proof of who did it");
  const { versions } = await ctx.client.accessLists(0);
  const first = versions[0];
  if (!first || first.version !== 1) throw refuse("the server sent no first access list");
  const upgradeEpoch = oldEpoch + 1;
  if (keys.epoch < upgradeEpoch) throw refuse("the server sent keys from before it");
  const expected = upgradeProof(oldKey, vaultId, upgradeEpoch, accessListHash(first.body));
  if (!same(Buffer.from(expected), Buffer.from(keys.upgradeProof))) throw refuse("its proof does not check out under this device's key");
  let trusted: TrustedAccessList;
  try {
    trusted = checkAccessListChain(null, [first], vaultId)!;
  } catch {
    throw refuse("its first access list is not signed as it should be");
  }
  const me = entryOf(trusted.list, deviceId);
  const mine = { signPub: publicKeyOf(ctx.config.keys.sign), encPub: publicKeyOf(ctx.config.keys.enc) };
  if (!me || me.signPub !== mine.signPub || me.encPub !== mine.encPub) throw refuse("its access list does not list this device's keys");
  const v2: Format2State = { slices: [], accessList: first, directory: { rev: 0, environments: [] }, signers: {}, sealers: {} };
  rememberSigners(v2, trusted.list);
  for (const version of versions.slice(1)) {
    const previous = trusted.list;
    try {
      trusted = checkAccessListChain(trusted, [version], vaultId)!;
    } catch {
      throw refuse("a later access list does not follow the first");
    }
    v2.accessList = version;
    rememberVersion(v2, previous, version.signer, trusted.list);
  }
  if (!entryOf(trusted.list, deviceId)) throw new Error(`This device is no longer in the vault's access list. Run ${cliName()} sync off, then pair it again.`);
  const opened = openDirectoryKey(keys.sealedKey, ctx.config.keys.enc, { vaultId, deviceId, epoch: keys.epoch }, (id) => v2.sealers[id]);
  const dirKey = opened.key;
  // As after any rotation: only the owners listed now, and the one that sealed this key, hand out keys.
  v2.sealers = { ...ownersOf(trusted.list), [opened.signer]: opened.signPub };

  ctx.vault.transaction(() => {
    // Format-1 conflicts are sealed with the old key; format 2 keeps the value under the data key.
    for (const row of ctx.vault.sync.rows()) {
      if (!row.conflict) continue;
      const value = row.conflict.blob === null ? null : openPayload(oldKey, row.conflict.blob, { vaultId, recordId: recordId(oldKey, row.scope, row.key), epoch: oldEpoch });
      ctx.vault.sync.setConflict(row, conflictOf(ctx, row.conflict.rev, value === null || value.deleted ? null : value.value, 0));
    }
    ctx.config.syncKey = dirKey;
    ctx.config.epoch = keys.epoch;
    ctx.config.v2 = v2;
    writeSync(ctx.vault, ctx.dataKey, ctx.config);
    setFullPull(ctx.vault, true);
  });
  // The slice keys, now that the owners who sealed them are known, and the
  // environments, so the full pull that follows has them to fill.
  await refreshKeys(ctx);
  persist(ctx);
  await syncDirectory(ctx, report);
}
