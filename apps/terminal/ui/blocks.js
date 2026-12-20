// Commands as blocks: where a command's output starts and ends in the buffer,
// its text, and the prompts to jump between. Works on line numbers and on any
// object shaped like xterm's buffer, with no DOM, so `bun test` can cover it.
(() => {
  "use strict";

  /**
   * The buffer lines a command's output covers, or null when it printed nothing.
   * `out` is the line where output began (OSC 133 C) and `end` the line the
   * cursor was on when the command ended (OSC 133 D). Output that ended with a
   * newline leaves the cursor at the start of the next line, which isn't part
   * of it. Output that didn't shares its last line with the next prompt, so
   * `tail` says how many characters of that line are output. It counts
   * characters, not columns, so it stays right when the line rewraps.
   */
  function outputRange(out, end, tail) {
    if (out < 0 || end < 0) return null;
    if (tail > 0) return end >= out ? { first: out, last: end, tail } : null;
    return end - 1 >= out ? { first: out, last: end - 1 } : null;
  }

  /**
   * The text of buffer lines `first` to `last`. Rows that wrap are joined into
   * one line, trailing spaces are dropped, and so are blank lines at the end.
   * With `tail`, the last line takes in the rows that continue it and keeps its
   * first `tail` characters.
   */
  function readLines(buffer, first, last, tail) {
    if (tail !== undefined) while (buffer.getLine(last + 1)?.isWrapped) last++;
    let lines = [];
    for (let y = first; y <= last; y++) {
      const row = buffer.getLine(y);
      if (!row) break;
      const text = row.translateToString(false); // untrimmed: a wrapped row's spaces are part of its line
      if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    if (tail !== undefined && lines.length) lines[lines.length - 1] = lines[lines.length - 1].slice(0, tail);
    lines = lines.map((l) => l.replace(/\s+$/, ""));
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return lines;
  }

  /**
   * Where output with a `tail` stops: the row and column of the first cell
   * after it, found by walking the cells of its last line. Wide characters
   * take two cells and count once.
   */
  function tailEnd(buffer, first, last, tail, cols) {
    while (buffer.getLine(last + 1)?.isWrapped) last++;
    let start = last;
    while (start > first && buffer.getLine(start)?.isWrapped) start--;
    let chars = 0;
    for (let row = start; row <= last; row++) {
      const line = buffer.getLine(row);
      for (let x = 0; x < cols; x++) {
        if (chars >= tail) return { row, x };
        const cell = line?.getCell(x);
        if (cell && cell.getWidth() === 0) continue;
        chars += (cell?.getChars() || " ").length;
      }
    }
    return { row: last + 1, x: 0 };
  }

  /** The nearest prompt line above `top` (the viewport's first line), or null. */
  function promptAbove(prompts, top) {
    let best = null;
    for (const line of prompts) if (line < top && (best === null || line > best)) best = line;
    return best;
  }

  /** The nearest prompt line below `top`, or null. */
  function promptBelow(prompts, top) {
    let best = null;
    for (const line of prompts) if (line > top && (best === null || line < best)) best = line;
    return best;
  }

  (typeof window !== "undefined" ? window : globalThis).KTBlocks = { outputRange, readLines, tailEnd, promptAbove, promptBelow };
})();
