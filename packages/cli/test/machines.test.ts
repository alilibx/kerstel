import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../server/src/app";
import { openDatabase } from "../../server/src/db";
import { envCommand } from "../src/commands/env";
import { machineCommand } from "../src/commands/machine";
import { clientFor, syncCommand } from "../src/commands/sync";
import type { CliContext } from "../src/context";
import { chooseEnvironment, environmentFor } from "../src/environment";
import { newPairingSecret, pairingIdOf } from "../src/sync/crypto";
import { sealRecord } from "../src/sync/format2";
import type { Fetch } from "../src/sync/http";
import { encodeJoinValue, parseJoinValue } from "../src/sync/join-value";
import { machineAccess, machineRefusal, parseExpiry, parseGrants, pendingJoins, savePendingJoins } from "../src/sync/machine";
import { loadSync } from "../src/sync/state";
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
afterEach(() => {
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
    const log0 = captureLog();
    try {
      // Refused until every reveal path honours it (plan, C4).
      expect(await machineCommand(["add", "prod-1", "--grant", "app:prod", "--no-reveal"], deps(s, a))).toBe(2);
    } finally {
      log0.restore();
    }
    expect(log0.text()).toContain("--no-reveal isn't available yet");
    expect((await addMachine(a, m, s, ["prod-1", "--grant", "app:prod", "--expires", "8h"])).codes).toEqual([0, 0]);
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
    expect(out).toContain("app:prod: 2 keys: DATABASE_URL, PORT");
    expect(out).toMatch(/prod-1 \(Linux|prod-1 \(macOS|prod-1 \(/);
    expect(out).toContain("machine");
    const json = JSON.parse(out.split("\n").find((l) => l.startsWith("[{"))!);
    expect(json[0]).toMatchObject({ name: "prod-1", grants: [{ project: "app", environment: "prod", access: "read" }], noReveal: false, joined: true });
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
