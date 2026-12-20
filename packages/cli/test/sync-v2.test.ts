import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../server/src/app";
import { openDatabase } from "../../server/src/db";
import { syncCommand } from "../src/commands/sync";
import type { CliContext } from "../src/context";
import { ScriptedPrompter } from "../src/init/prompts";
import type { Fetch } from "../src/sync/http";
import { loadSync } from "../src/sync/state";
import type { SyncTimer } from "../src/sync/timer";
import { generateDataKey } from "../src/vault/crypto";
import { openVault, type Vault } from "../src/vault/store";
import { captureLog } from "./helpers/capture-log";
import { isolateEnv, restoreEnv } from "./helpers/isolate-env";

/**
 * Sync format 2, end to end: two or three devices and an in-process server
 * that speaks it. Environments spec part B; plan
 * docs/superpowers/plans/2026-12-20-sliced-signed-sync.md.
 */

const SERVER = "http://127.0.0.1:8787";
const dirs: string[] = [];
afterEach(() => {
  restoreEnv();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function server(formats: number[] | null = null) {
  const clock = { t: Date.now() };
  const db = openDatabase(":memory:");
  const app = createApp({ db, version: "test", now: () => clock.t });
  const fetch: Fetch = async (request) => {
    const response = await app.fetch(request, "127.0.0.1");
    if (formats === null || !new URL(request.url).pathname.endsWith("/v1/health") || !response.ok) return response;
    return Response.json({ ...((await response.json()) as object), formats });
  };
  return { clock, fetch, db };
}
type Server = ReturnType<typeof server>;

/** A timer that never touches launchd or systemd. */
const timer: SyncTimer = { status: () => ({ state: "installed", kind: "launchd", current: true }), ensure: () => "unchanged", remove: () => true };

function device() {
  const home = isolateEnv({ prefix: "sync-v2" });
  dirs.push(home);
  const file = join(home, "vault.db");
  const key = generateDataKey();
  const open = (): Vault => openVault(key, file);
  return {
    key,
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
const DB = { scope: "app", key: "DATABASE_URL" };
const PORT = { scope: "app", key: "PORT" };

async function run(d: Device, s: Server, args: string[], name = "device"): Promise<{ code: number; out: string }> {
  const log = captureLog();
  try {
    const code = await syncCommand(args, { fetch: s.fetch, context: d.context, interactive: false, now: tick(s), deviceName: name, timer });
    return { code, out: log.text() };
  } finally {
    log.restore();
  }
}

/** `add-device` on `a` and `join` on `b`, side by side. */
async function pair(a: Device, b: Device, s: Server, name = "second"): Promise<string> {
  const log = captureLog();
  try {
    const adding = syncCommand(["add-device"], {
      fetch: s.fetch,
      context: a.context,
      interactive: true,
      prompter: new ScriptedPrompter(["yes"]),
      now: tick(s),
      sleep: sleeper(s),
      clipboard: () => false,
      timer,
    });
    let value: string | undefined;
    for (let i = 0; i < 500 && !value; i += 1) {
      await Bun.sleep(1);
      value = log.text().match(/ks1-[A-Za-z0-9_-]+/)?.[0];
    }
    const joining = syncCommand(["join", value!], {
      fetch: s.fetch,
      context: b.context,
      interactive: false,
      now: tick(s),
      sleep: sleeper(s),
      deviceName: name,
      timer,
    });
    expect(await Promise.all([adding, joining])).toEqual([0, 0]);
    return log.text();
  } finally {
    log.restore();
  }
}

/** A device with environments dev and prod, a per-environment DATABASE_URL and a shared PORT, synced to `s`. */
async function firstDevice(s: Server): Promise<Device> {
  const a = device();
  a.with((v) => {
    v.addEnvironment("dev");
    v.addEnvironment("prod");
    v.setSecret(DB, "postgres://dev-canary", "dev");
    v.setSecret(DB, "postgres://prod-canary", "prod");
    v.setSecret(PORT, "3000");
  });
  const setup = await run(a, s, ["setup", SERVER, "--yes"], "first");
  expect(setup.code).toBe(0);
  return a;
}

describe("format 2", () => {
  test("setup creates a format-2 vault that keeps environments, and a joined device gets every value", async () => {
    const s = server();
    const a = await firstDevice(s);
    expect(a.with((v) => loadSync(v, a.key)!.v2)).not.toBeNull();
    expect(s.db.query("SELECT format FROM vaults").get()).toEqual({ format: 2 });
    // One record per value, in three slices, the server seeing none of their names.
    expect(s.db.query("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 3 });
    expect(s.db.query("SELECT COUNT(*) AS n FROM slices").get()).toEqual({ n: 3 });

    const b = device();
    const out = await pair(a, b, s);
    for (const value of ["dev-canary", "prod-canary"]) expect(out).not.toContain(value);
    expect(b.with((v) => v.listEnvironments())).toEqual(["dev", "prod"]);
    expect(b.with((v) => [v.getSecret(DB, "dev"), v.getSecret(DB, "prod"), v.getSecret(PORT)])).toEqual([
      "postgres://dev-canary",
      "postgres://prod-canary",
      "3000",
    ]);
  });

  test("changes, deletions and new environments travel both ways", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);

    b.with((v) => {
      v.addEnvironment("staging");
      v.setSecret(DB, "postgres://staging-canary", "staging");
      v.setSecret(DB, "postgres://prod-2", "prod");
      v.removeSecret(PORT);
    });
    expect((await run(b, s, [])).code).toBe(0);
    expect((await run(a, s, [])).code).toBe(0);
    expect(a.with((v) => v.listEnvironments())).toEqual(["dev", "prod", "staging"]);
    expect(a.with((v) => [v.getSecret(DB, "staging"), v.getSecret(DB, "prod"), v.getSecret(PORT)])).toEqual([
      "postgres://staging-canary",
      "postgres://prod-2",
      null,
    ]);

    // An environment removed on one device goes on the other, with its values.
    a.with((v) => v.removeEnvironment("staging"));
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => v.listEnvironments())).toEqual(["dev", "prod"]);
    expect(b.with((v) => v.getSecret(DB, "staging"))).toBeNull();
  });

  test("a value changed on both devices is a conflict in that environment only", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);

    a.with((v) => v.setSecret(DB, "postgres://prod-from-a", "prod"));
    b.with((v) => {
      v.setSecret(DB, "postgres://prod-from-b", "prod");
      v.setSecret(DB, "postgres://dev-from-b", "dev");
    });
    expect((await run(a, s, [])).code).toBe(0);
    const synced = await run(b, s, []);
    expect(synced.code).toBe(1);
    expect(synced.out).toContain("ks:app/DATABASE_URL in prod");
    expect(synced.out).not.toContain("prod-from");
    expect(b.with((v) => v.sync.rows().filter((r) => r.conflict).map((r) => r.environment))).toEqual(["prod"]);
    // Never chosen: each side keeps its own until someone settles it.
    expect(b.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://prod-from-b");

    expect((await run(b, s, ["--keep", "local"])).code).toBe(0);
    expect((await run(a, s, [])).code).toBe(0);
    expect(a.with((v) => [v.getSecret(DB, "prod"), v.getSecret(DB, "dev")])).toEqual(["postgres://prod-from-b", "postgres://dev-from-b"]);
  });

  test("a record the server replays with an older write counter is refused", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    const records = () => new Map(s.db.query<{ id: string; blob: string }, []>("SELECT id, blob FROM records").all().map((r) => [r.id, r.blob]));
    const before = records();
    a.with((v) => v.setSecret(DB, "postgres://dev-newer", "dev"));
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => v.getSecret(DB, "dev"))).toBe("postgres://dev-newer");
    const [id] = [...records()].find(([id, blob]) => before.get(id) !== blob)!;

    // The server serves the value's old record again, under a new revision.
    const head = s.db.query<{ head: number }, []>("SELECT head FROM vaults").get()!.head;
    s.db.query("UPDATE records SET blob = ?, rev = ? WHERE id = ?").run(before.get(id)!, head + 1, id);
    s.db.query("UPDATE vaults SET head = ?").run(head + 1);
    const replayed = await run(b, s, []);
    expect(replayed.out).toContain("an older write than this device has seen");
    expect(replayed.out).not.toContain("dev-canary");
    expect(b.with((v) => v.getSecret(DB, "dev"))).toBe("postgres://dev-newer");
  });

  test("a record the server files under another value's ID is refused", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    a.with((v) => v.setSecret({ scope: "app", key: "HOST" }, "example.test"));
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    // PORT and HOST share the app:* slice. The server can't tell their records
    // apart, but each names its own value inside, under its slice key.
    const [from, to] = s.db
      .query<{ id: string; blob: string }, []>(
        "SELECT id, blob FROM records WHERE slice_id IN (SELECT slice_id FROM records GROUP BY slice_id HAVING COUNT(*) = 2)",
      )
      .all();
    const head = s.db.query<{ head: number }, []>("SELECT head FROM vaults").get()!.head;
    s.db.query("UPDATE records SET blob = ?, rev = ? WHERE id = ?").run(from!.blob, head + 1, to!.id);
    s.db.query("UPDATE vaults SET head = ?").run(head + 1);
    const res = await run(b, s, []);
    // The record ID is in the associated data, so a moved blob does not even open.
    expect(res.out).toContain("a record in app:* that does not open");
    expect(b.with((v) => [v.getSecret(PORT), v.getSecret({ scope: "app", key: "HOST" })])).toEqual(["3000", "example.test"]);
  });

  test("remove-device replaces every key: the removed device is out, the rest keep syncing", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    const c = device();
    await pair(a, b, s, "second");
    await pair(a, c, s, "third");
    const removed = await run(a, s, ["remove-device", "third"]);
    expect(removed.code).toBe(0);
    expect(s.db.query("SELECT DISTINCT epoch FROM slices").all()).toEqual([{ epoch: 2 }]);

    a.with((v) => v.setSecret(DB, "postgres://prod-after", "prod"));
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://prod-after");
    expect((await run(c, s, [])).code).not.toBe(0);
  });

  test("sync off leaves the access list, and the other devices go on", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    expect((await run(b, s, ["off"])).code).toBe(0);
    expect(b.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://prod-canary");
    a.with((v) => v.setSecret(PORT, "4000"));
    expect((await run(a, s, [])).code).toBe(0);
    expect(s.db.query("SELECT MAX(version) AS v FROM access_lists").get()).toEqual({ v: 3 });
  });

  test("a server that speaks only format 1 can't take a vault with environments", async () => {
    const s = server([1]);
    const a = device();
    a.with((v) => v.addEnvironment("prod"));
    const res = await run(a, s, ["setup", SERVER, "--yes"]);
    expect(res.code).toBe(1);
    expect(res.out).toContain("too old to sync them");
  });
});
