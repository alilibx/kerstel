// The quick terminal's shortcut (ui/shortcut.js).
import { describe, expect, test } from "bun:test";
import "../ui/shortcut.js";

const { fromEvent, label } = (globalThis as any).KTShortcut;
const press = (code: string, mods: Record<string, boolean> = {}) => ({ code, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods });

describe("recording a shortcut", () => {
  test("takes the modifiers and the key by its position", () => {
    expect(fromEvent(press("Space", { altKey: true }))).toBe("Alt+Space");
    expect(fromEvent(press("KeyT", { ctrlKey: true, shiftKey: true }))).toBe("Control+Shift+KeyT");
    expect(fromEvent(press("Backquote", { metaKey: true }))).toBe("Super+Backquote");
  });

  test("waits while only modifiers are down", () => {
    expect(fromEvent(press("AltLeft", { altKey: true }))).toBeNull();
    expect(fromEvent(press("ShiftRight", { shiftKey: true }))).toBeNull();
  });

  test("needs Ctrl, Alt or ⌘, except on a function key", () => {
    expect(fromEvent(press("KeyA"))).toBeNull();
    expect(fromEvent(press("KeyA", { shiftKey: true }))).toBeNull();
    expect(fromEvent(press("F12"))).toBe("F12");
    expect(fromEvent(press("IntlBackslash", { altKey: true }))).toBeNull();
  });
});

test("a shortcut reads the way each system writes it", () => {
  expect(label("Alt+Space", true)).toBe("⌥Space");
  expect(label("Control+Shift+KeyT", true)).toBe("⌃⇧T");
  expect(label("Alt+Space", false)).toBe("Alt+Space");
  expect(label("Control+Shift+KeyT", false)).toBe("Ctrl+Shift+T");
  expect(label("Super+Backquote", false)).toBe("Super+`");
  expect(label("", true)).toBe("Off");
});
