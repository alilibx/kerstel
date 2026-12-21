// The question before closing a running program, in words. Kept apart from
// app.js so its wording can be tested.
(() => {
  "use strict";

  /**
   * "vim is running in this tab. Close it anyway?", as parts for the page to
   * show, with each program's name marked bold. `names` are the programs
   * running, `where` says what is closing ("in this tab"), and `quit` asks to
   * quit rather than close: true for "Quit", or the words to ask with, such as
   * "Restart to update".
   */
  function question(names, where, quit = false) {
    const unique = [...new Set(names)];
    const b = (text) => ({ text, bold: true });
    const parts = [b(unique[0])];
    if (unique.length === 2) parts.push({ text: " and " }, b(unique[1]));
    if (unique.length > 2) parts.push({ text: ", " }, b(unique[1]), { text: ` and ${unique.length - 2} more` });
    const verb = unique.length === 1 ? "is" : "are";
    parts.push({ text: ` ${verb} running ${where}. ${typeof quit === "string" ? quit : quit ? "Quit" : "Close it"} anyway?` });
    return parts;
  }

  (typeof window !== "undefined" ? window : globalThis).KTAsk = { question };
})();
