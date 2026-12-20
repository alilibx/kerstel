// Reopening windows and tabs (spec §8.3): a window's tabs as plain data to save,
// and checking saved data before building tabs from it. Only folders, layouts
// and names are kept: never scrollback, output or commands. No DOM here, so
// `bun test` can cover it.
(() => {
  "use strict";

  const MAX_TABS = 50;
  const MAX_PANES = 32; // per tab
  const MAX_DEPTH = 8;
  const isLeaf = (node) => "pane" in node;

  /** A window's tabs, as JSON-ready data: `{ active, tabs: [{ name, focus, tree }] }`. */
  function snapshot(tabs, activeId) {
    const save = (node) => isLeaf(node)
      ? { cwd: node.pane.cwd || "" }
      : { dir: node.dir, sizes: [...node.sizes], children: node.children.map(save) };
    return {
      active: Math.max(0, tabs.findIndex((t) => t.id === activeId)),
      tabs: tabs.map((t) => ({
        name: t.name || "",
        focus: Math.max(0, t.layout.panes().indexOf(t.layout.focused)),
        tree: save(t.layout.root),
      })),
    };
  }

  /**
   * Saved tabs, checked and tidied, or null when there is nothing to reopen. A
   * tree that is too deep or too big, or isn't a tree at all, drops its tab; a
   * split left with one child becomes that child; sizes are made to add up to 1.
   */
  function parse(saved) {
    if (!saved || !Array.isArray(saved.tabs)) return null;
    const tabs = [];
    for (const t of saved.tabs.slice(0, MAX_TABS)) {
      let panes = 0;
      const tidy = (node, depth) => {
        if (!node || typeof node !== "object" || depth > MAX_DEPTH) return null;
        if (!("children" in node)) {
          if (++panes > MAX_PANES) return null;
          return { cwd: typeof node.cwd === "string" && node.cwd.length <= 4096 ? node.cwd : "" };
        }
        if (node.dir !== "row" && node.dir !== "column" || !Array.isArray(node.children)) return null;
        const kids = [], sizes = [];
        node.children.forEach((c, i) => {
          const kid = tidy(c, depth + 1);
          const size = Array.isArray(node.sizes) ? Number(node.sizes[i]) : NaN;
          if (kid) { kids.push(kid); sizes.push(size > 0 && Number.isFinite(size) ? size : 1); }
        });
        if (!kids.length) return null;
        if (kids.length === 1) return kids[0];
        const sum = sizes.reduce((a, b) => a + b, 0);
        return { dir: node.dir, sizes: sizes.map((s) => s / sum), children: kids };
      };
      const tree = tidy(t?.tree, 0);
      if (!tree) continue;
      const focus = Number.isInteger(t.focus) && t.focus >= 0 && t.focus < panes ? t.focus : 0;
      const name = typeof t.name === "string" ? t.name.slice(0, 100) : "";
      tabs.push({ name, focus, tree });
    }
    if (!tabs.length) return null;
    const active = Number.isInteger(saved.active) && saved.active >= 0 && saved.active < tabs.length ? saved.active : 0;
    return { active, tabs };
  }

  /** Builds a layout tree from a parsed one, making each pane with `makePane(cwd)`. */
  function build(tree, makePane) {
    return "children" in tree
      ? { dir: tree.dir, sizes: [...tree.sizes], children: tree.children.map((c) => build(c, makePane)) }
      : { pane: makePane(tree.cwd) };
  }

  (typeof window !== "undefined" ? window : globalThis).KTSession = { snapshot, parse, build };
})();
