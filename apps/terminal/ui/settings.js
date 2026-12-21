// The Settings sheet's rows, and the parts of settings that can be tested
// without a window. Rust keeps the values in settings.json (settings.rs).
(() => {
  "use strict";

  const FONTS = '"JetBrains Mono", "SF Mono", Menlo, "DejaVu Sans Mono", monospace';
  const SIZE_DEFAULT = 13.5, SIZE_MIN = 9, SIZE_MAX = 28;

  /** The font list for a chosen family: it first, then the usual ones. */
  const fontStack = (name) => (name ? `"${name}", ${FONTS}` : FONTS);

  /**
   * The rows of the sheet, in order. A `choice` row picks one of its options,
   * `size` steps by half a point, and `font` is typed. `mac` rows show only on macOS.
   */
  const ROWS = [
    { key: "fontFamily", label: "Font", kind: "font", note: "Any font installed on this computer. Empty means JetBrains Mono." },
    { key: "fontSize", label: "Text size", kind: "size", note: "Also ⌘+ and ⌘−, and ⌘0 for the usual size." },
    { key: "appearance", label: "Appearance", kind: "choice", options: [["system", "System"], ["dark", "Dark"], ["light", "Light"]] },
    { key: "optionAsMeta", label: "Option key as Meta", kind: "choice", mac: true, options: [[true, "On"], [false, "Off"]],
      note: "Turn it off to type characters such as @ and # with Option on your keyboard layout." },
    { key: "notifyAfter", label: "Notify when a command takes longer than", kind: "choice",
      options: [[10, "10s"], [30, "30s"], [60, "1 min"], [0, "Off"]] },
    { key: "reopen", label: "Reopen windows and tabs", kind: "choice", options: [[true, "On"], [false, "Off"]] },
    { key: "hints", label: "Key hints", kind: "choice", options: [[true, "Shown"], [false, "Hidden"]] },
    { key: "quickShortcut", label: "Quick terminal", kind: "shortcut",
      note: "A shortcut that works in any app shows and hides a terminal at the top of the screen. Press Enter, then the keys; Delete turns it off." },
    { key: "checkUpdates", label: "Check for updates automatically", kind: "choice", options: [[true, "On"], [false, "Off"]],
      note: "At launch and every few hours. Nothing installs until you choose Restart to update." },
  ];

  /** The rows to show on this computer. */
  const rowsFor = (mac) => ROWS.filter((r) => mac || !r.mac);

  /**
   * The value one step from `value` in `row`: the next or previous option, or
   * half a point bigger or smaller. It stops at the ends rather than wrapping.
   */
  function step(row, value, dir) {
    if (row.kind === "size") return Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round((value + dir * 0.5) * 2) / 2));
    if (row.kind !== "choice") return value;
    const i = row.options.findIndex(([v]) => v === value);
    const next = Math.min(row.options.length - 1, Math.max(0, (i < 0 ? 0 : i) + dir));
    return row.options[next][0];
  }

  /**
   * What the browser storage of earlier versions held, as settings: only keys it
   * had. Those versions were always dark, so anyone who used one keeps the dark
   * look; a new install follows the system.
   */
  function fromPrefs(prefs) {
    const out = {};
    if (Object.keys(prefs).length) out.appearance = "dark";
    if (typeof prefs.fontSize === "number") out.fontSize = prefs.fontSize;
    if (typeof prefs.hideHints === "boolean") out.hints = !prefs.hideHints;
    if (typeof prefs.notifyAfter === "number") out.notifyAfter = prefs.notifyAfter;
    if (typeof prefs.reopen === "boolean") out.reopen = prefs.reopen;
    return out;
  }

  globalThis.KTSettings = { FONTS, SIZE_DEFAULT, SIZE_MIN, SIZE_MAX, ROWS, rowsFor, fontStack, step, fromPrefs };
})();
