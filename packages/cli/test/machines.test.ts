import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../server/src/app";
import { openDatabase } from "../../server/src/db";
import { envCommand } from "../src/commands/env";
import { getCommand } from "../src/commands/secrets";
import { uninstallCommand } from "../src/commands/uninstall";
import { runCommand } from "../src/commands/run";
import { LineDecoder, PROTOCOL_VERSION, encodeMessage, type Response } from "../src/daemon/protocol";
import { MACHINE_JOIN_SCRIPT, sshMachineJoin } from "../src/sync/remote";
import { vaultData } from "../src/tui/data";
import { createConnection } from "node:net";
import { bootDaemon, cleanupDaemons } from "./helpers/boot-daemon";
import { machineCommand } from "../src/commands/machine";
import { clientFor, contextFor, syncCommand } from "../src/commands/sync";
import type { CliContext } from "../src/context";
import { chooseEnvironment, environmentFor } from "../src/environment";
import { newPairingSecret, pairingIdOf } from "../src/sync/crypto";
import { sealRecord } from "../src/sync/format2";
import type { Fetch } from "../src/sync/http";
import { encodeJoinValue, parseJoinValue } from "../src/sync/join-value";
import { takeSyncNotice } from "../src/sync/background";
import { emptyReport } from "../src/sync/engine";
import { machineAccess, machineRefusal, parseExpiry, parseGrants, pendingJoins, removeExpiredMachines, savePendingJoins } from "../src/sync/machine";
import { SYNC_META, loadSync, setFullPull } from "../src/sync/state";
import type { SyncTimer } from "../src/sync/timer";
import { generateDataKey } from "../src/vault/crypto";
import { openVault, type Vault } from "../src/vault/store";
import { captureLog } from "./helpers/capture-log";
import { isolateEnv, restoreEnv } from "./helpers/isolate-env";

/**
 * Machines, end to end against an in-process server: environments and
 * machines spec §8, plan docs/superpowers/plans/2026-12-21-machines.md (C2).
 */

const SERVER = "http://127.0.0.1:8787";
const dirs: string[] = [];
afterEach(async () => {
  await cleanupDaemons();
  restoreEnv();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function server() {
  const clock = { t: Date.now() };
  const db = openDatabase(":memory:");
  const app = createApp({ db, version: "test", now: () => clock.t });
  return { clock, db, fetch: (async (request) => app.fetch(request, "127.0.0.1")) as Fetch };
}
type Server = ReturnType<typeof server>;

const timer: SyncTimer = { status: () => ({ state: "installed", kind: "launchd", current: true }), ensure: () => "unchanged", remove: () => true };

function device() {
  const home = isolateEnv({ prefix: "machines" });
  dirs.push(home);
  const file = join(home, "vault.db");
  const key = generateDataKey();
  const open = (): Vault => openVault(key, file);
  return {
    key,
    home,
    context: async () => ({ vault: open(), dataKey: key }) as unknown as CliContext,
    with<T>(use: (vault: Vault) => T): T {
      const v = open();
      try {
        return use(v);
      } finally {
        v.close();
      }
    },
  };
}
type Device = ReturnType<typeof device>;

const tick = (s: Server) => () => (s.clock.t += 1);
const sleeper = (s: Server) => async () => {
  s.clock.t += 3_000;
  await Bun.sleep(1);
};
const deps = (s: Server, d: Device, extra: Record<string, unknown> = {}) => ({
  fetch: s.fetch,
  context: d.context,
  interactive: false,
  now: tick(s),
  sleep: sleeper(s),
  clipboard: () => false,
  timer,
  ...extra,
});

const DB = { scope: "app", key: "DATABASE_URL" };
const PORT = { scope: "app", key: "PORT" };
const OTHER = { scope: "billing", key: "STRIPE_KEY" };

async function sync(d: Device, s: Server, args: string[] = [], name = "device"): Promise<{ code: number; out: string }> {
  const log = captureLog();
  try {
    return { code: await syncCommand(args, deps(s, d, { deviceName: name })), out: log.text() };
  } finally {
    log.restore();
  }
}

/** One of your devices: dev and prod, a per-environment DATABASE_URL, a shared PORT, and another project. */
async function owner(s: Server): Promise<Device> {
  const a = device();
  a.with((v) => {
    v.addEnvironment("dev");
    v.addEnvironment("prod");
    v.setSecret(DB, "postgres://dev-canary", "dev");
    v.setSecret(DB, "postgres://prod-canary", "prod");
    v.setSecret(PORT, "3000");
    v.setSecret(OTHER, "sk-billing-canary", "prod");
  });
  expect((await sync(a, s, ["setup", SERVER, "--yes"], "laptop")).code).toBe(0);
  return a;
}

/** `machine add` on `a` and `machine join` on `m`, side by side. */
async function addMachine(a: Device, m: Device, s: Server, args: string[]): Promise<{ codes: number[]; out: string }> {
  const log = captureLog();
  try {
    const adding = machineCommand(["add", ...args], deps(s, a));
    let value: string | undefined;
    for (let i = 0; i < 500 && !value; i += 1) {
      await Bun.sleep(1);
      value = log.text().match(/ks1-[A-Za-z0-9_-]+/)?.[0];
    }
    const joining = machineCommand(["join", value!], deps(s, m, { deviceName: "hostname-of-the-box" }));
    return { codes: await Promise.all([adding, joining]), out: log.text() };
  } finally {
    log.restore();
  }
}

describe("adding and joining", () => {
  test("a machine gets exactly its grant and its project's shared values, and nothing else, not even ciphertext", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    const { codes, out } = await addMachine(a, m, s, ["prod-1", "--grant", "app:prod"]);
    expect(codes).toEqual([0, 0]);
    for (const canary of ["dev-canary", "prod-canary", "billing-canary"]) expect(out).not.toContain(canary);
    expect(out).toContain("Added prod-1");
    expect(out).toContain("This machine can read app in prod (2 keys).");
    expect(out).toContain("Apps here use prod.");

    expect(m.with((v) => v.listEnvironments())).toEqual(["prod"]);
    expect(m.with((v) => [v.getSecret(DB, "prod"), v.getSecret(PORT), v.getSecret(DB, "dev"), v.getSecret(OTHER, "prod")])).toEqual([
      "postgres://prod-canary",
      "3000",
      null,
      null,
    ]);
    // The server sealed the machine two slice keys: app:prod and app:*. No directory key.
    const machineId = m.with((v) => loadSync(v, m.key)!.deviceId);
    expect(s.db.query("SELECT COUNT(*) AS n FROM slice_keys WHERE device_id = ?").get(machineId)).toEqual({ n: 2 });
    expect(s.db.query("SELECT COUNT(*) AS n FROM sealed_keys WHERE device_id = ?").get(machineId)).toEqual({ n: 0 });
    expect(m.with((v) => machineAccess(v, m.key))).toEqual({ grants: ["app:prod"], expiresAt: null, noReveal: false });
    expect(a.with((v) => machineAccess(v, a.key))).toBeNull();
    // Code on the machine runs in prod without anyone picking it.
    expect(m.with((v) => environmentFor(v, { cwd: null, env: {} }))).toEqual({ ok: true, environment: "prod", source: "machine" });

    // A later sync on the machine pulls a new prod value, and still not dev's.
    a.with((v) => {
      v.setSecret(DB, "postgres://prod-2", "prod");
      v.setSecret(DB, "postgres://dev-2", "dev");
    });
    expect((await sync(a, s)).code).toBe(0);
    expect((await sync(m, s)).code).toBe(0);
    expect(m.with((v) => [v.getSecret(DB, "prod"), v.getSecret(DB, "dev")])).toEqual(["postgres://prod-2", null]);
  });

  test("ls, show and sync devices name the machine, its grant and its keys, never a value", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod", "--expires", "8h", "--no-reveal"])).codes).toEqual([0, 0]);
    const log = captureLog();
    try {
      expect(await machineCommand(["ls"], deps(s, a))).toBe(0);
      expect(await machineCommand(["show", "prod-1"], deps(s, a))).toBe(0);
      expect(await machineCommand(["ls", "--json"], deps(s, a))).toBe(0);
      expect(await syncCommand(["devices"], deps(s, a))).toBe(0);
    } finally {
      log.restore();
    }
    const out = log.text();
    expect(out).toContain("prod-1  app:prod");
    expect(out).toContain("prod-1  app:prod  ends ");
    expect(out).toContain("no reveal");
    expect(out).toContain("Kerstel there won't print a value. Apps still get theirs.");
    expect(out).toContain("app:prod: 2 keys: DATABASE_URL, PORT");
    expect(out).toMatch(/prod-1 \(Linux|prod-1 \(macOS|prod-1 \(/);
    expect(out).toContain("machine");
    const json = JSON.parse(out.split("\n").find((l) => l.startsWith("[{"))!);
    expect(json[0]).toMatchObject({ name: "prod-1", grants: [{ project: "app", environment: "prod", access: "read" }], noReveal: true, joined: true });
    expect(out).not.toContain("canary");
  });

  test("a join completes on the next sync of the device that ran machine add", async () => {
    const s = server();
    const a = await owner(s);
    // As if `machine add` stopped waiting: the slot is open and the join kept on this device.
    const secret = newPairingSecret();
    const pairingId = pairingIdOf(secret);
    const config = a.with((v) => loadSync(v, a.key)!);
    await clientFor(config, { fetch: s.fetch, now: tick(s) }).openPairing(pairingId);
    a.with((v) =>
      savePendingJoins(v, a.key, [
        { pairingId, secret: secret.toString("base64url"), name: "late-box", grants: [{ scope: "app", environment: "dev", access: "read" }], until: Date.now() + 600_000 },
      ]),
    );
    const value = encodeJoinValue({ urls: [SERVER], pin: null, secret, machine: true });
    const m = device();
    const log = captureLog();
    try {
      const joining = machineCommand(["join", value], deps(s, m, { deviceName: "late-box" }));
      for (let i = 0; i < 500; i += 1) {
        await Bun.sleep(1);
        if ((s.db.query("SELECT payload FROM pairings").get() as { payload: string | null }).payload) break;
      }
      expect(await syncCommand([], deps(s, a))).toBe(0);
      expect(await joining).toBe(0);
    } finally {
      log.restore();
    }
    expect(log.text()).toContain("Added the machine late-box.");
    expect(a.with((v) => pendingJoins(v, a.key))).toEqual([]);
    expect(m.with((v) => [v.listEnvironments(), v.getSecret(DB, "dev"), v.getSecret(DB, "prod")])).toEqual([["dev"], "postgres://dev-canary", null]);
  });

  test("a machine value only joins as a machine, and a machine joins only from an empty vault", async () => {
    const s = server();
    const a = await owner(s);
    const value = encodeJoinValue({ urls: [SERVER], pin: null, secret: newPairingSecret(), machine: true });
    expect(parseJoinValue(value)).toMatchObject({ machine: true });
    const b = device();
    const log = captureLog();
    try {
      expect(await syncCommand(["join", value], deps(s, b))).toBe(2);
      expect(await machineCommand(["join", encodeJoinValue({ urls: [SERVER], pin: null, secret: newPairingSecret() })], deps(s, b))).toBe(2);
      b.with((v) => v.setSecret(PORT, "1"));
      expect(await machineCommand(["join", value], deps(s, b))).toBe(1);
      expect(await machineCommand(["join", "-"], deps(s, b, { stdin: async () => `${value}\n` }))).toBe(1);
    } finally {
      log.restore();
    }
    expect(log.text()).toContain("That join value is for a machine. On the machine, run: ");
    expect(log.text()).toContain("That join value is for one of your own devices");
    expect(log.text()).toContain("a machine's vault holds only what it was granted");
    expect(a).toBeDefined();
  });

  test("sync remove-device removes a machine: the server refuses it, and your devices keep syncing", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod"])).codes).toEqual([0, 0]);
    const removed = await sync(a, s, ["remove-device", "prod-1"]);
    expect(removed.code).toBe(0);
    expect(removed.out).not.toContain("canary");
    const after = await sync(m, s);
    expect(after.code).not.toBe(0);
    a.with((v) => v.setSecret(DB, "postgres://prod-3", "prod"));
    expect((await sync(a, s)).code).toBe(0);
  });
});

describe("review fixes", () => {
  test("sync devices marks a machine added a moment ago, before any other command refreshed the list", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod"])).codes).toEqual([0, 0]);
    const log = captureLog();
    try {
      expect(await syncCommand(["devices", "--json"], deps(s, a))).toBe(0);
    } finally {
      log.restore();
    }
    const rows = JSON.parse(log.text().split("\n").find((l) => l.startsWith("[{"))!) as { name: string; role: string }[];
    expect(rows.map((r) => [r.name, r.role]).sort()).toEqual([
      ["laptop", "owner"],
      ["prod-1", "machine"],
    ]);
  });

  test("machine ls --json on a machine prints its own grants as JSON", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod", "--expires", "7d"])).codes).toEqual([0, 0]);
    const log = captureLog();
    try {
      expect(await machineCommand(["ls", "--json"], deps(s, m))).toBe(0);
    } finally {
      log.restore();
    }
    const rows = JSON.parse(log.text().trim());
    expect(rows).toEqual([
      {
        name: null,
        grants: [{ project: "app", environment: "prod", access: "read" }],
        expiresAt: expect.any(Number),
        noReveal: false,
        lastSeen: null,
        version: null,
        joined: true,
        thisMachine: true,
      },
    ]);
  });

  test("on a machine with two environments, env use registers the folder and saves its choice", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["ci", "--grant", "app:prod,app:dev"])).codes).toEqual([0, 0]);
    expect(m.with((v) => environmentFor(v, { cwd: null, env: {} }))).toMatchObject({ ok: false });
    // envCommand opens the vault the way the CLI does: this machine's home, its key in the file backend.
    process.env.KERSTEL_HOME = m.home;
    writeFileSync(join(m.home, "vault.key"), m.key.toString("base64"), { mode: 0o600 });
    const project = mkdtempSync(join(m.home, "checkout-"));
    writeFileSync(join(project, "package.json"), JSON.stringify({ name: "app" }));
    const cwd = process.cwd();
    const log = captureLog();
    try {
      process.chdir(project);
      expect(await envCommand(["use", "staging"])).toBe(1);
      expect(await envCommand(["use", "dev"])).toBe(0);
    } finally {
      process.chdir(cwd);
      log.restore();
    }
    expect(log.text()).toContain("This machine has no staging environment. It has: dev, prod.");
    expect(m.with((v) => environmentFor(v, { cwd: project, env: {} }))).toMatchObject({ ok: true, environment: "dev" });
    expect(m.with((v) => v.listProjects().map((p) => p.name))).toEqual(["app"]);
  });
});

describe("what a machine may change", () => {
  test("a read-only machine refuses every change, and its owners refuse a value it signed anyway", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod"])).codes).toEqual([0, 0]);
    expect(m.with((v) => machineRefusal(v, m.key, "app", "prod"))).toBe("This machine can only read app:prod. Change values from one of your devices.");
    expect(m.with((v) => machineRefusal(v, m.key, "app", ""))).toContain("can't change a value shared by every environment");
    expect(m.with((v) => machineRefusal(v, m.key, "billing", "prod"))).toBe("This machine has no grant for billing:prod. Change values from one of your devices.");
    expect(a.with((v) => machineRefusal(v, a.key, "app", "prod"))).toBeNull();

    // A hostile server stores a record the machine signed, with a counter past the owner's.
    const config = m.with((v) => loadSync(v, m.key)!);
    const slice = config.v2!.slices.find((x) => x.name === "app:prod")!;
    const existing = s.db
      .query<{ id: string }, [string]>("SELECT id FROM records WHERE slice_id = ?")
      .get(slice.id)!;
    const blob = sealRecord(
      slice.key,
      { v: 2, scope: "app", key: "DATABASE_URL", env: "prod", value: "postgres://forged", deleted: false, updatedAt: Date.now(), device: config.deviceId, counter: 99 },
      { vaultId: config.vaultId, sliceId: slice.id, sliceEpoch: slice.epoch, recordId: existing.id },
      { deviceId: config.deviceId, key: config.keys.sign },
    );
    const head = (s.db.query("SELECT head FROM vaults").get() as { head: number }).head + 1;
    s.db.query("UPDATE records SET blob = ?, rev = ? WHERE id = ?").run(blob, head, existing.id);
    s.db.query("UPDATE vaults SET head = ?").run(head);
    const pulled = await sync(a, s);
    expect(pulled.out).toContain("not signed by a device that may write it");
    expect(pulled.out).not.toContain("forged");
    expect(a.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://prod-canary");
  });

  test("a machine granted write sets its environment's value, and your devices take it", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["ci", "--grant", "app:prod", "--write"])).codes).toEqual([0, 0]);
    expect(m.with((v) => machineRefusal(v, m.key, "app", "prod"))).toBeNull();
    expect(m.with((v) => machineRefusal(v, m.key, "app", ""))).not.toBeNull();
    m.with((v) => v.setSecret(DB, "postgres://rotated-by-ci", "prod"));
    expect((await sync(m, s)).code).toBe(0);
    expect((await sync(a, s)).code).toBe(0);
    expect(a.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://rotated-by-ci");
  });
});

describe("parsing", () => {
  test("grants name a project and an environment the vault has", () => {
    const d = device();
    d.with((v) => {
      v.addEnvironment("dev");
      v.addEnvironment("prod");
      v.setSecret(DB, "x", "dev");
      expect(parseGrants(["app:prod,app:dev", "global:prod"], v, "read")).toEqual([
        { scope: "app", environment: "prod", access: "read" },
        { scope: "app", environment: "dev", access: "read" },
        { scope: "global", environment: "prod", access: "read" },
      ]);
      expect(parseGrants(["app:staging"], v, "read")).toEqual({ error: "app:staging: this vault has no staging environment. It has: dev, prod." });
      expect(parseGrants(["nope:prod"], v, "read")).toEqual({ error: "nope:prod: this vault has no project called nope." });
      expect(parseGrants(["app"], v, "read")).toMatchObject({ error: expect.stringContaining("is not a grant") });
      expect(parseGrants(["app:*"], v, "read")).toMatchObject({ error: expect.stringContaining("grant an environment") });
      expect(parseGrants([], v, "read")).toMatchObject({ error: expect.stringContaining("at least one grant") });
    });
  });

  test("end times are relative or a date in the future", () => {
    const now = Date.UTC(2026, 11, 21, 12);
    expect(parseExpiry("8h", now)).toBe(now + 8 * 3_600_000);
    expect(parseExpiry("30m", now)).toBe(now + 30 * 60_000);
    expect(parseExpiry("7d", now)).toBe(now + 7 * 86_400_000);
    expect(parseExpiry("2027-01-31", now)).toBe(Date.parse("2027-01-31"));
    expect(parseExpiry("2020-01-01", now)).toMatchObject({ error: expect.stringContaining("already passed") });
    expect(parseExpiry("soon", now)).toMatchObject({ error: expect.stringContaining("8h") });
  });

  test("a machine with one environment uses it; with more, each checkout picks", () => {
    expect(chooseEnvironment({ env: {}, environments: ["prod"], machine: true })).toEqual({ ok: true, environment: "prod", source: "machine" });
    expect(chooseEnvironment({ env: {}, environments: ["prod", "staging"], machine: true })).toMatchObject({
      ok: false,
      message: expect.stringContaining("ks env use"),
    });
    expect(
      chooseEnvironment({ env: {}, environments: ["prod", "staging"], machine: true, checkout: { rootPath: "/srv/app", environment: "staging" } }),
    ).toMatchObject({ ok: true, environment: "staging" });
    expect(chooseEnvironment({ env: { KERSTEL_ENV: "dev" }, environments: ["prod"], machine: true })).toMatchObject({ ok: false });
  });
});

describe("changing and removing machines", () => {
  const machineCmd = async (d: Device, s: Server, args: string[]) => {
    const log = captureLog();
    try {
      return { code: await machineCommand(args, deps(s, d)), out: log.text() };
    } finally {
      log.restore();
    }
  };
  const sliceEpoch = (d: Device, name: string) => d.with((v) => loadSync(v, d.key)!.v2!.slices.find((x) => x.name === name)?.epoch);
  const entryOn = (d: Device, s: Server) => {
    const id = d.with((v) => loadSync(v, d.key)!.deviceId);
    const row = s.db.query("SELECT body FROM access_lists ORDER BY version DESC LIMIT 1").get() as { body: string };
    return (JSON.parse(row.body) as { devices: { id: string; grants?: { slice: string; access: string }[]; expiresAt?: number }[] }).devices.find((x) => x.id === id);
  };

  test("grant gives a machine another environment without replacing any key", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod"])).codes).toEqual([0, 0]);
    const epochs = ["app:prod", "app:dev", "app:*"].map((n) => sliceEpoch(a, n));
    const granted = await machineCmd(a, s, ["grant", "prod-1", "app:dev"]);
    expect(granted.code).toBe(0);
    expect(granted.out).toContain("prod-1 now has app:dev, app:prod.");
    expect(["app:prod", "app:dev", "app:*"].map((n) => sliceEpoch(a, n))).toEqual(epochs);
    expect((await machineCmd(a, s, ["grant", "prod-1", "app:dev"])).out).toContain("prod-1 already has that.");

    expect((await sync(m, s)).code).toBe(0);
    expect(m.with((v) => [v.listEnvironments(), v.getSecret(DB, "dev"), v.getSecret(DB, "prod")])).toEqual([
      ["dev", "prod"],
      "postgres://dev-canary",
      "postgres://prod-canary",
    ]);
  });

  test("revoke replaces only the keys the machine loses, drops those values on it, and names the keys to rotate", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod,app:dev"])).codes).toEqual([0, 0]);
    const before = { prod: sliceEpoch(a, "app:prod"), dev: sliceEpoch(a, "app:dev"), shared: sliceEpoch(a, "app:*") };
    const revoked = await machineCmd(a, s, ["revoke", "prod-1", "app:prod"]);
    expect(revoked.code).toBe(0);
    expect(revoked.out).toContain("prod-1 now has app:dev.");
    expect(revoked.out).toContain("Replaced the keys of app:prod");
    expect(revoked.out).toContain("prod-1 could read 1 key, and may have kept them. Rotate any it should no longer hold at the provider: DATABASE_URL");
    expect(revoked.out).not.toContain("canary");
    // Only prod's key changed: dev and the shared values stay with the machine.
    expect([sliceEpoch(a, "app:prod"), sliceEpoch(a, "app:dev"), sliceEpoch(a, "app:*")]).toEqual([before.prod! + 1, before.dev, before.shared]);

    // The machine drops prod, and a new prod value never reaches it.
    a.with((v) => v.setSecret(DB, "postgres://prod-after", "prod"));
    expect((await sync(a, s)).code).toBe(0);
    expect((await sync(m, s)).code).toBe(0);
    expect(m.with((v) => [v.listEnvironments(), v.getSecret(DB, "prod"), v.getSecret(DB, "dev"), v.getSecret(PORT)])).toEqual([
      ["dev"],
      null,
      "postgres://dev-canary",
      "3000",
    ]);
    // Your device still reads every value, in full.
    a.with((v) => setFullPull(v, true));
    const full = await sync(a, s);
    expect(full.code).toBe(0);
    expect(full.out).not.toContain("not signed");
    expect(a.with((v) => [v.getSecret(DB, "prod"), v.getSecret(DB, "dev")])).toEqual(["postgres://prod-after", "postgres://dev-canary"]);

    // The project's last grant takes its shared values with it.
    expect((await machineCmd(a, s, ["revoke", "prod-1", "app:dev"])).out).toContain("prod-1 now has no grants.");
    expect(entryOn(m, s)?.grants).toEqual([]);
    expect((await sync(m, s)).code).toBe(0);
    expect(m.with((v) => [v.listEnvironments(), v.getSecret(PORT)])).toEqual([[], null]);
  });

  test("revoke --write keeps read, and signs again what the machine wrote, so your devices keep it", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["ci", "--grant", "app:prod", "--write"])).codes).toEqual([0, 0]);
    m.with((v) => v.setSecret(DB, "postgres://set-by-ci", "prod"));
    expect((await sync(m, s)).code).toBe(0);
    const epoch = sliceEpoch(a, "app:prod");
    const revoked = await machineCmd(a, s, ["revoke", "ci", "app:prod", "--write"]);
    expect(revoked.code).toBe(0);
    expect(revoked.out).toContain("ci now has app:prod.");
    expect(revoked.out).toContain("Signed 1 value ci wrote again");
    expect(sliceEpoch(a, "app:prod")).toBe(epoch);
    expect(m.with((v) => machineRefusal(v, m.key, "app", "prod"))).toBeNull(); // not yet synced
    expect((await sync(m, s)).code).toBe(0);
    expect(m.with((v) => machineRefusal(v, m.key, "app", "prod"))).toContain("can only read app:prod");
    a.with((v) => setFullPull(v, true));
    const full = await sync(a, s);
    expect(full.out).not.toContain("not signed");
    expect(a.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://set-by-ci");
  });

  test("extend moves the end time, or takes it away, with no new key", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod", "--expires", "1h"])).codes).toEqual([0, 0]);
    const epoch = sliceEpoch(a, "app:prod");
    expect((await machineCmd(a, s, ["extend", "prod-1", "--expires", "7d"])).code).toBe(0);
    expect(entryOn(m, s)?.expiresAt).toBeGreaterThan(Date.now() + 6 * 86_400_000);
    expect((await machineCmd(a, s, ["extend", "prod-1", "--expires", "never"])).out).toContain("prod-1 has no end time now.");
    expect(entryOn(m, s)).not.toHaveProperty("expiresAt");
    expect((await machineCmd(a, s, ["extend", "prod-1", "--expires", "soon"])).code).toBe(2);
    expect((await machineCmd(a, s, ["extend", "nobody", "--expires", "1h"])).out).toContain("No machine is called nobody.");
    expect(sliceEpoch(a, "app:prod")).toBe(epoch);
  });

  test("remove takes the machine out, replaces the keys it read, and names them", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod"])).codes).toEqual([0, 0]);
    const removed = await machineCmd(a, s, ["remove", "prod-1"]);
    expect(removed.code).toBe(0);
    expect(removed.out).toContain("Removed prod-1. The keys of app:*, app:prod were replaced");
    expect(removed.out).toContain("prod-1 could read 2 keys, and may have kept them. Rotate any it should no longer hold at the provider: DATABASE_URL, PORT");
    expect(removed.out).not.toContain("canary");
    expect((await sync(m, s)).code).not.toBe(0);
    expect((await machineCmd(a, s, ["ls", "--json"])).out.trim()).toBe("[]");
    expect((await sync(a, s)).code).toBe(0);
  });

  test("a machine still waiting to join is forgotten, and its line stops working", async () => {
    const s = server();
    const a = await owner(s);
    const secret = newPairingSecret();
    const pairingId = pairingIdOf(secret);
    await clientFor(a.with((v) => loadSync(v, a.key)!), { fetch: s.fetch, now: tick(s) }).openPairing(pairingId);
    a.with((v) =>
      savePendingJoins(v, a.key, [{ pairingId, secret: secret.toString("base64url"), name: "late-box", grants: [{ scope: "app", environment: "dev", access: "read" }], until: Date.now() + 600_000 }]),
    );
    expect((await machineCmd(a, s, ["grant", "late-box", "app:prod"])).out).toContain("late-box hasn't joined yet.");
    const removed = await machineCmd(a, s, ["remove", "late-box"]);
    expect(removed.out).toContain("Forgot late-box");
    expect(a.with((v) => pendingJoins(v, a.key))).toEqual([]);
    expect(s.db.query("SELECT COUNT(*) AS n FROM pairings").get()).toEqual({ n: 0 });
  });

  test("the first sync of one of your devices after a machine's end time removes it", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["temp", "--grant", "app:prod", "--expires", "30m"])).codes).toEqual([0, 0]);
    expect((await sync(a, s)).out).not.toContain("Removed temp");
    s.clock.t += 31 * 60_000;
    // The server refuses the machine at once; your next sync removes it.
    expect((await sync(m, s)).code).not.toBe(0);
    const synced = await sync(a, s);
    expect(synced.code).toBe(0);
    expect(synced.out).toContain("Removed temp: its access ended, and the keys it could read were replaced.");
    expect(synced.out).toContain("temp could read 2 keys");
    expect(entryOn(m, s)).toBeUndefined();
    expect((await sync(a, s)).out).not.toContain("Removed temp");
  });
});

describe("changing machines: review fixes", () => {
  const machineCmd = async (d: Device, s: Server, args: string[], extra: Record<string, unknown> = {}) => {
    const log = captureLog();
    try {
      return { code: await machineCommand(args, deps(s, d, extra)), out: log.text() };
    } finally {
      log.restore();
    }
  };
  const listed = (d: Device, s: Server) => {
    const id = d.with((v) => loadSync(v, d.key)!.deviceId);
    const row = s.db.query("SELECT body FROM access_lists ORDER BY version DESC LIMIT 1").get() as { body: string };
    return (JSON.parse(row.body) as { devices: { id: string }[] }).devices.some((x) => x.id === id);
  };

  test("a machine that wrote values is removed at its end time, and what it wrote stays with your devices", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["ci", "--grant", "app:prod", "--write", "--expires", "30m"])).codes).toEqual([0, 0]);
    m.with((v) => v.setSecret(DB, "postgres://set-by-ci", "prod"));
    expect((await sync(m, s)).code).toBe(0);
    s.clock.t += 31 * 60_000;
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      const synced = await sync(a, s);
      expect(synced.code).toBe(0);
      expect(synced.out).toContain("Removed ci: its access ended");
      expect(synced.out).not.toContain("removing it failed");
      expect(synced.out).not.toContain("not signed");
      expect(listed(m, s)).toBe(false);
      // Signed again on removal: a full pull takes it.
      a.with((v) => setFullPull(v, true));
      const full = await sync(a, s);
      expect(full.out).not.toContain("not signed");
      expect(a.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://set-by-ci");
    } finally {
      setSystemTime();
    }
  });

  test("a machine another owner extended meanwhile is not removed", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["temp", "--grant", "app:prod", "--expires", "30m"])).codes).toEqual([0, 0]);
    expect((await sync(a, s)).code).toBe(0);
    // This device's state from before the extension, as another owner's change would leave it.
    const keys = Object.values(SYNC_META);
    const stale = a.with((v) => keys.map((k) => [k, v.getMeta(k)] as const));
    expect((await machineCmd(a, s, ["extend", "temp", "--expires", "7d"])).code).toBe(0);
    a.with((v) => {
      for (const [k, value] of stale) value === null ? v.deleteMeta(k) : v.setMeta(k, value);
    });
    s.clock.t += 31 * 60_000;
    const ctx = await a.context();
    try {
      const sync = contextFor(ctx, deps(s, a))!;
      expect(await removeExpiredMachines(sync, emptyReport())).toEqual([]);
    } finally {
      ctx.vault.close();
    }
    expect(listed(m, s)).toBe(true);
    expect((await sync(m, s)).code).toBe(0);
  });

  test("the keys to rotate include values set since this device last synced", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["ci", "--grant", "app:prod", "--write"])).codes).toEqual([0, 0]);
    m.with((v) => v.setSecret({ scope: "app", key: "NEW_TOKEN" }, "token-canary", "prod"));
    expect((await sync(m, s)).code).toBe(0);
    const removed = await machineCmd(a, s, ["remove", "ci"]);
    expect(removed.code).toBe(0);
    expect(removed.out).toContain("ci could read 3 keys, and may have kept them. Rotate any it should no longer hold at the provider: DATABASE_URL, NEW_TOKEN, PORT");
    expect(removed.out).not.toContain("canary");
  });

  test("a background sync that removes a machine leaves the keys to rotate for the next command", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["temp", "--grant", "app:prod", "--expires", "30m"])).codes).toEqual([0, 0]);
    s.clock.t += 31 * 60_000;
    await Bun.sleep(2);
    expect((await sync(a, s, ["--background"])).code).toBe(0);
    expect(listed(m, s)).toBe(false);
    const notice = takeSyncNotice(a.home);
    expect(notice).toContain("removed temp: its access ended");
    expect(notice).toContain("temp could read 2 keys");
    expect(notice).not.toContain("canary");
    expect(takeSyncNotice(a.home)).toBeNull();
  });

  test("forgetting a waiting machine keeps it when its line could not be closed", async () => {
    const s = server();
    const a = await owner(s);
    const secret = newPairingSecret();
    const pairingId = pairingIdOf(secret);
    await clientFor(a.with((v) => loadSync(v, a.key)!), { fetch: s.fetch, now: tick(s) }).openPairing(pairingId);
    a.with((v) =>
      savePendingJoins(v, a.key, [{ pairingId, secret: secret.toString("base64url"), name: "late-box", grants: [{ scope: "app", environment: "dev", access: "read" }], until: Date.now() + 600_000 }]),
    );
    const offline = (async (request: Request) => {
      if (request.method === "DELETE") throw new TypeError("fetch failed");
      return s.fetch(request);
    }) as Fetch;
    const removed = await machineCmd(a, s, ["remove", "late-box"], { fetch: offline });
    expect(removed.code).toBe(1);
    expect(removed.out).not.toContain("Forgot late-box");
    expect(a.with((v) => pendingJoins(v, a.key)).map((p) => p.name)).toEqual(["late-box"]);
    expect((await machineCmd(a, s, ["remove", "late-box"])).out).toContain("Forgot late-box");
  });
});

describe("no reveal, end times on the machine, and --ssh", () => {
  /** Runs `use` as the CLI would on `d`: its home, its key in the file backend. Output captured. */
  const asCli = async <T>(d: Device, use: () => Promise<T>): Promise<{ result: T; out: string }> => {
    process.env.KERSTEL_HOME = d.home;
    writeFileSync(join(d.home, "vault.key"), d.key.toString("base64"), { mode: 0o600 });
    const log = captureLog();
    try {
      return { result: await use(), out: log.text() };
    } finally {
      log.restore();
    }
  };
  const ask = (sock: string, message: unknown): Promise<Response> =>
    new Promise((resolve, reject) => {
      const decoder = new LineDecoder();
      const conn = createConnection(sock);
      conn.on("error", reject);
      conn.on("connect", () => conn.write(encodeMessage(message)));
      conn.on("data", (chunk) => {
        for (const line of decoder.push(chunk)) {
          conn.end();
          resolve(JSON.parse(line) as Response);
          return;
        }
      });
    });
  /** A daemon serving a vault with `m`'s machine settings and a dev value. */
  const daemonLike = async (m: Device) => {
    const booted = await bootDaemon({ prefix: "machines", token: "test-token-0123456789" });
    m.with((v) => {
      for (const k of [SYNC_META.machine, SYNC_META.deviceId, SYNC_META.accessList]) booted.vault.setMeta(k, v.getMeta(k)!);
    });
    booted.vault.addEnvironment("dev");
    booted.vault.setSecret(DB, "postgres://daemon-canary", "dev");
    const resolve = (purpose?: "reveal") =>
      ask(booted.sock, { v: PROTOCOL_VERSION, id: "1", token: "test-token-0123456789", op: "resolve", scope: "app", key: "DATABASE_URL", ...(purpose ? { purpose } : {}) });
    return resolve;
  };

  test("--no-reveal: Kerstel on the machine prints no value, and apps still get theirs", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    const added = await addMachine(a, m, s, ["agent-box", "--grant", "app:dev", "--expires", "8h", "--no-reveal"]);
    expect(added.codes).toEqual([0, 0]);
    expect(added.out).toContain("--no-reveal stops Kerstel on agent-box from printing a value");

    const got = await asCli(m, () => getCommand(["app/DATABASE_URL", "--reveal"]));
    expect(got.result).toBe(1);
    expect(got.out).toContain("This machine was added with --no-reveal");
    expect(got.out).not.toContain("canary");
    expect((await asCli(m, () => getCommand(["app/DATABASE_URL"]))).result).toBe(0);

    // An app still gets the value: the child checks it without printing it.
    process.env.DATABASE_URL = "ks:app/DATABASE_URL";
    const ran = await asCli(m, () => runCommand(["--", "sh", "-c", 'test "$DATABASE_URL" = postgres://dev-canary']));
    expect(ran.result).toBe(0);
    delete process.env.DATABASE_URL;

    expect(m.with((v) => {
      try {
        return vaultData(v, "dev").reveal(DB);
      } catch (error) {
        return (error as Error).message;
      }
    })).toContain("--no-reveal");
    const synced = await sync(m, s, ["--reveal"]);
    expect(synced.code).toBe(2);
    expect(synced.out).toContain("--no-reveal");

    // uninstall writes no value into a file: a dry run shows nothing to restore.
    const project = mkdtempSync(join(m.home, "checkout-"));
    writeFileSync(join(project, ".env"), "DATABASE_URL=ks:app/DATABASE_URL\n");
    m.with((v) => v.registerProject("app", project));
    const dry = await asCli(m, () => uninstallCommand(["--dry-run"], undefined, { path: join(m.home, "no-binary"), compiled: false }, { fetch: s.fetch, timer }));
    expect(dry.result).toBe(0);
    expect(dry.out).toContain("This machine was added with --no-reveal, so its env files stay as they are");
    expect(dry.out).not.toContain("canary");

    // The daemon: a reveal is refused, an app's read is not.
    const resolve = await daemonLike(m);
    expect(await resolve("reveal")).toMatchObject({ ok: false, error: { code: "refused" } });
    expect(await resolve()).toMatchObject({ ok: true, value: "postgres://daemon-canary" });
  });

  test("a machine past its end time hands out no values, and says how to get more time", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["temp", "--grant", "app:dev", "--expires", "30m"])).codes).toEqual([0, 0]);
    const resolve = await daemonLike(m);
    expect(await resolve()).toMatchObject({ ok: true });
    setSystemTime(new Date(Date.now() + 31 * 60_000));
    try {
      const got = await asCli(m, () => getCommand(["app/DATABASE_URL", "--reveal"]));
      expect(got.result).toBe(1);
      expect(got.out).toContain("This machine's access ended");
      expect(got.out).toContain("machine extend <its name> --expires <when>");
      process.env.DATABASE_URL = "ks:app/DATABASE_URL";
      expect((await asCli(m, () => runCommand(["--", "true"]))).out).toContain("This machine's access ended");
      delete process.env.DATABASE_URL;
      expect(await resolve()).toMatchObject({ ok: false, error: { code: "refused" } });
    } finally {
      setSystemTime();
    }
  });

  test("--ssh joins the host over SSH, and the line never shows here", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    const hosts: string[] = [];
    const sshJoin = async (target: string, value: string) => {
      hosts.push(target);
      return machineCommand(["join", "-"], deps(s, m, { deviceName: "hostname-of-the-box", stdin: async () => value }));
    };
    const log = captureLog();
    let code: number;
    try {
      code = await machineCommand(["add", "prod-1", "--grant", "app:prod", "--ssh", "deploy@prod-1.example"], deps(s, a, { sshJoin }));
    } finally {
      log.restore();
    }
    expect(code).toBe(0);
    expect(hosts).toEqual(["deploy@prod-1.example"]);
    expect(log.text()).toContain("Joining prod-1 over SSH to deploy@prod-1.example");
    expect(log.text()).toContain("Added prod-1.");
    expect(log.text()).not.toMatch(/ks1-/);
    expect(m.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://prod-canary");
  });

  test("--ssh that fails adds nothing, and closes the line", async () => {
    const s = server();
    const a = await owner(s);
    const out = await (async () => {
      const log = captureLog();
      try {
        return { code: await machineCommand(["add", "prod-1", "--grant", "app:prod", "--ssh", "nowhere"], deps(s, a, { sshJoin: async () => 255 })), text: log.text() };
      } finally {
        log.restore();
      }
    })();
    expect(out.code).toBe(1);
    expect(out.text).toContain("Joining prod-1 over SSH failed (ssh couldn't connect), so nothing was added.");
    expect(a.with((v) => pendingJoins(v, a.key))).toEqual([]);
    expect(s.db.query("SELECT COUNT(*) AS n FROM pairings").get()).toEqual({ n: 0 });
    const log = captureLog();
    try {
      expect(await machineCommand(["add", "prod-1", "--grant", "app:prod", "--ssh", "-oProxyCommand=x"], deps(s, a))).toBe(2);
    } finally {
      log.restore();
    }
  });

  test("the SSH session runs kerstel machine join - with the value on stdin, never in its command", async () => {
    let seen: { argv: string[]; stdin: string } | null = null;
    const spawn = (argv: string[], o: { stdin: "inherit" | string }) => {
      seen = { argv, stdin: o.stdin as string };
      const empty = () => new ReadableStream<Uint8Array>({ start: (c) => c.close() });
      return { stdout: empty(), stderr: empty(), exited: Promise.resolve(0) };
    };
    expect(await sshMachineJoin("deploy@box", "ks1-secret-value", { spawn, write: () => {} })).toBe(0);
    expect(seen!.stdin).toBe("ks1-secret-value\n");
    expect(seen!.argv.join(" ")).not.toContain("ks1-secret-value");
    expect(seen!.argv.slice(0, 2)).toEqual(["ssh", "-T"]);
    await expect(sshMachineJoin("-oProxyCommand=x", "v", { spawn })).rejects.toThrow("Not an SSH host");

    // The script itself, with a stand-in kerstel on PATH that reports how it was run.
    const bin = mkdtempSync(join(device().home, "bin-"));
    writeFileSync(join(bin, "kerstel"), '#!/bin/sh\necho "args: $*"\necho "stdin: $(cat)"\n', { mode: 0o755 });
    const proc = Bun.spawn(["sh", "-c", MACHINE_JOIN_SCRIPT], { stdin: new Blob(["ks1-secret-value\n"]), stdout: "pipe", env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` } });
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe("args: machine join -\nstdin: ks1-secret-value\n");

    // No kerstel, and no bash for install.sh: it says what's missing and installs nothing.
    const empty = mkdtempSync(join(device().home, "empty-"));
    const bare = Bun.spawn(["/bin/sh", "-c", MACHINE_JOIN_SCRIPT], { stdin: new Blob(["v\n"]), stdout: "pipe", stderr: "pipe", env: { PATH: empty, HOME: empty } });
    expect(await bare.exited).toBe(3);
    expect(await new Response(bare.stderr).text()).toContain("Installing Kerstel needs bash, which isn't here.");
  });

  test("sync off on a machine keeps --no-reveal, and the vault can't become one of your own", async () => {
    const s = server();
    const a = await owner(s);
    const m = device();
    expect((await addMachine(a, m, s, ["agent-box", "--grant", "app:dev", "--no-reveal"])).codes).toEqual([0, 0]);
    const off = await sync(m, s, ["off"]);
    expect(off.code).toBe(0);
    expect(off.out).toContain("with its end time and --no-reveal");
    const got = await asCli(m, () => getCommand(["app/DATABASE_URL", "--reveal"]));
    expect(got.result).toBe(1);
    expect(got.out).toContain("--no-reveal");
    expect(got.out).not.toContain("canary");
    const setup = await sync(m, s, ["setup", SERVER, "--yes"]);
    expect(setup.code).toBe(1);
    expect(setup.out).toContain("This vault belonged to a machine that turned sync off.");
  });
});
