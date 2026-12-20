/**
 * The access list: who may read and write which slice of a format-2 vault.
 * Environments and machines spec §7.1. Shared by `kerstel-server`, which
 * checks it as a first line, and the client, which is the real check.
 *
 * It is signed, not encrypted: random IDs, public keys and flags, no names.
 * Each version names the SHA-256 of the one before and is signed by an owner
 * listed there, so a device that trusts version n can check every later one.
 */
import { createHash, sign, type KeyObject } from "node:crypto";
import { base64urlBytes, isId, isPublicKey, verifySignature } from "./protocol";

export type Role = "owner" | "machine";
export type Access = "read" | "write";

export interface Grant {
  /** A slice ID. */
  slice: string;
  access: Access;
}

export interface AccessEntry {
  id: string;
  /** Ed25519, raw, base64url. */
  signPub: string;
  /** X25519, raw, base64url. */
  encPub: string;
  role: Role;
  /** A machine's slices. An owner reads and writes every slice and has none. */
  grants?: Grant[];
  /** A machine's end time, in ms. */
  expiresAt?: number;
  /** The machine refuses to print a value (spec §10). */
  noReveal?: boolean;
}

export interface AccessList {
  v: 1;
  version: number;
  /** The SHA-256 of the previous version's body, hex. Null for version 1. */
  prev: string | null;
  vaultId: string;
  devices: AccessEntry[];
}

/** A version as stored and sent: the exact text that was signed, who signed it, and the signature. */
export interface SignedAccessList {
  version: number;
  body: string;
  signer: string;
  signature: string;
}

export const ACCESS_LIMITS = {
  /** Spec §9. */
  devices: 128,
  owners: 32,
  grantsPerDevice: 2000,
  /** One version's body, in bytes. */
  bodyBytes: 256 * 1024,
} as const;

const SIGNING_PREFIX = "kerstel access-list v1\0";

/** SHA-256 of a body, hex: what the next version's `prev` names. */
export function accessListHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

/** The body to sign: a list as JSON, the one spelling every party stores and hashes. */
export function accessListBody(list: AccessList): string {
  return JSON.stringify(list);
}

export function signAccessList(list: AccessList, signer: string, key: KeyObject): SignedAccessList {
  const body = accessListBody(list);
  const signature = sign(null, Buffer.from(SIGNING_PREFIX + body), key).toString("base64url");
  return { version: list.version, body, signer, signature };
}

export class AccessListError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessListError";
  }
}

const bad = (message: string): never => {
  throw new AccessListError(message);
};

/** A body read as an access list, its shape checked. Throws AccessListError. */
export function parseAccessList(body: string): AccessList {
  if (Buffer.byteLength(body) > ACCESS_LIMITS.bodyBytes) bad("The access list is too large.");
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return bad("The access list is not JSON.");
  }
  const list = raw as Record<string, unknown>;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) bad("The access list is not an object.");
  if (list.v !== 1) bad("The access list has a format this version of Kerstel does not read.");
  if (!Number.isSafeInteger(list.version) || (list.version as number) < 1) bad("The access list has no valid version.");
  if (list.version === 1 ? list.prev !== null : !(typeof list.prev === "string" && /^[0-9a-f]{64}$/.test(list.prev))) {
    bad("The access list does not name the version before it.");
  }
  if (!isId(list.vaultId)) bad("The access list names no vault.");
  if (!Array.isArray(list.devices)) bad("The access list has no devices.");
  const devices = list.devices as unknown[];
  if (devices.length > ACCESS_LIMITS.devices) bad(`The access list holds more than ${ACCESS_LIMITS.devices} devices.`);
  const ids = new Set<string>();
  let owners = 0;
  for (const value of devices) {
    const d = value as Record<string, unknown>;
    if (typeof value !== "object" || value === null) bad("An access list entry is not an object.");
    if (!isId(d.id) || ids.has(d.id as string)) bad("An access list entry has a missing or repeated ID.");
    ids.add(d.id as string);
    if (!isPublicKey(d.signPub) || !isPublicKey(d.encPub)) bad("An access list entry has a malformed key.");
    if (d.role === "owner") {
      owners += 1;
      if (d.grants !== undefined || d.expiresAt !== undefined || d.noReveal !== undefined) {
        bad("An owner's access list entry carries machine settings.");
      }
    } else if (d.role === "machine") {
      if (!Array.isArray(d.grants) || d.grants.length > ACCESS_LIMITS.grantsPerDevice) bad("A machine's grants are malformed.");
      const slices = new Set<string>();
      for (const g of d.grants as Record<string, unknown>[]) {
        if (typeof g !== "object" || g === null || !isId(g.slice) || (g.access !== "read" && g.access !== "write")) {
          bad("A machine's grant is malformed.");
        }
        if (slices.has(g.slice as string)) bad("A machine is granted one slice twice.");
        slices.add(g.slice as string);
      }
      if (d.expiresAt !== undefined && !Number.isSafeInteger(d.expiresAt)) bad("A machine's end time is malformed.");
      if (d.noReveal !== undefined && typeof d.noReveal !== "boolean") bad("A machine's no-reveal flag is malformed.");
    } else {
      bad("An access list entry has an unknown role.");
    }
  }
  if (owners === 0) bad("The access list has no owner.");
  if (owners > ACCESS_LIMITS.owners) bad(`The access list holds more than ${ACCESS_LIMITS.owners} owners.`);
  return raw as AccessList;
}

/** An access list version, checked: shape, signature, and its place after `previous`. */
export interface TrustedAccessList {
  list: AccessList;
  hash: string;
}

/**
 * Checks `next` against the version this party trusts. With `previous` null,
 * `next` must be version 1 and is signed by an owner it lists itself: the
 * device that created the vault or upgraded it (spec §7.1). Otherwise it must
 * be exactly the next version, name `previous`'s hash, and carry a valid
 * signature from an owner listed in `previous`. Throws AccessListError.
 */
export function checkNextAccessList(
  previous: TrustedAccessList | null,
  next: SignedAccessList,
  vaultId: string,
): TrustedAccessList {
  const list = parseAccessList(next.body);
  if (list.vaultId !== vaultId) bad("The access list belongs to another vault.");
  if (list.version !== next.version) bad("The access list's version does not match its body.");
  const signers = previous === null ? list : previous.list;
  if (previous === null) {
    if (list.version !== 1) bad("The first access list a device trusts must be version 1, or one its pairing named.");
  } else {
    if (list.version !== previous.list.version + 1) bad(`Expected access list version ${previous.list.version + 1}, not ${list.version}.`);
    if (list.prev !== previous.hash) bad("The access list does not follow the version this device trusts.");
  }
  const signer = signers.devices.find((d) => d.id === next.signer);
  if (!signer || signer.role !== "owner") bad("The access list is not signed by an owner.");
  if (base64urlBytes(next.signature) !== 64 || !verifySignature(signer!.signPub, SIGNING_PREFIX + next.body, next.signature)) {
    bad("The access list's signature does not check out.");
  }
  return { list, hash: accessListHash(next.body) };
}

/** Checks a run of versions in order from `previous`. The last one, or `previous` when there are none. */
export function checkAccessListChain(
  previous: TrustedAccessList | null,
  versions: SignedAccessList[],
  vaultId: string,
): TrustedAccessList | null {
  let trusted = previous;
  for (const next of versions) trusted = checkNextAccessList(trusted, next, vaultId);
  return trusted;
}

/** A device's entry, or null when it is not listed. */
export function entryOf(list: AccessList, deviceId: string): AccessEntry | null {
  return list.devices.find((d) => d.id === deviceId) ?? null;
}

const expired = (entry: AccessEntry, now: number): boolean => entry.expiresAt !== undefined && entry.expiresAt <= now;

/** May `deviceId` read `slice`? Owners read every slice; a machine reads its grants until its end time. */
export function canRead(list: AccessList, deviceId: string, slice: string, now: number): boolean {
  const entry = entryOf(list, deviceId);
  if (!entry || expired(entry, now)) return false;
  return entry.role === "owner" || (entry.grants ?? []).some((g) => g.slice === slice);
}

/**
 * May `deviceId` write `slice`? Owners write every slice. A machine writes a
 * slice it is granted with write access, and never a shared one (`scope:*`),
 * because a shared value reaches every environment (spec §7.2 rule 4).
 */
export function canWrite(list: AccessList, deviceId: string, slice: string, shared: boolean, now: number): boolean {
  const entry = entryOf(list, deviceId);
  if (!entry || expired(entry, now)) return false;
  if (entry.role === "owner") return true;
  if (shared) return false;
  return (entry.grants ?? []).some((g) => g.slice === slice && g.access === "write");
}

/** The devices that must hold a slice's key: every owner, and every machine granted it. */
export function readersOf(list: AccessList, slice: string): string[] {
  return list.devices.filter((d) => d.role === "owner" || (d.grants ?? []).some((g) => g.slice === slice)).map((d) => d.id);
}
