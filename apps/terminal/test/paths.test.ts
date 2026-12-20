// Kerstel Terminal's path picking (ui/paths.js): which words in a line could be
// file paths, and where they sit.
import { describe, expect, test } from "bun:test";
import "../ui/paths.js";

const { candidates } = (globalThis as any).KTPaths;
const words = (line: string) => candidates(line).map((c: any) => c.text);

describe("path candidates", () => {
  test("finds paths, relative and absolute, with their place in the line", () => {
    const line = "error in src/main.rs and /etc/hosts";
    expect(words(line)).toEqual(["error", "in", "src/main.rs", "and", "/etc/hosts"]);
    const c = candidates(line)[2];
    expect(line.slice(c.start, c.end)).toBe("src/main.rs");
  });

  test("keeps a line and column, and drops sentence punctuation", () => {
    expect(words("see src/app.ts:12:5, then README.md.")).toEqual(["see", "src/app.ts:12:5", "then", "README.md"]);
    expect(words("at ./lib/x.js:40:")).toEqual(["at", "./lib/x.js:40"]);
  });

  test("leaves out quotes and brackets around a path", () => {
    expect(words(`open "~/notes/todo.md" (or 'a b')`)).toEqual(["open", "~/notes/todo.md", "or"]); // one-letter words are skipped
  });

  test("skips flags, numbers, web links and labels", () => {
    expect(words("ls -la 42 3.14 https://kerstel.dev/x mailto:a@b.c Status: ok")).toEqual(["ls", "Status", "ok"]);
  });

  test("looks at no more than 40 words in a line", () => {
    expect(candidates(Array.from({ length: 100 }, (_, i) => `f${i}`).join(" ")).length).toBe(40);
  });
});
