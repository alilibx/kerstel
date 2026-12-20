// Commands as blocks: where a command's output starts and ends in the buffer,
// its text, and the prompts to jump between. Works on line numbers and on any
// object shaped like xterm's buffer, with no DOM, so `bun test` can cover it.
(() => {
  "use strict";

  /**
   * The buffer lines a command's output covers, or null when it printed nothing.
   * `out` is the line where output began (OSC 133 C) and `end` the line the
   * cursor was on when the command ended (OSC 133 D), at column `endX`. Output
   * that ended with a newline leaves the cursor at the start of the next line,
   * which isn't part of it. Output that didn't shares its last line with the
   * next prompt, so `lastX` says where on that line it stopped.
   */
  function outputRange(out, end, endX) {
    if (out < 0 || end < 0) return null;
    if (endX > 0) return end >= out ? { first: out, last: end, lastX: endX } : null;
    return end - 1 >= out ? { first: out, last: end - 1 } : null;
  }

  /**
   * The text of buffer lines `first` to `last`. Rows that wrap are joined into
   * one line, trailing spaces are dropped, and so are blank lines at the end.
   * With `lastX`, the last line stops at that column.
   */
  function readLines(buffer, first, last, lastX) {
    const lines = [];
    for (let y = first; y <= last; y++) {
      const row = buffer.getLine(y);
      if (!row) break;
      const text = y === last && lastX !== undefined ? row.translateToString(true, 0, lastX) : row.translateToString(true);
      if (row.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines;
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

  (typeof window !== "undefined" ? window : globalThis).KTBlocks = { outputRange, readLines, promptAbove, promptBelow };
})();
