/**
 * The server's format-2 handlers: slices, signed access lists, the directory.
 * Environments and machines spec §9. As with format 1, the server is blind:
 * it checks shapes, signatures on the access list, and who may touch which
 * slice by random ID, and never holds a key that opens anything.
 *
 * Its checks are a first line only. Devices check every record's signature
 * and every access list version themselves (spec §7).
 */
import type { Database } from "bun:sqlite";
import {
  AccessListError,
  accessListHash,
  canRead,
  canWrite,
  checkNextAccessList,
  entryOf,
  readersOf,
  type AccessList,
  type SignedAccessList,
  type TrustedAccessList,
} from "./access-list";
import {
  LIMITS,
  base64urlBytes,
  type DeviceInput,
  type DirectoryOut,
  type KeysResponse,
  type PullResponse,
  type PushResponse,
  type RecordOut,
  type SliceOut,
} from "./protocol";
import { array, count, fail, id, json, object, sealed, unique, type Json } from "./validate";

export interface Format2Context {
  db: Database;
  now: () => number;
}

interface CallerRow {
  vault_id: string;
  id: string;
}

interface DeviceKeysRow {
  id: string;
  sign_pub: string;
  enc_pub: string;
  sync_format: number | null;
}

/** A signed access list from a request body, its fields checked for shape. */
export function signedAccessList(value: unknown, field: string): SignedAccessList {
  const a = object(value, field);
  if (typeof a.body !== "string") fail(400, "bad_request", `${field}.body must be a string.`);
  if (base64urlBytes(a.signature) !== 64) fail(400, "bad_request", `${field}.signature must be a 64-byte signature.`);
  return {
    version: count(a.version, `${field}.version`),
    body: a.body as string,
    signer: id(a.signer, `${field}.signer`),
    signature: a.signature as string,
  };
}

/** `sealedKeys`-style maps: device or slice ID to a sealed value. */
function sealedMap(value: unknown, field: string, max: number): Map<string, string> {
  const entries = Object.entries(object(value, field));
  if (entries.length > max) fail(413, "too_large", `${field} holds more than ${max} entries.`);
  return new Map(entries.map(([key, v]) => [id(key, `${field} key`), sealed(v, `${field}.${key}`, LIMITS.sealedBytes)]));
}

function sameSet(a: Iterable<string>, b: Iterable<string>): boolean {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export function createFormat2(ctx: Format2Context) {
  const { db, now } = ctx;

  /** The latest access list version. A format-2 vault always has one: every write that makes one checks it. */
  function latest(vaultId: string): TrustedAccessList & { version: number } {
    const row = db
      .query<{ version: number; body: string }, [string]>(
        "SELECT version, body FROM access_lists WHERE vault_id = ? ORDER BY version DESC LIMIT 1",
      )
      .get(vaultId);
    if (!row) return fail(500, "internal", "This vault has no access list.");
    // Checked when stored, so parsing it again is all that's left to do.
    const parsed = JSON.parse(row.body) as AccessList;
    const hash = accessListHash(row.body);
    return { list: parsed, hash, version: row.version };
  }

  /** Checks `next` follows the latest version (or is version 1 when there is none yet), and stores it. */
  function acceptAccessList(vaultId: string, previous: TrustedAccessList | null, next: SignedAccessList): AccessList {
    // A version this server already holds means the caller signed against an
    // older list: another owner changed it since. It can fetch and retry.
    if (previous !== null && next.version <= previous.list.version) {
      fail(409, "vault_moved", `The access list is at version ${previous.list.version} already. Fetch it, then try again.`);
    }
    let trusted: TrustedAccessList;
    try {
      trusted = checkNextAccessList(previous, next, vaultId);
    } catch (error) {
      if (error instanceof AccessListError) return fail(409, "bad_request", error.message);
      throw error;
    }
    db.query("INSERT INTO access_lists (vault_id, version, body, signer, signature, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      vaultId,
      next.version,
      next.body,
      next.signer,
      next.signature,
      now(),
    );
    return trusted.list;
  }

  /** Every listed device must be one the server holds, with the keys the server holds for it, and every device listed. */
  function listMatchesDevices(list: AccessList, devices: DeviceKeysRow[], what: string): void {
    if (!sameSet(list.devices.map((d) => d.id), devices.map((d) => d.id))) {
      fail(400, "bad_request", `${what} must list exactly the vault's devices.`);
    }
    for (const d of devices) {
      const entry = entryOf(list, d.id)!;
      if (entry.signPub !== d.sign_pub || entry.encPub !== d.enc_pub) {
        fail(400, "bad_request", `${what} lists a device with keys other than the ones it registered.`);
      }
    }
  }

  const devicesOf = (vaultId: string): DeviceKeysRow[] =>
    db.query<DeviceKeysRow, [string]>("SELECT id, sign_pub, enc_pub, sync_format FROM devices WHERE vault_id = ?").all(vaultId);

  const slicesOf = (vaultId: string): { id: string; epoch: number }[] =>
    db.query<{ id: string; epoch: number }, [string]>("SELECT id, epoch FROM slices WHERE vault_id = ?").all(vaultId);

  // ---- Create -------------------------------------------------------------

  /** Called inside createVault's transaction, after the vault and its first device are inserted. */
  function initVault(vaultId: string, first: DeviceInput, body: Json): void {
    const next = signedAccessList(body.accessList, "accessList");
    if (next.signer !== first.id) fail(400, "bad_request", "The first access list must be signed by the vault's first device.");
    const list = acceptAccessList(vaultId, null, next);
    listMatchesDevices(list, [{ id: first.id, sign_pub: first.signPub, enc_pub: first.encPub, sync_format: 2 }], "accessList");
    if (entryOf(list, first.id)!.role !== "owner") fail(400, "bad_request", "The vault's first device must be an owner.");
    const directory = sealed(body.directory, "directory", LIMITS.recordBytes);
    db.query("INSERT INTO directories (vault_id, rev, blob) VALUES (?, 1, ?)").run(vaultId, directory);
    db.query("UPDATE vaults SET format = 2 WHERE id = ?").run(vaultId);
  }

  // ---- Records ------------------------------------------------------------

  function pull(caller: CallerRow, since: number, limit: number, head: number, epoch: number): Response {
    const { list } = latest(caller.vault_id);
    const t = now();
    const entry = entryOf(list, caller.id);
    let rows: (RecordOut & { slice_id: string; slice_epoch: number; gone_flag: number })[];
    const select = "SELECT id, rev, blob, slice_id, slice_epoch, gone AS gone_flag FROM records WHERE vault_id = ? AND rev > ?";
    if (entry?.role === "owner") {
      rows = db.query<any, [string, number, number]>(`${select} ORDER BY rev LIMIT ?`).all(caller.vault_id, since, limit + 1);
    } else {
      const readable = slicesOf(caller.vault_id)
        .map((s) => s.id)
        .filter((slice) => canRead(list, caller.id, slice, t));
      if (readable.length === 0) rows = [];
      else {
        rows = db
          .query<any, (string | number)[]>(
            `${select} AND slice_id IN (${readable.map(() => "?").join(", ")}) ORDER BY rev LIMIT ?`,
          )
          .all(caller.vault_id, since, ...readable, limit + 1);
      }
    }
    const more = rows.length > limit;
    const records: RecordOut[] = (more ? rows.slice(0, limit) : rows).map((r) => ({
      id: r.id,
      rev: r.rev,
      blob: r.blob,
      slice: r.slice_id,
      sliceEpoch: r.slice_epoch,
      gone: r.gone_flag === 1,
    }));
    const out: PullResponse = { epoch, head, records, more };
    return json(200, out);
  }

  function push(caller: CallerRow, body: Json): Response {
    const records = array(body.records, "records", 1000).map((value, i) => {
      const r = object(value, `records[${i}]`);
      if (r.blob === null || r.blob === undefined) {
        fail(400, "bad_request", `records[${i}].blob is required: a deletion in format 2 is a signed record.`);
      }
      if (r.gone !== undefined && typeof r.gone !== "boolean") fail(400, "bad_request", `records[${i}].gone must be true or false.`);
      return {
        id: id(r.id, `records[${i}].id`),
        baseRev: count(r.baseRev, `records[${i}].baseRev`),
        slice: id(r.slice, `records[${i}].slice`),
        sliceEpoch: count(r.sliceEpoch, `records[${i}].sliceEpoch`),
        blob: sealed(r.blob, `records[${i}].blob`, LIMITS.recordBytes),
        gone: r.gone === true,
      };
    });
    unique(
      records.map((r) => r.id),
      "records",
    );
    const vaultId = caller.vault_id;

    const out: PushResponse = db.transaction(() => {
      const vault = db.query<{ head: number }, [string]>("SELECT head FROM vaults WHERE id = ?").get(vaultId)!;
      const { list } = latest(vaultId);
      const t = now();
      const slices = new Map(slicesOf(vaultId).map((s) => [s.id, s.epoch]));
      for (const r of records) {
        const epoch = slices.get(r.slice);
        if (epoch === undefined) fail(404, "not_found", "A record names a slice this vault does not have.");
        if (epoch !== r.sliceEpoch) {
          fail(409, "epoch_mismatch", "A slice's key was replaced. Fetch the new keys and pull again.");
        }
        // The server can't tell a shared slice from another; devices refuse a machine's shared value (spec §7.2 rule 4).
        if (!canWrite(list, caller.id, r.slice, false, t)) fail(403, "forbidden", "This device may not write that slice.");
      }
      let head = vault.head;
      const accepted: PushResponse["accepted"] = [];
      const conflicts: RecordOut[] = [];
      const current = db.query<{ rev: number; blob: string | null; slice_id: string | null; slice_epoch: number | null; gone: number }, [string, string]>(
        "SELECT rev, blob, slice_id, slice_epoch, gone FROM records WHERE vault_id = ? AND id = ?",
      );
      const upsert = db.query(
        `INSERT INTO records (vault_id, id, rev, blob, size, updated_at, slice_id, slice_epoch, gone) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (vault_id, id) DO UPDATE SET rev = excluded.rev, blob = excluded.blob, size = excluded.size,
           updated_at = excluded.updated_at, slice_id = excluded.slice_id, slice_epoch = excluded.slice_epoch, gone = excluded.gone`,
      );
      for (const r of records) {
        const existing = current.get(vaultId, r.id);
        if (existing && existing.slice_id !== r.slice) fail(400, "bad_request", "A record cannot move to another slice.");
        const rev = existing?.rev ?? 0;
        if (r.baseRev !== rev) {
          conflicts.push({
            id: r.id,
            rev,
            blob: existing?.blob ?? null,
            slice: existing?.slice_id ?? r.slice,
            sliceEpoch: existing?.slice_epoch ?? r.sliceEpoch,
            gone: existing?.gone === 1,
          });
          continue;
        }
        head++;
        upsert.run(vaultId, r.id, head, r.blob, base64urlBytes(r.blob), t, r.slice, r.sliceEpoch, r.gone ? 1 : 0);
        accepted.push({ id: r.id, rev: head });
      }
      if (accepted.length > 0) {
        const totals = db
          .query<{ n: number; bytes: number }, [string]>(
            "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM records WHERE vault_id = ?",
          )
          .get(vaultId)!;
        if (totals.n > LIMITS.recordsPerVault) fail(413, "vault_full", `A vault holds at most ${LIMITS.recordsPerVault} records.`);
        if (totals.bytes > LIMITS.vaultBytes) fail(413, "vault_full", `A vault holds at most ${LIMITS.vaultBytes} bytes.`);
        db.query("UPDATE vaults SET head = ? WHERE id = ?").run(head, vaultId);
      }
      return { head, accepted, conflicts };
    })();
    return json(200, out);
  }

  // ---- Keys and slices ---------------------------------------------------

  function keys(caller: CallerRow): Response {
    const dir = db
      .query<{ epoch: number; sealed: string }, [string, string]>(
        "SELECT epoch, sealed FROM sealed_keys WHERE vault_id = ? AND device_id = ?",
      )
      .get(caller.vault_id, caller.id);
    const vault = db
      .query<{ epoch: number; upgradeProof: string | null }, [string]>("SELECT epoch, upgrade_proof AS upgradeProof FROM vaults WHERE id = ?")
      .get(caller.vault_id)!;
    const slices = db
      .query<SliceOut, [string, string]>(
        `SELECT s.id AS id, k.epoch AS epoch, s.sealed_name AS sealedName, k.sealed AS sealedKey
         FROM slice_keys k JOIN slices s ON s.vault_id = k.vault_id AND s.id = k.slice_id
         WHERE k.vault_id = ? AND k.device_id = ? ORDER BY s.id`,
      )
      .all(caller.vault_id, caller.id);
    const out: KeysResponse = { epoch: dir?.epoch ?? vault.epoch, sealedKey: dir?.sealed ?? null, slices };
    if (vault.upgradeProof !== null) out.upgradeProof = vault.upgradeProof;
    return json(200, out);
  }

  /** New slices, each with its key sealed to exactly the devices the access list lets read it. */
  function createSlices(caller: CallerRow, body: Json): Response {
    const slices = array(body.slices, "slices", LIMITS.slicesPerVault).map((value, i) => {
      const s = object(value, `slices[${i}]`);
      if (s.epoch !== 1) fail(400, "bad_request", `slices[${i}].epoch must be 1 for a new slice.`);
      return {
        id: id(s.id, `slices[${i}].id`),
        sealedName: sealed(s.sealedName, `slices[${i}].sealedName`, LIMITS.sealedBytes),
        sealedKeys: sealedMap(s.sealedKeys, `slices[${i}].sealedKeys`, LIMITS.devicesPerVaultV2),
      };
    });
    unique(
      slices.map((s) => s.id),
      "slices",
    );
    // Slice IDs come from the directory key, so a device that missed a
    // rotation would make a second slice under a name that already has one.
    const keyEpoch = count(body.keyEpoch, "keyEpoch");
    const vaultId = caller.vault_id;
    db.transaction(() => {
      const { list } = latest(vaultId);
      if (entryOf(list, caller.id)?.role !== "owner") fail(403, "forbidden", "Only an owner can create a slice.");
      const vault = db.query<{ epoch: number }, [string]>("SELECT epoch FROM vaults WHERE id = ?").get(vaultId)!;
      if (keyEpoch !== vault.epoch) fail(409, "epoch_mismatch", `The vault's keys are at epoch ${vault.epoch}. Fetch them and try again.`);
      const existing = new Set(slicesOf(vaultId).map((s) => s.id));
      if (existing.size + slices.length > LIMITS.slicesPerVault) {
        fail(413, "vault_full", `A vault holds at most ${LIMITS.slicesPerVault} slices.`);
      }
      const t = now();
      for (const s of slices) {
        if (existing.has(s.id)) fail(409, "exists", "That slice already exists. Fetch its key and go on.");
        if (!sameSet(s.sealedKeys.keys(), readersOf(list, s.id))) {
          fail(409, "bad_request", "A new slice's key must be sealed to exactly the devices that may read it. Fetch the devices and try again.");
        }
        db.query("INSERT INTO slices (vault_id, id, epoch, sealed_name, created_at) VALUES (?, ?, 1, ?, ?)").run(
          vaultId,
          s.id,
          s.sealedName,
          t,
        );
        const insert = db.query("INSERT INTO slice_keys (vault_id, device_id, slice_id, epoch, sealed) VALUES (?, ?, ?, 1, ?)");
        for (const [deviceId, key] of s.sealedKeys) insert.run(vaultId, deviceId, s.id, key);
      }
    })();
    return json(201, { slices: slices.map((s) => ({ id: s.id, epoch: 1 })) });
  }

  // ---- The access list and the directory ---------------------------------

  function accessLists(caller: CallerRow, url: URL): Response {
    const since = count(Number(url.searchParams.get("since") ?? "0"), "since");
    const versions = db
      .query<SignedAccessList, [string, number]>(
        "SELECT version, body, signer, signature FROM access_lists WHERE vault_id = ? AND version > ? ORDER BY version",
      )
      .all(caller.vault_id, since);
    return json(200, { versions });
  }

  function owner(caller: CallerRow): void {
    if (entryOf(latest(caller.vault_id).list, caller.id)?.role !== "owner") fail(403, "forbidden", "Only an owner can do that.");
  }

  function readDirectory(caller: CallerRow): Response {
    owner(caller);
    const row = db.query<DirectoryOut, [string]>("SELECT rev, blob FROM directories WHERE vault_id = ?").get(caller.vault_id);
    return json(200, row ?? { rev: 0, blob: null });
  }

  function writeDirectory(caller: CallerRow, body: Json): Response {
    const baseRev = count(body.baseRev, "baseRev");
    const blob = sealed(body.blob, "blob", LIMITS.recordBytes);
    const rev = db.transaction(() => {
      owner(caller);
      const row = db.query<{ rev: number }, [string]>("SELECT rev FROM directories WHERE vault_id = ?").get(caller.vault_id);
      const current = row?.rev ?? 0;
      if (baseRev !== current) fail(409, "vault_moved", `The directory is at revision ${current}, not ${baseRev}. Fetch it and merge again.`);
      db.query(
        "INSERT INTO directories (vault_id, rev, blob) VALUES (?, ?, ?) ON CONFLICT (vault_id) DO UPDATE SET rev = excluded.rev, blob = excluded.blob",
      ).run(caller.vault_id, current + 1, blob);
      return current + 1;
    })();
    return json(200, { rev });
  }

  // ---- Devices --------------------------------------------------------------

  /**
   * Inside addDevice's transaction, after the device row is inserted: the
   * next access list version with the device in it, and every slice key it
   * may read, sealed to it.
   */
  function addDevice(caller: CallerRow, added: DeviceInput, body: Json): void {
    const vaultId = caller.vault_id;
    const previous = latest(vaultId);
    if (entryOf(previous.list, caller.id)?.role !== "owner") fail(403, "forbidden", "Only an owner can add a device.");
    const next = acceptAccessList(vaultId, previous, signedAccessList(body.accessList, "accessList"));
    const before = previous.list.devices.map((d) => JSON.stringify(d)).sort();
    const kept = next.devices.filter((d) => d.id !== added.id).map((d) => JSON.stringify(d)).sort();
    if (before.length !== kept.length || before.some((d, i) => d !== kept[i])) {
      fail(400, "bad_request", "Adding a device must not change any other access list entry.");
    }
    listMatchesDevices(next, devicesOf(vaultId), "accessList");
    if (next.devices.filter((d) => d.role === "owner").length > 32) fail(409, "vault_full", "A vault holds at most 32 owners.");
    const sliceKeys = sealedMap(body.sliceKeys ?? {}, "sliceKeys", LIMITS.slicesPerVault);
    const slices = slicesOf(vaultId);
    const readable = slices.filter((s) => readersOf(next, s.id).includes(added.id));
    if (!sameSet(sliceKeys.keys(), readable.map((s) => s.id))) {
      fail(409, "vault_moved", "sliceKeys must hold every slice the new device may read, and no other. Fetch the keys and try again.");
    }
    if (entryOf(next, added.id)!.role !== "owner") {
      // A machine holds no directory key (spec §6): its row in sealed_keys goes.
      db.query("DELETE FROM sealed_keys WHERE vault_id = ? AND device_id = ?").run(vaultId, added.id);
    }
    const epochs = new Map(slices.map((s) => [s.id, s.epoch]));
    const insert = db.query("INSERT INTO slice_keys (vault_id, device_id, slice_id, epoch, sealed) VALUES (?, ?, ?, ?, ?)");
    for (const [slice, key] of sliceKeys) insert.run(vaultId, added.id, slice, epochs.get(slice)!, key);
  }

  /** Inside removeSelf's transaction, before the device row is deleted: the next version, without the caller. */
  function removeSelf(caller: CallerRow, body: Json): void {
    const vaultId = caller.vault_id;
    const previous = latest(vaultId);
    const signed = signedAccessList(body.accessList, "accessList");
    if (signed.signer !== caller.id) fail(400, "bad_request", "A device leaving signs the access list without itself.");
    const next = acceptAccessList(vaultId, previous, signed);
    const before = previous.list.devices.filter((d) => d.id !== caller.id).map((d) => JSON.stringify(d)).sort();
    const after = next.devices.map((d) => JSON.stringify(d)).sort();
    if (before.length !== after.length || before.some((d, i) => d !== after[i])) {
      fail(400, "bad_request", "Leaving must remove this device from the access list and change nothing else.");
    }
  }

  // ---- Rotation and upgrade ----------------------------------------------------

  /**
   * Inside rotate's transaction. Format 1 → 2 is the upgrade (spec §11);
   * format 2 → 2 a rotation. Either way: the next access list, a new key for
   * every slice, and every record, replacing what was there.
   */
  function rotate(
    caller: CallerRow,
    body: Json,
    vault: { format: number },
    remaining: string[],
    epoch: number,
    insertRecord: (r: { id: string; blob: string; slice: string; sliceEpoch: number }) => void,
  ): void {
    const vaultId = caller.vault_id;
    const next = signedAccessList(body.accessList, "accessList");
    let list: AccessList;
    if (vault.format === 1) {
      const outdated = devicesOf(vaultId).filter((d) => remaining.includes(d.id) && (d.sync_format ?? 1) < 2);
      if (outdated.length > 0) {
        fail(409, "devices_outdated", `${outdated.length === 1 ? "A device runs" : `${outdated.length} devices run`} a Kerstel that can't read the new sync format.`);
      }
      if (next.signer !== caller.id) fail(400, "bad_request", "The upgrade's access list must be signed by the device upgrading.");
      if (next.version !== 1) fail(400, "bad_request", "An upgrade starts the access list at version 1.");
      list = acceptAccessList(vaultId, null, next);
      if (list.devices.some((d) => d.role !== "owner")) fail(400, "bad_request", "An upgrade makes every device an owner.");
      // An HMAC under the old sync key, which the server cannot check: it
      // keeps it for the devices still on format 1, which can (spec §11).
      const proof = sealed(body.upgradeProof, "upgradeProof", 64);
      if (base64urlBytes(proof) !== 32) fail(400, "bad_request", "upgradeProof must be 32 bytes.");
      db.query("UPDATE vaults SET upgrade_proof = ? WHERE id = ?").run(proof, vaultId);
    } else {
      const previous = latest(vaultId);
      if (entryOf(previous.list, caller.id)?.role !== "owner") fail(403, "forbidden", "Only an owner can replace the keys.");
      list = acceptAccessList(vaultId, previous, next);
    }
    const stayingRows = devicesOf(vaultId).filter((d) => remaining.includes(d.id));
    listMatchesDevices(list, stayingRows, "accessList");

    // The directory key goes to owners only.
    const owners = list.devices.filter((d) => d.role === "owner").map((d) => d.id);
    const dirKeys = sealedMap(body.sealedKeys, "sealedKeys", LIMITS.devicesPerVaultV2);
    if (!sameSet(dirKeys.keys(), owners)) fail(400, "bad_request", "sealedKeys must hold the directory key for every owner that stays.");

    const oldEpochs = new Map(slicesOf(vaultId).map((s) => [s.id, s.epoch]));
    const slices = array(body.slices, "slices", LIMITS.slicesPerVault).map((value, i) => {
      const s = object(value, `slices[${i}]`);
      const sliceId = id(s.id, `slices[${i}].id`);
      const sliceEpoch = count(s.epoch, `slices[${i}].epoch`);
      const expected = (oldEpochs.get(sliceId) ?? 0) + 1;
      if (sliceEpoch !== expected) fail(409, "epoch_mismatch", `Slice ${sliceId} goes to key epoch ${expected}, not ${sliceEpoch}.`);
      const sealedKeys = sealedMap(s.sealedKeys, `slices[${i}].sealedKeys`, LIMITS.devicesPerVaultV2);
      if (!sameSet(sealedKeys.keys(), readersOf(list, sliceId))) {
        fail(400, "bad_request", `slices[${i}].sealedKeys must hold the key for exactly the devices that may read it.`);
      }
      return { id: sliceId, epoch: sliceEpoch, sealedName: sealed(s.sealedName, `slices[${i}].sealedName`, LIMITS.sealedBytes), sealedKeys };
    });
    unique(
      slices.map((s) => s.id),
      "slices",
    );
    // A rotation replaces every slice key. One that leaves a slice out would
    // drop it and every record in it: most likely a slice another device
    // created after this one read the list. An upgrade has none to cover.
    const missing = [...oldEpochs.keys()].filter((sliceId) => !slices.some((s) => s.id === sliceId));
    if (missing.length > 0) {
      fail(409, "vault_moved", `The rotation leaves out ${missing.length === 1 ? "a slice" : `${missing.length} slices`} the vault has. Fetch the keys, then rotate again.`);
    }
    if (vault.format === 2 && slices.length !== oldEpochs.size) {
      fail(400, "bad_request", "A rotation keeps the vault's slices; create new ones with POST /slices.");
    }
    const epochs = new Map(slices.map((s) => [s.id, s.epoch]));
    const directory = sealed(body.directory, "directory", LIMITS.recordBytes);
    // The directory is replaced too, so the caller says which revision its
    // copy merged; one another device has written since would be lost.
    const directoryRev = count(body.directoryRev, "directoryRev");
    const currentDirectory = db.query<{ rev: number }, [string]>("SELECT rev FROM directories WHERE vault_id = ?").get(vaultId)?.rev ?? 0;
    if (directoryRev !== currentDirectory) {
      fail(409, "vault_moved", `The directory is at revision ${currentDirectory}, not ${directoryRev}. Fetch it, then rotate again.`);
    }

    // Records were validated by the caller for shape; here, that each names a slice of the new set.
    const records = array(body.records, "records", LIMITS.recordsPerVault).map((value, i) => {
      const r = object(value, `records[${i}]`);
      const slice = id(r.slice, `records[${i}].slice`);
      if (!epochs.has(slice)) fail(400, "bad_request", `records[${i}] names a slice the rotation does not keep.`);
      return { id: id(r.id, `records[${i}].id`), blob: sealed(r.blob, `records[${i}].blob`, LIMITS.recordBytes), slice };
    });
    unique(
      records.map((r) => r.id),
      "records",
    );

    db.query("DELETE FROM slices WHERE vault_id = ?").run(vaultId);
    const t = now();
    const insertSlice = db.query("INSERT INTO slices (vault_id, id, epoch, sealed_name, created_at) VALUES (?, ?, ?, ?, ?)");
    const insertKey = db.query("INSERT INTO slice_keys (vault_id, device_id, slice_id, epoch, sealed) VALUES (?, ?, ?, ?, ?)");
    for (const s of slices) {
      insertSlice.run(vaultId, s.id, s.epoch, s.sealedName, t);
      for (const [deviceId, key] of s.sealedKeys) insertKey.run(vaultId, deviceId, s.id, s.epoch, key);
    }
    for (const r of records) insertRecord({ ...r, sliceEpoch: epochs.get(r.slice)! });
    db.query("DELETE FROM sealed_keys WHERE vault_id = ?").run(vaultId);
    const insertDir = db.query("INSERT INTO sealed_keys (vault_id, device_id, epoch, sealed) VALUES (?, ?, ?, ?)");
    for (const [deviceId, key] of dirKeys) insertDir.run(vaultId, deviceId, epoch, key);
    db.query(
      "INSERT INTO directories (vault_id, rev, blob) VALUES (?, 1, ?) ON CONFLICT (vault_id) DO UPDATE SET rev = rev + 1, blob = excluded.blob",
    ).run(vaultId, directory);
    db.query("UPDATE vaults SET format = 2 WHERE id = ?").run(vaultId);
  }

  return { initVault, pull, push, keys, createSlices, accessLists, readDirectory, writeDirectory, addDevice, removeSelf, rotate, owner };
}
