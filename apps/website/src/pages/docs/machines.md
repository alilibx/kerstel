---
title: Machines
description: Give a server, a CI runner or an agent's sandbox only the projects and environments it needs, enforced by encryption, with an end time and a list of keys to rotate when it goes.
section: docs
order: 9
---
# Machines

<p class="lede">A machine is a server, a CI runner, or an agent's sandbox that gets only what you grant it, such as <code>myapp</code> in <code>prod</code>. It never holds a key for anything else, so it can't read anything else, not even as ciphertext.</p>

Your laptops are your **devices**: each holds every value and can change anything. A machine is different. You add it from one of your devices, it gets the keys of exactly the projects and environments you name, and it reads only, unless you let it write. Machines use [sync](/docs/sync) and [environments](/docs/environments), so set those up first. A machine needs a `kerstel-server` from 0.7.1 or later.

## Add a machine

On one of your devices:

```bash
kerstel machine add prod-1 --grant myapp:prod
```

It prints one line, `kerstel machine join ks1-…`, and copies it to the clipboard when it can. Run that line on the machine. The machine creates its own vault, joins, pulls the values of `myapp` in `prod` and `myapp`'s values shared by every environment, and says what it can read:

```
This machine can read myapp in prod (12 keys).
Apps here use prod.
```

The line works once, for 10 minutes (`--valid 24h` for up to a day). Anyone who has it can join as that machine, so send it privately. If `machine add` stops waiting, your device's next sync adds the machine once it joins, while the line still works.

**Over SSH, in one command.** If you can already `ssh` to the machine, let Kerstel do the rest:

```bash
kerstel machine add prod-1 --grant myapp:prod --ssh deploy@203.0.113.7
```

It connects with the system `ssh`, so your keys, agent, `~/.ssh/config` and known-hosts checks apply. It installs `kerstel` there if it isn't already, then runs `kerstel machine join -` with the line on the session's input, so the line never appears on your screen, in a process list, or in a shell history.

**Options:**

| Flag | What it does |
| --- | --- |
| `--grant <project:env>` | What it reads. Repeat it, or separate with commas: `--grant myapp:prod,billing:prod`. A grant includes the project's values shared by every environment. |
| `--write` | It may also change the values of its environments. It never changes a value shared by every environment. |
| `--expires <when>` | `30m`, `8h`, `7d`, or a date such as `2027-01-31`. From then on the server refuses it, and your next sync removes it. |
| `--no-reveal` | Kerstel on the machine won't print a value. Apps still get theirs. See below. |

## Running apps on a machine

Nothing about your project changes. The scripts `kerstel init` wired run `kerstel exec` on the machine, as on your laptop, so `npm start` gets the `prod` values. `kerstel run -- <command>` works for anything else.

A machine granted one environment uses it everywhere. On a machine granted several, such as `myapp:staging` and `myapp:prod` on one box, pick one per checkout by running `kerstel env use prod` in the project's folder. Until you do, Kerstel there names the environments it has and refuses to guess.

A read-only machine never pushes. `kerstel set` there refuses: `This machine can only read myapp:prod. Change values from one of your devices.`

`kerstel sync off` on a machine stops it syncing. What it pulled stays, under its end time and `--no-reveal`, and it stays in the vault until one of your devices removes it.

A machine keeps its vault on disk, so it suits a server or a long-lived runner. A container that starts empty each time would have to join again each time.

## Change and remove machines

| Command | What it does |
| --- | --- |
| `kerstel machine ls` | Every machine, its grants, its end time, when it last synced, and its Kerstel version |
| `kerstel machine show prod-1` | One machine, with the names of the keys each grant covers, never a value |
| `kerstel machine grant prod-1 myapp:staging` | Give it more. No key changes, and on its next sync it pulls the values already set there. |
| `kerstel machine revoke prod-1 myapp:staging` | Take a grant away. `--write` takes away only write, and keeps read. |
| `kerstel machine extend prod-1 --expires 7d` | Move its end time. `--expires never` takes it away. |
| `kerstel machine remove prod-1` | Remove it |

When a machine loses something, by `revoke`, `remove`, or its end time passing, Kerstel replaces the keys of exactly what it lost. Every value there is encrypted again under a new key that only your devices and the machines still granted it get, so it can't read anything set from then on. A machine that keeps syncing deletes those values. Your other machines, and its other grants, keep their keys.

A removed machine may still have the values it already pulled, and Kerstel can't take them back. So every removal ends by naming them:

```
prod-1 could read 12 keys, and may have kept them. Rotate any it should no longer hold at the provider: DATABASE_URL, STRIPE_SECRET_KEY, …
```

**End times.** At a machine's end time, three things stop it:

- Kerstel on the machine stops handing out values, and says how to get more time. That is a courtesy: it's the machine's own code.
- The server refuses every request from it.
- The first of your devices to sync afterwards removes it, replacing the keys as above. That includes the sync your devices run every five minutes on their own. A sync in the background saves the keys to rotate, and the next command you run prints them.

**`kerstel doctor`** on one of your devices lists your machines under **Your machines**: when each last synced and which Kerstel it runs. It warns when one runs an older Kerstel, and reports a problem when one's end time has passed and it hasn't been removed yet. On a machine, its **Access** row shows what it may read and when that ends.

## An agent's sandbox

An agent that runs your tests needs dev values, not prod ones. Make its sandbox a machine with the narrowest grant, an end time, and `--no-reveal`:

```bash
kerstel machine add agent-box --grant myapp:dev --expires 8h --no-reveal --ssh agent@sandbox
```

- Its apps and tests get the `dev` values through the wired scripts, as on your laptop.
- It never holds a key for `prod`, so nothing it does can leak a prod value.
- After eight hours it is refused and removed, and the keys it could read are replaced.
- With `--no-reveal`, Kerstel there refuses to print a value: `get --reveal`, `resolve`, a reveal in `kerstel ui` or Kerstel Terminal, `sync --reveal`, and `uninstall` writing values back into env files. Apps still get theirs through `kerstel exec` and `kerstel run`.

**`--no-reveal` is a guardrail, not a boundary.** It stops an agent from casually printing a value with Kerstel. A program running as the same OS user can still read the machine's key and decrypt its vault, and an app can print its own environment. Where you can, run the agent as a different OS user from the one that owns `~/.kerstel`. The grant is what protects your other environments: the sandbox never holds their keys.

See [Coding agents](/docs/coding-agents) for working with an agent on your own laptop, and the [security model](/security) for what a machine can and can't do.
