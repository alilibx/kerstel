// Kerstel Terminal's question before closing a running program (ui/ask.js).
import { describe, expect, test } from "bun:test";
import "../ui/ask.js";

const { question } = (globalThis as any).KTAsk;

/** The question as text, with bold names in **stars**. */
const say = (...args: unknown[]) =>
  question(...args).map((p: { text: string; bold?: boolean }) => (p.bold ? `**${p.text}**` : p.text)).join("");

describe("the question before closing", () => {
  test("names the program and what is closing", () => {
    expect(say(["vim"], "in this tab")).toBe("**vim** is running in this tab. Close it anyway?");
    expect(say(["vim"], "in this pane")).toBe("**vim** is running in this pane. Close it anyway?");
  });

  test("names two programs, then counts the rest", () => {
    expect(say(["vim", "node"], "in this window")).toBe("**vim** and **node** are running in this window. Close it anyway?");
    expect(say(["vim", "node", "ssh", "cargo"], "in this window"))
      .toBe("**vim**, **node** and 2 more are running in this window. Close it anyway?");
  });

  test("names a program running twice once", () => {
    expect(say(["vim", "vim"], "in this window")).toBe("**vim** is running in this window. Close it anyway?");
  });

  test("asks to quit when quitting", () => {
    expect(say(["ssh"], "in Kerstel Terminal", true)).toBe("**ssh** is running in Kerstel Terminal. Quit anyway?");
  });

  test("asks to restart when restarting to update", () => {
    expect(say(["vim", "ssh"], "in Kerstel Terminal", "Restart to update"))
      .toBe("**vim** and **ssh** are running in Kerstel Terminal. Restart to update anyway?");
  });
});
