// What Kerstel Terminal says when a long command finishes (ui/notify.js).
import { describe, expect, test } from "bun:test";
import "../ui/notify.js";

const { programName, duration, long, message } = (globalThis as any).KTNotify;

describe("the program's name", () => {
  test("is the first word, without its folder", () => {
    expect(programName("npm run build")).toBe("npm");
    expect(programName("./node_modules/.bin/vite build --mode prod")).toBe("vite");
  });

  test("never shows an argument or a setting's value", () => {
    expect(programName("API_TOKEN=sk-live-123 node server.js")).toBe("node");
    expect(programName("curl -H 'Authorization: Bearer abc' https://x")).toBe("curl");
    expect(programName("'$(secret)' run")).toBe("A command");
    expect(programName("")).toBe("A command");
  });

  test("reads quotes, brackets and escapes the way the shell does", () => {
    expect(programName('API_TOKEN="prefix;supersecret suffix" sleep 15')).toBe("sleep");
    expect(programName("API_TOKEN='a && secret b' sleep 15")).toBe("sleep");
    expect(programName("X=$(cat key; secret b) make")).toBe("make");
    expect(programName("X=`secret; b` make")).toBe("make");
    expect(programName("X=a\\;secret make")).toBe("make");
    expect(programName("(cd app && secret)")).toBe("A command");
  });

  test("says nothing when a quote or bracket is left open", () => {
    expect(programName('TOKEN="abc; secret sleep 5')).toBe("A command");
    expect(programName("X=$(secret; b make")).toBe("A command");
  });

  test("looks past wrappers and set-up commands", () => {
    expect(programName("sudo make install")).toBe("make");
    expect(programName("env FOO=1 cargo test")).toBe("cargo");
    expect(programName("time  npm test")).toBe("npm");
    expect(programName("cd app && npm test")).toBe("npm");
    expect(programName("cd app")).toBe("cd");
  });

  test("names a wrapper whose next word is a flag, not the flag's value", () => {
    expect(programName("sudo -u deploy make")).toBe("sudo");
  });

  test("takes the first program of a pipeline", () => {
    expect(programName("cargo build 2>&1 | tee log")).toBe("cargo");
  });
});

describe("the message", () => {
  test("says how it went, how long it took and where", () => {
    expect(message("npm test", 0, 123_000, "~/code/app")).toEqual({ title: "npm finished ✓", body: "in 2m 3s · ~/code/app" });
    expect(message("cargo build", 101, 48_000, "")).toEqual({ title: "cargo failed ✕ 101", body: "in 48s" });
  });

  test("writes durations shortly", () => {
    expect(duration(9_600)).toBe("10s");
    expect(duration(120_000)).toBe("2m");
    expect(duration(3_900_000)).toBe("1h 5m");
    expect(duration(7_200_000)).toBe("2h");
  });

  test("is only for commands that ran at least the threshold, unless it's off", () => {
    expect(long(10_000, 10)).toBe(true);
    expect(long(9_999, 10)).toBe(false);
    expect(long(600_000, 0)).toBe(false);
  });
});
