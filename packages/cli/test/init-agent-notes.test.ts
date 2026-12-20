import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_NOTES_BODY,
  AGENT_NOTES_END,
  AGENT_NOTES_START,
  agentNotesBlock,
  agentNotesFilesFrom,
  planAgentNotes,
  withAgentNotes,
  withoutAgentNotes,
} from "../src/init/agent-notes";

const dirs: string[] = [];

function folder(files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "kerstel-agent-notes-"));
  dirs.push(root);
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(root, name), contents);
  return root;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const RULES = "# Rules\n\nWrite tests first.\n";

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

test("the note is added after the file's own text, with one blank line between", () => {
  expect(withAgentNotes(RULES)).toBe(`${RULES}\n${agentNotesBlock()}\n`);
  expect(withAgentNotes("# Rules")).toBe(`# Rules\n\n${agentNotesBlock()}\n`);
});

test("adding the note twice leaves one copy", () => {
  const once = withAgentNotes(RULES);
  expect(withAgentNotes(once)).toBe(once);
  expect(count(withAgentNotes(once), AGENT_NOTES_START)).toBe(1);
});

test("an older note is replaced in place, and the text around it is kept", () => {
  const old = `# Rules\n\n${AGENT_NOTES_START}\nOld advice.\n${AGENT_NOTES_END}\n\n## More\n`;
  expect(withAgentNotes(old)).toBe(`# Rules\n\n${agentNotesBlock()}\n\n## More\n`);
});

test("a file with Windows line endings keeps them", () => {
  const crlf = "# Rules\r\n\r\nWrite tests first.\r\n";
  const added = withAgentNotes(crlf);
  expect(added.replace(/\r\n/g, "")).not.toContain("\n");
  expect(withoutAgentNotes(added).contents).toBe(crlf);
});

test("taking the note out restores the file init added it to, ending in one newline", () => {
  expect(withoutAgentNotes(withAgentNotes(RULES))).toEqual({ changed: true, contents: RULES });
  expect(withoutAgentNotes(withAgentNotes("# Rules")).contents).toBe("# Rules\n");
  expect(withoutAgentNotes(withAgentNotes("# Rules\n\n\n")).contents).toBe("# Rules\n");
  expect(withoutAgentNotes(RULES)).toEqual({ changed: false, contents: RULES });
});

test("taking the note out of the middle of a file keeps both sides", () => {
  const source = `# Rules\n\n${agentNotesBlock()}\n\n## More\n`;
  expect(withoutAgentNotes(source).contents).toBe("# Rules\n\n## More\n");
});

test("a file that held only the note is left empty", () => {
  expect(withoutAgentNotes(`${agentNotesBlock()}\n`)).toEqual({ changed: true, contents: "" });
});

test("a folder with no AGENTS.md or CLAUDE.md gets no plan", () => {
  expect(planAgentNotes(folder())).toBeNull();
  expect(planAgentNotes(folder({ "README.md": "# Hi\n" }))).toBeNull();
});

test("AGENTS.md is preferred over CLAUDE.md", () => {
  const root = folder({ "AGENTS.md": RULES, "CLAUDE.md": "@AGENTS.md\n" });
  const plan = planAgentNotes(root);
  expect(plan?.kind).toBe("missing");
  expect(plan?.file).toBe("AGENTS.md");
});

test("CLAUDE.md is used when it is the only agent file", () => {
  const plan = planAgentNotes(folder({ "CLAUDE.md": RULES }));
  expect(plan).toMatchObject({ kind: "missing", file: "CLAUDE.md", before: RULES, after: withAgentNotes(RULES) });
});

test("the file that already holds the note is the one planned, current or outdated", () => {
  const current = folder({ "AGENTS.md": RULES, "CLAUDE.md": withAgentNotes(RULES) });
  expect(planAgentNotes(current)).toMatchObject({ kind: "current", file: "CLAUDE.md" });

  const stale = `${AGENT_NOTES_START}\nOld advice.\n${AGENT_NOTES_END}\n`;
  const outdated = folder({ "AGENTS.md": stale });
  expect(planAgentNotes(outdated)).toMatchObject({ kind: "outdated", file: "AGENTS.md", before: stale, after: `${agentNotesBlock()}\n` });
});

test("the files holding the note are found up to the repository root, and no further", () => {
  const above = folder({ "AGENTS.md": withAgentNotes(RULES) });
  const repo = join(above, "repo");
  const pkg = join(repo, "apps", "web");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), withAgentNotes(RULES));
  writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
  writeFileSync(join(pkg, "CLAUDE.md"), withAgentNotes(RULES));

  expect(agentNotesFilesFrom(pkg)).toEqual([join(pkg, "CLAUDE.md"), join(repo, "AGENTS.md")]);
});

test("outside a repository only the folder itself is searched", () => {
  const above = folder({ "AGENTS.md": withAgentNotes(RULES) });
  const project = join(above, "project");
  mkdirSync(project);
  expect(agentNotesFilesFrom(project)).toEqual([]);
});

test("the coding agents docs page shows the note exactly as init writes it", () => {
  const page = readFileSync(join(import.meta.dir, "../../../apps/website/src/pages/docs/coding-agents.md"), "utf8");
  expect(page).toContain(agentNotesBlock());
  expect(page).toContain(AGENT_NOTES_BODY);
});
