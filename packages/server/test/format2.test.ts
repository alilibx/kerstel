import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { accessListHash, signAccessList, type AccessEntry, type AccessList, type SignedAccessList } from "../src/access-list";
import { newId, TIMING } from "../src/protocol";
import { Device, anonymous, blob, body, harness, vaultWithDevice, type Harness } from "./helpers";

/** What a format-2 client sends with every request. */
const V2 = { "kerstel-sync-format": "2", "kerstel-version": "0.6.0" };

let h: Harness;
beforeEach(() => {
  h = harness();
});
afterEach(() => h.close());

function entryOf(d: Device, role: "owner" | "machine" = "owner", grants?: AccessEntry["grants"]): AccessEntry {
  return role === "owner"
    ? { id: d.id, signPub: d.key.publicKey, encPub: d.encPub, role }
    : { id: d.id, signPub: d.key.publicKey, encPub: d.encPub, role, grants: grants ?? [] };
}

/** A vault's access list as the test knows it, to sign the next version from. */
class Chain {
  version = 0;
  hash: string | null = null;
  constructor(readonly vaultId: string) {}

  next(devices: AccessEntry[], signer: Device): SignedAccessList {
    const list: AccessList = { v: 1, version: this.version + 1, prev: this.hash, vaultId: this.vaultId, devices };
    return signAccessList(list, signer.id, signer.key.privateKey);
  }

  /** Call once the server accepted `signed`. */
  accept(signed: SignedAccessList): void {
    this.version = signed.version;
    this.hash = accessListHash(signed.body);
  }
}

async function createV2(owner: Device, chain: Chain): Promise<Response> {
  const accessList = chain.next([entryOf(owner)], owner);
  const res = await owner.call(
    "POST",
    "/v1/vaults",
    { vaultId: owner.vaultId, device: owner.input(), sealedKey: blob(80), format: 2, accessList, directory: blob(100) },
    V2,
  );
  if (res.status === 201) chain.accept(accessList);
  return res;
}

async function v2Vault(): Promise<{ owner: Device; chain: Chain }> {
  const owner = new Device(h, newId());
  const chain = new Chain(owner.vaultId);
  const res = await createV2(owner, chain);
  if (res.status !== 201) throw new Error(`create: ${res.status} ${await res.text()}`);
  return { owner, chain };
}

const v2 = (d: Device, method: string, path: string, payload?: unknown) => d.call(method, path, payload, V2);

async function createSlice(owner: Device, readers: Device[], id = newId()): Promise<string> {
  const res = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/slices`, {
    keyEpoch: 1,
    slices: [{ id, epoch: 1, sealedName: blob(40), sealedKeys: Object.fromEntries(readers.map((d) => [d.id, blob(80)])) }],
  });
  if (res.status !== 201) throw new Error(`slice: ${res.status} ${await res.text()}`);
  return id;
}

async function addDevice(owner: Device, chain: Chain, added: Device, devices: AccessEntry[], sliceKeys: Record<string, string>) {
  const accessList = chain.next(devices, owner);
  const res = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/devices`, {
    device: added.input(),
    epoch: 1,
    sealedKey: blob(80),
    accessList,
    sliceKeys,
  });
  if (res.status === 201) chain.accept(accessList);
  return res;
}

const record = (slice: string, extra: Record<string, unknown> = {}) => ({
  id: newId(),
  baseRev: 0,
  slice,
  sliceEpoch: 1,
  blob: blob(),
  ...extra,
});

describe("health", () => {
  test("lists the sync formats the server speaks", async () => {
    const res = await h.app.fetch(new Request("http://server/v1/health"), "10.0.0.1");
    expect((await body(res)).formats).toEqual([1, 2]);
  });
});

describe("creating a format-2 vault", () => {
  test("takes access list version 1, signed by the first device and naming it alone as owner", async () => {
    const { owner } = await v2Vault();
    expect(h.db.query("SELECT format FROM vaults").get()).toEqual({ format: 2 });
    const devices = await body(await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/devices`));
    expect(devices.devices[0]).toMatchObject({ version: "0.6.0", syncFormat: 2 });
  });

  test("refuses a list signed by another device, or one listing a stranger", async () => {
    const owner = new Device(h, newId());
    const stranger = new Device(h, newId());
    const chain = new Chain(owner.vaultId);
    const signedByStranger = chain.next([entryOf(owner)], stranger);
    const one = await owner.call(
      "POST",
      "/v1/vaults",
      { vaultId: owner.vaultId, device: owner.input(), sealedKey: blob(80), format: 2, accessList: signedByStranger, directory: blob() },
      V2,
    );
    expect(one.status).toBe(400);
    const listsStranger = chain.next([entryOf(owner), entryOf(stranger)], owner);
    const two = await owner.call(
      "POST",
      "/v1/vaults",
      { vaultId: owner.vaultId, device: owner.input(), sealedKey: blob(80), format: 2, accessList: listsStranger, directory: blob() },
      V2,
    );
    expect(two.status).toBe(400);
    expect(h.db.query("SELECT COUNT(*) AS n FROM vaults").get()).toEqual({ n: 0 });
  });

  test("a client that can't read format 2 is told to update", async () => {
    const { owner } = await v2Vault();
    const res = await owner.call("GET", `/v1/vaults/${owner.vaultId}/records?since=0`);
    expect(res.status).toBe(409);
    expect(await body(res)).toMatchObject({ error: "format_upgraded" });
  });
});

describe("slices, push and pull", () => {
  test("a slice's key must be sealed to exactly the owners", async () => {
    const { owner } = await v2Vault();
    const res = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/slices`, {
      keyEpoch: 1,
      slices: [{ id: newId(), epoch: 1, sealedName: blob(40), sealedKeys: {} }],
    });
    expect(res.status).toBe(409);
    const id = await createSlice(owner, [owner]);
    const again = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/slices`, {
      keyEpoch: 1,
      slices: [{ id, epoch: 1, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } }],
    });
    expect(again.status).toBe(409);
    expect((await body(again)).error).toBe("exists");
    const stale = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/slices`, {
      keyEpoch: 0,
      slices: [{ id: newId(), epoch: 1, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } }],
    });
    expect((await body(stale)).error).toBe("epoch_mismatch");
    const keys = await body(await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/keys`));
    expect(keys.slices.map((s: { id: string }) => s.id)).toEqual([id]);
    expect(keys.sealedKey).toEqual(expect.any(String));
  });

  test("records name their slice and epoch, deletions carry a blob, and pull returns both", async () => {
    const { owner } = await v2Vault();
    const slice = await createSlice(owner, [owner]);
    const live = record(slice);
    const gone = record(slice, { gone: true });
    const pushed = await body(await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [live, gone] }));
    expect(pushed.accepted).toHaveLength(2);
    const pulled = await body(await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/records?since=0`));
    expect(pulled.records.map((r: any) => [r.id, r.slice, r.sliceEpoch, r.gone])).toEqual([
      [live.id, slice, 1, false],
      [gone.id, slice, 1, true],
    ]);

    const noBlob = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [{ ...record(slice), blob: null }] });
    expect(noBlob.status).toBe(400);
    const stale = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(slice, { sliceEpoch: 2 })] });
    expect((await body(stale)).error).toBe("epoch_mismatch");
    const unknown = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(newId())] });
    expect(unknown.status).toBe(404);
    const other = await createSlice(owner, [owner]);
    const moved = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, {
      epoch: 1,
      records: [{ ...record(other), id: live.id, baseRev: pushed.accepted[0].rev }],
    });
    expect(moved.status).toBe(400);
  });

  test("old deletions are pruned like format-1 tombstones", async () => {
    const { owner } = await v2Vault();
    const slice = await createSlice(owner, [owner]);
    await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(slice, { gone: true }), record(slice)] });
    h.clock.t += 91 * 24 * 60 * 60_000;
    h.app.maintain();
    expect(h.db.query("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 1 });
  });
});

describe("devices and the access list", () => {
  test("adding a device brings the next list version and every slice key, and the new device reads them", async () => {
    const { owner, chain } = await v2Vault();
    const slice = await createSlice(owner, [owner]);
    const laptop = new Device(h, owner.vaultId);

    const missingKey = await addDevice(owner, chain, laptop, [entryOf(owner), entryOf(laptop)], {});
    expect(missingKey.status).toBe(409);
    // Most likely a slice another owner made meanwhile: the caller fetches the keys and tries again.
    expect((await body(missingKey)).error).toBe("vault_moved");
    const changesOthers = await addDevice(owner, chain, laptop, [{ ...entryOf(owner), encPub: laptop.encPub }, entryOf(laptop)], {
      [slice]: blob(80),
    });
    expect(changesOthers.status).toBe(400);

    const res = await addDevice(owner, chain, laptop, [entryOf(owner), entryOf(laptop)], { [slice]: blob(80) });
    expect(res.status).toBe(201);
    const keys = await body(await v2(laptop, "GET", `/v1/vaults/${owner.vaultId}/keys`));
    expect(keys.slices.map((s: { id: string }) => s.id)).toEqual([slice]);
    const lists = await body(await v2(laptop, "GET", `/v1/vaults/${owner.vaultId}/access-lists?since=1`));
    expect(lists.versions.map((v: SignedAccessList) => v.version)).toEqual([2]);

    // A new slice must now be sealed to both owners.
    const res2 = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/slices`, {
      keyEpoch: 1,
      slices: [{ id: newId(), epoch: 1, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } }],
    });
    expect(res2.status).toBe(409);
    await createSlice(owner, [owner, laptop]);
  });

  test("a machine pulls only its slices, writes only where it may, and holds no directory key", async () => {
    const { owner, chain } = await v2Vault();
    const prod = await createSlice(owner, [owner]);
    const dev = await createSlice(owner, [owner]);
    const other = await createSlice(owner, [owner]);
    const machine = new Device(h, owner.vaultId);
    const grants = [
      { slice: prod, access: "read" as const },
      { slice: dev, access: "write" as const },
    ];
    const res = await addDevice(owner, chain, machine, [entryOf(owner), entryOf(machine, "machine", grants)], {
      [prod]: blob(80),
      [dev]: blob(80),
    });
    expect(res.status).toBe(201);
    await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(prod), record(dev), record(other)] });

    const pulled = await body(await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/records?since=0`));
    expect(pulled.records.map((r: { slice: string }) => r.slice).sort()).toEqual([prod, dev].sort());
    expect((await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(prod)] })).status).toBe(403);
    expect((await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(dev)] })).status).toBe(200);
    const keys = await body(await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/keys`));
    expect(keys.sealedKey).toBeNull();
    expect(keys.slices).toHaveLength(2);
    expect((await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/directory`)).status).toBe(403);
    const slice = await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/slices`, {
      keyEpoch: 1,
      slices: [{ id: newId(), epoch: 1, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } }],
    });
    expect(slice.status).toBe(403);
  });

  test("a device leaving signs a list without itself", async () => {
    const { owner, chain } = await v2Vault();
    const laptop = new Device(h, owner.vaultId);
    await addDevice(owner, chain, laptop, [entryOf(owner), entryOf(laptop)], {});
    const path = `/v1/vaults/${owner.vaultId}/devices/${laptop.id}`;
    const keepsItself = chain.next([entryOf(owner), entryOf(laptop)], laptop);
    expect((await v2(laptop, "DELETE", path, { accessList: keepsItself })).status).toBe(400);
    const leaves = chain.next([entryOf(owner)], laptop);
    expect((await v2(laptop, "DELETE", path, { accessList: leaves })).status).toBe(204);
    chain.accept(leaves);
    const lists = await body(await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/access-lists?since=0`));
    expect(lists.versions.map((v: SignedAccessList) => v.version)).toEqual([1, 2, 3]);
  });
});

describe("owner-only changes", () => {
  test("a machine can neither delete the vault nor open, read or close a pairing", async () => {
    const { owner, chain } = await v2Vault();
    const machine = new Device(h, owner.vaultId);
    expect((await addDevice(owner, chain, machine, [entryOf(owner), entryOf(machine, "machine")], {})).status).toBe(201);
    const pairingId = newId();
    const base = `/v1/vaults/${owner.vaultId}`;
    expect((await v2(machine, "POST", `${base}/pairings`, { pairingId })).status).toBe(403);
    expect((await v2(owner, "POST", `${base}/pairings`, { pairingId })).status).toBe(201);
    expect((await v2(machine, "GET", `${base}/pairings/${pairingId}`)).status).toBe(403);
    expect((await v2(machine, "DELETE", `${base}/pairings/${pairingId}`)).status).toBe(403);
    expect((await v2(machine, "DELETE", base)).status).toBe(403);
    expect(h.db.query("SELECT COUNT(*) AS n FROM vaults").get()).toEqual({ n: 1 });
    expect((await v2(owner, "DELETE", base)).status).toBe(204);
  });

  test("a list signed against an older version is told the vault moved, so the caller can retry", async () => {
    const { owner, chain } = await v2Vault();
    const laptop = new Device(h, owner.vaultId);
    const phone = new Device(h, owner.vaultId);
    // Both lists follow version 1: the second to arrive is stale.
    const first = chain.next([entryOf(owner), entryOf(laptop)], owner);
    const second = chain.next([entryOf(owner), entryOf(phone)], owner);
    const add = (d: Device, accessList: SignedAccessList) =>
      v2(owner, "POST", `/v1/vaults/${owner.vaultId}/devices`, { device: d.input(), epoch: 1, sealedKey: blob(80), accessList, sliceKeys: {} });
    expect((await add(laptop, first)).status).toBe(201);
    const stale = await add(phone, second);
    expect(stale.status).toBe(409);
    expect((await body(stale)).error).toBe("vault_moved");
  });
});

describe("the directory", () => {
  test("is written with compare-and-swap", async () => {
    const { owner } = await v2Vault();
    const path = `/v1/vaults/${owner.vaultId}/directory`;
    expect(await body(await v2(owner, "GET", path))).toMatchObject({ rev: 1 });
    expect((await body(await v2(owner, "PUT", path, { baseRev: 1, blob: blob() }))).rev).toBe(2);
    const stale = await v2(owner, "PUT", path, { baseRev: 1, blob: blob() });
    expect((await body(stale)).error).toBe("vault_moved");
  });
});

describe("rotation and upgrade", () => {
  test("a format-1 vault upgrades only once every device speaks format 2", async () => {
    const owner = await vaultWithDevice(h);
    const laptop = new Device(h, owner.vaultId);
    await owner.call("POST", `/v1/vaults/${owner.vaultId}/devices`, { device: laptop.input(), epoch: 1, sealedKey: blob(80) });
    await owner.call("POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [{ id: newId(), baseRev: 0, blob: blob() }] });

    const chain = new Chain(owner.vaultId);
    const slice = newId();
    const upgrade = () => {
      const accessList = chain.next([entryOf(owner), entryOf(laptop)], owner);
      return {
        accessList,
        body: {
          format: 2,
          epoch: 2,
          baseRevision: 1,
          removeDevices: [],
          sealedKeys: { [owner.id]: blob(80), [laptop.id]: blob(80) },
          sealedNames: { [owner.id]: blob(40), [laptop.id]: blob(40) },
          slices: [{ id: slice, epoch: 1, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80), [laptop.id]: blob(80) } }],
          records: [{ id: newId(), slice, blob: blob() }],
          accessList,
          directory: blob(),
          directoryRev: 0,
          upgradeProof: blob(32),
        },
      };
    };

    // The laptop has never said which formats it speaks.
    const early = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/epochs`, upgrade().body);
    expect((await body(early)).error).toBe("devices_outdated");

    await v2(laptop, "GET", `/v1/vaults/${owner.vaultId}/keys`);
    const { body: unproven } = upgrade();
    delete (unproven as Record<string, unknown>).upgradeProof;
    expect((await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/epochs`, unproven)).status).toBe(400);
    const { body: request, accessList } = upgrade();
    const res = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/epochs`, request);
    expect(res.status).toBe(200);
    chain.accept(accessList);
    // Kept for the devices still on format 1, which check it with the old key.
    const keys = await body(await v2(laptop, "GET", `/v1/vaults/${owner.vaultId}/keys`));
    expect(keys.upgradeProof).toBe(request.upgradeProof);
    expect(h.db.query("SELECT format, epoch FROM vaults").get()).toEqual({ format: 2, epoch: 2 });
    const pulled = await body(await v2(laptop, "GET", `/v1/vaults/${owner.vaultId}/records?since=0&full=1`));
    expect(pulled.records).toHaveLength(1);
    expect(pulled.records[0]).toMatchObject({ slice, sliceEpoch: 1 });
  });

  test("a rotation that removes a device gives every slice a new epoch, and its keys go", async () => {
    const { owner, chain } = await v2Vault();
    const laptop = new Device(h, owner.vaultId);
    const slice = await createSlice(owner, [owner]);
    await addDevice(owner, chain, laptop, [entryOf(owner), entryOf(laptop)], { [slice]: blob(80) });
    await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(slice)] });

    const rotation = (epoch: number) => {
      const accessList = chain.next([entryOf(owner)], owner);
      return {
        accessList,
        body: {
          format: 2,
          epoch: 2,
          baseRevision: 1,
          removeDevices: [laptop.id],
          sealedKeys: { [owner.id]: blob(80) },
          sealedNames: { [owner.id]: blob(40) },
          slices: [{ id: slice, epoch, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } }],
          records: [{ id: newId(), slice, blob: blob() }],
          accessList,
          directory: blob(),
          directoryRev: 1,
        },
      };
    };
    const sameEpoch = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/epochs`, rotation(1).body);
    expect((await body(sameEpoch)).error).toBe("epoch_mismatch");
    const { body: request, accessList } = rotation(2);
    expect((await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/epochs`, request)).status).toBe(200);
    chain.accept(accessList);
    expect(h.db.query("SELECT COUNT(*) AS n FROM slice_keys").get()).toEqual({ n: 1 });
    expect(h.db.query("SELECT epoch FROM slices").get()).toEqual({ epoch: 2 });
    expect((await v2(laptop, "GET", `/v1/vaults/${owner.vaultId}/keys`)).status).toBe(401);
  });

  test("a rotation must cover every slice and the directory revision it merged", async () => {
    const { owner, chain } = await v2Vault();
    const kept = await createSlice(owner, [owner]);
    const other = await createSlice(owner, [owner]);
    const extra = newId();
    const rotation = (slices: string[], directoryRev: number) => ({
      format: 2,
      epoch: 2,
      baseRevision: 0,
      removeDevices: [],
      sealedKeys: { [owner.id]: blob(80) },
      sealedNames: { [owner.id]: blob(40) },
      slices: slices.map((id) => ({ id, epoch: id === extra ? 1 : 2, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } })),
      records: [],
      accessList: chain.next([entryOf(owner)], owner),
      directory: blob(),
      directoryRev,
    });
    const path = `/v1/vaults/${owner.vaultId}/epochs`;

    // A slice created after the rotating device read the list would be dropped.
    expect((await body(await v2(owner, "POST", path, rotation([kept], 1)))).error).toBe("vault_moved");
    // A slice the vault doesn't have is not the rotation's to add.
    expect((await body(await v2(owner, "POST", path, rotation([kept, other, extra], 1)))).error).toBe("bad_request");
    // Another device wrote the directory since this one merged it.
    expect((await v2(owner, "PUT", `/v1/vaults/${owner.vaultId}/directory`, { baseRev: 1, blob: blob() })).status).toBe(200);
    expect((await body(await v2(owner, "POST", path, rotation([kept, other], 1)))).error).toBe("vault_moved");

    const ok = rotation([kept, other], 2);
    expect((await v2(owner, "POST", path, ok)).status).toBe(200);
    chain.accept(ok.accessList);
    expect(h.db.query("SELECT rev FROM directories").get()).toEqual({ rev: 3 });
  });

  test("a format-1 rotation of a format-2 vault is refused", async () => {
    const { owner } = await v2Vault();
    const res = await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/epochs`, {
      epoch: 2,
      baseRevision: 0,
      removeDevices: [],
      sealedKeys: { [owner.id]: blob(80) },
      sealedNames: { [owner.id]: blob(40) },
      records: [],
    });
    expect(res.status).toBe(400);
  });
});

describe("machines", () => {
  type Grants = NonNullable<AccessEntry["grants"]>;
  const machineEntry = (d: Device, grants: Grants, extra: Partial<AccessEntry> = {}): AccessEntry => ({ ...entryOf(d, "machine", grants), ...extra });

  /** An owner, a machine granted `grants`, and the slices `prod`, `dev` and `other`, each holding one record. */
  async function vaultWithMachine(grants: (slices: { prod: string; dev: string }) => Grants) {
    const { owner, chain } = await v2Vault();
    const prod = await createSlice(owner, [owner]);
    const dev = await createSlice(owner, [owner]);
    const other = await createSlice(owner, [owner]);
    const machine = new Device(h, owner.vaultId);
    const g = grants({ prod, dev });
    const res = await addDevice(owner, chain, machine, [entryOf(owner), machineEntry(machine, g)], Object.fromEntries(g.map((x) => [x.slice, blob(80)])));
    if (res.status !== 201) throw new Error(`add: ${res.status} ${await res.text()}`);
    const pushed = await body(
      await v2(owner, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(prod), record(dev), record(other)] }),
    );
    return { owner, chain, machine, prod, dev, other, head: pushed.head as number };
  }

  const headOf = () => (h.db.query("SELECT head FROM vaults").get() as { head: number }).head;
  const change = (owner: Device, payload: Record<string, unknown>) =>
    v2(owner, "POST", `/v1/vaults/${owner.vaultId}/access-lists`, { baseRevision: headOf(), ...payload });
  const rotateSlices = (owner: Device, payload: unknown) => v2(owner, "POST", `/v1/vaults/${owner.vaultId}/slice-epochs`, payload);
  const keysOf = async (d: Device) => (await body(await v2(d, "GET", `/v1/vaults/${d.vaultId}/keys`))).slices.map((s: { id: string }) => s.id).sort();

  test("a grant brings the next list and the key of each slice the machine now reads, and nothing else", async () => {
    const { owner, chain, machine, prod, dev } = await vaultWithMachine(({ prod }) => [{ slice: prod, access: "read" }]);
    const granted = [
      { slice: prod, access: "read" as const },
      { slice: dev, access: "write" as const },
    ];
    const next = () => chain.next([entryOf(owner), machineEntry(machine, granted)], owner);

    // Without dev's key, or with a key it already reads, the machine couldn't read what it was granted.
    expect((await body(await change(owner, { accessList: next(), sliceKeys: {} }))).error).toBe("vault_moved");
    expect((await body(await change(owner, { accessList: next(), sliceKeys: { [machine.id]: { [prod]: blob(80), [dev]: blob(80) } } }))).error).toBe(
      "vault_moved",
    );
    const accessList = next();
    expect((await change(owner, { accessList, sliceKeys: { [machine.id]: { [dev]: blob(80) } } })).status).toBe(200);
    chain.accept(accessList);
    expect(await keysOf(machine)).toEqual([prod, dev].sort());
    expect((await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(dev)] })).status).toBe(200);
  });

  test("only machines change: an owner's entry, a device's keys, and read access taken away are refused", async () => {
    const { owner, chain, machine, prod, dev } = await vaultWithMachine(({ prod, dev }) => [
      { slice: prod, access: "read" },
      { slice: dev, access: "read" },
    ]);
    const bad = async (devices: AccessEntry[]) => body(await change(owner, { accessList: chain.next(devices, owner), sliceKeys: {} }));
    const keep = machineEntry(machine, [
      { slice: prod, access: "read" },
      { slice: dev, access: "read" },
    ]);

    expect((await bad([{ ...entryOf(owner), signPub: machine.key.publicKey }, keep])).message).toContain("keys or role");
    expect((await bad([entryOf(owner), { ...keep, role: "owner", grants: undefined }])).message).toContain("keys or role");
    expect((await bad([entryOf(owner)])).message).toContain("keep the vault's devices");
    expect((await bad([entryOf(owner), machineEntry(machine, [{ slice: prod, access: "read" }])])).message).toContain("POST /slice-epochs");
    expect((await bad([entryOf(owner), machineEntry(machine, [...keep.grants!, { slice: newId(), access: "read" }])])).message).toContain(
      "does not have",
    );
    // A machine may not change the list at all.
    const own = await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/access-lists`, {
      accessList: chain.next([entryOf(owner), keep], owner),
      sliceKeys: {},
      baseRevision: headOf(),
    });
    expect(own.status).toBe(403);
    expect(h.db.query("SELECT MAX(version) AS v FROM access_lists").get()).toEqual({ v: 2 });
  });

  test("a machine past its end time is refused, and an owner can extend it", async () => {
    const { owner, chain, machine, prod } = await vaultWithMachine(({ prod }) => [{ slice: prod, access: "read" }]);
    const grants = [{ slice: prod, access: "read" as const }];
    const until = (expiresAt: number) => {
      const accessList = chain.next([entryOf(owner), machineEntry(machine, grants, { expiresAt })], owner);
      return { accessList, sliceKeys: {} };
    };
    const first = until(h.clock.t + 60_000);
    expect((await change(owner, first)).status).toBe(200);
    chain.accept(first.accessList);
    expect((await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/records?since=0`)).status).toBe(200);

    h.clock.t += 120_000;
    const refused = await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/records?since=0`);
    expect(refused.status).toBe(403);
    expect((await body(refused)).error).toBe("machine_expired");
    // It was still seen, so its owner can tell it's trying.
    expect(h.db.query("SELECT last_seen FROM devices WHERE id = ?").get(machine.id)).toEqual({ last_seen: h.clock.t });

    const extended = until(h.clock.t + 60_000);
    expect((await change(owner, extended)).status).toBe(200);
    chain.accept(extended.accessList);
    expect((await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/records?since=0`)).status).toBe(200);
  });

  test("taking write away keeps the keys, and the records the machine signed are re-signed all or nothing", async () => {
    const { owner, chain, machine, prod, dev } = await vaultWithMachine(({ prod, dev }) => [
      { slice: prod, access: "read" },
      { slice: dev, access: "write" },
    ]);
    const written = record(dev);
    const pushed = await body(await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [written] }));
    const rev = pushed.accepted[0].rev as number;
    const readOnly = machineEntry(machine, [
      { slice: prod, access: "read" },
      { slice: dev, access: "read" },
    ]);
    const resigned = (baseRev: number) => [{ id: written.id, baseRev, slice: dev, sliceEpoch: 1, blob: blob() }];

    const stale = await change(owner, { accessList: chain.next([entryOf(owner), readOnly], owner), sliceKeys: {}, records: resigned(rev - 1) });
    expect((await body(stale)).error).toBe("vault_moved");
    // The machine pushed after the owner read the vault: its record wouldn't be re-signed.
    const unseen = await change(owner, {
      accessList: chain.next([entryOf(owner), readOnly], owner),
      sliceKeys: {},
      records: resigned(rev),
      baseRevision: rev - 1,
    });
    expect((await body(unseen)).error).toBe("vault_moved");
    expect(h.db.query("SELECT MAX(version) AS v FROM access_lists").get()).toEqual({ v: 2 });

    const accessList = chain.next([entryOf(owner), readOnly], owner);
    const res = await change(owner, { accessList, sliceKeys: {}, records: resigned(rev) });
    expect(res.status).toBe(200);
    chain.accept(accessList);
    expect((await body(res)).head).toBe(rev + 1);
    expect(h.db.query("SELECT rev FROM records WHERE id = ?").get(written.id)).toEqual({ rev: rev + 1 });
    expect(await keysOf(machine)).toEqual([prod, dev].sort());
    expect((await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [record(dev)] })).status).toBe(403);
  });

  test("removing a machine replaces the keys of exactly the slices it could read", async () => {
    const { owner, chain, machine, prod, dev, other, head } = await vaultWithMachine(({ prod, dev }) => [
      { slice: prod, access: "read" },
      { slice: dev, access: "write" },
    ]);
    const request = (slices: string[], baseRevision = head) => {
      const accessList = chain.next([entryOf(owner)], owner);
      return {
        accessList,
        baseRevision,
        removeDevices: [machine.id],
        slices: slices.map((id) => ({ id, epoch: 2, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80) } })),
        records: slices.map((slice) => ({ id: newId(), slice, blob: blob() })),
      };
    };

    expect((await body(await rotateSlices(owner, request([prod])))).message).toContain("exactly the slices");
    expect((await body(await rotateSlices(owner, request([prod, dev, other])))).message).toContain("exactly the slices");
    expect((await body(await rotateSlices(owner, request([prod, dev], head - 1)))).error).toBe("vault_moved");

    const ok = request([prod, dev]);
    const res = await rotateSlices(owner, ok);
    expect(res.status).toBe(200);
    chain.accept(ok.accessList);
    expect((await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/keys`)).status).toBe(401);
    const epochs = Object.fromEntries(h.db.query<{ id: string; epoch: number }, []>("SELECT id, epoch FROM slices").all().map((s) => [s.id, s.epoch]));
    expect(epochs).toEqual({ [prod]: 2, [dev]: 2, [other]: 1 });
    // Every record in those slices is the owner's new copy; the other slice's record stays.
    const rows = h.db.query<{ id: string; slice_id: string }, []>("SELECT id, slice_id FROM records ORDER BY rev").all();
    expect(rows.filter((r) => r.slice_id !== other).map((r) => r.id).sort()).toEqual(ok.records.map((r) => r.id).sort());
    expect(rows.filter((r) => r.slice_id === other)).toHaveLength(1);
    // The vault's epoch and the directory key stay; every device pulls in full.
    const after = (await body(res)).head as number;
    expect(h.db.query("SELECT epoch, pruned_rev FROM vaults").get()).toEqual({ epoch: 1, pruned_rev: after });
    // Even a device already at the old head learns its record IDs went.
    const behind = await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/records?since=${head}`);
    expect((await body(behind)).error).toBe("full_pull_required");
    expect((await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/records?since=${after}`)).status).toBe(200);
  });

  test("revoking one grant rotates only that slice, and an owner can't be removed this way", async () => {
    const { owner, chain, machine, prod, dev, head } = await vaultWithMachine(({ prod, dev }) => [
      { slice: prod, access: "read" },
      { slice: dev, access: "read" },
    ]);
    const laptop = new Device(h, owner.vaultId);
    const slices = h.db.query<{ id: string }, []>("SELECT id FROM slices").all().map((s) => s.id);
    const keep = machineEntry(machine, [
      { slice: prod, access: "read" },
      { slice: dev, access: "read" },
    ]);
    expect((await addDevice(owner, chain, laptop, [entryOf(owner), keep, entryOf(laptop)], Object.fromEntries(slices.map((s) => [s, blob(80)])))).status).toBe(
      201,
    );
    const ownerGone = await rotateSlices(owner, {
      accessList: chain.next([entryOf(owner), keep], owner),
      baseRevision: head,
      removeDevices: [laptop.id],
      slices: [],
      records: [],
    });
    expect((await body(ownerGone)).message).toContain("POST /epochs");

    const accessList = chain.next([entryOf(owner), machineEntry(machine, [{ slice: prod, access: "read" }]), entryOf(laptop)], owner);
    const res = await rotateSlices(owner, {
      accessList,
      baseRevision: head,
      removeDevices: [],
      slices: [{ id: dev, epoch: 2, sealedName: blob(40), sealedKeys: { [owner.id]: blob(80), [laptop.id]: blob(80) } }],
      records: [{ id: newId(), slice: dev, blob: blob() }],
    });
    expect(res.status).toBe(200);
    chain.accept(accessList);
    expect(await keysOf(machine)).toEqual([prod]);
    const pulled = await body(await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/records?since=0&full=1`));
    expect(pulled.records.map((r: { slice: string }) => r.slice)).toEqual([prod]);
  });

  test("a machine with no grants left can still be removed, and nobody pulls in full for it", async () => {
    const { owner, chain, machine, head } = await vaultWithMachine(() => []);
    const accessList = chain.next([entryOf(owner)], owner);
    const res = await rotateSlices(owner, { accessList, baseRevision: head, removeDevices: [machine.id], slices: [], records: [] });
    expect(res.status).toBe(200);
    chain.accept(accessList);
    expect(h.db.query("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 1 });
    expect(h.db.query("SELECT head, pruned_rev FROM vaults").get()).toEqual({ head, pruned_rev: 0 });
  });

  test("a change may not take the vault past its size limit", async () => {
    const { owner, chain, machine, dev } = await vaultWithMachine(({ dev }) => [{ slice: dev, access: "write" }]);
    const written = record(dev);
    const pushed = await body(await v2(machine, "POST", `/v1/vaults/${owner.vaultId}/records`, { epoch: 1, records: [written] }));
    // The other three records fill the vault to 30 KiB short of its limit.
    h.db.query("UPDATE records SET size = ? WHERE id != ?").run(Math.floor((8 * 1024 * 1024 - 30 * 1024) / 3), written.id);
    const resign = (bytes: number) =>
      change(owner, {
        accessList: chain.next([entryOf(owner), machineEntry(machine, [{ slice: dev, access: "read" }])], owner),
        sliceKeys: {},
        records: [{ id: written.id, baseRev: pushed.accepted[0].rev, slice: dev, sliceEpoch: 1, blob: blob(bytes) }],
      });
    expect((await body(await resign(60 * 1024))).error).toBe("vault_full");
    expect((await resign(1024)).status).toBe(200);
  });

  test("a machine can't list the vault's devices", async () => {
    const { owner, machine, prod } = await vaultWithMachine(({ prod }) => [{ slice: prod, access: "read" }]);
    expect(prod).toBeDefined();
    expect((await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/devices`)).status).toBe(403);
    expect((await v2(owner, "GET", `/v1/vaults/${owner.vaultId}/devices`)).status).toBe(200);
  });

  test("a machine joins with slice keys and no directory key; an owner still needs one, and so does a format-1 vault", async () => {
    const { owner, chain } = await v2Vault();
    const prod = await createSlice(owner, [owner]);
    const machine = new Device(h, owner.vaultId);
    const grants: Grants = [{ slice: prod, access: "read" }];
    const add = (added: Device, devices: AccessEntry[], sliceKeys: Record<string, string>) => {
      const accessList = chain.next(devices, owner);
      return { accessList, res: v2(owner, "POST", `/v1/vaults/${owner.vaultId}/devices`, { device: added.input(), epoch: 1, accessList, sliceKeys }) };
    };

    const laptop = new Device(h, owner.vaultId);
    const ownerTry = add(laptop, [entryOf(owner), entryOf(laptop)], {});
    const refused = await ownerTry.res;
    expect(refused.status).toBe(400);
    expect((await body(refused)).message).toContain("directory key");

    const machineTry = add(machine, [entryOf(owner), machineEntry(machine, grants)], { [prod]: blob(80) });
    expect((await machineTry.res).status).toBe(201);
    chain.accept(machineTry.accessList);
    expect(await keysOf(machine)).toEqual([prod]);
    expect((await v2(machine, "GET", `/v1/vaults/${owner.vaultId}/keys`)).status).toBe(200);
    expect(h.db.query("SELECT COUNT(*) AS n FROM sealed_keys WHERE device_id = ?").get(machine.id)).toEqual({ n: 0 });

    const v1 = await vaultWithDevice(h);
    const res = await v1.call("POST", `/v1/vaults/${v1.vaultId}/devices`, { device: new Device(h, v1.vaultId).input(), epoch: 1 });
    expect(res.status).toBe(400);
    expect((await body(res)).message).toBe("sealedKey is required.");
  });

  test("a pairing slot for a machine may stay open up to a day", async () => {
    const { owner } = await v2Vault();
    const base = `/v1/vaults/${owner.vaultId}`;
    for (const validMs of [59_999, TIMING.pairingMaxTtlMs + 1, "8h"]) {
      expect((await v2(owner, "POST", `${base}/pairings`, { pairingId: newId(), validMs })).status).toBe(400);
    }
    const pairingId = newId();
    expect((await v2(owner, "POST", `${base}/pairings`, { pairingId, validMs: 8 * 3_600_000 })).status).toBe(201);
    h.clock.t += TIMING.pairingTtlMs + 1;
    expect(await body(await anonymous(h, "GET", `/v1/pairings/${pairingId}`))).toEqual({ state: "waiting" });
    h.clock.t += 8 * 3_600_000;
    expect((await anonymous(h, "GET", `/v1/pairings/${pairingId}`)).status).toBe(404);
  });
});
