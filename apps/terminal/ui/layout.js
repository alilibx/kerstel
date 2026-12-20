// The split panes of one tab, as plain data: a tree whose leaves are panes and
// whose inner nodes are splits. A "row" split puts its children side by side, a
// "column" split stacks them, and `sizes` holds each child's share (they add up
// to 1). Which pane has the focus, and which one is zoomed, live here too. No
// DOM here, so `bun test` can cover it; app.js draws the tree.
(() => {
  "use strict";

  const STEP = 0.05; // a resize key moves a divider by 5% of the tab
  const EPS = 1e-6;

  const isLeaf = (node) => "pane" in node;
  const axisOf = (dir) => (dir === "row" ? "x" : "y");

  class Layout {
    constructor(pane) {
      /** @type {any} */
      this.root = { pane };
      this.focused = pane;
      this.zoomed = null;
      /** The smallest a pane may get, as a fraction of the tab's width and height. */
      this.min = { w: 0, h: 0 };
    }

    /** The panes in reading order: left to right, then top to bottom. */
    panes() {
      const out = [];
      const walk = (n) => (isLeaf(n) ? out.push(n.pane) : n.children.forEach(walk));
      if (this.root) walk(this.root);
      return out;
    }

    get size() { return this.panes().length; }
    has(pane) { return this.leafOf(pane) != null; }

    leafOf(pane) {
      let found = null;
      const walk = (n) => {
        if (found) return;
        if (isLeaf(n)) { if (n.pane === pane) found = n; } else n.children.forEach(walk);
      };
      if (this.root) walk(this.root);
      return found;
    }

    parentOf(node) {
      let found = null;
      const walk = (n) => {
        if (found || isLeaf(n)) return;
        if (n.children.includes(node)) found = n; else n.children.forEach(walk);
      };
      if (this.root) walk(this.root);
      return found;
    }

    /** Where every node sits, as fractions of the tab: Map(node -> { x, y, w, h }). */
    rects() {
      const map = new Map();
      const walk = (n, r) => {
        map.set(n, r);
        if (isLeaf(n)) return;
        let at = 0;
        n.children.forEach((c, i) => {
          const s = n.sizes[i];
          walk(c, n.dir === "row"
            ? { x: r.x + at * r.w, y: r.y, w: s * r.w, h: r.h }
            : { x: r.x, y: r.y + at * r.h, w: r.w, h: s * r.h });
          at += s;
        });
      };
      if (this.root) walk(this.root, { x: 0, y: 0, w: 1, h: 1 });
      return map;
    }

    /**
     * The least room a node needs along an axis, as a fraction of the tab. A split
     * shrinks its children in proportion, so along its own axis it needs enough
     * room for the child whose minimum is largest for its share.
     */
    minExtent(node, axis) {
      if (isLeaf(node)) return axis === "x" ? this.min.w : this.min.h;
      const each = node.children.map((c) => this.minExtent(c, axis));
      if (axisOf(node.dir) !== axis) return Math.max(...each);
      return Math.max(...each.map((m, i) => m / node.sizes[i]));
    }

    /**
     * Splits a pane in two, with `fresh` to its right or below it, and focuses
     * `fresh`. Returns false, changing nothing, when the halves would be too small.
     */
    split(pane, side, fresh) {
      if (!this.canSplit(pane, side)) return false;
      const leaf = this.leafOf(pane);
      const dir = side === "down" ? "column" : "row";
      const added = { pane: fresh };
      const parent = this.parentOf(leaf);
      if (parent && parent.dir === dir) {
        // Same direction as its parent: become a sibling, sharing the pane's room.
        const i = parent.children.indexOf(leaf);
        const half = parent.sizes[i] / 2;
        parent.sizes.splice(i, 1, half, half);
        parent.children.splice(i + 1, 0, added);
      } else {
        const node = { dir, sizes: [0.5, 0.5], children: [leaf, added] };
        this.replace(leaf, node);
      }
      this.zoomed = null;
      this.focused = fresh;
      return true;
    }

    /** True when a pane has room to be split in two on that side. */
    canSplit(pane, side) {
      const leaf = this.leafOf(pane);
      if (!leaf) return false;
      const r = this.rects().get(leaf);
      const across = side === "down" ? r.h : r.w;
      const least = side === "down" ? this.min.h : this.min.w;
      return across / 2 >= least - EPS;
    }

    /**
     * Takes a pane out. Its room goes to the sibling before it (or after it, for
     * the first). Returns the pane that has the focus afterwards, or null when
     * this was the last pane.
     */
    remove(pane) {
      const leaf = this.leafOf(pane);
      if (!leaf) return this.focused;
      if (this.zoomed === pane) this.zoomed = null;
      const parent = this.parentOf(leaf);
      if (!parent) {
        this.root = null;
        this.focused = null;
        return null;
      }
      const i = parent.children.indexOf(leaf);
      const j = i > 0 ? i - 1 : i + 1;
      parent.sizes[j] += parent.sizes[i];
      const heir = parent.children[j];
      parent.children.splice(i, 1);
      parent.sizes.splice(i, 1);
      if (parent.children.length === 1) this.collapse(parent);
      if (this.focused === pane) {
        // The pane next to the one that closed, on the side it closed towards.
        const inHeir = [];
        const walk = (n) => (isLeaf(n) ? inHeir.push(n.pane) : n.children.forEach(walk));
        walk(heir);
        this.focused = j < i ? inHeir[inHeir.length - 1] : inHeir[0];
      }
      return this.focused;
    }

    /** A split left with one child is replaced by that child. */
    collapse(node) {
      const only = node.children[0];
      const up = this.parentOf(node);
      if (up && !isLeaf(only) && only.dir === up.dir) {
        // Same direction as the split above: lift its children into it.
        const k = up.children.indexOf(node);
        const share = up.sizes[k];
        up.children.splice(k, 1, ...only.children);
        up.sizes.splice(k, 1, ...only.sizes.map((s) => s * share));
      } else {
        this.replace(node, only);
      }
    }

    replace(node, by) {
      const parent = this.parentOf(node);
      if (!parent) { this.root = by; return; }
      parent.children[parent.children.indexOf(node)] = by;
    }

    /** Focuses a pane. Focusing another pane ends a zoom. */
    focus(pane) {
      if (!this.has(pane)) return null;
      if (this.zoomed && this.zoomed !== pane) this.zoomed = null;
      this.focused = pane;
      return pane;
    }

    /** The next (1) or previous (-1) pane in reading order, wrapping around. */
    step(delta) {
      const list = this.panes();
      if (!list.length) return null;
      const i = Math.max(0, list.indexOf(this.focused));
      const n = list.length;
      return this.focus(list[(((i + delta) % n) + n) % n]);
    }

    /**
     * The nearest pane on one side ("left", "right", "up", "down") of a pane, or
     * null. Of the panes that touch that side, it takes the one sharing the most
     * of the edge, then the one nearest the top or left.
     */
    neighbor(pane, side) {
      const rects = this.rects();
      const r = rects.get(this.leafOf(pane));
      if (!r) return null;
      const horizontal = side === "left" || side === "right";
      let best = null;
      for (const p of this.panes()) {
        if (p === pane) continue;
        const c = rects.get(this.leafOf(p));
        let gap;
        if (side === "right") gap = c.x - (r.x + r.w);
        else if (side === "left") gap = r.x - (c.x + c.w);
        else if (side === "down") gap = c.y - (r.y + r.h);
        else gap = r.y - (c.y + c.h);
        if (gap < -EPS) continue;
        const overlap = horizontal
          ? Math.min(r.y + r.h, c.y + c.h) - Math.max(r.y, c.y)
          : Math.min(r.x + r.w, c.x + c.w) - Math.max(r.x, c.x);
        if (overlap <= EPS) continue;
        const along = horizontal ? c.y : c.x;
        const score = [gap, -overlap, along];
        if (!best || less(score, best.score)) best = { p, score };
      }
      return best?.p ?? null;
    }

    /**
     * Moves the divider after child `i` of a split by `delta` (a share of that
     * split), keeping both sides at least their smallest size.
     */
    moveDivider(node, i, delta) {
      const s = node.sizes;
      if (i < 0 || i >= s.length - 1) return false;
      const axis = axisOf(node.dir);
      const r = this.rects().get(node);
      const extent = axis === "x" ? r.w : r.h;
      const pair = s[i] + s[i + 1];
      const lo = this.minExtent(node.children[i], axis) / extent;
      const hi = pair - this.minExtent(node.children[i + 1], axis) / extent;
      if (lo > hi + EPS) return false;
      const next = Math.min(hi, Math.max(lo, s[i] + delta));
      if (Math.abs(next - s[i]) < EPS) return false;
      s[i] = next;
      s[i + 1] = pair - next;
      return true;
    }

    /** Puts the divider after child `i` at `at`, a position along the split from 0 to 1. */
    setDivider(node, i, at) {
      const before = node.sizes.slice(0, i).reduce((a, b) => a + b, 0);
      return this.moveDivider(node, i, at - before - node.sizes[i]);
    }

    /**
     * For the resize keys: moves the divider nearest a pane, on the axis of the
     * arrow, by 5% of the tab in the arrow's direction.
     */
    resize(pane, side) {
      const dir = side === "left" || side === "right" ? "row" : "column";
      const sign = side === "right" || side === "down" ? 1 : -1;
      let child = this.leafOf(pane);
      let node = child && this.parentOf(child);
      while (node && node.dir !== dir) { child = node; node = this.parentOf(node); }
      if (!node) return false;
      const k = node.children.indexOf(child);
      const i = k < node.children.length - 1 ? k : k - 1;
      const r = this.rects().get(node);
      const extent = dir === "row" ? r.w : r.h;
      return this.moveDivider(node, i, (sign * STEP) / extent);
    }

    /** Zooms the focused pane to fill the tab, or ends the zoom. Needs two panes. */
    toggleZoom() {
      if (this.zoomed) this.zoomed = null;
      else if (this.size > 1) this.zoomed = this.focused;
      return this.zoomed;
    }
  }

  function less(a, b) {
    for (let k = 0; k < a.length; k++) {
      if (Math.abs(a[k] - b[k]) > EPS) return a[k] < b[k];
    }
    return false;
  }

  (typeof window !== "undefined" ? window : globalThis).KTLayout = { Layout, isLeaf };
})();
