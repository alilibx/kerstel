---
title: Coding agents
description: How to work with a coding agent in a project that uses Kerstel, so secret values stay out of its context and your transcripts.
section: docs
order: 7
---
# Coding agents

<p class="lede">A coding agent in your terminal runs as you. Kerstel keeps your secrets out of the project's files. A few habits keep them out of the agent's context too.</p>

## What an agent can reach

An agent such as Claude Code or Codex runs commands in your shell, with your permissions. Kerstel can't tell it apart from you. It can run any `kerstel` command you can, including `kerstel get --reveal`, and it can start your app and print `process.env`. Whatever it prints lands in its context and in the transcript of the session.

Today, Kerstel's protection here is a record and some advice:

- **A record.** `kerstel audit` lists every reveal, with the chain of programs that asked for it, such as `kerstel ← zsh ← claude`. If a reveal wasn't yours, rotate that key. See the [CLI reference](/docs/cli).
- **Advice.** The note below tells an agent how to use Kerstel without seeing a value. An agent that follows it never needs to. One that ignores it still can.

To keep prod values away from an agent altogether, run it in a sandbox that Kerstel treats as a machine: it gets only the environment you grant it, such as `dev`, for as long as you say. See **An agent's sandbox** in [Machines](/docs/machines).

Approval dialogs that an agent can't answer, drawn by the OS and needing your fingerprint or password, are planned under "access gating" on the [roadmap](/roadmap). See the [security model](/security) for what Kerstel does and doesn't protect against.

## Tell your agents about Kerstel

Agents read instructions from a file in the repository: `AGENTS.md` for most of them, and `CLAUDE.md` for Claude Code. When a project has one of these files, `kerstel init` offers to add this note to it, in `AGENTS.md` when both exist:

```markdown
<!-- kerstel:agent-notes:start -->
## Secrets: Kerstel

This project keeps its secrets in Kerstel, a local vault. Its `.env` files hold references such as `DATABASE_URL=ks:web`, not values. Kerstel fills in the values when a command runs through it.

- Run the project's scripts as usual (`npm run dev`, `bun run test`). They are wired through Kerstel and get their values. To give secrets to a command that isn't a script, run `kerstel exec -- <command>` for Node or Bun, or `kerstel run -- <command>` for anything else, from the folder that holds the `.env` file, since that is where Kerstel reads the references.
- Never print a secret. Don't run `kerstel get --reveal` or `kerstel resolve`, and don't print `process.env` or a value the code reads: anything printed lands in your context and the transcript.
- `kerstel ls` and `kerstel refs` list secrets by name, without values. `kerstel doctor` explains a setup problem, such as an app that receives `ks:web` instead of a value. Never fix one by writing the real value into a file.
- If the project needs a new secret, don't ask for it in the chat. Ask the person to store it, in `kerstel ui` or by piping it to `kerstel set <scope>/<KEY>`. If your tool can collect a secret privately into a file, store it yourself with `kerstel set <scope>/<KEY> < <file>`. Then add `KEY=ks:<scope>` to `.env`. The scope is the name after `ks:` on the other lines, or `global` for a key all your projects share.
<!-- kerstel:agent-notes:end -->
```

- **It's added once.** The two marker lines let a later `kerstel init` find the note. If a newer Kerstel words it differently, `init` brings it up to date without asking.
- **`--yes` adds it** to a file that already exists, and never creates one. A project with neither file isn't asked. To add the note there, create `AGENTS.md` and run `kerstel init` again, or paste the note in yourself.
- **`kerstel uninstall` takes it out**, along with the rest of what `init` changed.
- **In a monorepo** the note goes in the file at the root, since agents read it from there.

## Giving an agent a new secret

Never paste a secret into the chat with an agent. The conversation is stored, and the value would be in the agent's context for the rest of the session. Store it in the vault yourself, and give the agent only the reference:

1. Store the value, either in `kerstel ui` (`a` adds a secret and shows only dots as you type) or from the clipboard:

   ```bash
   pbpaste | kerstel set web/STRIPE_SECRET_KEY      # macOS
   wl-paste | kerstel set web/STRIPE_SECRET_KEY     # Linux, Wayland
   ```

2. Tell the agent to add `STRIPE_SECRET_KEY=ks:web` to `.env`. That line holds no secret, so the agent can write it.

Some agent apps can ask you for a secret in a private input that writes the value to a file the agent can use but never reads into its context. With one of those, the agent can store the value itself:

```bash
kerstel set web/STRIPE_SECRET_KEY < "$SECRET_FILE"
```

## Tokens for the agent's own tools

The tools an agent uses need secrets too: a GitHub token for an MCP server, an API key for a CLI. Their config files usually hold those in plain text. Store each one in the shared `global` scope and start the tool through `kerstel run`, which fills in every reference in its environment before the tool starts:

```bash
pbpaste | kerstel set global/GITHUB_TOKEN
```

```json
{
  "mcpServers": {
    "github": {
      "command": "kerstel",
      "args": ["run", "--", "npx", "-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "ks:global/GITHUB_TOKEN" }
    }
  }
}
```

The config file now holds a reference, so it is safe to commit or share. `kerstel run` passes the tool's input and output straight through, so a server that talks over stdio works as before. Each start is recorded in `kerstel audit` as a `run`.
