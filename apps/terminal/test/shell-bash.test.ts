// Kerstel Terminal's bash integration: each command the user types is labelled
// and marked once, without breaking the user's own DEBUG trap or PROMPT_COMMAND.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const rcfile = join(import.meta.dir, "../src-tauri/shell/kerstel.bash");
const bash = Bun.which("bash");
const home = mkdtempSync(join(tmpdir(), "ks-term-bash-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

type Mark = { kind: "cmd"; text: string } | { kind: "end"; code: number };

/** Runs an interactive bash with the integration, typing `lines`, and returns its marks in order. */
function marks(profile: string, lines: string[]): Mark[] {
  writeFileSync(join(home, ".bash_profile"), profile);
  const run = Bun.spawnSync([bash!, "--rcfile", rcfile, "-i"], {
    stdin: new TextEncoder().encode(lines.join("\n") + "\n"),
    env: { HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color" },
    cwd: home,
  });
  const out = run.stdout.toString();
  const found: Mark[] = [];
  for (const m of out.matchAll(/\x1b\](6973;cmd;([A-Za-z0-9+/=]*)|133;D;(\d+))\x07/g)) {
    if (m[2] !== undefined) found.push({ kind: "cmd", text: Buffer.from(m[2], "base64").toString() });
    else found.push({ kind: "end", code: Number(m[3]) });
  }
  return found;
}

const labels = (ms: Mark[]) => ms.flatMap((m) => (m.kind === "cmd" ? [m.text] : []));

describe.skipIf(!bash)("bash integration", () => {
  test("labels and ends each command once", () => {
    const ms = marks("", ["echo one", "false", "exit"]);
    expect(ms).toEqual([
      { kind: "cmd", text: "echo one" },
      { kind: "end", code: 0 },
      { kind: "cmd", text: "false" },
      { kind: "end", code: 1 },
      { kind: "cmd", text: "exit" },
    ]);
  });

  test("labels a command history skipped with its own text", () => {
    const ms = marks("HISTCONTROL=ignoreboth\n", ["echo one", " echo spaced", "echo one", "exit"]);
    expect(labels(ms)).toEqual(["echo one", "echo spaced", "echo one", "exit"]);
  });

  test("labels a skipped command that starts like the one before with its own text", () => {
    const ms = marks("HISTCONTROL=ignoreboth\n", ["echo one", " echo", "exit"]);
    expect(labels(ms)).toEqual(["echo one", "echo", "exit"]);
  });

  test("labels a repeated pipeline in full", () => {
    const ms = marks("HISTCONTROL=ignoreboth\n", ["echo a | cat", "echo a | cat", "true && echo b", "true && echo b", "exit"]);
    expect(labels(ms)).toEqual(["echo a | cat", "echo a | cat", "true && echo b", "true && echo b", "exit"]);
  });

  test("keeps the user's own DEBUG trap working", () => {
    const hits = join(home, "hits");
    rmSync(hits, { force: true });
    const ms = marks(`trap 'echo x >> "${hits}"' DEBUG\n`, ["echo one", "exit"]);
    expect(labels(ms)).toEqual(["echo one", "exit"]);
    expect(readFileSync(hits, "utf8").length).toBeGreaterThan(0);
  });

  test("runs every PROMPT_COMMAND entry before arming, when it is an array", () => {
    // bash 5.1 and later run each element of an array PROMPT_COMMAND, which systemd's
    // /etc/profile.d hook relies on. Older bash only runs the first, so skip there.
    const v = Bun.spawnSync([bash!, "-c", 'echo "${BASH_VERSINFO[0]} ${BASH_VERSINFO[1]}"']).stdout.toString().trim();
    const [major, minor] = v.split(" ").map(Number);
    if (major < 5 || (major === 5 && minor < 1)) return;
    const ms = marks("my_hook() { :; }\nPROMPT_COMMAND=(my_hook my_hook)\n", ["echo one", "exit"]);
    expect(labels(ms)).toEqual(["echo one", "exit"]);
  });
});
