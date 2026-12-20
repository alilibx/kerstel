---
title: Environments
description: Give a key a different value in dev, staging and prod. Where the code runs picks the value, and a missing one is an error, never a fallback.
section: docs
order: 8
---
# Environments

<p class="lede">One <code>.env</code> full of references, and a different <code>DATABASE_URL</code> in dev, staging and prod. Your <code>.env</code> doesn't change. Where the code runs picks the value.</p>

## Add environments

```bash
kerstel env add staging prod
```

The first environment you add also adds `dev`, which your devices use unless you pick another. `kerstel env` lists them and shows which one the current folder uses. Names are lowercase letters, digits and `-`.

## Shared keys and per-environment keys

A key has either **one value for every environment** or **a value per environment**, never both. Every key starts with one value, so adding environments changes nothing until you give a key its own values:

```bash
printf %s "$PROD_DATABASE_URL" | kerstel set my-app/DATABASE_URL --env prod --per-env
```

`--per-env` turns a key with one value into a key with a value per environment. The old value stays the value in every other environment, and `prod` gets the new one. After that, set each environment's value with `--env`:

```bash
printf %s "$STAGING_DATABASE_URL" | kerstel set my-app/DATABASE_URL --env staging
```

To give a key one value for every environment again, use `--shared`. It replaces every per-environment value with the one you pipe in, and keeps the old ones in an encrypted backup.

```bash
printf %s "$DATABASE_URL" | kerstel set my-app/DATABASE_URL --shared
```

`kerstel ls` shows a column per environment: `shared` for a key with one value, `·` where a key has a value, and `missing` where it doesn't. It never prints a value. `kerstel ls --env prod` shows one environment.

**A missing value is an error.** Code in `staging` that reads a key with no `staging` value fails, and the message names the key, the environment and the command to set it. It never falls back to the dev value or any other.

## From your env files

If your project has `.env.production`, `.env.staging` or similar files, `kerstel init` reads each one into its own environment. It suggests a name for each file (`production` becomes `prod`, `development` becomes `dev`, anything else stays as written) and asks **Keep a value per environment?** You can accept, rename or skip some files, or keep one value per key as before. `--yes` accepts the suggestions, and `--no-environments` keeps one value per key without asking.

For each environment, a key gets the value the framework would load there: `.env.<env>.local`, then `.env.local`, then `.env.<env>`, then `.env`. A key that loads the same value everywhere keeps one value. A key that differs gets a value per environment, and the overview says which environments have one, without printing it. Every file then holds the same references, so `.env.production` holds nothing that differs.

On a fresh clone, `init` asks only for the values your environment is missing, `dev` unless you picked another, and names the environments it skipped.

## Which environment code runs in

References never name an environment: `DATABASE_URL=ks:my-app` reads whichever value the code's environment has. Kerstel picks the environment in this order:

1. `--env <name>` on `run`, `exec`, `resolve`, `get` or `ui`, for that one command.
2. The environment of the `kerstel run` or `kerstel exec` that started the process. `kerstel run --env staging -- npm run dev` keeps every wired script inside it in `staging`.
3. `KERSTEL_ENV` in your shell.
4. `kerstel env use <name>`, run inside a project, which picks the environment for that checkout. `kerstel env use --reset` clears it.
5. `dev`.

Kerstel never reads `NODE_ENV`. `NODE_ENV=production next build` on your laptop is a local build, not a request for prod values.

**A project's files can't pick the environment.** A cloned repository's `.env` is untrusted. Kerstel already ignores any `KERSTEL_*` setting that a project's env file names, `KERSTEL_ENV` included. `kerstel exec` passes the environment to the app as a value only your machine can make, so an env file that tries to set it gets an error, not prod values.

## Removing and renaming

```bash
kerstel env rename production prod
kerstel env rm staging            # refuses while a key has a value in staging
kerstel env rm staging --force    # removes them; they're kept in an encrypted backup
kerstel rm my-app/DATABASE_URL --env staging --yes   # one environment's value
```

## Sync

Environments sync between your devices with the rest of the vault: the list of environments, and each value in its own environment. Each project's values in each environment are encrypted under their own key, every value is signed by the device that wrote it, and each device checks those signatures against the vault's list of devices, so a server can't slip in a value of its own. An environment removed on one device goes on the others with its values, which each device backs up first under `~/.kerstel/backups/_sync/`. A device that has changed a value in it and not synced yet keeps the environment, and brings it back for the others. See [Sync](/docs/sync).

A vault you started syncing before environments uses the older sync format, which can't carry them. On such a vault, `kerstel env add` and `kerstel init` say so. To move it to the new format:

1. Update `kerstel-server`, then Kerstel on every device, and run `kerstel sync` once on each.
2. On any one device, run `kerstel sync upgrade`.

The upgrade is one request. It refuses while a device still runs an older Kerstel, and names it. A device that hasn't run `kerstel sync` since its update counts as older until it does. Every device that joins the vault later gets the new format.

## What doesn't work with environments yet

- **`move`.** `kerstel move` skips a key with a value per environment, and says so.

`kerstel uninstall` puts each environment's value back in its own file: the `prod` value in `.env.production`, the `dev` value in `.env` and `.env.local`. A file you renamed during `init` gets the environment you chose for it. It lists any value no file takes, such as a `staging` value with no `.env.staging`, so you can save it before you uninstall.
