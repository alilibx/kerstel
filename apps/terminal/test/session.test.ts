// Reopening windows and tabs (ui/session.js).
import { describe, expect, test } from "bun:test";
import "../ui/layout.js";
import "../ui/tabs.js";
import "../ui/session.js";

const { snapshot, parse, build } = (globalThis as any).KTSession;
const { Layout } = (globalThis as any).KTLayout;
const { TabList } = (globalThis as any).KTTabs;

const pane = (cwd: string) => ({ cwd });

describe("saving a window's tabs", () => {
  test("keeps folders, splits, names, focus and the active tab, and nothing else", () => {
    const tabs = new TabList();
    const a = pane("/home/me/app");
    const one = tabs.add(new Layout(a));
    const b = pane("/tmp");
    one.layout.split(a, "right", b);
    one.layout.focus(b);
    const two = tabs.add(new Layout({ cwd: "/srv", history: ["secret command"], scrollback: "output" }));
    tabs.rename(two.id, "server");
    tabs.activate(one.id);
    const saved = snapshot(tabs.tabs, tabs.activeId);
    expect(saved).toEqual({
      active: 0,
      tabs: [
        { name: "", focus: 1, tree: { dir: "row", sizes: [0.5, 0.5], children: [{ cwd: "/home/me/app" }, { cwd: "/tmp" }] } },
        { name: "server", focus: 0, tree: { cwd: "/srv" } },
      ],
    });
    expect(JSON.stringify(saved)).not.toContain("secret");
    expect(parse(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });
});

describe("reading saved tabs", () => {
  test("is null when there is nothing to reopen", () => {
    expect(parse(null)).toBe(null);
    expect(parse({ tabs: [] })).toBe(null);
    expect(parse({ tabs: [{ tree: { dir: "diagonal", children: [] } }] })).toBe(null);
    expect(parse("tabs")).toBe(null);
  });

  test("tidies what it can and drops what it can't", () => {
    const got = parse({
      active: 7,
      tabs: [
        { name: 42, focus: 9, tree: { dir: "column", sizes: [3, "x"], children: [{ cwd: "/a" }, { cwd: 5 }] } },
        { tree: { dir: "row", sizes: [1, 1], children: [{ cwd: "/b" }, null] } },
        { tree: "nope" },
      ],
    });
    expect(got).toEqual({
      active: 0,
      tabs: [
        { name: "", focus: 0, tree: { dir: "column", sizes: [0.75, 0.25], children: [{ cwd: "/a" }, { cwd: "" }] } },
        { name: "", focus: 0, tree: { cwd: "/b" } },
      ],
    });
  });

  test("refuses trees too deep or too big", () => {
    let deep: any = { cwd: "/x" };
    for (let i = 0; i < 12; i++) deep = { dir: "row", sizes: [1], children: [deep] };
    expect(parse({ tabs: [{ tree: deep }] })).toBe(null);
    const wide = { dir: "row", sizes: [], children: Array.from({ length: 40 }, () => ({ cwd: "/x" })) };
    expect(parse({ tabs: [{ tree: wide }] })?.tabs[0].tree.children.length).toBe(32);
  });

  test("builds a layout tree with a pane per folder", () => {
    const made: string[] = [];
    const tree = build({ dir: "row", sizes: [0.5, 0.5], children: [{ cwd: "/a" }, { cwd: "/b" }] }, (cwd: string) => { made.push(cwd); return { cwd }; });
    expect(made).toEqual(["/a", "/b"]);
    expect(tree).toEqual({ dir: "row", sizes: [0.5, 0.5], children: [{ pane: { cwd: "/a" } }, { pane: { cwd: "/b" } }] });
  });
});
