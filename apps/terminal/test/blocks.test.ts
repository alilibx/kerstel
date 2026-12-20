// Kerstel Terminal's command blocks (ui/blocks.js): a command's output range and
// text, and the prompts to jump between.
import { describe, expect, test } from "bun:test";
import "../ui/blocks.js";

const { outputRange, readLines, tailEnd, promptAbove, promptBelow } = (globalThis as any).KTBlocks;

/** A stand-in for xterm's buffer: rows of text, some marked as wrapped from the row above. */
function buffer(rows: (string | [string, "wrapped"])[]) {
  return {
    getLine: (y: number) => {
      const r = rows[y];
      if (r === undefined) return undefined;
      const [text, wrapped] = Array.isArray(r) ? [r[0], true] : [r, false];
      return {
        isWrapped: wrapped,
        getCell: (x: number) => ({ getWidth: () => 1, getChars: () => text[x] ?? "" }),
        translateToString: (trim: boolean, start = 0, end = text.length) => {
          const t = text.slice(start, end);
          return trim ? t.replace(/\s+$/, "") : t;
        },
      };
    },
  };
}

describe("output range", () => {
  test("output that ended with a newline stops on the line before the cursor", () => {
    expect(outputRange(3, 6, 0)).toEqual({ first: 3, last: 5 });
  });

  test("output without a final newline includes the cursor's line, up to the cursor", () => {
    expect(outputRange(3, 3, 5)).toEqual({ first: 3, last: 3, tail: 5 });
  });

  test("a command that printed nothing has no output", () => {
    expect(outputRange(4, 4, 0)).toBe(null);
  });

  test("a mark that scrolled out of the scrollback has no output", () => {
    expect(outputRange(-1, 6, 0)).toBe(null);
  });
});

describe("reading output", () => {
  test("joins wrapped rows, drops trailing spaces and blank lines at the end", () => {
    const b = buffer(["$ make", "building  ", "a very long li", ["ne that wrapped", "wrapped"], "done", "   ", ""]);
    expect(readLines(b, 1, 6)).toEqual(["building", "a very long line that wrapped", "done"]);
  });

  test("stops the last line where the command ended, before the next prompt", () => {
    const b = buffer(["$ printf hi", "hi$ "]);
    expect(readLines(b, 1, 1, 2)).toEqual(["hi"]);
  });

  test("still stops before the prompt after the line rewraps", () => {
    // "abcdefgh" then the prompt "$ ", first on one wide row, then rewrapped at 4 columns.
    expect(readLines(buffer(["abcdefgh$ "]), 0, 0, 8)).toEqual(["abcdefgh"]);
    const narrow = buffer(["abcd", ["efgh", "wrapped"], ["$ ", "wrapped"]]);
    expect(readLines(narrow, 0, 0, 8)).toEqual(["abcdefgh"]); // the end mark stayed on the first row
    expect(readLines(narrow, 0, 1, 8)).toEqual(["abcdefgh"]);
    expect(tailEnd(narrow, 0, 0, 8, 4)).toEqual({ row: 2, x: 0 });
    expect(tailEnd(buffer(["abcdefgh$ "]), 0, 0, 8, 10)).toEqual({ row: 0, x: 8 });
  });

  test("keeps blank lines inside the output", () => {
    const b = buffer(["one", "", "two"]);
    expect(readLines(b, 0, 2)).toEqual(["one", "", "two"]);
  });
});

describe("jumping between prompts", () => {
  const prompts = [0, 12, 30, 55];

  test("goes to the prompt above the top of the view", () => {
    expect(promptAbove(prompts, 30)).toBe(12);
    expect(promptAbove(prompts, 31)).toBe(30);
    expect(promptAbove(prompts, 0)).toBe(null);
  });

  test("goes to the prompt below the top of the view", () => {
    expect(promptBelow(prompts, 12)).toBe(30);
    expect(promptBelow(prompts, 55)).toBe(null);
  });
});
