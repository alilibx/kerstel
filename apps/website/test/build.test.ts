import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative, resolve } from "node:path";
import { DEFAULT_OUT, REPO_ROOT, assertSafeOutDir, build, cleanOutput } from "../src/build";

/** Every page the site must ship. Later tasks append to this list. */
const EXPECTED_PAGES = [
  "index.html",
  "security.html",
  "docs/index.html",
  "docs/getting-started.html",
  "docs/cli.html",
  "docs/how-it-works.html",
  "docs/teams.html",
  "docs/deploying.html",
  "changelog.html",
  "roadmap.html",
];

const FORBIDDEN = [/menu bar/i, /macOS 14/i, /AI usage/i, /system metrics/i, /\bports\b/i];

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, base));
    else out.push(relative(base, full));
  }
  return out.sort();
}

let out: string;
let htmlFiles: string[];

beforeAll(() => {
  out = mkdtempSync(join(tmpdir(), "kerstel-site-"));
  build({ outDir: out });
  htmlFiles = listFiles(out).filter((f) => f.endsWith(".html"));
});

describe("build output", () => {
  test("writes every expected page", () => {
    for (const p of EXPECTED_PAGES) {
      expect(existsSync(join(out, p)), `${p} missing`).toBe(true);
    }
  });

  test("ships CNAME, .nojekyll, the stylesheet, the hero script, and install.sh", () => {
    for (const f of ["CNAME", ".nojekyll", "styles.css", "hero.js", "install.sh", "favicon-32.png"]) {
      expect(existsSync(join(out, f)), `${f} missing`).toBe(true);
    }
    expect(readFileSync(join(out, "CNAME"), "utf8").trim()).toBe("kerstel.dev");
  });

  test("every internal link and asset reference resolves to an output file", () => {
    const LINK = /\b(?:href|src)="(\/[^"#?]*)/g;
    for (const file of htmlFiles) {
      const html = readFileSync(join(out, file), "utf8");
      for (const m of html.matchAll(LINK)) {
        const url = m[1]!;
        let path = url === "/" ? "index.html" : url.slice(1);
        if (path.endsWith("/")) path += "index.html";
        else if (!extname(path)) path = existsSync(join(out, `${path}.html`)) ? `${path}.html` : `${path}/index.html`;
        expect(existsSync(join(out, path)), `${file} links to ${url} but ${path} does not exist`).toBe(true);
      }
    }
  });

  test("no page links to a relative .md file, which only resolves on GitHub", () => {
    for (const file of htmlFiles) {
      const html = readFileSync(join(out, file), "utf8");
      expect(html, file).not.toMatch(/href="(?![a-z]+:)[^"]*\.md(?:[#?"])/);
    }
  });

  test("docs pages share the docs navigation in a fixed order", () => {
    const expectedOrder = ["/docs/getting-started", "/docs/cli", "/docs/how-it-works", "/docs/teams", "/docs/sync", "/docs/deploying", "/docs/coding-agents", "/docs/environments", "/docs/machines"];
    for (const file of [
      "docs/getting-started.html",
      "docs/cli.html",
      "docs/how-it-works.html",
      "docs/teams.html",
      "docs/sync.html",
      "docs/deploying.html",
      "docs/coding-agents.html",
      "docs/environments.html",
      "docs/machines.html",
    ]) {
      const html = readFileSync(join(out, file), "utf8");
      const hrefs = [...html.matchAll(/<nav class="docs-nav"[\s\S]*?<\/nav>/g)][0]?.[0] ?? "";
      const order = [...hrefs.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
      expect(order, file).toEqual(expectedOrder);
      expect(hrefs, file).toContain('aria-current="page"');
    }
    const index = readFileSync(join(out, "docs/index.html"), "utf8");
    expect(index).not.toContain('class="docs-nav"');
  });

  test("landing page carries the hero, install command, and section links", () => {
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).toContain('id="hero-val"');
    expect(html).toContain("curl -fsSL https://kerstel.dev/install.sh | bash");
    expect(html).toContain('href="/security"');
    expect(html).toContain('href="/docs/getting-started"');
    expect(html).not.toContain("version-badge");
    expect(html).not.toContain("api.github.com");
  });

  test("the landing page and /terminal both offer every Kerstel Terminal download, with its platform logo", () => {
    const assets = [
      "kerstel-terminal-macos-arm64.dmg",
      "kerstel-terminal-macos-x64.dmg",
      "kerstel-terminal-linux-x64.deb",
      "kerstel-terminal-linux-x64.AppImage",
    ];
    const sprite = readFileSync(join(out, "icons.svg"), "utf8");
    for (const file of ["index.html", "terminal.html"]) {
      const html = readFileSync(join(out, file), "utf8");
      for (const asset of assets) {
        expect(html, `${file} links ${asset}`).toContain(`href="https://github.com/alilibx/kerstel/releases/latest/download/${asset}"`);
      }
      expect(html).toContain('data-os="mac"');
      expect(html).toContain('data-os="linux"');
      // Every icon a page uses is a symbol in the sprite.
      for (const m of html.matchAll(/href="\/icons\.svg#([^"]+)"/g)) {
        expect(sprite, `${file} uses #${m[1]}`).toContain(`<symbol id="${m[1]}"`);
      }
    }
    expect(readFileSync(join(out, "index.html"), "utf8")).toContain('id="terminal"');
  });

  test("landing page carries the agent setup prompt as one block, with flags the CLI accepts", () => {
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).toContain('id="agent-setup"');
    expect(html).toContain('onclick="copyAgentPrompt(this)"');
    const block = html.match(/<pre id="agent-prompt">([\s\S]*?)<\/pre>/);
    expect(block).not.toBeNull();
    const prompt = block![1]!;
    // Markdown must leave the block alone: what the page shows is what the button copies.
    expect(prompt).not.toMatch(/<(?!\/?(?:code)\b)[a-z]/i);
    expect(prompt).toContain("kerstel init --dry-run --yes");

    // Every `kerstel <command> --flag` it names is parsed by that command's source.
    const sources: Record<string, string> = {
      init: "init.ts",
      scan: "scan.ts",
      get: "secrets.ts",
      set: "secrets.ts",
      doctor: "doctor.ts",
      ls: "secrets.ts",
      refs: "refs.ts",
      exec: "exec.ts",
      move: "move.ts",
      update: "update.ts",
    };
    const uses = [...prompt.matchAll(/`kerstel ([a-z]+)((?: [^`]*)?)`/g)];
    expect(uses.length).toBeGreaterThan(5);
    for (const [, command, rest] of uses) {
      if (command === "--version") continue;
      const file = sources[command!];
      expect(file, `the prompt uses kerstel ${command}`).toBeDefined();
      const source = readFileSync(join(REPO_ROOT, "packages/cli/src/commands", file!), "utf8");
      for (const flag of rest!.match(/--[a-z-]+/g) ?? []) {
        expect(source, `kerstel ${command} ${flag}`).toContain(`"${flag}"`);
      }
    }
  });

  test("changelog page renders the repo-root CHANGELOG.md as a timeline and is linked from every page", () => {
    const changelog = readFileSync(resolve(REPO_ROOT, "CHANGELOG.md"), "utf8");
    const top = changelog.match(/^## (\d+\.\d+\.\d+\S*) \((unreleased|\d{4}-\d{2}-\d{2})\)$/m);
    expect(top).not.toBeNull();
    const [, version, when] = top!;
    const html = readFileSync(join(out, "changelog.html"), "utf8");
    expect(html).toContain(`<li class="release${when === "unreleased" ? " is-unreleased" : ""}" id="${version}">`);
    expect(html).toContain(`<a href="#${version}">${version}</a>`);
    expect(html).toContain(`<ol class="timeline">`);
    for (const file of htmlFiles) {
      expect(readFileSync(join(out, file), "utf8"), file).toContain('href="/changelog"');
    }
  });

  test("changelog page shows the newest release video above the timeline, with a poster that ships", () => {
    const html = readFileSync(join(out, "changelog.html"), "utf8");
    const figure = html.indexOf('<figure class="release-video">');
    expect(figure).toBeGreaterThan(-1);
    expect(figure).toBeLessThan(html.indexOf('<ol class="timeline">'));
    const poster = html.match(/poster="(\/[^"]+)"/)?.[1];
    const video = html.match(/<source src="(\/[^"]+)" type="video\/mp4">/)?.[1];
    expect(poster).toBeDefined();
    expect(video).toBeDefined();
    expect(existsSync(join(out, poster!.slice(1)))).toBe(true);
    expect(existsSync(join(out, video!.slice(1)))).toBe(true);
  });

  test("roadmap page renders ROADMAP.md checklists and is linked from every page", () => {
    const html = readFileSync(join(out, "roadmap.html"), "utf8");
    expect(html).toContain("<h2>0.1.0: first release</h2>");
    expect(html).toMatch(/<input checked="" disabled="" type="checkbox">/);
    expect(html).toMatch(/<input disabled="" type="checkbox">/);
    for (const file of htmlFiles) {
      expect(readFileSync(join(out, file), "utf8"), file).toContain('href="/roadmap"');
    }
  });

  test("no page mentions the retired product", () => {
    for (const file of htmlFiles) {
      const html = readFileSync(join(out, file), "utf8");
      for (const re of FORBIDDEN) {
        expect(re.test(html), `${file} matches ${re}`).toBe(false);
      }
    }
  });

  test("every page has a title, description, canonical, and stylesheet", () => {
    for (const file of htmlFiles) {
      const html = readFileSync(join(out, file), "utf8");
      expect(html, file).toMatch(/<title>[^<]+<\/title>/);
      expect(html, file).toMatch(/<meta name="description" content="[^"]+">/);
      expect(html, file).toMatch(/<link rel="canonical" href="https:\/\/kerstel\.dev\/[^"]*">/);
      expect(html, file).toContain('<link rel="stylesheet" href="/styles.css">');
    }
  });

  test("building twice is byte-identical", () => {
    const again = mkdtempSync(join(tmpdir(), "kerstel-site-"));
    build({ outDir: again });
    const a = listFiles(out);
    expect(listFiles(again)).toEqual(a);
    for (const f of a) {
      expect(readFileSync(join(again, f)).equals(readFileSync(join(out, f))), `${f} differs between builds`).toBe(true);
    }
  });

  test("cleaning preserves the superpowers directory and removes everything else", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kerstel-clean-"));
    await Bun.write(join(dir, "superpowers", "keep.md"), "keep");
    await Bun.write(join(dir, "stale.html"), "old");
    await Bun.write(join(dir, "old", "deep.txt"), "old");
    build({ outDir: dir });
    expect(existsSync(join(dir, "superpowers", "keep.md"))).toBe(true);
    expect(existsSync(join(dir, "stale.html"))).toBe(false);
    expect(existsSync(join(dir, "old"))).toBe(false);
    expect(existsSync(join(dir, "index.html"))).toBe(true);
  });

  test("cleanOutput refuses a directory that contains a package.json", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerstel-guard-"));
    writeFileSync(join(dir, "package.json"), "{}");
    expect(() => cleanOutput(dir)).toThrow(/package\.json/);
  });

  test("assertSafeOutDir accepts the real docs/ output directory", () => {
    expect(() => assertSafeOutDir(DEFAULT_OUT)).not.toThrow();
  });

  test("assertSafeOutDir refuses an in-repo ancestor of src, like packages/cli/src", () => {
    const target = resolve(REPO_ROOT, "packages", "cli", "src");
    expect(() => assertSafeOutDir(target)).toThrow(/inside the repository/);
  });

  test("assertSafeOutDir refuses an in-repo descendant of src, like src/pages", () => {
    const target = resolve(import.meta.dir, "..", "src", "pages");
    expect(() => assertSafeOutDir(target)).toThrow(/inside the repository/);
  });

  test("assertSafeOutDir accepts a tmp directory outside the repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "kerstel-outdir-"));
    expect(() => assertSafeOutDir(dir)).not.toThrow();
  });

  test("cleanOutput refuses a directory that is this package's own src tree", () => {
    const websiteDir = resolve(import.meta.dir, "..");
    // websiteDir also has its own package.json, so either guard is enough to
    // refuse it; what matters is that it refuses, never that it deletes.
    expect(() => cleanOutput(websiteDir)).toThrow(/source tree/);
  });
});
