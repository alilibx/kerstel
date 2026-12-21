// Writes latest.json, the file Kerstel Terminal's updater reads from
// https://github.com/<repo>/releases/latest/download/latest.json, from the
// update bundles and their signatures in a release folder. The release
// workflow runs it once every app build is in, and only when they were signed.
//
//   bun apps/terminal/scripts/updater-manifest.ts <tag> <folder> [repo]
//
// Each platform points at this release's own file (releases/download/<tag>/),
// so an app that checks while the next release is being published still gets
// a matching file and signature.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The updater's platform names, and the release file each one installs. The
 * names are the plugin's `{os}-{arch}`, which it uses after `{os}-{arch}-{bundle}`
 * finds nothing. A .deb install never installs from here: it links to
 * kerstel.dev/terminal instead (update.rs).
 */
export const PLATFORMS: Record<string, string> = {
  "darwin-aarch64": "kerstel-terminal-macos-arm64.app.tar.gz",
  "darwin-x86_64": "kerstel-terminal-macos-x64.app.tar.gz",
  "linux-x86_64": "kerstel-terminal-linux-x64.AppImage",
};

export interface Manifest {
  version: string;
  notes: string;
  pub_date: string;
  platforms: Record<string, { signature: string; url: string }>;
}

/**
 * The manifest for release `tag` of `repo`. `signature(file)` gives the text of
 * `<file>.sig`, or null when it is missing, which is an error: the updater
 * refuses a whole manifest with a platform that has no signature.
 */
export function manifest(tag: string, repo: string, signature: (file: string) => string | null, now = new Date()): Manifest {
  const version = tag.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`${tag} is not a version tag such as v0.8.0`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`${repo} is not owner/name`);
  const platforms: Manifest["platforms"] = {};
  const missing: string[] = [];
  for (const [platform, file] of Object.entries(PLATFORMS)) {
    const sig = signature(file)?.trim();
    if (!sig) { missing.push(`${file}.sig`); continue; }
    platforms[platform] = { signature: sig, url: `https://github.com/${repo}/releases/download/${tag}/${file}` };
  }
  if (missing.length) throw new Error(`No signature for ${missing.join(", ")}`);
  return { version, notes: `https://kerstel.dev/changelog`, pub_date: now.toISOString(), platforms };
}

if (import.meta.main) {
  const [tag, dir, repo = process.env.GITHUB_REPOSITORY ?? "alilibx/kerstel"] = process.argv.slice(2);
  if (!tag || !dir) {
    console.error("usage: updater-manifest.ts <tag> <folder> [owner/name]");
    process.exit(2);
  }
  const read = (file: string) => {
    if (!existsSync(join(dir, file))) throw new Error(`${file} is missing from ${dir}`);
    const sig = join(dir, `${file}.sig`);
    return existsSync(sig) ? readFileSync(sig, "utf8") : null;
  };
  const out = manifest(tag, repo, read);
  writeFileSync(join(dir, "latest.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(`latest.json: ${out.version} for ${Object.keys(out.platforms).join(", ")}`);
}
