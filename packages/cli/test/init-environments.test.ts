import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseInitArgs, runInit, type InitOptions } from "../src/commands/init";
import { uninstallCommand } from "../src/commands/uninstall";
import { startDaemon, type DaemonHandle } from "../src/daemon/server";
import { ensureToken } from "../src/daemon/token";
import { envFileSuffix, suggestEnvironmentName } from "../src/environment";
import { listBackups, readBackupVault } from "../src/init/backup";
import { collectKeys, environmentValues, loadEnvFiles, splitByEnvironment } from "../src/init/collect";
import { discoverEnvFiles } from "../src/init/detect";
import { DefaultsPrompter, ScriptedPrompter } from "../src/init/prompts";
import { projectStatus } from "../src/init/status";
import { socketPath } from "../src/paths";
import { loadOrCreateDataKey } from "../src/vault/keychain";
import { openVault, SYNC_VAULT_META, type Vault } from "../src/vault/store";
import { isolateEnv, restoreEnv } from "./helpers/isolate-env";

let handle: DaemonHandle | null = null;
let daemonVault: Vault | null = null;
const createdDirs: string[] = [];

/** init's self-check needs a daemon serving this test's KERSTEL_HOME (see init.test.ts). */
async function bootLocalDaemon(): Promise<void> {
  const token = ensureToken();
  const { key, backend } = await loadOrCreateDataKey();
  daemonVault = openVault(key);
  handle = await startDaemon({ vault: daemonVault, socketPath: socketPath(), token, backendName: backend });
}

async function withVault<T>(use: (vault: Vault) => T): Promise<T> {
  const { key } = await loadOrCreateDataKey();
  const vault = openVault(key);
  try {
    return use(vault);
  } finally {
    vault.close();
  }
}

function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kerstel-init-envs-"));
  createdDirs.push(root);
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(root, dirname(name)), { recursive: true });
    writeFileSync(join(root, name), contents);
  }
  return root;
}

function options(root: string, args: string[] = []): InitOptions {
  const parsed = parseInitArgs(args, root);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed;
}

/** Everything console.log printed while `body` ran. */
async function captureLog(body: () => Promise<unknown>): Promise<{ out: string; result: unknown }> {
  const captured: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => captured.push(args.map(String).join(" "));
  try {
    const result = await body();
    return { out: captured.join("\n"), result };
  } finally {
    console.log = realLog;
  }
}

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  if (daemonVault) daemonVault.close();
  daemonVault = null;
  const home = process.env.KERSTEL_HOME;
  if (home && home.startsWith(tmpdir())) createdDirs.push(home);
  restoreEnv();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const PACKAGE = '{\n  "name": "shop",\n  "scripts": {\n    "dev": "vite"\n  }\n}\n';
const REF = { scope: "shop", key: "DATABASE_URL" };

/** A project whose .env.production loads its own DATABASE_URL, and shares STRIPE_KEY. */
function shopFiles(): Record<string, string> {
  return {
    "package.json": PACKAGE,
    ".env": "DATABASE_URL=postgres://app:dev-secret-pw@db/app\nSTRIPE_KEY=sk_test_same_everywhere\n",
    ".env.production": "DATABASE_URL=postgres://app:prod-secret-pw@db/app\n",
  };
}

test("envFileSuffix and suggestEnvironmentName name the environment of a file", () => {
  expect(envFileSuffix(".env")).toBeNull();
  expect(envFileSuffix(".env.local")).toBeNull();
  expect(envFileSuffix(".env.production")).toBe("production");
  expect(envFileSuffix(".env.Production.local")).toBe("production");

  expect(suggestEnvironmentName("production", [])).toBe("prod");
  expect(suggestEnvironmentName("development", [])).toBe("dev");
  expect(suggestEnvironmentName("qa", [])).toBe("qa");
  // An environment the vault already has under the long name wins.
  expect(suggestEnvironmentName("production", ["production"])).toBe("production");
  expect(suggestEnvironmentName("my_env", [])).toBeNull();
});

test("each environment loads .env.<env>.local, .env.local, .env.<env>, then .env", () => {
  const root = makeProject({
    ".env": "A=base\nB=same\nE=base-e\n",
    ".env.local": "C=local\nE=local-e\n",
    ".env.production": "A=prod-a\nE=prod-e\n",
    ".env.production.local": "D=prod-local\n",
  });
  const loaded = loadEnvFiles(discoverEnvFiles(root));
  const mapping = new Map([["production", "prod"]]);
  const values = environmentValues(loaded, mapping, ["dev", "prod"]);
  expect(Object.fromEntries(values.get("dev")!)).toEqual({ A: "base", B: "same", C: "local", E: "local-e" });
  expect(Object.fromEntries(values.get("prod")!)).toEqual({ A: "prod-a", B: "same", C: "local", D: "prod-local", E: "local-e" });

  const keys = collectKeys(loaded);
  const split = splitByEnvironment(keys, loaded, mapping, ["dev", "prod"]);
  const byName = Object.fromEntries(keys.map((key) => [key.key, key]));
  expect(split.map((key) => key.key).sort()).toEqual(["A", "D"]);
  expect(byName.A!.environments).toEqual({ dev: "base", prod: "prod-a" });
  expect(byName.A!.conflicts).toEqual([]);
  // A key only production loads has no value in dev.
  expect(byName.D!.environments).toEqual({ prod: "prod-local" });
  // .env.local outranks .env.production, as the frameworks load it: one value.
  expect(byName.E!.environments).toBeNull();
  expect(byName.E!.value).toBe("local-e");
  expect(byName.E!.conflicts.sort()).toEqual([".env", ".env.production"]);
  expect(byName.B!.environments).toBeNull();
});

test("a skipped file keeps today's behaviour, and one environment never splits", () => {
  const root = makeProject({ ".env": "A=base\n", ".env.test": "A=test\n" });
  const loaded = loadEnvFiles(discoverEnvFiles(root));
  const keys = collectKeys(loaded);
  expect(splitByEnvironment(keys, loaded, new Map([["test", null]]), ["dev"])).toEqual([]);
  expect(keys[0]!.value).toBe("test");
  expect(keys[0]!.environments).toBeNull();
});

test("init --yes keeps a value per environment and points every file at one reference", async () => {
  isolateEnv({ prefix: "init-envs-yes" });
  await bootLocalDaemon();
  const root = makeProject(shopFiles());

  const { out, result } = await captureLog(() => runInit(options(root, ["--yes"]), new DefaultsPrompter()));
  expect(result).toBe(0);
  expect(out).toContain("1 key loads a different value per environment");
  expect(out).toContain("→ prod");
  expect(out).toContain("per environment: dev, prod");
  expect(out).toContain("Self-check passed");
  expect(out).toContain("KERSTEL_ENV=prod");
  for (const value of ["dev-secret-pw", "prod-secret-pw", "sk_test_same_everywhere"]) expect(out).not.toContain(value);

  expect(readFileSync(join(root, ".env"), "utf8")).toBe("DATABASE_URL=ks:shop\nSTRIPE_KEY=ks:shop\n");
  expect(readFileSync(join(root, ".env.production"), "utf8")).toBe("DATABASE_URL=ks:shop\n");

  await withVault((vault) => {
    expect(vault.listEnvironments()).toEqual(["dev", "prod"]);
    expect(vault.describeSecret(REF)?.environments).toEqual(["dev", "prod"]);
    expect(vault.getSecret(REF, "dev")).toBe("postgres://app:dev-secret-pw@db/app");
    expect(vault.getSecret(REF, "prod")).toBe("postgres://app:prod-secret-pw@db/app");
    expect(vault.describeSecret({ scope: "shop", key: "STRIPE_KEY" })?.environments).toBeNull();
    expect(vault.getSecret({ scope: "shop", key: "STRIPE_KEY" })).toBe("sk_test_same_everywhere");
  });

  // Both originals are in the backup, so uninstall can put them back.
  expect(listBackups("shop")).toHaveLength(1);

  // A second run finds only references: no environment question, nothing to do.
  const again = await captureLog(() => runInit(options(root), new ScriptedPrompter([])));
  expect(again.result).toBe(0);
  expect(again.out).toContain("Already migrated");
});

test("--no-environments keeps one value per key, the highest-precedence file's", async () => {
  isolateEnv({ prefix: "init-envs-off" });
  await bootLocalDaemon();
  const root = makeProject(shopFiles());

  const { out, result } = await captureLog(() =>
    runInit(options(root, ["--yes", "--no-environments"]), new DefaultsPrompter()),
  );
  expect(result).toBe(0);
  expect(out).toContain("--no-environments keeps one value per key");
  await withVault((vault) => {
    expect(vault.listEnvironments()).toEqual([]);
    expect(vault.getSecret(REF)).toBe("postgres://app:prod-secret-pw@db/app");
  });
});

test("the user can rename an environment, or skip its files", async () => {
  isolateEnv({ prefix: "init-envs-rename" });
  await bootLocalDaemon();
  const renamed = makeProject(shopFiles());
  const prompter = new ScriptedPrompter(["rename", "live", "accept", "apply"]);
  expect(await runInit(options(renamed), prompter)).toBe(0);
  expect(prompter.asked[0]).toBe("Keep a value per environment?");
  expect(prompter.asked[1]).toBe(".env.production → which environment? Leave empty to skip.");
  await withVault((vault) => {
    expect(vault.listEnvironments()).toEqual(["dev", "live"]);
    expect(vault.getSecret(REF, "live")).toBe("postgres://app:prod-secret-pw@db/app");
  });

  const skipped = makeProject({ ...shopFiles(), "package.json": PACKAGE.replace('"shop"', '"other"') });
  const { out, result } = await captureLog(() =>
    runInit(options(skipped), new ScriptedPrompter(["rename", "", "accept", "apply"])),
  );
  expect(result).toBe(0);
  expect(out).toContain("each keeps one value");
  await withVault((vault) => {
    expect(vault.describeSecret({ scope: "other", key: "DATABASE_URL" })?.environments).toBeNull();
  });
});

test("an invalid name is asked again", async () => {
  isolateEnv({ prefix: "init-envs-invalid" });
  await bootLocalDaemon();
  const root = makeProject(shopFiles());
  const prompter = new ScriptedPrompter(["rename", "Not Valid", "prod", "accept", "apply"]);
  const { out, result } = await captureLog(() => runInit(options(root), prompter));
  expect(result).toBe(0);
  expect(out).toContain('"Not Valid" is not an environment name');
  await withVault((vault) => expect(vault.listEnvironments()).toEqual(["dev", "prod"]));
});

test("a synced vault keeps one value per key and says why", async () => {
  isolateEnv({ prefix: "init-envs-sync" });
  await withVault((vault) => vault.setMeta(SYNC_VAULT_META, "vault-id"));
  await bootLocalDaemon();
  const root = makeProject(shopFiles());

  const { out, result } = await captureLog(() => runInit(options(root, ["--yes"]), new DefaultsPrompter()));
  expect(result).toBe(0);
  expect(out).toContain("environments don't sync yet");
  await withVault((vault) => {
    expect(vault.listEnvironments()).toEqual([]);
    expect(vault.getSecret(REF)).toBe("postgres://app:prod-secret-pw@db/app");
  });
});

test("--dry-run shows the mapping and stores nothing", async () => {
  isolateEnv({ prefix: "init-envs-dry" });
  const root = makeProject(shopFiles());
  const { out, result } = await captureLog(() => runInit(options(root, ["--dry-run", "--yes"]), new DefaultsPrompter()));
  expect(result).toBe(0);
  expect(out).toContain("→ prod");
  expect(out).toContain("per environment: dev, prod");
  expect(readFileSync(join(root, ".env.production"), "utf8")).toBe("DATABASE_URL=postgres://app:prod-secret-pw@db/app\n");
});

test("a rerun asks which value stays when the vault holds the key shared", async () => {
  isolateEnv({ prefix: "init-envs-conflict" });
  await withVault((vault) => vault.setSecret(REF, "postgres://app:older-secret-pw@db/app"));
  await bootLocalDaemon();
  const root = makeProject(shopFiles());

  const prompter = new ScriptedPrompter(["yes", "accept", "use", "apply"]);
  expect(await runInit(options(root), prompter)).toBe(0);
  expect(prompter.asked[2]).toContain("ks:shop/DATABASE_URL already holds a different value");
  await withVault((vault) => {
    expect(vault.describeSecret(REF)?.environments).toEqual(["dev", "prod"]);
    expect(vault.getSecret(REF, "prod")).toBe("postgres://app:prod-secret-pw@db/app");
  });
  // The vault's old value is the one that lost, so it is saved in the backup.
  const [timestamp] = listBackups("shop");
  const { key } = await loadOrCreateDataKey();
  const saved = readBackupVault("shop", timestamp!, key);
  expect(saved.map((v) => [v.key, v.value, v.environment])).toEqual([["DATABASE_URL", "postgres://app:older-secret-pw@db/app", undefined]]);
});

test("the teammate flow asks only for the environment code reads here", async () => {
  isolateEnv({ prefix: "init-envs-teammate" });
  await withVault((vault) => {
    vault.addEnvironment("dev");
    vault.addEnvironment("prod");
    vault.setSecret(REF, "postgres://app:prod-secret-pw@db/app", "prod");
  });
  await bootLocalDaemon();
  const root = makeProject({ "package.json": PACKAGE, ".env": "DATABASE_URL=ks:shop\n" });

  const prompter = new ScriptedPrompter(["typed-dev-value", "apply"]);
  const { out, result } = await captureLog(() => runInit(options(root), prompter));
  expect(result).toBe(0);
  expect(prompter.asked[0]).toBe("DATABASE_URL in dev · 1 of 1");
  expect(out).toContain("Asked only for dev");
  expect(out).not.toContain("typed-dev-value");
  await withVault((vault) => {
    expect(vault.getSecret(REF, "dev")).toBe("typed-dev-value");
    expect(vault.getSecret(REF, "prod")).toBe("postgres://app:prod-secret-pw@db/app");
  });
});

test("doctor's project status counts a per-environment key in the checkout's environment", async () => {
  isolateEnv({ prefix: "init-envs-status" });
  const root = makeProject({ "package.json": PACKAGE, ".env": "DATABASE_URL=ks:shop\n" });
  await withVault((vault) => {
    vault.addEnvironment("dev");
    vault.addEnvironment("prod");
    vault.setSecret(REF, "postgres://app:prod-secret-pw@db/app", "prod");
    expect(projectStatus(root, vault, "prod")?.references).toMatchObject({ total: 1, resolvable: 1 });
    expect(projectStatus(root, vault, "dev")?.references).toMatchObject({ total: 1, resolvable: 0 });
  });
});

test("a file that already holds a reference keeps the key to one value", () => {
  const root = makeProject({ ".env": "A=ks:shop\n", ".env.production": "A=added-later-plaintext\n" });
  const loaded = loadEnvFiles(discoverEnvFiles(root));
  const keys = collectKeys(loaded);
  expect(splitByEnvironment(keys, loaded, new Map([["production", "prod"]]), ["dev", "prod"])).toEqual([]);
  expect(keys[0]!.environments).toBeNull();
});

test("keys kept in plain text add no environments to the vault", async () => {
  isolateEnv({ prefix: "init-envs-kept" });
  await bootLocalDaemon();
  const root = makeProject(shopFiles());
  expect(await runInit(options(root, ["--yes", "--keep", "DATABASE_URL"]), new DefaultsPrompter())).toBe(0);
  await withVault((vault) => expect(vault.listEnvironments()).toEqual([]));
  expect(readFileSync(join(root, ".env.production"), "utf8")).toBe("DATABASE_URL=postgres://app:prod-secret-pw@db/app\n");
});

test("uninstall after init puts each environment's value back in its own file", async () => {
  isolateEnv({ prefix: "init-envs-uninstall" });
  await bootLocalDaemon();
  const files = shopFiles();
  const root = makeProject(files);
  const { result } = await captureLog(() => runInit(options(root, ["--yes"]), new DefaultsPrompter()));
  expect(result).toBe(0);
  if (handle) await handle.close();
  handle = null;
  daemonVault?.close();
  daemonVault = null;

  const { out, result: code } = await captureLog(() =>
    uninstallCommand(["--yes"], undefined, { path: "/nonexistent/bun", compiled: false }),
  );
  expect(code).toBe(0);
  expect(out).not.toContain("secret-pw");
  for (const name of [".env", ".env.production"]) {
    expect({ name, contents: readFileSync(join(root, name), "utf8") }).toEqual({ name, contents: files[name]! });
  }
});

test("parseInitArgs reads --no-environments", () => {
  expect(options("/tmp/p", ["--no-environments"]).noEnvironments).toBe(true);
  expect(options("/tmp/p").noEnvironments).toBe(false);
});

test("a dotted suffix is its own file, not one every environment loads", () => {
  expect(envFileSuffix(".env.prod.eu.local")).toBe("prod.eu");
  expect(envFileSuffix(".env.prod.eu")).toBe("prod.eu");
  expect(suggestEnvironmentName("prod.eu", [])).toBeNull();
  const root = makeProject({ ".env": "A=base\n", ".env.local": "A=local\n", ".env.prod.eu.local": "A=eu\n", ".env.production": "A=prod\n" });
  const loaded = loadEnvFiles(discoverEnvFiles(root));
  const values = environmentValues(loaded, new Map([["prod.eu", null], ["production", "prod"]]), ["dev", "prod"]);
  expect(values.get("dev")!.get("A")).toBe("local");
  expect(values.get("prod")!.get("A")).toBe("local");
});

test("a reference overridden by plain values still keeps the key to one value", () => {
  const root = makeProject({ ".env": "A=ks:shop\n", ".env.local": "A=local-plain\n", ".env.production.local": "A=prod-plain\n" });
  const loaded = loadEnvFiles(discoverEnvFiles(root));
  const keys = collectKeys(loaded);
  expect(splitByEnvironment(keys, loaded, new Map([["production", "prod"]]), ["dev", "prod"])).toEqual([]);
  expect(keys[0]!.environments).toBeNull();
});

test("a production credential behind a localhost dev value still goes to the vault", async () => {
  isolateEnv({ prefix: "init-envs-classify" });
  await bootLocalDaemon();
  const root = makeProject({
    "package.json": PACKAGE,
    ".env": "DATABASE_URL=postgres://localhost/app\n",
    ".env.production": "DATABASE_URL=postgres://app:prod-secret-pw@db.example.com/app\n",
  });
  const { out, result } = await captureLog(() => runInit(options(root, ["--yes"]), new DefaultsPrompter()));
  expect(result).toBe(0);
  expect(out).not.toContain("prod-secret-pw");
  expect(readFileSync(join(root, ".env.production"), "utf8")).toBe("DATABASE_URL=ks:shop\n");
  await withVault((vault) => {
    expect(vault.getSecret(REF, "prod")).toBe("postgres://app:prod-secret-pw@db.example.com/app");
    expect(vault.getSecret(REF, "dev")).toBe("postgres://localhost/app");
  });
});

test("a suffix that can't be an environment name is offered for renaming", async () => {
  isolateEnv({ prefix: "init-envs-unnamed" });
  await bootLocalDaemon();
  const root = makeProject({
    "package.json": PACKAGE,
    ".env": "DATABASE_URL=postgres://app:dev-secret-pw@db/app\n",
    ".env.my_env": "DATABASE_URL=postgres://app:qa-secret-pw@db/app\n",
  });
  const prompter = new ScriptedPrompter(["rename", "qa", "accept", "apply"]);
  const { out, result } = await captureLog(() => runInit(options(root), prompter));
  expect(result).toBe(0);
  expect(out).toContain(".env.my_env can't name an environment as written");
  await withVault((vault) => {
    expect(vault.listEnvironments()).toEqual(["dev", "qa"]);
    expect(vault.getSecret(REF, "qa")).toBe("postgres://app:qa-secret-pw@db/app");
  });

  // Yes, with the file still skipped, keeps one value and says how to name it.
  const kept = makeProject({
    "package.json": PACKAGE.replace('"shop"', '"other"'),
    ".env": "DATABASE_URL=postgres://app:dev-secret-pw@db/app\n",
    ".env.my_env": "DATABASE_URL=postgres://app:qa-secret-pw@db/app\n",
  });
  const again = await captureLog(() => runInit(options(kept), new ScriptedPrompter(["yes", "accept", "apply"])));
  expect(again.result).toBe(0);
  expect(again.out).toContain("Only the skipped files differ");
});

test("uninstall restores a renamed environment's file from that environment", async () => {
  isolateEnv({ prefix: "init-envs-rename-uninstall" });
  await bootLocalDaemon();
  const files = shopFiles();
  const root = makeProject(files);
  expect(await runInit(options(root), new ScriptedPrompter(["rename", "live", "accept", "apply"]))).toBe(0);
  await withVault((vault) => {
    expect(vault.listProjects()[0]!.envFiles).toEqual({ production: "live" });
    // env rename keeps the record in step.
    vault.renameEnvironment("live", "prod-eu");
    expect(vault.listProjects()[0]!.envFiles).toEqual({ production: "prod-eu" });
  });
  if (handle) await handle.close();
  handle = null;
  daemonVault?.close();
  daemonVault = null;

  const { out, result } = await captureLog(() =>
    uninstallCommand(["--yes"], undefined, { path: "/nonexistent/bun", compiled: false }),
  );
  expect(result).toBe(0);
  expect(out).not.toContain("secret-pw");
  for (const name of [".env", ".env.production"]) {
    expect({ name, contents: readFileSync(join(root, name), "utf8") }).toEqual({ name, contents: files[name]! });
  }
});
