import { describe, expect, test } from "bun:test";
import { generateDeviceKeys, publicKeyOf } from "../src/sync/crypto";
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
  upgradeProof,
  type PayloadV2,
} from "../src/sync/format2";
import { newId } from "../../server/src/protocol";

const vaultId = newId();
const author = { deviceId: newId(), keys: generateDeviceKeys() };

function payload(value: string | null = "kerstel-test-value"): PayloadV2 {
  return {
    v: 2,
    scope: "shop",
    key: "DATABASE_URL",
    env: "prod",
    value,
    deleted: value === null,
    updatedAt: 1,
    device: author.deviceId,
    counter: 3,
  };
}

describe("slice names and IDs", () => {
  test("a slice name round-trips, with * for shared values", () => {
    expect(sliceName("shop", "prod")).toBe("shop:prod");
    expect(sliceName("shop", "")).toBe("shop:*");
    expect(parseSliceName("shop:*")).toEqual({ scope: "shop", environment: "" });
    expect(parseSliceName("my.app:staging")).toEqual({ scope: "my.app", environment: "staging" });
    expect(parseSliceName("shop")).toBeNull();
  });

  test("two devices with the same directory key derive the same slice ID, and another key a different one", () => {
    const dir = generateKey();
    expect(sliceIdOf(dir, "shop:prod")).toBe(sliceIdOf(Buffer.from(dir), "shop:prod"));
    expect(sliceIdOf(dir, "shop:prod")).not.toBe(sliceIdOf(dir, "shop:dev"));
    expect(sliceIdOf(generateKey(), "shop:prod")).not.toBe(sliceIdOf(dir, "shop:prod"));
    expect(sliceIdOf(dir, "shop:prod")).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  test("record IDs differ by environment and by slice key", () => {
    const k = generateKey();
    expect(recordIdV2(k, "shop", "A", "prod")).not.toBe(recordIdV2(k, "shop", "A", "dev"));
    expect(recordIdV2(k, "shop", "A", "")).not.toBe(recordIdV2(generateKey(), "shop", "A", ""));
    expect(recordIdV2(k, "shop", "A", "prod")).toBe(recordIdV2(k, "shop", "A", "prod"));
  });
});

describe("slice keys", () => {
  const device = { id: newId(), keys: generateDeviceKeys() };
  const context = { vaultId, deviceId: device.id, sliceId: newId(), epoch: 2 };

  test("a slice key sealed to a device opens with its key and that context only", () => {
    const key = generateKey();
    const sealed = sealSliceKey(key, publicKeyOf(device.keys.enc), context);
    expect(openSliceKey(sealed, device.keys.enc, context).equals(key)).toBe(true);
    expect(() => openSliceKey(sealed, device.keys.enc, { ...context, epoch: 3 })).toThrow();
    expect(() => openSliceKey(sealed, device.keys.enc, { ...context, sliceId: newId() })).toThrow();
    expect(() => openSliceKey(sealed, generateDeviceKeys().enc, context)).toThrow();
  });

  test("a slice name opens with its slice's key and epoch only", () => {
    const key = generateKey();
    const c = { vaultId, sliceId: newId(), epoch: 1 };
    const sealed = sealSliceName(key, c, "shop:prod");
    expect(openSliceName(key, c, sealed)).toBe("shop:prod");
    expect(openSliceName(key, { ...c, epoch: 2 }, sealed)).toBeNull();
    expect(openSliceName(generateKey(), c, sealed)).toBeNull();
  });
});

describe("signed records", () => {
  const key = generateKey();
  const context = { vaultId, sliceId: newId(), sliceEpoch: 1, recordId: recordIdV2(key, "shop", "DATABASE_URL", "prod") };
  const signer = { deviceId: author.deviceId, key: author.keys.sign };
  const signPub = publicKeyOf(author.keys.sign);

  test("a record opens, and its signature checks out against its signer's key", () => {
    const blob = sealRecord(key, payload(), context, signer);
    const opened = openRecord(key, blob, context);
    expect(opened.payload).toEqual(payload());
    expect(opened.signer).toBe(author.deviceId);
    expect(signatureHolds(opened, context, signPub)).toBe(true);
    expect(signatureHolds(opened, context, publicKeyOf(generateDeviceKeys().sign))).toBe(false);
  });

  test("a deletion is a signed record too", () => {
    const opened = openRecord(key, sealRecord(key, payload(null), context, signer), context);
    expect(opened.payload.deleted).toBe(true);
    expect(signatureHolds(opened, context, signPub)).toBe(true);
  });

  test("a record moved to another record, slice or epoch fails to open", () => {
    const blob = sealRecord(key, payload(), context, signer);
    expect(() => openRecord(key, blob, { ...context, recordId: newId() })).toThrow();
    expect(() => openRecord(key, blob, { ...context, sliceId: newId() })).toThrow();
    expect(() => openRecord(key, blob, { ...context, sliceEpoch: 2 })).toThrow();
    expect(() => openRecord(generateKey(), blob, context)).toThrow();
  });

  test("a signature made for one record does not hold for another", () => {
    // A holder of the slice key re-seals a signed envelope under another record's context.
    const opened = openRecord(key, sealRecord(key, payload(), context, signer), context);
    const other = { ...context, recordId: recordIdV2(key, "shop", "OTHER", "prod") };
    expect(signatureHolds(opened, other, signPub)).toBe(false);
  });

  test("a payload changed after signing fails the signature", () => {
    const opened = openRecord(key, sealRecord(key, payload(), context, signer), context);
    const changed = { ...opened, text: opened.text.replace("kerstel-test-value", "kerstel-other-value") };
    expect(signatureHolds(changed, context, signPub)).toBe(false);
  });

  test("records are padded, so a value's length hides within 256 bytes", () => {
    const short = sealRecord(key, payload("a"), context, signer);
    const longer = sealRecord(key, payload("a".repeat(40)), context, signer);
    expect(short.length).toBe(longer.length);
  });
});

describe("signed key seals", () => {
  const owner = { deviceId: newId(), keys: generateDeviceKeys() };
  const ownerPub = publicKeyOf(owner.keys.sign);
  const recipient = { id: newId(), keys: generateDeviceKeys() };
  const context = { vaultId, deviceId: recipient.id, sliceId: newId(), epoch: 2 };
  const knows = (id: string) => (id === owner.deviceId ? ownerPub : undefined);

  test("a seal an owner signed opens; one the server made itself does not", () => {
    const key = generateKey();
    const sealed = sealSliceKey(key, publicKeyOf(recipient.keys.enc), context);
    const wrapped = signSeal(sealed, "slice-key", context, { deviceId: owner.deviceId, key: owner.keys.sign });
    expect(openSliceKey(openSignedSeal(wrapped, "slice-key", context, knows).sealed, recipient.keys.enc, context).equals(key)).toBe(true);
    // Anyone can seal a key to a public key: unsigned, or signed by a stranger, it is refused.
    expect(() => openSignedSeal(sealed, "slice-key", context, knows)).toThrow(/not signed/);
    const stranger = generateDeviceKeys();
    const forged = signSeal(sealed, "slice-key", context, { deviceId: owner.deviceId, key: stranger.sign });
    expect(() => openSignedSeal(forged, "slice-key", context, knows)).toThrow(/not signed by an owner/);
  });

  test("a signed seal holds only for its purpose, device, slice and epoch", () => {
    const sealed = sealSliceKey(generateKey(), publicKeyOf(recipient.keys.enc), context);
    const wrapped = signSeal(sealed, "slice-key", context, { deviceId: owner.deviceId, key: owner.keys.sign });
    expect(() => openSignedSeal(wrapped, "directory-key", context, knows)).toThrow();
    expect(() => openSignedSeal(wrapped, "slice-key", { ...context, epoch: 3 }, knows)).toThrow();
    expect(() => openSignedSeal(wrapped, "slice-key", { ...context, sliceId: newId() }, knows)).toThrow();
    expect(() => openSignedSeal(wrapped, "slice-key", { ...context, deviceId: newId() }, knows)).toThrow();
  });
});

describe("the upgrade proof", () => {
  test("depends on the old key, the vault, the epoch and the access list", () => {
    const key = generateKey();
    const proof = upgradeProof(key, vaultId, 4, "hash");
    expect(proof).toBe(upgradeProof(Buffer.from(key), vaultId, 4, "hash"));
    expect(proof).not.toBe(upgradeProof(generateKey(), vaultId, 4, "hash"));
    expect(proof).not.toBe(upgradeProof(key, vaultId, 5, "hash"));
    expect(proof).not.toBe(upgradeProof(key, vaultId, 4, "other"));
  });
});

describe("record bounds", () => {
  const key = generateKey();
  const context = { vaultId, sliceId: newId(), sliceEpoch: 1, recordId: newId() };
  const signer = { deviceId: author.deviceId, key: author.keys.sign };

  test("a counter out of range, or a payload without a time, does not open", () => {
    for (const bad of [{ counter: -1 }, { counter: Number.MAX_SAFE_INTEGER }, { counter: 1.5 }, { updatedAt: "now" }]) {
      const blob = sealRecord(key, { ...payload(), ...bad } as PayloadV2, context, signer);
      expect(() => openRecord(key, blob, context)).toThrow();
    }
  });
});

describe("the directory", () => {
  const owner = { deviceId: newId(), keys: generateDeviceKeys() };
  const signer = { deviceId: owner.deviceId, key: owner.keys.sign };
  const knows = (id: string) => (id === owner.deviceId ? publicKeyOf(owner.keys.sign) : undefined);

  test("opens with its key, epoch and revision only, signed by an owner", () => {
    const key = generateKey();
    const sealed = sealDirectory(key, vaultId, 3, 7, { v: 1, environments: ["prod", "dev"] }, signer);
    expect(openDirectory(key, vaultId, 3, 7, sealed, knows)).toEqual({ v: 1, environments: ["dev", "prod"] });
    expect(() => openDirectory(key, vaultId, 4, 7, sealed, knows)).toThrow();
    // An older directory served as a newer revision.
    expect(() => openDirectory(key, vaultId, 3, 8, sealed, knows)).toThrow();
    expect(() => openDirectory(key, vaultId, 3, 7, sealed, () => undefined)).toThrow(/not signed/);
  });

  test("environment lists merge three ways", () => {
    // Added here: kept. Removed here: gone. Added elsewhere: kept. Removed elsewhere: gone.
    expect(mergeEnvironments(["dev", "prod"], ["dev", "prod", "qa"], ["dev", "prod", "staging"])).toEqual(["dev", "prod", "qa", "staging"]);
    expect(mergeEnvironments(["dev", "prod", "old"], ["dev", "prod"], ["dev", "prod", "old"])).toEqual(["dev", "prod"]);
    expect(mergeEnvironments(["dev", "prod"], ["dev", "prod"], ["dev"])).toEqual(["dev"]);
    // A rename here (prod → production) while another device added staging.
    expect(mergeEnvironments(["dev", "prod"], ["dev", "production"], ["dev", "prod", "staging"])).toEqual(["dev", "production", "staging"]);
  });
});
