import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../server/src/app";
import { openDatabase } from "../../server/src/db";
import { syncCommand } from "../src/commands/sync";
import type { CliContext } from "../src/context";
import { ScriptedPrompter } from "../src/init/prompts";
import type { Fetch } from "../src/sync/http";
import { sealSliceKey } from "../src/sync/format2";
import { loadSync, setFullPull } from "../src/sync/state";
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

/** `formats` overrides what the health check lists: [1] makes setup create a format-1 vault. */
function server(formats: number[] | null = null) {
  const clock = { t: Date.now() };
  const db = openDatabase(":memory:");
  const app = createApp({ db, version: "test", now: () => clock.t });
  const s = {
    clock,
    db,
    formats,
    /** Every request, as `METHOD /path`, for tests that check what was sent when. */
    requests: [] as string[],
    /** Lets a test play a hostile server: rewrites a response before the client sees it. */
    hook: null as ((request: Request, response: Response) => Promise<Response>) | null,
    fetch: (async (request) => {
      const url = new URL(request.url);
      s.requests.push(`${request.method} ${url.pathname}${url.search}`);
      const response = await app.fetch(request, "127.0.0.1");
      if (s.hook) return s.hook(request, response);
      if (s.formats === null || !new URL(request.url).pathname.endsWith("/v1/health") || !response.ok) return response;
      return Response.json({ ...((await response.json()) as object), formats: s.formats });
    }) as Fetch,
  };
  return s;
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

  test("a slice key the server sealed itself is refused", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    a.with((v) => {
      v.addEnvironment("qa");
      v.setSecret(DB, "postgres://qa-canary", "qa");
    });
    expect((await run(a, s, [])).code).toBe(0);
    // The server swaps the new slice's key for one it made, sealed to b's public key.
    const bId = b.with((v) => loadSync(v, b.key)!.deviceId);
    const row = s.db
      .query<{ slice_id: string; epoch: number; vault_id: string }, [string]>(
        "SELECT slice_id, epoch, vault_id FROM slice_keys WHERE device_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(bId)!;
    const encPub = s.db.query<{ enc_pub: string }, [string]>("SELECT enc_pub FROM devices WHERE id = ?").get(bId)!.enc_pub;
    const forged = sealSliceKey(Buffer.alloc(32, 7), encPub, { vaultId: row.vault_id, deviceId: bId, sliceId: row.slice_id, epoch: row.epoch });
    s.db.query("UPDATE slice_keys SET sealed = ? WHERE device_id = ? AND slice_id = ?").run(forged, bId, row.slice_id);
    const res = await run(b, s, []);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("not signed");
    expect(b.with((v) => v.getSecret(DB, "qa"))).toBeNull();
  });

  test("an older directory served again is refused, under its own revision or a newer one", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    const old = s.db.query<{ rev: number; blob: string }, []>("SELECT rev, blob FROM directories").get()!;
    a.with((v) => v.addEnvironment("qa"));
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => v.listEnvironments())).toEqual(["dev", "prod", "qa"]);
    const now = s.db.query<{ rev: number }, []>("SELECT rev FROM directories").get()!.rev;

    s.db.query("UPDATE directories SET rev = ?, blob = ?").run(now + 1, old.blob);
    expect((await run(b, s, [])).code).not.toBe(0);
    s.db.query("UPDATE directories SET rev = ?, blob = ?").run(old.rev, old.blob);
    const res = await run(b, s, []);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("older than");
    expect(b.with((v) => v.listEnvironments())).toEqual(["dev", "prod", "qa"]);
  });

  test("a value the server stops holding is a conflict, not a deletion", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    // PORT's record, the only one in the app:* slice, goes.
    const shared = b.with((v) => loadSync(v, b.key)!.v2!.slices.find((x) => x.name === "app:*")!.id);
    s.db.query("DELETE FROM records WHERE slice_id = ?").run(shared);
    expect(s.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM records").get()!.n).toBe(2);
    b.with((v) => setFullPull(v, true));
    const res = await run(b, s, []);
    expect(res.code).toBe(1);
    expect(res.out).toContain("ks:app/PORT");
    expect(b.with((v) => v.getSecret(PORT))).toBe("3000");
  });

  test("an environment removed elsewhere stays while this device has changes in it, and comes back", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    a.with((v) => v.removeEnvironment("dev", { keep: () => {} }));
    b.with((v) => v.setSecret(DB, "postgres://dev-from-b", "dev"));
    expect((await run(a, s, [])).code).toBe(0);
    // b keeps dev, and its change there meets a's deletion as a conflict.
    const synced = await run(b, s, []);
    expect(synced.code).toBe(1);
    expect(synced.out).toContain("ks:app/DATABASE_URL in dev");
    expect(b.with((v) => [v.listEnvironments(), v.getSecret(DB, "dev")])).toEqual([["dev", "prod"], "postgres://dev-from-b"]);
    expect((await run(b, s, ["--keep", "local"])).code).toBe(0);
    expect((await run(a, s, [])).code).toBe(0);
    expect(a.with((v) => [v.listEnvironments(), v.getSecret(DB, "dev")])).toEqual([["dev", "prod"], "postgres://dev-from-b"]);
  });

  test("an environment removed elsewhere goes here with a backup of its values", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    a.with((v) => v.removeEnvironment("dev", { keep: () => {} }));
    expect((await run(a, s, [])).code).toBe(0);
    const res = await run(b, s, []);
    expect(res.code).toBe(0);
    expect(b.with((v) => [v.listEnvironments(), v.getSecret(DB, "dev")])).toEqual([["prod"], null]);
    expect(res.out).toContain("backup");
    expect(res.out).not.toContain("dev-canary");
  });

  test("a rotation stops, changing nothing, when a record on the server can't be read", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    // A record that does not open. The server bumps its revision so a sees it.
    const { id, blob } = s.db.query<{ id: string; blob: string }, []>("SELECT id, blob FROM records LIMIT 1").get()!;
    const head = s.db.query<{ head: number }, []>("SELECT head FROM vaults").get()!.head;
    const broken = Buffer.from(blob, "base64url");
    broken[broken.length - 1]! ^= 1;
    s.db.query("UPDATE records SET blob = ?, rev = ? WHERE id = ?").run(broken.toString("base64url"), head + 1, id);
    s.db.query("UPDATE vaults SET head = ?").run(head + 1);
    const res = await run(a, s, ["remove-device", "second"]);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("Nothing was changed");
    expect(s.db.query("SELECT epoch FROM vaults").get()).toEqual({ epoch: 1 });
  });

  test("a missing environment list is refused, not read as an empty one", async () => {
    const s = server();
    const a = await firstDevice(s);
    s.hook = async (request, response) =>
      request.method === "GET" && new URL(request.url).pathname.endsWith("/directory") ? Response.json({ rev: 9, blob: null }) : response;
    const res = await run(a, s, []);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("no environment list");
    expect(a.with((v) => [v.listEnvironments(), v.getSecret(DB, "prod")])).toEqual([["dev", "prod"], "postgres://prod-canary"]);
    expect(s.db.query("SELECT rev FROM directories").get()).toEqual({ rev: 1 });
  });

  test("remove-device sends this device's changes only under the new keys", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s, "second");
    a.with((v) => {
      v.setSecret(DB, "postgres://prod-after", "prod");
      v.addEnvironment("qa");
      v.setSecret(DB, "postgres://qa-canary", "qa");
    });
    s.requests.length = 0;
    expect((await run(a, s, ["remove-device", "second"])).code).toBe(0);
    const rotation = s.requests.findIndex((r) => r.startsWith("POST ") && r.endsWith("/epochs"));
    expect(rotation).toBeGreaterThan(-1);
    const writes = (from: number, to: number) =>
      s.requests.slice(from, to).filter((r) => /^(POST|PUT) .*\/(records|slices|directory)$/.test(r));
    expect(writes(0, rotation)).toEqual([]);
    expect(writes(rotation + 1, s.requests.length).length).toBeGreaterThan(0);
    // Every record and slice is at the new epoch, the qa slice too.
    expect(s.db.query("SELECT DISTINCT epoch FROM slices ORDER BY epoch").all()).toEqual([{ epoch: 1 }, { epoch: 2 }]);
    const c = device();
    await pair(a, c, s, "third");
    expect(c.with((v) => [v.getSecret(DB, "prod"), v.getSecret(DB, "qa")])).toEqual(["postgres://prod-after", "postgres://qa-canary"]);
  });

  test("a rotation stops when the server leaves a value out of its second read", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    let fullReads = 0;
    s.hook = async (request, response) => {
      const url = new URL(request.url);
      if (request.method !== "GET" || !url.pathname.endsWith("/records") || url.searchParams.get("full") !== "1") return response;
      fullReads += 1;
      if (fullReads < 2) return response;
      const page = (await response.json()) as { records: unknown[] };
      return Response.json({ ...page, records: page.records.slice(1) });
    };
    const res = await run(a, s, ["remove-device", "second"]);
    expect(res.code).not.toBe(0);
    expect(res.out).toContain("Nothing was changed");
    expect(s.db.query("SELECT epoch FROM vaults").get()).toEqual({ epoch: 1 });
  });

  test("the owner that rotated can leave, and the others still trust the keys it sealed", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    const c = device();
    await pair(a, b, s, "second");
    await pair(a, c, s, "third");
    expect((await run(a, s, ["remove-device", "third"])).code).toBe(0);
    expect((await run(a, s, ["off"])).code).toBe(0);
    const res = await run(b, s, []);
    expect(res.code).toBe(0);
    expect(b.with((v) => v.getSecret(DB, "prod"))).toBe("postgres://prod-canary");
    b.with((v) => v.setSecret(DB, "postgres://prod-from-b", "prod"));
    expect((await run(b, s, [])).code).toBe(0);
  });

  test("keeping the other device's shared value makes the key shared again", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    a.with((v) => v.makePerEnvironment(PORT, ["dev", "prod"]));
    b.with((v) => v.setSecret(PORT, "4000"));
    expect((await run(b, s, [])).code).toBe(0);
    const synced = await run(a, s, []);
    expect(synced.code).toBe(1);
    expect(synced.out).toContain("ks:app/PORT");
    const settled = await run(a, s, ["--keep", "remote"]);
    expect(settled.code).toBe(0);
    expect(a.with((v) => [v.getSecret(PORT), v.getSecret(PORT, "dev"), v.getSecret(PORT, "prod")])).toEqual(["4000", null, null]);
    expect(settled.out).not.toContain("3000");
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => [v.getSecret(PORT), v.getSecret(PORT, "dev"), v.getSecret(PORT, "prod")])).toEqual(["4000", null, null]);
  });

  test("a value set again in an environment that was removed and added back reaches the device that removed it", async () => {
    const s = server();
    const a = await firstDevice(s);
    const b = device();
    await pair(a, b, s);
    // a removes prod, sending deletions; b follows.
    a.with((v) => v.removeEnvironment("prod", { keep: () => {} }));
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => v.listEnvironments())).toEqual(["dev"]);
    // The server prunes the old deletions.
    const head = s.db.query<{ head: number }, []>("SELECT head FROM vaults").get()!.head;
    s.db.query("DELETE FROM records WHERE gone = 1").run();
    s.db.query("UPDATE vaults SET pruned_rev = ?").run(head);

    b.with((v) => {
      v.addEnvironment("prod");
      v.setSecret(DB, "postgres://prod-again", "prod");
    });
    const pushed = await run(b, s, []);
    expect(pushed.code).toBe(0);
    const pulled = await run(a, s, []);
    expect(pulled.code).toBe(0);
    expect(pulled.out).not.toContain("older write");
    expect(a.with((v) => [v.listEnvironments(), v.getSecret(DB, "prod")])).toEqual([["dev", "prod"], "postgres://prod-again"]);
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

describe("the upgrade from format 1", () => {
  test("waits for every device, then moves the vault, and a format-1 device follows only with a valid proof", async () => {
    const s = server([1]);
    const a = device();
    a.with((v) => v.setSecret(PORT, "3000"));
    expect((await run(a, s, ["setup", SERVER, "--yes"], "first")).code).toBe(0);
    const b = device();
    await pair(a, b, s);
    expect(s.db.query("SELECT format FROM vaults").get()).toEqual({ format: 1 });
    s.formats = null;

    // b has not said it speaks format 2 yet.
    const bId = b.with((v) => loadSync(v, b.key)!.deviceId);
    s.db.query("UPDATE devices SET sync_format = NULL WHERE id = ?").run(bId);
    const early = await run(a, s, ["upgrade"]);
    expect(early.code).not.toBe(0);
    expect(early.out).toContain("second");
    expect(s.db.query("SELECT format FROM vaults").get()).toEqual({ format: 1 });

    expect((await run(b, s, [])).code).toBe(0);
    const upgraded = await run(a, s, ["upgrade"]);
    expect(upgraded.code).toBe(0);
    expect(s.db.query("SELECT format FROM vaults").get()).toEqual({ format: 2 });

    // A proof that does not check out under b's key: b stays out.
    const proof = s.db.query<{ upgrade_proof: string }, []>("SELECT upgrade_proof FROM vaults").get()!.upgrade_proof;
    s.db.query("UPDATE vaults SET upgrade_proof = ?").run(Buffer.alloc(32, 1).toString("base64url"));
    const forged = await run(b, s, []);
    expect(forged.code).not.toBe(0);
    expect(forged.out).toContain("proof does not check out");
    expect(b.with((v) => loadSync(v, b.key)!.v2)).toBeNull();

    s.db.query("UPDATE vaults SET upgrade_proof = ?").run(proof);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => loadSync(v, b.key)!.v2)).not.toBeNull();

    // A value the upgrade carried, changed on the device that upgraded: write 2, which b takes.
    a.with((v) => v.setSecret(PORT, "4000"));
    expect((await run(a, s, [])).code).toBe(0);
    const pulled = await run(b, s, []);
    expect(pulled.code).toBe(0);
    expect(pulled.out).not.toContain("another value");
    expect(b.with((v) => v.getSecret(PORT))).toBe("4000");

    // Environments now travel.
    a.with((v) => {
      v.addEnvironment("prod");
      v.setSecret(DB, "postgres://prod-canary", "prod");
    });
    expect((await run(a, s, [])).code).toBe(0);
    expect((await run(b, s, [])).code).toBe(0);
    expect(b.with((v) => [v.listEnvironments(), v.getSecret(DB, "prod"), v.getSecret(PORT)])).toEqual([["prod"], "postgres://prod-canary", "4000"]);
  });
});

describe("the upgrade, then a rotation", () => {
  test("a format-1 device that missed both follows, trusting only the owners left", async () => {
    const s = server([1]);
    const a = device();
    a.with((v) => v.setSecret(PORT, "3000"));
    expect((await run(a, s, ["setup", SERVER, "--yes"], "first")).code).toBe(0);
    const b = device();
    const c = device();
    await pair(a, b, s, "second");
    await pair(a, c, s, "third");
    s.formats = null;
    expect((await run(a, s, ["upgrade"])).code).toBe(0);
    expect((await run(a, s, ["remove-device", "third"])).code).toBe(0);
    expect(s.db.query("SELECT epoch FROM vaults").get()).toEqual({ epoch: 3 });

    const res = await run(b, s, []);
    expect(res.code).toBe(0);
    const v2 = b.with((v) => loadSync(v, b.key)!.v2!);
    const cId = c.with((v) => loadSync(v, c.key)!.deviceId);
    expect(Object.keys(v2.sealers)).not.toContain(cId);
    expect(Object.keys(v2.signers)).not.toContain(cId);
    expect(b.with((v) => v.getSecret(PORT))).toBe("3000");
  });
});
