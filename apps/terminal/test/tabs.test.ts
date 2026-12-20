// Kerstel Terminal's tab model (ui/tabs.js): order, the active tab, and activity marks.
import { describe, expect, test } from "bun:test";
import "../ui/tabs.js";

const { TabList } = (globalThis as any).KTTabs;

function list(n: number) {
  const tabs = new TabList();
  for (let i = 0; i < n; i++) tabs.add(`p${i + 1}`);
  return tabs;
}
const order = (tabs: any) => tabs.tabs.map((t: any) => t.layout).join(" ");
const active = (tabs: any) => tabs.active?.layout ?? null;

describe("tabs", () => {
  test("a new tab opens after the active one and becomes active", () => {
    const tabs = list(3);
    tabs.go(1);
    tabs.add("new");
    expect(order(tabs)).toBe("p1 new p2 p3");
    expect(active(tabs)).toBe("new");
  });

  test("closing the active tab activates the one to its right, then its left", () => {
    const tabs = list(3);
    tabs.go(2);
    tabs.remove(tabs.active.id);
    expect(active(tabs)).toBe("p3");
    tabs.remove(tabs.active.id);
    expect(active(tabs)).toBe("p1");
    tabs.remove(tabs.active.id);
    expect(tabs.length).toBe(0);
    expect(tabs.active).toBeNull();
  });

  test("closing another tab keeps the active one", () => {
    const tabs = list(3);
    tabs.remove(tabs.tabs[0].id);
    expect(active(tabs)).toBe("p3");
  });

  test("next and previous wrap around", () => {
    const tabs = list(3);
    expect(tabs.step(1).layout).toBe("p1");
    expect(tabs.step(-1).layout).toBe("p3");
    expect(tabs.step(-1).layout).toBe("p2");
  });

  test("tabs 1 to 8 go by position and 9 goes to the last", () => {
    const tabs = list(10);
    expect(tabs.go(2).layout).toBe("p2");
    expect(tabs.go(9).layout).toBe("p10");
    expect(tabs.go(8).layout).toBe("p8");
    expect(list(2).go(5)).toBeNull();
  });

  test("move reorders and clamps", () => {
    const tabs = list(3);
    tabs.move(tabs.tabs[0].id, 2);
    expect(order(tabs)).toBe("p2 p3 p1");
    tabs.move(tabs.tabs[2].id, -5);
    expect(order(tabs)).toBe("p1 p2 p3");
    tabs.move(tabs.tabs[0].id, 99);
    expect(order(tabs)).toBe("p2 p3 p1");
  });

  test("rename trims, and an empty name goes back to automatic", () => {
    const tabs = list(1);
    tabs.rename(tabs.active.id, "  api  ");
    expect(tabs.active.name).toBe("api");
    tabs.rename(tabs.active.id, "   ");
    expect(tabs.active.name).toBe("");
  });

  test("activity marks only tabs out of view and clears when you switch to them", () => {
    const tabs = list(2);
    const [first, second] = tabs.tabs;
    tabs.mark(second.id, true);
    expect(second.activity).toBeNull();
    tabs.mark(first.id, false);
    expect(first.activity).toBe("bad");
    tabs.activate(first.id);
    expect(first.activity).toBeNull();
  });
});
