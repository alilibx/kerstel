// latest.json for Kerstel Terminal's updater (scripts/updater-manifest.ts).
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manifest, PLATFORMS } from "../scripts/updater-manifest.ts";

const signed = (file: string) => `sig-of-${file}\n`;
const NOW = new Date("2026-12-21T10:00:00Z");

describe("latest.json", () => {
  test("lists every platform with this release's file and its signature", () => {
    const m = manifest("v0.8.0", "alilibx/kerstel", signed, NOW);
    expect(m.version).toBe("0.8.0");
    expect(m.pub_date).toBe("2026-12-21T10:00:00.000Z");
    expect(Object.keys(m.platforms).sort()).toEqual(["darwin-aarch64", "darwin-x86_64", "linux-x86_64"]);
    expect(m.platforms["darwin-aarch64"]).toEqual({
      signature: "sig-of-kerstel-terminal-macos-arm64.app.tar.gz",
      url: "https://github.com/alilibx/kerstel/releases/download/v0.8.0/kerstel-terminal-macos-arm64.app.tar.gz",
    });
    expect(m.platforms["linux-x86_64"].url).toEndWith("/v0.8.0/kerstel-terminal-linux-x64.AppImage");
  });

  test("keeps a pre-release's version, so an rc updates to the next rc", () => {
    expect(manifest("v0.7.1-rc.1", "alilibx/kerstel", signed, NOW).version).toBe("0.7.1-rc.1");
  });

  test("refuses a release with an unsigned bundle, since the updater would refuse the whole file", () => {
    const some = (file: string) => (file.includes("linux") ? null : signed(file));
    expect(() => manifest("v0.8.0", "alilibx/kerstel", some, NOW)).toThrow("kerstel-terminal-linux-x64.AppImage.sig");
    expect(() => manifest("v0.8.0", "alilibx/kerstel", () => "  \n", NOW)).toThrow("No signature");
  });

  test("refuses a tag that isn't a version, and a repo that isn't owner/name", () => {
    expect(() => manifest("nightly", "alilibx/kerstel", signed, NOW)).toThrow("not a version tag");
    expect(() => manifest("v0.8.0", "https://evil.example/x", signed, NOW)).toThrow("owner/name");
  });

  test("writes the file from a release folder", () => {
    const dir = mkdtempSync(join(tmpdir(), "ks-term-manifest-"));
    try {
      for (const file of Object.values(PLATFORMS)) {
        writeFileSync(join(dir, file), "bundle");
        writeFileSync(join(dir, `${file}.sig`), signed(file));
      }
      const run = Bun.spawnSync(["bun", join(import.meta.dir, "../scripts/updater-manifest.ts"), "v0.8.0", dir, "alilibx/kerstel"]);
      expect(run.exitCode).toBe(0);
      const written = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"));
      expect(written.version).toBe("0.8.0");
      expect(Object.keys(written.platforms)).toHaveLength(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
