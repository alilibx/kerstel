// What dropping files on a pane types (ui/drop.js).
import { describe, expect, test } from "bun:test";
import "../ui/drop.js";

const { quote, typed } = (globalThis as any).KTDrop;

/** The words a shell reads from `text`, one per line. */
function words(shell: string, text: string): string[] {
  const out = Bun.spawnSync([shell, "-c", `for w in ${text}; do printf '%s\\n' "$w"; done`]);
  return out.stdout.toString().split("\n").slice(0, -1);
}

describe("a dropped path", () => {
  test("goes in as it is when the shell needs no quotes", () => {
    expect(quote("/Users/ana/app/src/index.ts")).toBe("/Users/ana/app/src/index.ts");
    expect(quote("/tmp/a-b_c+d@e%f=g:h,i")).toBe("/tmp/a-b_c+d@e%f=g:h,i");
  });

  test("goes in single quotes when it has spaces or characters the shell reads", () => {
    expect(quote("/Users/ana/My Files/a.txt")).toBe("'/Users/ana/My Files/a.txt'");
    expect(quote("/tmp/$HOME")).toBe("'/tmp/$HOME'");
    expect(quote("/tmp/it's")).toBe("'/tmp/it'\\''s'");
  });

  test("reaches the shell as exactly one word, whatever its name holds", () => {
    const names = ["/tmp/plain", "/tmp/two words", "/tmp/it's", "/tmp/$(rm -rf ~)", "/tmp/`x`", "/tmp/a;b|c&d", "/tmp/*?[x]", "/tmp/\"q\"", "/tmp/back\\slash", "/tmp/ünïcode", "/tmp/~tilde", "/tmp/!bang"];
    for (const shell of ["bash", "sh"]) {
      expect(words(shell, typed(names).text)).toEqual(names);
    }
  });
});

describe("a drop", () => {
  test("types every path, separated by spaces, with a space after the last", () => {
    expect(typed(["/a", "/b c"])).toEqual({ text: "/a '/b c' ", skipped: 0 });
  });

  test("leaves out names with control characters, which could act on the terminal", () => {
    expect(typed(["/tmp/ok", "/tmp/esc\x1b[201~; rm -rf ~", "/tmp/new\nline"])).toEqual({ text: "/tmp/ok ", skipped: 2 });
    expect(typed(["/tmp/\x07"])).toEqual({ text: "", skipped: 1 });
    expect(typed([])).toEqual({ text: "", skipped: 0 });
  });
});
