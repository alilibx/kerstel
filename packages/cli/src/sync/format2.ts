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

// ---- Signed seals (spec §7.1) ----------------------------------------------------

/**
 * Anyone, the server included, can seal a key to a device's public key. So
 * every directory key and slice key an owner hands out goes in a signed
 * wrapper: the device opens a key only when an owner it trusts signed that
 * exact seal for it, that slice and that epoch. Otherwise a server could hand
 * it a key of the server's own choosing and read what it writes.
 */
export type SealPurpose = "directory-key" | "slice-key";

export interface SealSigContext {
  vaultId: string;
  deviceId: string;
  /** "" for the directory key. */
  sliceId: string;
  epoch: number;
}

function sealSigBytes(purpose: SealPurpose, c: SealSigContext, sealed: string): Buffer {
  const digest = createHash("sha256").update(sealed).digest();
  return concat("kerstel seal-sig v1\0", purpose, "\0", c.vaultId, "\0", c.deviceId, "\0", c.sliceId, "\0", c.epoch, "\0", digest);
}

/** `sealed` (from `sealSyncKey` or `sealSliceKey`), signed by the owner handing it out. */
export function signSeal(sealed: string, purpose: SealPurpose, context: SealSigContext, signer: { deviceId: string; key: KeyObject }): string {
  const signature = sign(null, sealSigBytes(purpose, context, sealed), signer.key).toString("base64url");
  return Buffer.from(JSON.stringify({ k: sealed, s: signer.deviceId, g: signature })).toString("base64url");
}

/**
 * The seal inside a signed wrapper, and who signed it, once its signature
 * checks out against the signer's key, which `signPubOf` looks up among the
 * owners this device trusts. Throws otherwise.
 */
export function openSignedSeal(
  wrapped: string,
  purpose: SealPurpose,
  context: SealSigContext,
  signPubOf: (deviceId: string) => string | undefined,
): { sealed: string; signer: string; signPub: string } {
  let envelope: { k?: unknown; s?: unknown; g?: unknown };
  try {
    envelope = JSON.parse(Buffer.from(wrapped, "base64url").toString("utf8"));
  } catch {
    throw new Error("A key the server sent is not signed. The server may be misbehaving.");
  }
  const { k, s, g } = envelope ?? {};
  if (typeof k !== "string" || typeof s !== "string" || typeof g !== "string" || base64urlBytes(g) !== 64) {
    throw new Error("A key the server sent is not signed. The server may be misbehaving.");
  }
  const signPub = signPubOf(s);
  let holds = false;
  if (signPub !== undefined) {
    try {
      holds = verify(null, sealSigBytes(purpose, context, k), ed25519PublicKey(signPub), Buffer.from(g, "base64url"));
    } catch {
      holds = false;
    }
  }
  if (!holds) throw new Error("A key the server sent is not signed by an owner of this vault. The server may be misbehaving.");
  return { sealed: k, signer: s, signPub: signPub! };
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
    payload.counter < 0 ||
    payload.counter >= Number.MAX_SAFE_INTEGER ||
    typeof payload.updatedAt !== "number" ||
    !Number.isFinite(payload.updatedAt) ||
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

/** The revision is in the associated data and the signature, so the server can't serve an older directory as a newer one. */
const directoryAd = (vaultId: string, epoch: number, rev: number) => concat("kerstel directory v2\0", vaultId, "\0", epoch, "\0", rev);

function directorySigBytes(vaultId: string, epoch: number, rev: number, text: string): Buffer {
  const digest = createHash("sha256").update(text).digest();
  return concat("kerstel directory-sig v1\0", vaultId, "\0", epoch, "\0", rev, "\0", digest);
}

/**
 * Sealed with the directory key, which only owners hold, as revision `rev`
 * (the one the server gives it: the base revision plus one), and signed by
 * the owner writing it.
 */
export function sealDirectory(
  directoryKey: Buffer,
  vaultId: string,
  epoch: number,
  rev: number,
  directory: Directory,
  signer: { deviceId: string; key: KeyObject },
): string {
  const text = JSON.stringify(directory);
  const signature = sign(null, directorySigBytes(vaultId, epoch, rev, text), signer.key).toString("base64url");
  const json = Buffer.from(JSON.stringify({ d: text, s: signer.deviceId, g: signature }));
  const padded = Buffer.concat([json, Buffer.alloc((PAD - (json.length % PAD)) % PAD, " ")]);
  return seal(directoryKey, padded, directoryAd(vaultId, epoch, rev)).toString("base64url");
}

/** Throws when it does not open as revision `rev`, or an owner `signPubOf` knows did not sign it. */
export function openDirectory(
  directoryKey: Buffer,
  vaultId: string,
  epoch: number,
  rev: number,
  sealed: string,
  signPubOf: (deviceId: string) => string | undefined,
): Directory {
  const envelope = JSON.parse(open(directoryKey, Buffer.from(sealed, "base64url"), directoryAd(vaultId, epoch, rev)).toString("utf8"));
  if (typeof envelope?.d !== "string" || typeof envelope.s !== "string" || typeof envelope.g !== "string") {
    throw new Error("The sync directory has a format this version of Kerstel does not read.");
  }
  const signPub = signPubOf(envelope.s);
  let holds = false;
  if (signPub !== undefined && base64urlBytes(envelope.g) === 64) {
    try {
      holds = verify(null, directorySigBytes(vaultId, epoch, rev, envelope.d), ed25519PublicKey(signPub), Buffer.from(envelope.g, "base64url"));
    } catch {
      holds = false;
    }
  }
  if (!holds) throw new Error("The sync directory is not signed by an owner of this vault. The server may be misbehaving.");
  const parsed = JSON.parse(envelope.d);
  if (parsed?.v !== 1 || !Array.isArray(parsed.environments) || !parsed.environments.every((e: unknown) => typeof e === "string")) {
    throw new Error("The sync directory has a format this version of Kerstel does not read.");
  }
  return { v: 1, environments: [...new Set<string>(parsed.environments)].sort() };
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

// ---- The upgrade from format 1 (spec §11) ----------------------------------------------

/**
 * HMAC-SHA256 under the old sync key over the vault, the upgrade's epoch and
 * access list version 1. A device still on format 1 holds that key, so it
 * can tell that one of the vault's own devices signed version 1, not the
 * server.
 */
export function upgradeProof(oldSyncKey: Buffer, vaultId: string, epoch: number, accessListHash: string): string {
  return createHmac("sha256", oldSyncKey).update(concat("kerstel upgrade v1\0", vaultId, "\0", epoch, "\0", accessListHash)).digest("base64url");
}
