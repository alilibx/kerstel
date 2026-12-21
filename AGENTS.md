# Contributor and agent rules

These rules apply to everyone who changes this repo, human or coding agent. `CLAUDE.md` imports this file; other agents read it directly.

## What Kerstel is

Kerstel is a local-first secrets manager for Node and Bun projects. It is a new product that replaced an unrelated macOS menu bar app of the same name, not a second version of it.

- Versions follow [Semantic Versioning](https://semver.org) and start at 0.1.0.
- Never call Kerstel "v2", and never label product stages "v1", "v2", or "v3". Say "0.1.0", "0.2.0", "next", or "later", matching `ROADMAP.md`.
- Never mention the old menu bar app in user-facing copy: the README, the website, CLI output, or release notes.

## Roadmap and changelog

`ROADMAP.md` tracks features. `CHANGELOG.md` tracks releases. The website publishes both, at `/roadmap` and `/changelog`.

1. **If a PR adds, changes, fixes, or removes user-visible behaviour,** add a line to the top `(unreleased)` section of `CHANGELOG.md`, under `Added`, `Changed`, `Fixed`, `Removed`, or `Security`. Describe the effect for users, not the implementation. CI fails a PR that changes `packages/*/src` without touching `CHANGELOG.md`, unless the PR has the `skip-changelog` label (for refactors and internal-only changes).
2. **If a PR completes a roadmap item,** tick its box (`- [x]`) in the same PR. Tick only items that the PR finishes on merge, never ones still in progress or in another open PR.
3. **If a PR ships a feature that is not on the roadmap,** add it under the release it ships in, already ticked.
4. **If a plan or spec moves a feature to another release,** move its line in `ROADMAP.md` in the same PR.
5. **Never tick a box, add a changelog line, or move a feature for work that isn't in the PR.**
6. **Every open roadmap item has a GitHub issue,** labelled `roadmap` and in the milestone named after its section (`0.2.0`, `Next`, `Later`), and the roadmap line links to it. When you add an item, open its issue and link it in the same PR. When you move an item, move its issue to the new milestone.
7. **A PR that finishes a roadmap item says `Closes #N`** in its description, so merging closes the issue as the box is ticked. Designs stay in `docs/superpowers/`; an issue links to its spec rather than copying it.
8. **Only the maintainer cuts a release.** See "Releasing" below.

## Releasing

Pushing a `v*` tag runs `.github/workflows/release.yml`: it verifies the tag, cross-compiles the four binaries, smoke-tests each on its own OS with no source checkout, publishes the GitHub Release, and then installs it with the real `install.sh`.

1. In `CHANGELOG.md`, replace `(unreleased)` with today's date (`## 0.1.0 (2026-10-01)`) and add an empty `## 0.1.1 (unreleased)` section above it. Merge that to `main`.
2. Tag the merge commit and push the tag: `git tag v0.1.0 && git push origin v0.1.0`.
3. To rehearse, push a pre-release tag first (`v0.1.0-rc.1`). It accepts an `(unreleased)` heading and publishes a GitHub pre-release. Delete it afterwards with `gh release delete v0.1.0-rc.1 --cleanup-tag --yes`.

`bun scripts/release-verify.ts <tag>` runs the same pre-flight check locally.

Each release also carries `kerstel-server`: four `kerstel-server-<platform>` binaries in the same GitHub Release and `SHA256SUMS`, and an image pushed to `ghcr.io/alilibx/kerstel-server` as `X.Y.Z`, `X.Y` and `latest` (a pre-release tag pushes only its own tag). `packages/server/package.json` carries the same version as every other package.

### Kerstel Terminal

Each release also carries Kerstel Terminal (`apps/terminal`), built by the `app` job with that release's `kerstel` inside: `kerstel-terminal-macos-arm64.dmg`, `kerstel-terminal-macos-x64.dmg`, `kerstel-terminal-linux-x64.deb` and `kerstel-terminal-linux-x64.AppImage`, all in `SHA256SUMS`. The website's `/terminal` page links to them through `releases/latest/download/`, so those names must not change. `apps/terminal/package.json` and `apps/terminal/src-tauri/Cargo.toml` carry the same version as every other package (`release-verify` checks both). `tauri.conf.json` has no version, so a local build takes the `Cargo.toml` one; the release build passes the tag's.

The app updates itself from the same release: it reads `releases/latest/download/latest.json`, so that name must not change either. The `app` job adds the signed update bundles (`kerstel-terminal-macos-arm64.app.tar.gz` and `-x64.app.tar.gz`, each with a `.sig`, and `kerstel-terminal-linux-x64.AppImage.sig`), and the `publish` job writes `latest.json` from them with `apps/terminal/scripts/updater-manifest.ts`. All of them go in `SHA256SUMS`. The `.deb` doesn't update itself: its notice links to kerstel.dev/terminal. Updates are signed with a key of their own, separate from Apple's, whose public half is `plugins.updater.pubkey` in `tauri.conf.json`. Set these repository secrets (Settings → Secrets and variables → Actions):

| Secret | What it is |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | The contents of the private key file from `bunx @tauri-apps/cli signer generate -w <file>` |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | The password that key was generated with |

Without `TAURI_SIGNING_PRIVATE_KEY`, the release still publishes, with a warning in the job summary, but with no update bundles and no `latest.json`, so installed apps aren't offered that release. Keep the private key and its password somewhere safe besides the secrets: an app trusts only updates signed with the key it shipped with, so a lost key means people must download the next version by hand, and a new key needs a new `pubkey` in a release they download that way.

A pre-release publishes its own `latest.json`, but `releases/latest` never points at a pre-release, so installed apps don't see it. To rehearse an update, install one pre-release's AppImage or `.app`, publish the next pre-release, and start the installed app with `KERSTEL_TERMINAL_UPDATE_URL=https://github.com/alilibx/kerstel/releases/download/<next tag>/latest.json` (on macOS, run `"/Applications/Kerstel Terminal.app/Contents/MacOS/kerstel-terminal"` from a terminal so it gets the variable). Then **Check for updates…** in the palette offers the next pre-release.

The macOS builds are signed and notarized when these repository secrets are set (Settings → Secrets and variables → Actions):

| Secret | What it is |
| --- | --- |
| `APPLE_CERTIFICATE` | The **Developer ID Application** certificate and its private key, exported from Keychain Access as a `.p12`, then `base64 -i cert.p12 \| pbcopy` |
| `APPLE_CERTIFICATE_PASSWORD` | The password you gave that `.p12` export |
| `APPLE_SIGNING_IDENTITY` | The certificate's name, such as `Developer ID Application: Your Name (TEAMID)` (`security find-identity -v -p codesigning`) |

Then, to notarize, either an App Store Connect API key (preferred):

| Secret | What it is |
| --- | --- |
| `APPLE_API_ISSUER` | The issuer ID, from App Store Connect → Users and Access → Integrations → Team Keys |
| `APPLE_API_KEY` | The key's ID (not its contents) |
| `APPLE_API_KEY_BASE64` | The downloaded `AuthKey_<id>.p8`, as `base64 -i AuthKey_<id>.p8 \| pbcopy`. The workflow writes it to a file for `notarytool`. |

or an Apple ID:

| Secret | What it is |
| --- | --- |
| `APPLE_ID` | The Apple ID email of the developer account |
| `APPLE_PASSWORD` | An app-specific password for that Apple ID, from account.apple.com |
| `APPLE_TEAM_ID` | The 10-character team ID from developer.apple.com → Membership |

Without the certificate secrets, the `.dmg` is unsigned. Without either way to notarize, it is signed but not notarized. Either way the release still publishes, with a warning in the job summary, and macOS asks people to confirm the first time they open the app. Rehearse with a pre-release tag (`v0.5.0-rc.1`): the `app` job's smoke test checks the signature, and with notarization `spctl` and the stapled ticket, on the runner.

The bundled `kerstel` is a Bun executable, so `apps/terminal/src-tauri/Entitlements.plist` gives the hardened runtime the JIT exceptions Bun needs. Without them, a notarized app's `kerstel` crashes at launch.

### Nightly builds

There is no nightly channel today. `kerstel-server` was published from `main` as a rolling `nightly` pre-release until 0.3.0 shipped it; `.github/workflows/nightly.yml` is in git history (removed in the 0.3.0 release prep) if a later piece of work needs one again. A nightly is never a release: no `v*` tag, no `CHANGELOG.md` section, and the website, README and `install.sh` never link to it.

### Release videos

Every minor and major release (`0.2.0`, `1.0.0`) gets a short release video at the top of the changelog page. Patch releases (`0.1.1`) do not.

1. Make it with `/brag` in the release PR (the one that dates the changelog section). Polished tone, landscape, 15-25 seconds, in the site's own look: the version tag, what shipped in that release, the install line, and the mark. Use the release's changelog lines as the copy.
2. Bake the poster as frame 0, then copy the web encode and poster to `apps/website/src/static/release-X.Y.Z.mp4` and `release-X.Y.Z.jpg`. Keep the MP4 to a few MB.
3. Register it in `RELEASE_MEDIA` in `apps/website/src/changelog.ts`. The newest released version with an entry is the one shown above the timeline, so the previous video stays reachable only through git. A test fails if a registered file is missing.
4. Rebuild `docs/` and commit the result, as for any website change.

The `brag-output/` directory is gitignored, so the composition source is not kept. Keep the plan in the PR description if the video will need re-rendering.

## Website

- `docs/` is generated output. Edit `apps/website/src/`, the root `CHANGELOG.md`, or `ROADMAP.md`, then run `bun run --cwd apps/website build` and commit the result. CI fails if `docs/` is stale.
- `CHANGELOG.md` and `ROADMAP.md` render on both GitHub and the website, so links in them must be absolute URLs (`https://kerstel.dev/...`). A relative `.md` link breaks on the site, and a test fails the build.
- **If a PR changes CLI behaviour,** update the matching pages in `apps/website/src/pages/` and the README in the same PR. Check every command, flag, and message in the copy against the CLI source.

## Git

- Never commit to `main`. Branch with `feat/`, `fix/`, `docs/`, or `chore/`.
- Use [Conventional Commits](https://www.conventionalcommits.org) for commit messages and PR titles.
- Keep each PR to one feature or fix.

## Build and test

```bash
bun install
bun run typecheck
bun run test          # builds the hook first, then runs every suite
bun run --cwd packages/cli build   # compiled binary at dist/kerstel
```

- CI and release builds use the Bun version pinned in `.github/workflows/` (1.4.2), and the release binaries embed it. Develop on the same version, and bump every pin together.
- The macOS Keychain tests touch the real login Keychain. They run only with `KERSTEL_ALLOW_REAL_KEYCHAIN_TESTS=1`.
- Tests must never print a secret value, and temporary vaults and homes must be cleaned up.

## Specs and plans

Design specs live in `docs/superpowers/specs/`, implementation plans in `docs/superpowers/plans/`. Read the relevant spec before changing behaviour it covers. If you change that behaviour, update the spec in the same PR.
