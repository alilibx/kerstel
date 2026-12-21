/**
 * The wire protocol shared by `kerstel-server` and the `ks sync` client.
 * Sync spec §9.2. The client imports this module, so it holds no server state.
 */
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import type { SignedAccessList } from "./access-list";

export const PROTOCOL_PREFIX = "/v1";

/**
 * The sync formats this server speaks (environments spec, plan decision 3).
 * Format 1: one sync key per vault. Format 2: slices, signed records, an
 * access list.
 */
export const SYNC_FORMATS = [1, 2] as const;
export type SyncFormat = (typeof SYNC_FORMATS)[number];

/** Vault, device, pairing and record IDs: 16 random bytes, base64url, no padding. */
export const ID_BYTES = 16;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

export const LIMITS = {
  /** One sealed record, decoded. */
  recordBytes: 64 * 1024,
  recordsPerVault: 10_000,
  /** Every record of a vault together, decoded. */
  vaultBytes: 8 * 1024 * 1024,
  /** One request body. A key rotation re-uploads the whole vault, so this sits above vaultBytes. */
  bodyBytes: 12 * 1024 * 1024,
  devicesPerVault: 32,
  /** A format-2 vault, owners and machines together (environments spec §9). Owners are capped by the access list. */
  devicesPerVaultV2: 128,
  slicesPerVault: 2000,
  openPairingsPerVault: 3,
  /** A sealed sync key or a sealed device name, decoded. */
  sealedBytes: 1024,
  /** The new device's pairing post, decoded. */
  pairingBytes: 8 * 1024,
  /** Records per pull page. */
  pageSize: 500,
  maxPageSize: 1000,
} as const;

export const TIMING = {
  /** A signed request's timestamp may be this far from the server's clock. */
  clockSkewMs: 5 * 60_000,
  pairingTtlMs: 10 * 60_000,
  /** The longest a pairing slot may stay open: `machine add --valid 24h`. */
  pairingMaxTtlMs: 24 * 60 * 60_000,
  /** Tombstones older than this are dropped; a device further behind does a full pull. */
  tombstoneTtlMs: 90 * 24 * 60 * 60_000,
} as const;

export const HEADERS = {
  device: "kerstel-device",
  timestamp: "kerstel-timestamp",
  signature: "kerstel-signature",
  enrollToken: "kerstel-enroll-token",
  /** The client's Kerstel version, stored per device for display. */
  version: "kerstel-version",
  /** The highest sync format the client speaks. Absent: 1. */
  syncFormat: "kerstel-sync-format",
} as const;

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "exists"
  | "epoch_mismatch"
  | "vault_moved"
  | "full_pull_required"
  | "last_device"
  | "pairing_used"
  | "vault_full"
  | "too_large"
  | "rate_limited"
  | "format_upgraded"
  | "devices_outdated"
  | "machine_expired"
  | "internal";

export interface ErrorBody {
  error: ErrorCode;
  message: string;
}

export function newId(): string {
  return randomBytes(ID_BYTES).toString("base64url");
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && ID_RE.test(value);
}

/** Decoded length of a base64url string, or -1 when it is not one. */
export function base64urlBytes(value: unknown): number {
  if (typeof value !== "string" || !BASE64URL_RE.test(value) || value.length % 4 === 1) return -1;
  return Math.floor((value.length * 3) / 4);
}

/** A raw 32-byte public key (Ed25519 or X25519), base64url. */
export function isPublicKey(value: unknown): value is string {
  return base64urlBytes(value) === 32;
}

/**
 * The exact bytes a device signs. The body is hashed, so a large push signs
 * 32 bytes, and the path includes the query string, so a pull's `since`
 * cannot be changed in transit.
 */
export function signingString(method: string, pathAndQuery: string, timestamp: string, body: Uint8Array): string {
  const bodyHash = createHash("sha256").update(body).digest("hex");
  return `kerstel-request-v1\n${method.toUpperCase()}\n${pathAndQuery}\n${timestamp}\n${bodyHash}`;
}

export function ed25519PublicKey(raw: string): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw }, format: "jwk" });
}

export interface SigningKey {
  /** Raw 32-byte public key, base64url: what the server stores. */
  publicKey: string;
  privateKey: KeyObject;
}

export function generateSigningKey(): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" });
  return { publicKey: jwk.x!, privateKey };
}

/** The three headers that authenticate a request as `deviceId`. */
export function signRequest(
  key: KeyObject,
  deviceId: string,
  method: string,
  pathAndQuery: string,
  body: Uint8Array,
  now: number = Date.now(),
): Record<string, string> {
  const timestamp = String(now);
  const signature = sign(null, Buffer.from(signingString(method, pathAndQuery, timestamp, body)), key);
  return {
    [HEADERS.device]: deviceId,
    [HEADERS.timestamp]: timestamp,
    [HEADERS.signature]: signature.toString("base64url"),
  };
}

export function verifySignature(publicKey: string, message: string, signature: string): boolean {
  if (base64urlBytes(signature) !== 64) return false;
  // One spelling per signature: 64 bytes in base64url leave unused bits in the
  // last character, and a variant with those bits set decodes to the same
  // bytes. The server remembers spent signatures as text, so a variant would
  // pass as new and replay the request.
  if (Buffer.from(signature, "base64url").toString("base64url") !== signature) return false;
  try {
    return verify(null, Buffer.from(message), ed25519PublicKey(publicKey), Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

// ---- Request and response bodies -------------------------------------------

export interface DeviceInput {
  id: string;
  /** Ed25519, raw, base64url. */
  signPub: string;
  /** X25519, raw, base64url. */
  encPub: string;
  /** The device name sealed with the sync key. The server cannot read it. */
  sealedName: string;
}

export interface CreateVaultBody {
  vaultId: string;
  device: DeviceInput;
  /** The first sync key, sealed to `device.encPub`. Epoch 1. In format 2, the directory key. */
  sealedKey: string;
  /** 2 for a sliced vault. Absent: 1. */
  format?: SyncFormat;
  /** Format 2: access list version 1, naming this device as its only owner and signed by it. */
  accessList?: SignedAccessList;
  /** Format 2: the directory, sealed with the directory key. */
  directory?: string;
}

export interface RecordOut {
  id: string;
  rev: number;
  /** The sealed payload, or null for a deletion. Format 2 always has one: a deletion is signed. */
  blob: string | null;
  /** Format 2: the record's slice and that slice's key epoch. */
  slice?: string;
  sliceEpoch?: number;
  /** Format 2: the writer says this is a deletion, so the server may prune it. */
  gone?: boolean;
}

export interface PullResponse {
  epoch: number;
  head: number;
  records: RecordOut[];
  more: boolean;
}

export interface PushBody {
  /** Format 1: the sync key's epoch. Format 2 checks each record's slice epoch instead. */
  epoch: number;
  records: PushRecord[];
}

export interface PushRecord {
  id: string;
  baseRev: number;
  blob: string | null;
  /** Format 2. */
  slice?: string;
  sliceEpoch?: number;
  gone?: boolean;
}

export interface PushResponse {
  head: number;
  accepted: { id: string; rev: number }[];
  /** The server's copy of each record whose baseRev was stale. */
  conflicts: RecordOut[];
}

export interface AddDeviceBody {
  device: DeviceInput;
  epoch: number;
  /**
   * The current sync key (format 1) or directory key (format 2), sealed to
   * `device.encPub`. Left out for a machine, which holds no directory key.
   */
  sealedKey?: string;
  /** The pairing slot this device answered, which is marked accepted. */
  pairingId?: string;
  /** Format 2: the next access list version, with the new device in it. */
  accessList?: SignedAccessList;
  /** Format 2: every slice key the new device may read, sealed to it, by slice ID. */
  sliceKeys?: Record<string, string>;
  /**
   * Required with `pairingId`: the 32-byte HMAC, keyed by the pairing secret,
   * over "kerstel pairing-confirm v1" ‖ vaultId ‖ device.id ‖ epoch ‖ sealedKey.
   * The new device checks it, so a server that sealed a key of its own to the
   * new device is caught before the device trusts it. Spec §7.1.
   */
  confirmation?: string;
}

export interface DeviceOut {
  id: string;
  signPub: string;
  encPub: string;
  sealedName: string;
  addedAt: number;
  addedBy: string | null;
  lastSeen: number | null;
  /** The Kerstel version the device last sent, or null before it sent one. */
  version?: string | null;
  /** The highest sync format the device last said it speaks. Null: it never said, so 1. */
  syncFormat?: number | null;
}

export interface RotateBody {
  epoch: number;
  /**
   * Each remaining device's name, sealed again under the new sync key, keyed
   * by device ID: exactly the devices that stay. Names are sealed with the
   * sync key, so without these a device paired after the rotation could not
   * read them.
   */
  sealedNames: Record<string, string>;
  /**
   * The vault head the rotating device pulled up to. A rotation re-uploads
   * every record, so one based on an older head would drop whatever was pushed
   * since: the server refuses it with 409 `vault_moved`.
   */
  baseRevision: number;
  removeDevices: string[];
  /** The new sync key, sealed to every device that stays, keyed by device ID. */
  sealedKeys: Record<string, string>;
  /** Every live record, re-encrypted under the new key with its new ID. */
  records: { id: string; blob: string }[];
}

/** Format 2: one slice, as a rotation or `POST /slices` sends it. */
export interface SliceInput {
  id: string;
  epoch: number;
  /** The slice's name, sealed with its own key. */
  sealedName: string;
  /** The slice key, sealed to each device that may read the slice, by device ID. */
  sealedKeys: Record<string, string>;
}

/** Format 2: `POST /slices`. */
export interface CreateSlicesBody {
  /** The vault's key epoch the caller holds: slice IDs come from that epoch's directory key. */
  keyEpoch: number;
  slices: SliceInput[];
}

/** Format 2: a slice whose key is sealed to the caller. */
export interface SliceOut {
  id: string;
  epoch: number;
  sealedName: string;
  sealedKey: string;
}

export interface KeysResponse {
  epoch: number;
  /** The sync key (format 1) or the directory key (format 2), sealed to the caller. Null for a device holding no directory key. */
  sealedKey: string | null;
  /** Format 2. */
  slices?: SliceOut[];
  /**
   * Format 2, for a vault upgraded from format 1: HMAC-SHA256 under the old
   * sync key over "kerstel upgrade v1" ‖ vaultId ‖ the new epoch ‖ the hash of
   * access list version 1. A device still on format 1 checks it before it
   * trusts the upgrade.
   */
  upgradeProof?: string;
}

/**
 * Format 2: a rotation, or a format-1 vault's upgrade to format 2 (spec §11).
 * Replaces the directory key, every slice's key, every record and the access
 * list in one transaction.
 */
export interface RotateBodyV2 extends Omit<RotateBody, "records"> {
  format: 2;
  slices: SliceInput[];
  records: { id: string; slice: string; blob: string }[];
  accessList: SignedAccessList;
  directory: string;
  /**
   * The directory revision `directory` was merged from (0 when there was
   * none). The server refuses a rotation with 409 `vault_moved` when the
   * directory has moved on since, as for `baseRevision`.
   */
  directoryRev: number;
  /** Required for an upgrade from format 1: see `KeysResponse.upgradeProof`. */
  upgradeProof?: string;
}

/**
 * Format 2: changing who may read or write which slice without replacing a
 * key (machines plan decision 1): a grant, an end time moved, or write access
 * taken away while read stays. Owners only.
 */
export interface ChangeAccessBody {
  /** The next version: the same devices, keys and roles, every owner's entry unchanged. */
  accessList: SignedAccessList;
  /**
   * The vault head the caller pulled up to. When a machine loses write access,
   * 409 `vault_moved` if the vault moved on: the machine may have pushed a
   * record the caller didn't re-sign.
   */
  baseRevision: number;
  /** For each machine, the key of every slice it reads now and didn't before, sealed to it: device ID to slice ID to seal. */
  sliceKeys: Record<string, Record<string, string>>;
  /**
   * Records an owner signed again, because the machine that signed them may no
   * longer write (spec §8.5). Each replaces the record at `baseRev`; any
   * conflict refuses the whole change with 409 `vault_moved`.
   */
  records?: PushRecord[];
}

/**
 * Format 2: new keys for only the slices some device can no longer read
 * (machines plan decision 2), as when a machine is removed or loses a grant.
 * The vault's epoch and the directory stay. Owners only.
 */
export interface RotateSlicesBody {
  /** The next version, without `removeDevices`. */
  accessList: SignedAccessList;
  /** The vault head the caller pulled up to; 409 `vault_moved` when it moved on. */
  baseRevision: number;
  /** Machines to remove. One of your devices is removed with `POST /epochs`, which replaces every key. */
  removeDevices: string[];
  /** Exactly the slices some device could read before and can't after, each at its next epoch. */
  slices: SliceInput[];
  /** Every record in those slices, re-encrypted and re-signed, with its new ID. */
  records: { id: string; slice: string; blob: string }[];
}

export interface DirectoryOut {
  /** 0 before any device wrote one. */
  rev: number;
  blob: string | null;
}

export interface PairingSlotOut {
  payload: string | null;
  expiresAt: number;
}

export type PairingStateOut =
  | { state: "waiting" }
  | { state: "accepted"; vaultId: string; /** See AddDeviceBody.confirmation. */ confirmation: string };
