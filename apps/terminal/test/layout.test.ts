// Kerstel Terminal's split panes (ui/layout.js): splitting, closing, focus by
// direction, resizing and zoom.
import { describe, expect, test } from "bun:test";
import "../ui/layout.js";

const { Layout } = (globalThis as any).KTLayout;

/** Draws a layout as text: row(a, column(b, c)), with sizes in hundredths when uneven. */
function shape(layout: any): string {
  const draw = (n: any): string => {
    if ("pane" in n) return n.pane;
    const even = n.sizes.every((s: number) => Math.abs(s - 1 / n.sizes.length) < 1e-9);
    const parts = n.children.map((c: any, i: number) =>
      even ? draw(c) : `${draw(c)}:${Math.round(n.sizes[i] * 100)}`);
    return `${n.dir}(${parts.join(", ")})`;
  };
  return layout.root ? draw(layout.root) : "";
}

/** a | b over c: a on the left, b above c on the right. */
function three() {
  const l = new Layout("a");
  l.split("a", "right", "b");
  l.split("b", "down", "c");
  return l;
}

describe("splitting", () => {
  test("splits right and down, and focuses the new pane", () => {
    const l = three();
    expect(shape(l)).toBe("row(a, column(b, c))");
    expect(l.focused).toBe("c");
    expect(l.panes()).toEqual(["a", "b", "c"]);
  });

  test("splitting the same way again adds a sibling that shares the pane's room", () => {
    const l = new Layout("a");
    l.split("a", "right", "b");
    l.split("b", "right", "c");
    expect(shape(l)).toBe("row(a:50, b:25, c:25)");
  });

  test("refuses a split that would make panes smaller than the minimum", () => {
    const l = new Layout("a");
    l.min = { w: 0.3, h: 0.3 };
    expect(l.split("a", "right", "b")).toBe(true);
    expect(l.split("b", "right", "c")).toBe(false);
    expect(shape(l)).toBe("row(a, b)");
    expect(l.focused).toBe("b");
  });
});

describe("closing", () => {
  test("a closed pane's room goes to the pane before it, which takes the focus", () => {
    const l = three();
    expect(l.remove("c")).toBe("b");
    expect(shape(l)).toBe("row(a, b)");
  });

  test("the first pane's room goes to the pane after it", () => {
    const l = three();
    l.focus("a");
    expect(l.remove("a")).toBe("b");
    expect(shape(l)).toBe("column(b, c)");
  });

  test("closing a pane that isn't focused keeps the focus where it is", () => {
    const l = three();
    l.focus("a");
    l.remove("c");
    expect(l.focused).toBe("a");
  });

  test("a split left with one child that runs the same way as its parent folds into it", () => {
    const l = new Layout("a");
    l.split("a", "right", "b");
    l.split("b", "down", "c");
    l.split("c", "right", "d"); // row(a, column(b, row(c, d)))
    l.remove("b"); // column(row(c, d)) collapses, and row(c, d) folds into the top row
    expect(shape(l)).toBe("row(a:50, c:25, d:25)");
  });

  test("closing the last pane leaves nothing", () => {
    const l = new Layout("a");
    expect(l.remove("a")).toBe(null);
    expect(l.size).toBe(0);
  });
});

describe("focus", () => {
  test("moves to the nearest pane in a direction", () => {
    const l = three();
    expect(l.neighbor("a", "right")).toBe("b"); // b and c touch a equally; b is higher
    expect(l.neighbor("c", "left")).toBe("a");
    expect(l.neighbor("b", "down")).toBe("c");
    expect(l.neighbor("c", "up")).toBe("b");
    expect(l.neighbor("a", "left")).toBe(null);
    expect(l.neighbor("b", "right")).toBe(null);
  });

  test("prefers the pane that shares more of the edge", () => {
    const l = three();
    const top = l.root.children[1];
    top.sizes = [0.3, 0.7]; // c now covers most of a's right edge
    expect(l.neighbor("a", "right")).toBe("c");
  });

  test("steps through panes in reading order, wrapping around", () => {
    const l = three();
    expect(l.step(1)).toBe("a");
    expect(l.step(1)).toBe("b");
    expect(l.step(-1)).toBe("a");
    expect(l.step(-1)).toBe("c");
  });
});

describe("resizing", () => {
  test("an arrow moves the nearest divider 5% of the tab that way", () => {
    const l = three();
    l.resize("a", "right");
    expect(shape(l)).toBe("row(a:55, column(b, c):45)");
    l.resize("b", "left"); // b's nearest row divider is the one on its left
    expect(shape(l)).toBe("row(a, column(b, c))");
  });

  test("the step is 5% of the whole tab, even inside a smaller split", () => {
    const l = three();
    l.resize("b", "down"); // the column is the whole height, so 5% of it is 5% of the tab
    expect(shape(l)).toBe("row(a, column(b:55, c:45))");
    const m = new Layout("a");
    m.split("a", "right", "b");
    m.split("b", "right", "c"); // row(a:50, b:25, c:25)
    m.resize("b", "right");
    expect(shape(m)).toBe("row(a:50, b:30, c:20)");
  });

  test("does nothing with no divider on that axis", () => {
    const l = new Layout("a");
    l.split("a", "right", "b");
    expect(l.resize("a", "up")).toBe(false);
  });

  test("never makes a pane smaller than the minimum", () => {
    const l = new Layout("a");
    l.min = { w: 0.2, h: 0.2 };
    l.split("a", "right", "b");
    for (let i = 0; i < 20; i++) l.resize("a", "right");
    expect(shape(l)).toBe("row(a:80, b:20)");
    expect(l.resize("a", "right")).toBe(false);
  });

  test("a dragged divider lands where it is dropped, within the limits", () => {
    const l = new Layout("a");
    l.min = { w: 0.1, h: 0.1 };
    l.split("a", "right", "b");
    l.split("b", "right", "c"); // row(a:50, b:25, c:25)
    l.setDivider(l.root, 0, 0.3);
    expect(shape(l)).toBe("row(a:30, b:45, c:25)");
    l.setDivider(l.root, 1, 0.99);
    expect(shape(l)).toBe("row(a:30, b:60, c:10)");
  });

  test("a nested split counts the panes inside it when it holds the minimum", () => {
    const l = three(); // the right column holds two panes stacked, so its minimum width is one pane's
    l.min = { w: 0.2, h: 0.2 };
    l.split("a", "down", "d"); // row(column(a, d), column(b, c))
    l.setDivider(l.root, 0, 0.95);
    expect(shape(l)).toBe("row(column(a, d):80, column(b, c):20)");
  });

  test("a split with uneven shares keeps its smallest pane at the minimum when it shrinks", () => {
    const l = new Layout("a");
    l.min = { w: 0.1, h: 0.1 };
    l.split("a", "right", "b");
    l.split("b", "down", "c");
    l.split("c", "right", "d"); // row(a, column(b, row(c, d)))
    const inner = l.root.children[1].children[1];
    inner.sizes = [0.2, 0.8]; // c has a fifth of the right half
    l.setDivider(l.root, 0, 0.95);
    // c needs 10% of the tab at a fifth of the right column, so the column keeps 50%.
    expect(shape(l)).toBe("row(a, column(b, row(c:20, d:80)))");
  });
});

describe("zoom", () => {
  test("zooms the focused pane, and ends when another pane is focused", () => {
    const l = three();
    expect(l.toggleZoom()).toBe("c");
    l.focus("c");
    expect(l.zoomed).toBe("c");
    l.focus("a");
    expect(l.zoomed).toBe(null);
  });

  test("a split, or closing the zoomed pane, ends the zoom", () => {
    const l = three();
    l.toggleZoom();
    l.split("c", "right", "d");
    expect(l.zoomed).toBe(null);
    l.toggleZoom();
    l.remove("d");
    expect(l.zoomed).toBe(null);
  });

  test("a single pane has nothing to zoom", () => {
    expect(new Layout("a").toggleZoom()).toBe(null);
  });
});
