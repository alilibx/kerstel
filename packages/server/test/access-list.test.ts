import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  AccessListError,
  accessListHash,
  canRead,
  canWrite,
  checkAccessListChain,
  checkNextAccessList,
  parseAccessList,
  readersOf,
  signAccessList,
  type AccessEntry,
  type AccessList,
} from "../src/access-list";
import { generateSigningKey, newId } from "../src/protocol";

const encPub = () => generateKeyPairSync("x25519").publicKey.export({ format: "jwk" }).x!;

function party() {
  const key = generateSigningKey();
  const id = newId();
  const entry: AccessEntry = { id, signPub: key.publicKey, encPub: encPub(), role: "owner" };
  return { id, key, entry };
}

const vaultId = newId();

function list(version: number, prev: string | null, devices: AccessEntry[]): AccessList {
  return { v: 1, version, prev, vaultId, devices };
}

describe("the access list chain", () => {
  const a = party();
  const b = party();
  const v1 = signAccessList(list(1, null, [a.entry]), a.id, a.key.privateKey);
  const trusted1 = checkNextAccessList(null, v1, vaultId);

  test("version 1 is signed by an owner it lists, and is trusted from nothing", () => {
    expect(trusted1.list.version).toBe(1);
    expect(trusted1.hash).toBe(accessListHash(v1.body));
  });

  test("the next version follows when an owner of the previous one signs it", () => {
    const v2 = signAccessList(list(2, trusted1.hash, [a.entry, b.entry]), a.id, a.key.privateKey);
    const trusted2 = checkNextAccessList(trusted1, v2, vaultId);
    expect(trusted2.list.devices.map((d) => d.id)).toEqual([a.id, b.id]);
    // And b, now an owner, can sign version 3.
    const v3 = signAccessList(list(3, trusted2.hash, [b.entry]), b.id, b.key.privateKey);
    expect(checkAccessListChain(trusted1, [v2, v3], vaultId)!.list.version).toBe(3);
  });

  test("a version signed by a device the previous version doesn't list as an owner is refused", () => {
    // b signs a version adding itself: b is not in version 1, so this is a forgery.
    const forged = signAccessList(list(2, trusted1.hash, [a.entry, b.entry]), b.id, b.key.privateKey);
    expect(() => checkNextAccessList(trusted1, forged, vaultId)).toThrow("not signed by an owner");
  });

  test("a machine can't sign a version", () => {
    const m = party();
    const machine: AccessEntry = { ...m.entry, role: "machine", grants: [] };
    const v2 = signAccessList(list(2, trusted1.hash, [a.entry, machine]), a.id, a.key.privateKey);
    const trusted2 = checkNextAccessList(trusted1, v2, vaultId);
    const v3 = signAccessList(list(3, trusted2.hash, [a.entry, { ...machine, grants: [{ slice: newId(), access: "write" }] }]), m.id, m.key.privateKey);
    expect(() => checkNextAccessList(trusted2, v3, vaultId)).toThrow("not signed by an owner");
  });

  test("a wrong signature, a lower or skipped version, a fork and another vault are refused", () => {
    const v2 = signAccessList(list(2, trusted1.hash, [a.entry, b.entry]), a.id, a.key.privateKey);
    const tampered = { ...v2, body: v2.body.replace(b.entry.encPub, encPub()) };
    expect(() => checkNextAccessList(trusted1, tampered, vaultId)).toThrow("signature");
    expect(() => checkNextAccessList(trusted1, v1, vaultId)).toThrow("Expected access list version 2");
    const skipped = signAccessList(list(3, trusted1.hash, [a.entry]), a.id, a.key.privateKey);
    expect(() => checkNextAccessList(trusted1, skipped, vaultId)).toThrow("Expected access list version 2");
    const fork = signAccessList(list(2, "0".repeat(64), [a.entry]), a.id, a.key.privateKey);
    expect(() => checkNextAccessList(trusted1, fork, vaultId)).toThrow("does not follow");
    const elsewhere = signAccessList({ ...list(2, trusted1.hash, [a.entry]), vaultId: newId() }, a.id, a.key.privateKey);
    expect(() => checkNextAccessList(trusted1, elsewhere, vaultId)).toThrow("another vault");
    const mislabelled = { ...v2, version: 5 };
    expect(() => checkNextAccessList(trusted1, mislabelled, vaultId)).toThrow("does not match");
  });

  test("nothing but version 1 is trusted from nothing", () => {
    const v2 = signAccessList(list(2, trusted1.hash, [a.entry]), a.id, a.key.privateKey);
    expect(() => checkNextAccessList(null, v2, vaultId)).toThrow(AccessListError);
  });
});

describe("the access list's shape", () => {
  const a = party();
  const body = (devices: unknown[], extra: Record<string, unknown> = {}) =>
    JSON.stringify({ v: 1, version: 1, prev: null, vaultId, devices, ...extra });

  test("is checked field by field", () => {
    expect(parseAccessList(body([a.entry])).devices).toHaveLength(1);
    expect(() => parseAccessList("{")).toThrow("not JSON");
    expect(() => parseAccessList(body([a.entry], { v: 2 }))).toThrow("format");
    expect(() => parseAccessList(body([]))).toThrow("no owner");
    expect(() => parseAccessList(body([a.entry, a.entry]))).toThrow("repeated");
    expect(() => parseAccessList(body([{ ...a.entry, role: "admin" }]))).toThrow("unknown role");
    expect(() => parseAccessList(body([{ ...a.entry, grants: [] }]))).toThrow("machine settings");
    expect(() => parseAccessList(body([a.entry], { version: 2 }))).toThrow("version before it");
    const machine = { ...party().entry, role: "machine", grants: [{ slice: "x", access: "read" }] };
    expect(() => parseAccessList(body([a.entry, machine]))).toThrow("grant is malformed");
  });
});

describe("who may read and write", () => {
  const owner = party();
  const m = party();
  const prod = newId();
  const dev = newId();
  const shared = newId();
  const machine: AccessEntry = {
    ...m.entry,
    role: "machine",
    grants: [
      { slice: prod, access: "read" },
      { slice: dev, access: "write" },
      { slice: shared, access: "read" },
    ],
    expiresAt: 2_000,
  };
  const l = list(1, null, [owner.entry, machine]);

  test("owners read and write everything; machines only their grants, until their end time", () => {
    expect(canRead(l, owner.id, newId(), 0)).toBe(true);
    expect(canWrite(l, owner.id, newId(), true, 0)).toBe(true);
    expect(canRead(l, m.id, prod, 1_000)).toBe(true);
    expect(canRead(l, m.id, newId(), 1_000)).toBe(false);
    expect(canWrite(l, m.id, prod, false, 1_000)).toBe(false);
    expect(canWrite(l, m.id, dev, false, 1_000)).toBe(true);
    expect(canRead(l, m.id, prod, 2_000)).toBe(false);
    expect(canRead(l, newId(), prod, 0)).toBe(false);
  });

  test("a machine never writes a shared slice", () => {
    const writer: AccessEntry = { ...machine, grants: [{ slice: shared, access: "write" }] };
    expect(canWrite(list(1, null, [owner.entry, writer]), m.id, shared, true, 0)).toBe(false);
  });

  test("a slice's readers are its owners and the machines granted it", () => {
    expect(readersOf(l, prod).sort()).toEqual([owner.id, m.id].sort());
    expect(readersOf(l, newId())).toEqual([owner.id]);
  });
});
