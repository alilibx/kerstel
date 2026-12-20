// Picks out the words in a line of terminal output that could be file paths, so
// the pane can ask which of them exist and underline those. Plain data, no DOM,
// so `bun test` can cover it.
(() => {
  "use strict";

  const WORD = /[^\s'"`<>|;&(){}[\]]+/g;
  const TRAILING = /[.,;:!?]+$/;   // sentence punctuation after a path
  const NOT_A_PATH = /^[\d.:,+=*#%$@^~-]*$/; // numbers, flags' dashes, prompt symbols
  const MAX = 40;

  /**
   * The words in `text` that could be paths, with where each starts and ends
   * (end is exclusive). A trailing ":12" or ":12:5" stays on, for the line and
   * column; other trailing punctuation is dropped. Web links are left to the
   * web link provider.
   */
  function candidates(text) {
    const out = [];
    for (const m of text.matchAll(WORD)) {
      let word = m[0];
      const start = m.index;
      // Keep ":line:col" but not a lone trailing colon or full stop.
      const position = /(:\d+){1,2}$/.exec(word);
      if (!position) word = word.replace(TRAILING, "");
      if (word.length < 2 || word.startsWith("-") || word.includes("://") || NOT_A_PATH.test(word)) continue;
      if (/^[a-z][\w+.-]*:/i.test(word) && !position) continue; // user@host:~, mailto:, key: value
      out.push({ text: word, start, end: start + word.length });
      if (out.length >= MAX) break;
    }
    return out;
  }

  (typeof window !== "undefined" ? window : globalThis).KTPaths = { candidates };
})();
