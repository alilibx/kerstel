// Kerstel Terminal's two looks: the terminal colours for xterm.js, dark and
// light. The rest of the window takes its colours from CSS variables in
// style.css, switched by `data-theme` on <html>. Kept apart from pane.js so
// the light colours' contrast can be tested.
(() => {
  "use strict";

  const DARK = {
    term: {
      background: "#00000000", foreground: "#ececef", cursor: "#4ade80", cursorAccent: "#202124",
      selectionBackground: "rgba(74, 222, 128, 0.25)",
      black: "#2b2c30", red: "#f87171", green: "#4ade80", yellow: "#fbbf24",
      blue: "#7aa2ff", magenta: "#c084fc", cyan: "#5eead4", white: "#d4d4d8",
      brightBlack: "#6b6b70", brightRed: "#fca5a5", brightGreen: "#86efac", brightYellow: "#fde68a",
      brightBlue: "#a5c0ff", brightMagenta: "#d8b4fe", brightCyan: "#99f6e4", brightWhite: "#ffffff",
    },
    // Search highlights. xterm takes decoration colours only as #RRGGBB.
    find: {
      matchBackground: "#2c3d31", matchOverviewRuler: "#4ade80",
      activeMatchBackground: "#3f7a52", activeMatchBorder: "#4ade80", activeMatchColorOverviewRuler: "#4ade80",
    },
  };

  // The same calm look on a warm off-white, each colour darkened until text in
  // it reaches WCAG AA (4.5:1) on the background.
  const LIGHT_BG = "#faf8f5";
  const LIGHT = {
    term: {
      background: "#00000000", foreground: "#2a2b2f", cursor: "#15803d", cursorAccent: LIGHT_BG,
      selectionBackground: "rgba(21, 128, 61, 0.2)",
      black: "#2a2b2f", red: "#c0262d", green: "#15803d", yellow: "#8a5a00",
      blue: "#1d5fd1", magenta: "#8b3fc9", cyan: "#0f7480", white: "#5f6066",
      brightBlack: "#5f6066", brightRed: "#a31d24", brightGreen: "#116632", brightYellow: "#704800",
      brightBlue: "#174fb0", brightMagenta: "#7432a8", brightCyan: "#0b5f69", brightWhite: "#6b6c72",
    },
    find: {
      matchBackground: "#d5ecd9", matchOverviewRuler: "#15803d",
      activeMatchBackground: "#a7d8b2", activeMatchBorder: "#15803d", activeMatchColorOverviewRuler: "#15803d",
    },
  };

  /** "dark" or "light", for an appearance setting and whether the system is dark. */
  function resolve(appearance, systemDark) {
    if (appearance === "dark" || appearance === "light") return appearance;
    return systemDark ? "dark" : "light";
  }

  /** WCAG contrast ratio between two #RRGGBB colours. */
  function contrast(a, b) {
    const lum = (hex) => {
      const [r, g, bl] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
        .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  }

  globalThis.KTTheme = { DARK, LIGHT, LIGHT_BG, resolve, contrast, of: (name) => (name === "light" ? LIGHT : DARK) };
})();
