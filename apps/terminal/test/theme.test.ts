// Kerstel Terminal's dark and light colours (ui/theme.js).
import { describe, expect, test } from "bun:test";
import "../ui/theme.js";

const { LIGHT, LIGHT_BG, resolve, contrast } = (globalThis as any).KTTheme;

describe("the light theme", () => {
  test("keeps text in every terminal colour readable (WCAG AA) on its background", () => {
    const text = ["foreground", "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
      "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"];
    for (const name of text) {
      expect({ name, ratio: contrast(LIGHT.term[name], LIGHT_BG) >= 4.5 }).toEqual({ name, ratio: true });
    }
  });

  test("matches the background style.css gives it", async () => {
    const css = await Bun.file(new URL("../ui/style.css", import.meta.url)).text();
    expect(css).toContain(`--bg: ${LIGHT_BG};`);
  });
});

describe("the appearance setting", () => {
  test("follows the system unless it names a look", () => {
    expect(resolve("system", true)).toBe("dark");
    expect(resolve("system", false)).toBe("light");
    expect(resolve("dark", false)).toBe("dark");
    expect(resolve("light", true)).toBe("light");
  });

  test("measures contrast the WCAG way", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#777777")).toBe(1);
  });
});
