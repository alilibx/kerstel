// Dropping files on a pane types their paths at its prompt (spec §8.4). Kept
// apart from app.js so it can be tested.
(() => {
  "use strict";

  /** A path the shell reads as it is, needing no quotes. */
  const PLAIN = /^[\w@%+=:,./-]+$/;
  /** Characters a terminal could act on, such as an escape that ends a paste. */
  const CONTROL = /[\x00-\x1f\x7f]/;

  /** A path as one word for the shell: in single quotes unless it needs none. */
  function quote(path) {
    if (PLAIN.test(path)) return path;
    return "'" + path.replace(/'/g, "'\\''") + "'";
  }

  /**
   * What a drop types: each path quoted, separated by spaces, with a space after
   * the last so you can keep typing. Paths whose names hold control characters
   * are left out and counted in `skipped`, rather than typed into the terminal.
   */
  function typed(paths) {
    const ok = paths.filter((p) => typeof p === "string" && p !== "" && !CONTROL.test(p));
    return { text: ok.length ? ok.map(quote).join(" ") + " " : "", skipped: paths.length - ok.length };
  }

  globalThis.KTDrop = { quote, typed };
})();
