import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A short block of instructions for coding agents, which `kerstel init` offers
 * to add to a project's AGENTS.md (or CLAUDE.md) and `kerstel uninstall`
 * removes. It tells an agent working in the project to run code through
 * Kerstel and never to print a value.
 *
 * It is advice, not a control: an agent that ignores it can still reveal a
 * value. The docs page on coding agents says so.
 *
 * The block sits between two marker lines, so a re-run finds it, brings it up
 * to date, and never adds a second copy. It names no scope, so it stays the
 * same in every project and in a monorepo with several scopes.
 */

export const AGENT_NOTES_START = "<!-- kerstel:agent-notes:start -->";
export const AGENT_NOTES_END = "<!-- kerstel:agent-notes:end -->";

/** The files agents read, in the order init looks for one to add the block to. */
export const AGENT_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export const AGENT_NOTES_BODY = `## Secrets: Kerstel

This project keeps its secrets in Kerstel, a local vault. Its \`.env\` files hold references such as \`DATABASE_URL=ks:web\`, not values. Kerstel fills in the values when a command runs through it.

- Run the project's scripts as usual (\`npm run dev\`, \`bun run test\`). They are wired through Kerstel and get their values. To give secrets to a command that isn't a script, run \`kerstel exec -- <command>\` for Node or Bun, or \`kerstel run -- <command>\` for anything else, from the folder that holds the \`.env\` file, since that is where Kerstel reads the references.
- Never print a secret. Don't run \`kerstel get --reveal\` or \`kerstel resolve\`, and don't print \`process.env\` or a value the code reads: anything printed lands in your context and the transcript.
- \`kerstel ls\` and \`kerstel refs\` list secrets by name, without values. \`kerstel doctor\` explains a setup problem, such as an app that receives \`ks:web\` instead of a value. Never fix one by writing the real value into a file.
- If the project needs a new secret, don't ask for it in the chat. Ask the person to store it, in \`kerstel ui\` or by piping it to \`kerstel set <scope>/<KEY>\`. If your tool can collect a secret privately into a file, store it yourself with \`kerstel set <scope>/<KEY> < <file>\`. Then add \`KEY=ks:<scope>\` to \`.env\`. The scope is the name after \`ks:\` on the other lines, or \`global\` for a key all your projects share.`;

export function agentNotesBlock(eol = "\n"): string {
  return [AGENT_NOTES_START, ...AGENT_NOTES_BODY.split("\n"), AGENT_NOTES_END].join(eol);
}

/** Where the block is, as [start of the start line, end of the end line], or null. */
function findBlock(source: string): [number, number] | null {
  const start = source.indexOf(AGENT_NOTES_START);
  if (start === -1) return null;
  const endMarker = source.indexOf(AGENT_NOTES_END, start);
  if (endMarker === -1) return null;
  return [start, endMarker + AGENT_NOTES_END.length];
}

export function hasAgentNotes(source: string): boolean {
  return findBlock(source) !== null;
}

function eolOf(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

/** The file with the block added at the end, or brought up to date where it already is. */
export function withAgentNotes(source: string): string {
  if (source.trim() === "") return `${agentNotesBlock()}\n`;
  const eol = eolOf(source);
  const block = agentNotesBlock(eol);
  const found = findBlock(source);
  if (found) return source.slice(0, found[0]) + block + source.slice(found[1]);
  const trimmed = source.replace(/(\r?\n)*$/, "");
  return `${trimmed}${eol}${eol}${block}${eol}`;
}

/**
 * The file with the block taken out, and the blank lines init put before it.
 * A file that held only the block is left empty, not deleted: init never
 * creates one, so it was the user's before.
 */
export function withoutAgentNotes(source: string): { changed: boolean; contents: string } {
  const found = findBlock(source);
  if (!found) return { changed: false, contents: source };
  const eol = eolOf(source);
  const before = source.slice(0, found[0]).replace(/(\r?\n)*$/, "");
  const after = source.slice(found[1]).replace(/^(\r?\n)*/, "");
  let contents = before;
  if (after !== "") contents += (before === "" ? "" : `${eol}${eol}`) + after;
  else if (before !== "") contents += eol;
  return { changed: true, contents };
}

export type AgentNotesPlan =
  /** The block is there and current: nothing to do or ask. */
  | { kind: "current"; path: string; file: string }
  /** The block is there from an older Kerstel: brought up to date without asking. */
  | { kind: "outdated"; path: string; file: string; before: string; after: string }
  /** No block yet: init asks. */
  | { kind: "missing"; path: string; file: string; before: string; after: string };

function readOrNull(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * What init would do in `root`. The block goes in the file that already holds
 * it, else AGENTS.md if there is one, else CLAUDE.md. Null when neither file
 * exists, since a project with no instructions for agents gets no new file
 * and no question, or when one cannot be read: init leaves it alone rather
 * than guess.
 */
export function planAgentNotes(root: string): AgentNotesPlan | null {
  const present: { file: string; path: string; source: string }[] = [];
  for (const file of AGENT_FILES) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    const source = readOrNull(path);
    if (source === null) return null;
    present.push({ file, path, source });
  }

  const holder = present.find((entry) => hasAgentNotes(entry.source));
  if (holder) {
    const after = withAgentNotes(holder.source);
    return after === holder.source
      ? { kind: "current", path: holder.path, file: holder.file }
      : { kind: "outdated", path: holder.path, file: holder.file, before: holder.source, after };
  }

  const target = present[0];
  if (!target) return null;
  return { kind: "missing", path: target.path, file: target.file, before: target.source, after: withAgentNotes(target.source) };
}

/**
 * The agent files holding the block in `root` and every folder above it, up
 * to and including the repository root (the first folder with a `.git`), or
 * only `root` outside a repository. `uninstall` uses it to find the block that
 * init put at a monorepo's root.
 */
export function agentNotesFilesFrom(root: string): string[] {
  const folders: string[] = [];
  let current = root;
  for (;;) {
    folders.push(current);
    if (existsSync(join(current, ".git"))) break;
    const parent = dirname(current);
    if (parent === current) return [root].flatMap(filesWithNotes);
    current = parent;
  }
  return folders.flatMap(filesWithNotes);
}

function filesWithNotes(folder: string): string[] {
  return AGENT_FILES.map((file) => join(folder, file)).filter((path) => {
    const source = readOrNull(path);
    return source !== null && hasAgentNotes(source);
  });
}
