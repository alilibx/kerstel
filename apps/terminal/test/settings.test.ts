// The Settings sheet's rows and helpers (ui/settings.js).
import { describe, expect, test } from "bun:test";
import "../ui/settings.js";

const { ROWS, rowsFor, fontStack, step, fromPrefs, FONTS } = (globalThis as any).KTSettings;
const row = (key: string) => ROWS.find((r: any) => r.key === key);

describe("the sheet", () => {
  test("shows Option as Meta only on macOS", () => {
    expect(rowsFor(true).map((r: any) => r.key)).toContain("optionAsMeta");
    expect(rowsFor(false).map((r: any) => r.key)).not.toContain("optionAsMeta");
  });

  test("steps through a row's options and stops at the ends", () => {
    expect(step(row("appearance"), "system", 1)).toBe("dark");
    expect(step(row("appearance"), "light", 1)).toBe("light");
    expect(step(row("appearance"), "system", -1)).toBe("system");
    expect(step(row("notifyAfter"), 60, 1)).toBe(0);
    expect(step(row("reopen"), true, 1)).toBe(false);
    expect(step(row("checkUpdates"), true, 1)).toBe(false);
    expect(step(row("appearance"), "neon", 1)).toBe("dark");
  });

  test("changes the text size by half a point, within its limits", () => {
    expect(step(row("fontSize"), 13.5, 1)).toBe(14);
    expect(step(row("fontSize"), 13.5, -1)).toBe(13);
    expect(step(row("fontSize"), 28, 1)).toBe(28);
    expect(step(row("fontSize"), 9, -1)).toBe(9);
  });
});

test("a chosen font comes first, with the usual ones after it", () => {
  expect(fontStack("")).toBe(FONTS);
  expect(fontStack("Fira Code")).toBe(`"Fira Code", ${FONTS}`);
});

test("earlier preferences become settings, and only those that were set", () => {
  expect(fromPrefs({ fontSize: 15, hideHints: true, notifyAfter: 30, reopen: false, panelOpen: true }))
    .toEqual({ appearance: "dark", fontSize: 15, hints: false, notifyAfter: 30, reopen: false });
  expect(fromPrefs({ fontSize: "big", seenKerstel: true })).toEqual({ appearance: "dark" });
});

test("someone who used an earlier version keeps the dark look, and a new install follows the system", () => {
  expect(fromPrefs({ seenKerstel: true })).toEqual({ appearance: "dark" });
  expect(fromPrefs({})).toEqual({});
});
