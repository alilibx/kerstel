// The quick terminal's global shortcut (spec §9.2): what a key press records,
// and how a shortcut reads. A shortcut is kept as Rust registers it, such as
// "Alt+Space" or "Control+Shift+KeyT". Kept apart from app.js so it can be tested.
(() => {
  "use strict";

  /** Keys a shortcut can end on, by `KeyboardEvent.code`, with how each reads. */
  const KEYS = {
    Space: "Space", Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
    Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Enter: "Enter", Tab: "Tab",
    ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→", Home: "Home", End: "End",
    PageUp: "PgUp", PageDown: "PgDn", Insert: "Insert", Delete: "Delete", Backspace: "Backspace",
  };
  for (let c = 65; c <= 90; c++) KEYS["Key" + String.fromCharCode(c)] = String.fromCharCode(c);
  for (let d = 0; d <= 9; d++) KEYS["Digit" + d] = String(d);
  for (let f = 1; f <= 24; f++) KEYS["F" + f] = "F" + f;

  const MODS = [["ctrlKey", "Control"], ["altKey", "Alt"], ["shiftKey", "Shift"], ["metaKey", "Super"]];
  const MAC_SIGNS = { Control: "⌃", Alt: "⌥", Shift: "⇧", Super: "⌘" };
  const NAMES = { Control: "Ctrl", Alt: "Alt", Shift: "Shift", Super: "Super" };

  /**
   * The shortcut a key press records, or null while only modifiers are down or
   * for a key that can't be one. It needs Ctrl, Alt or ⌘ (Shift alone would
   * take a character from every app), except on a function key.
   */
  function fromEvent(e) {
    if (!(e.code in KEYS)) return null;
    const mods = MODS.filter(([flag]) => e[flag]).map(([, name]) => name);
    const fn = /^F\d+$/.test(e.code);
    if (!fn && !mods.some((m) => m !== "Shift")) return null;
    return [...mods, e.code].join("+");
  }

  /** How a shortcut reads: "⌥Space" on macOS, "Alt+Space" elsewhere, "Off" when there is none. */
  function label(shortcut, mac) {
    if (!shortcut) return "Off";
    const parts = shortcut.split("+");
    const key = KEYS[parts.pop()] ?? "?";
    return mac ? parts.map((m) => MAC_SIGNS[m] ?? "").join("") + key : [...parts.map((m) => NAMES[m] ?? m), key].join("+");
  }

  globalThis.KTShortcut = { fromEvent, label };
})();
