import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TICKET_VARIABLE,
  checkTicket,
  chooseEnvironment,
  environmentForEnvFile,
  issueTicket,
  takeEnvFlag,
} from "../src/environment";
import { runCli } from "../src/index";
import { generateDataKey } from "../src/vault/crypto";
import { KeyModeError, SYNC_VAULT_META, openVault, type Vault } from "../src/vault/store";
import { isolateEnv, restoreEnv } from "./helpers/isolate-env";

/** Environments and machines spec §4. */

const temps: string[] = [];
const open: Vault[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kerstel-envs-"));
  temps.push(dir);
  return dir;
}

function memVault(): Vault {
  const v = openVault(generateDataKey(), join(tempDir(), "vault.db"));
  open.push(v);
  return v;
}

let captured: string[] = [];
let capturedErr: string[] = [];
const realLog = console.log;
const realError = console.error;
function capture(): void {
  captured = [];
  capturedErr = [];
  console.log = (...args: unknown[]) => void captured.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => void capturedErr.push(args.map(String).join(" "));
}

afterEach(async () => {
  console.log = realLog;
  console.error = realError;
  for (const v of open.splice(0)) v.close();
  await runCli(["daemon", "stop"]).catch(() => 0);
  restoreEnv();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const DB = { scope: "web", key: "DATABASE_URL" };

// ---- Choosing an environment ---------------------------------------------------

test("with no environments nothing is chosen, and every value is shared", () => {
  expect(chooseEnvironment({ env: {}, environments: [] })).toEqual({ ok: true, environment: null });
  const flag = chooseEnvironment({ flag: "prod", env: {}, environments: [] });
  expect(flag.ok).toBe(false);
});

test("the order is --env, then the ticket, then KERSTEL_ENV, then the checkout, then dev", () => {
  isolateEnv({ prefix: "envs" });
  const environments = ["dev", "prod", "staging"];
  const checkout = { rootPath: "/src/web", environment: "staging" };
  const ticket = issueTicket("prod");
  const pick = (input: Partial<Parameters<typeof chooseEnvironment>[0]>) => {
    const choice = chooseEnvironment({ env: {}, environments, ...input });
    return choice.ok ? choice.environment : choice.message;
  };
  expect(pick({ flag: "dev", env: { [TICKET_VARIABLE]: ticket, KERSTEL_ENV: "staging" }, checkout })).toBe("dev");
  expect(pick({ env: { [TICKET_VARIABLE]: ticket, KERSTEL_ENV: "staging" }, checkout })).toBe("prod");
  expect(pick({ env: { KERSTEL_ENV: "prod" }, checkout })).toBe("prod");
  expect(pick({ env: {}, checkout })).toBe("staging");
  expect(pick({ env: {} })).toBe("dev");
});

test("NODE_ENV never picks an environment", () => {
  const choice = chooseEnvironment({ env: { NODE_ENV: "production" }, environments: ["dev", "prod", "production"] });
  expect(choice).toMatchObject({ ok: true, environment: "dev", source: "default" });
});

test("an unknown environment is refused, never replaced by another", () => {
  const choice = chooseEnvironment({ flag: "qa", env: {}, environments: ["dev", "prod"] });
  expect(choice.ok).toBe(false);
  if (!choice.ok) expect(choice.message).toContain("dev, prod");
  expect(chooseEnvironment({ env: { KERSTEL_ENV: "qa" }, environments: ["dev"] }).ok).toBe(false);
});

test("a ticket this machine didn't issue is refused, not ignored", () => {
  isolateEnv({ prefix: "envs" });
  const real = issueTicket("prod");
  expect(checkTicket(real)).toEqual({ ok: true, environment: "prod" });
  // What a committed .env could say: the right shape, the wrong MAC.
  const forged = `prod.${"A".repeat(real.length - "prod.".length)}`;
  expect(checkTicket(forged)).toEqual({ ok: false });
  // A real ticket for dev can't be relabelled prod.
  expect(checkTicket(`prod.${issueTicket("dev").slice("dev.".length)}`)).toEqual({ ok: false });
  const choice = chooseEnvironment({ env: { [TICKET_VARIABLE]: forged }, environments: ["dev", "prod"] });
  expect(choice.ok).toBe(false);
  // Another machine's key makes another MAC.
  isolateEnv({ prefix: "envs-other" });
  expect(checkTicket(real)).toEqual({ ok: false });
});

test("takeEnvFlag stops at -- and leaves the command alone", () => {
  expect(takeEnvFlag(["--env", "prod", "--", "node", "--env", "x"])).toEqual({
    env: "prod",
    rest: ["--", "node", "--env", "x"],
  });
  expect(takeEnvFlag(["web/K", "--env=staging", "--reveal"])).toEqual({ env: "staging", rest: ["web/K", "--reveal"] });
  expect(takeEnvFlag(["--env"]).error).toBeDefined();
  expect(takeEnvFlag(["--env", "--reveal"]).error).toBeDefined();
});

test("env files map to environments by suffix, and the rest to dev", () => {
  const envs = ["dev", "prod", "staging"];
  expect(environmentForEnvFile(".env.production", envs)).toBe("prod");
  expect(environmentForEnvFile(".env.production.local", envs)).toBe("prod");
  expect(environmentForEnvFile(".env.staging", envs)).toBe("staging");
  expect(environmentForEnvFile(".env.development", envs)).toBe("dev");
  expect(environmentForEnvFile(".env", envs)).toBe("dev");
  expect(environmentForEnvFile(".env.local", envs)).toBe("dev");
  expect(environmentForEnvFile(".env.test", envs)).toBe("dev");
  expect(environmentForEnvFile(".env", [])).toBeNull();
});

// ---- The store -------------------------------------------------------------------

test("a key is shared or per-environment, never both", () => {
  const v = memVault();
  v.addEnvironment("dev");
  v.addEnvironment("prod");
  v.setSecret(DB, "shared-url");
  expect(() => v.setSecret(DB, "prod-url", "prod")).toThrow(KeyModeError);
  v.makePerEnvironment(DB, ["dev"]);
  v.setSecret(DB, "prod-url", "prod");
  expect(() => v.setSecret(DB, "again")).toThrow(KeyModeError);
  expect(v.describeSecret(DB)).toMatchObject({ environments: ["dev", "prod"] });
  expect(v.getSecret(DB, "dev")).toBe("shared-url");
  expect(v.getSecret(DB)).toBeNull();
});

test("a per-environment value never falls back", () => {
  const v = memVault();
  v.addEnvironment("dev");
  v.addEnvironment("prod");
  v.setSecret(DB, "dev-url", "dev");
  expect(v.lookupSecret(DB, "dev")).toMatchObject({ found: true, value: "dev-url", environment: "dev" });
  expect(v.lookupSecret(DB, "prod")).toEqual({ found: false, reason: "no-value-here", environment: "prod", environments: ["dev"] });
  expect(v.lookupSecret({ scope: "web", key: "NOPE" }, "prod")).toEqual({ found: false, reason: "missing" });
  // A shared value is read in every environment.
  v.setSecret({ scope: "web", key: "PORT" }, "3000");
  expect(v.lookupSecret({ scope: "web", key: "PORT" }, "prod")).toMatchObject({ found: true, value: "3000" });
});

test("makeShared replaces every per-environment value with one", () => {
  const v = memVault();
  v.addEnvironment("dev");
  v.addEnvironment("prod");
  v.setSecret(DB, "a", "dev");
  v.setSecret(DB, "b", "prod");
  v.makeShared(DB, "c");
  expect(v.describeSecret(DB)?.environments).toBeNull();
  expect(v.getSecret(DB)).toBe("c");
  expect(v.listSecrets()).toHaveLength(1);
});

test("removing an environment removes its values and every checkout's use of it", () => {
  const v = memVault();
  v.addEnvironment("dev");
  v.addEnvironment("prod");
  v.registerProject("web", "/src/web");
  v.setCheckoutEnvironment("/src/web", "prod");
  v.setSecret(DB, "a", "dev");
  v.setSecret(DB, "b", "prod");
  expect(v.removeEnvironment("prod")).toEqual(["web/DATABASE_URL"]);
  expect(v.listEnvironments()).toEqual(["dev"]);
  expect(v.describeSecret(DB)?.environments).toEqual(["dev"]);
  expect(v.checkoutFor("/src/web/apps")?.environment).toBeNull();
});

test("renaming an environment moves its values and checkouts", () => {
  const v = memVault();
  v.addEnvironment("production");
  v.registerProject("web", "/src/web");
  v.setCheckoutEnvironment("/src/web", "production");
  v.setSecret(DB, "p", "production");
  v.renameEnvironment("production", "prod");
  expect(v.listEnvironments()).toEqual(["prod"]);
  expect(v.getSecret(DB, "prod")).toBe("p");
  expect(v.checkoutFor("/src/web")?.environment).toBe("prod");
});

test("reads and writes are audited with their environment", () => {
  const v = memVault();
  v.addEnvironment("prod");
  v.setSecret(DB, "p", "prod");
  v.record("reveal", DB, "prod");
  const rows = v.listAudit(10);
  expect(rows.map((r) => [r.event, r.environment])).toEqual([
    ["reveal", "prod"],
    ["set", "prod"],
  ]);
});

test("a synced vault refuses environments until they sync", () => {
  const v = memVault();
  v.setMeta(SYNC_VAULT_META, "vault-id");
  expect(() => v.addEnvironment("prod")).toThrow(/don't sync yet/);
  expect(v.listEnvironments()).toEqual([]);
});

test("schema 6 keeps every value of an older vault, as a shared value", () => {
  const key = generateDataKey();
  const file = join(tempDir(), "vault.db");
  const before = openVault(key, file);
  before.setSecret(DB, "kept");
  before.close();
  // Back to schema 5's table, so the migration runs on a real older layout.
  const db = new Database(file);
  db.exec(`
    CREATE TABLE secrets_v5 (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL,
      project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL, key TEXT NOT NULL,
      value_ciphertext BLOB NOT NULL, nonce BLOB NOT NULL, environment TEXT,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, key));
    INSERT INTO secrets_v5 SELECT id, scope, project_id, key, value_ciphertext, nonce, NULL, created_at, updated_at FROM secrets;
    DROP TABLE secrets; ALTER TABLE secrets_v5 RENAME TO secrets;
    DROP TABLE environments;
    ALTER TABLE projects DROP COLUMN environment;
    ALTER TABLE audit_log DROP COLUMN environment;
    ALTER TABLE projects DROP COLUMN env_files;
    PRAGMA user_version = 5;
  `);
  db.close();
  const after = openVault(key, file);
  open.push(after);
  expect(after.getSecret(DB)).toBe("kept");
  expect(after.describeSecret(DB)?.environments).toBeNull();
  expect(after.listEnvironments()).toEqual([]);
});

// ---- The CLI -----------------------------------------------------------------------

async function cli(args: string[]): Promise<{ code: number; out: string; err: string }> {
  capture();
  const errWrite = process.stderr.write.bind(process.stderr);
  const stderr: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => (stderr.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    const code = await runCli(args);
    return { code, out: captured.join("\n"), err: capturedErr.join("\n") + stderr.join("") };
  } finally {
    process.stderr.write = errWrite;
    console.log = realLog;
    console.error = realError;
  }
}

test("env add brings dev with it, and env lists both", async () => {
  isolateEnv({ prefix: "envs" });
  expect((await cli(["env", "add", "prod"])).code).toBe(0);
  const listed = await cli(["env"]);
  expect(listed.out).toContain("dev");
  expect(listed.out).toContain("prod");
  expect((await cli(["env", "add", "Prod!"])).code).toBe(2);
});

test("set --env on a shared key needs --per-env, and keeps the old value elsewhere", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/DATABASE_URL", "--value", "dev-url"]);
  const refused = await cli(["set", "web/DATABASE_URL", "--env", "prod", "--value", "prod-url"]);
  expect(refused.code).toBe(1);
  expect(refused.out).toContain("--per-env");
  expect((await cli(["set", "web/DATABASE_URL", "--env", "prod", "--per-env", "--value", "prod-url"])).code).toBe(0);
  expect((await cli(["get", "web/DATABASE_URL", "--reveal"])).out).toBe("dev-url");
  expect((await cli(["get", "web/DATABASE_URL", "--env", "prod", "--reveal"])).out).toBe("prod-url");
});

test("get in an environment with no value fails and names it", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod", "staging"]);
  await cli(["set", "web/DATABASE_URL", "--env", "prod", "--value", "prod-url"]);
  const missing = await cli(["get", "web/DATABASE_URL", "--env", "staging", "--reveal"]);
  expect(missing.code).toBe(1);
  expect(missing.out).toContain("no value for staging");
  expect(missing.out).not.toContain("prod-url");
});

test("ls shows a column per environment and never a value", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/PORT", "--value", "3000"]);
  await cli(["set", "web/DATABASE_URL", "--env", "prod", "--value", "prod-url"]);
  const listed = await cli(["ls"]);
  expect(listed.out).toContain("shared");
  expect(listed.out).toContain("missing");
  expect(listed.out).not.toContain("prod-url");
  expect(listed.out).not.toContain("3000");
  const json = JSON.parse((await cli(["ls", "--json"])).out) as { key: string; environments: string[] | null }[];
  expect(json.find((s) => s.key === "DATABASE_URL")?.environments).toEqual(["prod"]);
  expect(json.find((s) => s.key === "PORT")?.environments).toBeNull();
});

test("rm --env removes one environment's value", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/K", "--env", "dev", "--value", "d"]);
  await cli(["set", "web/K", "--env", "prod", "--value", "p"]);
  expect((await cli(["rm", "web/K", "--env", "prod", "--yes"])).code).toBe(0);
  expect((await cli(["get", "web/K", "--env", "dev", "--reveal"])).out).toBe("d");
  expect((await cli(["get", "web/K", "--env", "prod"])).code).toBe(1);
});

test("set --shared replaces per-environment values and keeps them in a backup", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/K", "--env", "dev", "--value", "d"]);
  await cli(["set", "web/K", "--env", "prod", "--value", "p"]);
  const plain = await cli(["set", "web/K", "--value", "x"]);
  expect(plain.code).toBe(1);
  expect(plain.out).toContain("--shared");
  const shared = await cli(["set", "web/K", "--shared", "--value", "one"]);
  expect(shared.code).toBe(0);
  expect(shared.out + shared.out).toContain("backup");
  expect((await cli(["get", "web/K", "--env", "prod", "--reveal"])).out).toBe("one");
});

test("env rm refuses while values exist, and --force removes them", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/K", "--env", "prod", "--value", "p"]);
  expect((await cli(["env", "rm", "prod"])).code).toBe(1);
  expect((await cli(["env", "rm", "prod", "--force"])).code).toBe(0);
  expect((await cli(["env"])).out).not.toContain("prod");
});

test("env use picks the environment for a registered checkout", async () => {
  const home = isolateEnv({ prefix: "envs" });
  const project = realpathSync(mkdtempSync(join(tmpdir(), "kerstel-envs-project-")));
  temps.push(project);
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/K", "--env", "dev", "--value", "d"]);
  await cli(["set", "web/K", "--env", "prod", "--value", "p"]);
  const v = openVault(
    Buffer.from((await Bun.file(join(home, "vault.key")).text()).trim(), "base64"),
    join(home, "vault.db"),
  );
  v.registerProject("web", project);
  v.close();
  const cwd = process.cwd();
  try {
    mkdirSync(join(project, "src"));
    process.chdir(join(project, "src"));
    expect((await cli(["env", "use", "prod"])).code).toBe(0);
    expect((await cli(["get", "web/K", "--reveal"])).out).toBe("p");
    process.env.KERSTEL_ENV = "dev";
    expect((await cli(["get", "web/K", "--reveal"])).out).toBe("d");
    delete process.env.KERSTEL_ENV;
    expect((await cli(["env", "use", "--reset"])).code).toBe(0);
    expect((await cli(["get", "web/K", "--reveal"])).out).toBe("d");
  } finally {
    process.chdir(cwd);
  }
});

test("run resolves in the chosen environment, and hands the child a ticket", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/K", "--env", "dev", "--value", "dev-value"]);
  await cli(["set", "web/K", "--env", "prod", "--value", "prod-value"]);
  const dir = tempDir();
  const out = join(dir, "out.json");
  const script = join(dir, "print.cjs");
  writeFileSync(
    script,
    `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({ k: process.env.K, t: process.env.${TICKET_VARIABLE} }));`,
  );
  process.env.K = "ks:web";
  try {
    expect((await cli(["run", "--env", "prod", "--", "node", script])).code).toBe(0);
  } finally {
    delete process.env.K;
  }
  const seen = JSON.parse(await Bun.file(out).text()) as { k: string; t: string };
  expect(seen.k).toBe("prod-value");
  expect(checkTicket(seen.t)).toEqual({ ok: true, environment: "prod" });
});

test("run fails on a key with no value in the chosen environment", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  await cli(["set", "web/K", "--env", "dev", "--value", "dev-value"]);
  process.env.K = "ks:web";
  try {
    const result = await cli(["run", "--env", "prod", "--", "node", "-e", "0"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("no value for prod");
    expect(result.out).not.toContain("dev-value");
  } finally {
    delete process.env.K;
  }
});

test("sync setup refuses a vault with environments", async () => {
  isolateEnv({ prefix: "envs" });
  await cli(["env", "add", "prod"]);
  const result = await cli(["sync", "setup", "http://127.0.0.1:9", "--yes"]);
  expect(result.code).toBe(1);
  expect(result.out).toContain("environments don't sync yet");
});

test("with no dev and nothing picking, shared keys still read and per-environment ones say what to do", () => {
  expect(chooseEnvironment({ env: {}, environments: ["prod"] })).toEqual({ ok: true, environment: null });
  const v = memVault();
  v.addEnvironment("prod");
  v.setSecret({ scope: "web", key: "PORT" }, "3000");
  v.setSecret(DB, "p", "prod");
  expect(v.lookupSecret({ scope: "web", key: "PORT" }, null)).toMatchObject({ found: true, value: "3000" });
  expect(v.lookupSecret(DB, null)).toMatchObject({ found: false, reason: "no-value-here", environment: null });
});
