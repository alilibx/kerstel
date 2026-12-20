import { createHash, createHmac, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { base64urlBytes, ed25519PublicKey } from "../../../server/src/protocol";
import { PAD, concat, open, publicKeyOf, seal, x25519Public } from "./crypto";

/**
 * Format 2's cryptography: slices, signed records, the directory. Environments
 * and machines spec §6 and §7. Format 1 (`crypto.ts`) is untouched: a vault is
 * one format or the other, never both.
 */

export const SYNC_FORMAT = 2;

/** A slice: one scope in one environment (`myapp:prod`), or a scope's shared values (`myapp:*`). */
export const SHARED_SLICE = "*";

export function sliceName(scope: string, environment: string): string {
  return `${scope}:${environment === "" ? SHARED_SLICE : environment}`;
}

/** The scope and environment a slice name stands for; the environment is "" for a shared slice. */
export function parseSliceName(name: string): { scope: string; environment: string } | null {
  const i = name.lastIndexOf(":");
  if (i <= 0 || i === name.length - 1) return null;
  const environment = name.slice(i + 1);
  return { scope: name.slice(0, i), environment: environment === SHARED_SLICE ? "" : environment };
}

/**
 * A slice's ID: HMAC(directory key, "kerstel slice-id v1" ‖ name), 16 bytes.
 * Random to the server, and the same on two devices that create the slice at
 * once, so they meet on one slice rather than making two.
 */
export function sliceIdOf(directoryKey: Buffer, name: string): string {
  return createHmac("sha256", directoryKey).update(concat("kerstel slice-id v1\0", name)).digest().subarray(0, 16).toString("base64url");
}

export function generateKey(): Buffer {
  return randomBytes(32);
}

// ---- Sealing a slice key to a device (spec §6) --------------------------------

export interface SliceKeyContext {
  vaultId: string;
  deviceId: string;
  sliceId: string;
  epoch: number;
}

const sliceKeyAd = (c: SliceKeyContext) =>
  concat("kerstel slice-key v1\0", c.vaultId, "\0", c.deviceId, "\0", c.sliceId, "\0", c.epoch);

/** As `sealSyncKey`, with the slice and its epoch in the associated data. */
export function sealSliceKey(sliceKey: Buffer, recipientEncPub: string, context: SliceKeyContext): string {
  const ephemeral = generateKeyPairSync("x25519");
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519Public(recipientEncPub) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(context.vaultId), "kerstel slice-key v1", 32));
  const ephemeralPub = Buffer.from(publicKeyOf(ephemeral.privateKey), "base64url");
  return Buffer.concat([ephemeralPub, seal(key, sliceKey, sliceKeyAd(context))]).toString("base64url");
}

export function openSliceKey(sealed: string, encKey: KeyObject, context: SliceKeyContext): Buffer {
  const bytes = Buffer.from(sealed, "base64url");
  const shared = diffieHellman({ privateKey: encKey, publicKey: x25519Public(bytes.subarray(0, 32).toString("base64url")) });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(context.vaultId), "kerstel slice-key v1", 32));
  return open(key, bytes.subarray(32), sliceKeyAd(context));
}

// ---- Slice names ----------------------------------------------------------------

export interface SliceContext {
  vaultId: string;
  sliceId: string;
  epoch: number;
}

const sliceNameAd = (c: SliceContext) => concat("kerstel slice-name v1\0", c.vaultId, "\0", c.sliceId, "\0", c.epoch);

/** Sealed with the slice's own key, so a device learns the names of the slices it reads and no others. */
export function sealSliceName(sliceKey: Buffer, context: SliceContext, name: string): string {
  return seal(sliceKey, Buffer.from(name), sliceNameAd(context)).toString("base64url");
}

/** The name, or null when it does not open under this key, slice and epoch. */
export function openSliceName(sliceKey: Buffer, context: SliceContext, sealed: string): string | null {
  try {
    return open(sliceKey, Buffer.from(sealed, "base64url"), sliceNameAd(context)).toString("utf8");
  } catch {
    return null;
  }
}

// ---- Record IDs (spec §6) -------------------------------------------------------

/** HMAC(sliceIdKey, scope ‖ 0x00 ‖ key ‖ 0x00 ‖ environment), 16 bytes; sliceIdKey from the slice key by HKDF. */
export function recordIdV2(sliceKey: Buffer, scope: string, key: string, environment: string): string {
  const idKey = Buffer.from(hkdfSync("sha256", sliceKey, Buffer.alloc(0), "kerstel record-id v2", 32));
  return createHmac("sha256", idKey)
    .update(concat(scope, Buffer.from([0]), key, Buffer.from([0]), environment))
    .digest()
    .subarray(0, 16)
    .toString("base64url");
}

// ---- Signed records (spec §7.2, §7.3) ------------------------------------------------

export interface PayloadV2 {
  v: 2;
  scope: string;
  key: string;
  /** "" for a shared value. */
  env: string;
  value: string | null;
  deleted: boolean;
  updatedAt: number;
  /** The device that set the value: the author. The signer is usually the author; after a rotation, the owner who re-signed. */
  device: string;
  /** The key's write counter (spec §7.4): a device refuses one lower than it holds. */
  counter: number;
}

export interface RecordContextV2 {
  vaultId: string;
  sliceId: string;
  sliceEpoch: number;
  recordId: string;
}

const recordAdV2 = (c: RecordContextV2) =>
  concat("kerstel record v2\0", c.vaultId, "\0", c.sliceId, "\0", c.sliceEpoch, "\0", c.recordId);

function signedBytes(c: RecordContextV2, payload: string): Buffer {
  const digest = createHash("sha256").update(payload).digest();
  return concat("kerstel record-sig v1\0", c.vaultId, "\0", c.sliceId, "\0", c.sliceEpoch, "\0", c.recordId, "\0", digest);
}

/** The opened envelope: the payload as signed, who signed it, and the signature, not yet checked. */
export interface OpenedRecord {
  payload: PayloadV2;
  /** The payload's JSON exactly as signed. */
  text: string;
  signer: string;
  signature: string;
}

/**
 * The payload, its signer's ID and an Ed25519 signature over
 * "kerstel record-sig v1" ‖ vault ‖ slice ‖ epoch ‖ record ‖ SHA-256(payload),
 * padded and sealed under the slice key, so the server sees neither the
 * value nor who wrote it.
 */
export function sealRecord(
  sliceKey: Buffer,
  payload: PayloadV2,
  context: RecordContextV2,
  signer: { deviceId: string; key: KeyObject },
): string {
  const text = JSON.stringify(payload);
  const signature = sign(null, signedBytes(context, text), signer.key).toString("base64url");
  const json = Buffer.from(JSON.stringify({ p: text, s: signer.deviceId, g: signature }));
  const padded = Buffer.concat([json, Buffer.alloc((PAD - (json.length % PAD)) % PAD, " ")]);
  return seal(sliceKey, padded, recordAdV2(context)).toString("base64url");
}

/** Opens a record. Throws when it doesn't open under this key and context, or isn't a format-2 envelope. */
export function openRecord(sliceKey: Buffer, blob: string, context: RecordContextV2): OpenedRecord {
  const envelope = JSON.parse(open(sliceKey, Buffer.from(blob, "base64url"), recordAdV2(context)).toString("utf8"));
  if (typeof envelope?.p !== "string" || typeof envelope.s !== "string" || typeof envelope.g !== "string") {
    throw new Error("A sync record has an envelope this version of Kerstel does not read.");
  }
  const payload = JSON.parse(envelope.p) as PayloadV2;
  const fields = [payload?.scope, payload?.key, payload?.env, payload?.device];
  if (
    payload?.v !== 2 ||
    !fields.every((f) => typeof f === "string") ||
    typeof payload.deleted !== "boolean" ||
    !Number.isSafeInteger(payload.counter) ||
    (payload.value !== null && typeof payload.value !== "string")
  ) {
    throw new Error("A sync record has a payload this version of Kerstel does not read.");
  }
  return { payload, text: envelope.p, signer: envelope.s, signature: envelope.g };
}

/** Does the signature check out against `signPub`, for this record in this slice and epoch? */
export function signatureHolds(record: OpenedRecord, context: RecordContextV2, signPub: string): boolean {
  if (base64urlBytes(record.signature) !== 64) return false;
  try {
    return verify(null, signedBytes(context, record.text), ed25519PublicKey(signPub), Buffer.from(record.signature, "base64url"));
  } catch {
    return false;
  }
}

// ---- The directory (spec §6) ----------------------------------------------------------

export interface Directory {
  v: 1;
  /** The vault's environments, sorted. */
  environments: string[];
}

const directoryAd = (vaultId: string, epoch: number) => concat("kerstel directory v1\0", vaultId, "\0", epoch);

/** Sealed with the directory key, which only owners hold. */
export function sealDirectory(directoryKey: Buffer, vaultId: string, epoch: number, directory: Directory): string {
  const json = Buffer.from(JSON.stringify(directory));
  const padded = Buffer.concat([json, Buffer.alloc((PAD - (json.length % PAD)) % PAD, " ")]);
  return seal(directoryKey, padded, directoryAd(vaultId, epoch)).toString("base64url");
}

export function openDirectory(directoryKey: Buffer, vaultId: string, epoch: number, sealed: string): Directory {
  const parsed = JSON.parse(open(directoryKey, Buffer.from(sealed, "base64url"), directoryAd(vaultId, epoch)).toString("utf8"));
  if (parsed?.v !== 1 || !Array.isArray(parsed.environments) || !parsed.environments.every((e: unknown) => typeof e === "string")) {
    throw new Error("The sync directory has a format this version of Kerstel does not read.");
  }
  return { v: 1, environments: [...parsed.environments].sort() };
}

/**
 * Plan decision 8: the environment list after a sync, from the list this
 * device last synced (`base`), its own now (`local`), and the server's
 * (`remote`). An environment removed here leaves; one added here joins.
 */
export function mergeEnvironments(base: string[], local: string[], remote: string[]): string[] {
  const removedHere = new Set(base.filter((e) => !local.includes(e)));
  const addedHere = local.filter((e) => !base.includes(e));
  return [...new Set([...remote.filter((e) => !removedHere.has(e)), ...addedHere])].sort();
}
