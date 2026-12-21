# Environments and machines

- **Status:** draft for review, 2026-12-20
- **Release:** environments in 0.6.0 (parts A and B, §12), machines in 0.8.0 (part C)
- **Issues:** [#19](https://github.com/alilibx/kerstel/issues/19) environments, [#133](https://github.com/alilibx/kerstel/issues/133) machines
- **Builds on:** the product spec (`2026-09-17-kerstel-secrets-manager-design.md`, §3 threat model, §5 vault, §6 resolution), the [sync spec](2026-11-08-sync-between-devices-design.md) (§4 what the server sees, §5 keys, §6 records, §7 devices), and the [deploy hosts spec](2026-09-21-deploy-hosts-and-script-wiring-design.md) (§4 the launcher)
- **Must leave room for:** shared vaults (#20), which add other people. The signed access list (§7) is the piece #20 extends.
- **Works with:** the [access gating spec](2026-11-13-access-gating-design.md). Gating protects a person's own devices. A machine's grant is the boundary on everything else (§10).

## 1. Problem

A Kerstel vault holds one value per key, and every synced device gets all of it. Two things follow:

1. **No environments.** A project that runs against a dev database on a laptop and a prod database on a server needs two values for `DATABASE_URL`. Today `init` collapses `.env.production` and `.env.local` into one value and keeps the loser only in the encrypted backup.
2. **All or nothing.** The only way to give a server, a CI runner, or a coding agent's sandbox access to the vault is to pair it as a device, and a device gets every value in every project, including the ones that matter most. So servers don't use Kerstel at all: their secrets live in the host's own secret store, typed in by hand, and the committed `.env` that works on a laptop does nothing there.

The goal is that a prod server gets exactly `myapp`'s prod values, an agent's sandbox gets exactly `myapp`'s dev values for eight hours, and neither can see, change or keep receiving anything else, even if it is compromised and even if the sync server is hostile.

## 2. Goals, non-goals and anti-goals

**Goals**

- A key either has one value in every environment, or one value per environment. A missing per-environment value is an error, never a fallback.
- References in `.env` don't change. Where the code runs decides the environment, so one committed `.env` and one `.kerstel/exec.cjs` work on a laptop, a staging box and a prod server.
- `init` keeps `.env.production`, `.env.staging` and similar files as environments instead of collapsing them.
- A machine is a device with a grant: which projects (or `global`) it can read, in which environments, and optionally write, until when, and whether it may reveal.
- Limits are enforced by encryption. A machine never receives a key for anything it wasn't granted, and never downloads that ciphertext.
- A machine with read access can't write values that other devices accept, and neither can the sync server (§7).
- Revoking a machine, or reaching its end time, replaces the keys for exactly what it could read, and names the secrets to rotate at the provider.

**Non-goals**

- Other people. A machine belongs to the person whose devices granted it. Teams, admins and people's own devices are #20. §7.6 says what #20 adds to the access list.
- Pushing secrets into a host's own store (Vercel, Fly, Railway). A host that can't run Kerstel keeps working as the deploy hosts spec describes. §13 lists it as open.
- Machines with no disk, such as ephemeral CI runners and containers that start fresh each time. §13 sketches a one-value machine identity for them. This spec designs machines that keep a `~/.kerstel`.
- Per-key grants. A grant is a project or `global` in an environment (Ali's decision, 2026-12-20).

**Anti-goals: it fails even if it works when...**

- **A prod value reaches dev by accident.** Through a fallback, a `NODE_ENV` guess, or a committed file that picks the environment.
- **Read-only isn't real.** If a machine granted read access can push a value that another device accepts, the design has failed, however rare the attack.
- **It looks stronger than it is.** A machine holds the values it was granted, in plaintext once decrypted. `--no-reveal` stops `kerstel` from printing them, not a program running as that user from reading the key file. Every surface says so (§10).

## 3. Terms

| Term | Meaning |
| --- | --- |
| **Environment** | A name such as `dev`, `staging` or `prod`. Lowercase letters, digits and `-`, up to 32 characters. A vault has a list of them. |
| **Shared value** | A key's single value, used in every environment. Stored with no environment. |
| **Per-environment value** | A key's value in one environment. A key has either one shared value or per-environment values, never both. |
| **Slice** | The values of one scope in one environment (`myapp:prod`), or one scope's shared values (`myapp:*`). Each slice has its own key (§6). |
| **Your devices** | Devices paired with `ks sync add-device`, as today. They read and write every slice and are the only ones that can change the access list. Called **owners** in the protocol. |
| **Machine** | A device paired with `ks machine add`. It reads, and with `--write` also writes, only the slices it was granted. |
| **Grant** | `<scope>:<environment>`, read or write, on a machine. `myapp:prod` also gives read access to `myapp:*`. |
| **Access list** | The signed list of every device, its role and its grants (§7). |

"Device" still means any member of the vault in the protocol and in `ks sync devices`. In user-facing copy, "your devices" and "machines" are the two kinds.

## 4. Environments

### 4.1 Values

- A vault starts with no environments, and every value is shared. That is every vault today, and it keeps working unchanged.
- `ks env add <name>` adds an environment. The first one added also adds `dev`, the default on your devices, and says so: `Added prod. Your devices use dev unless you pick another: ks env use`.
- `ks set KEY --env prod` on a key with a shared value refuses unless `--per-env` is given, and says what that does: the shared value stays the value in each other environment, and prod gets the new one. It doesn't ask instead, because `set` reads the value from stdin, so there is no terminal to ask on.
- `ks set KEY --shared` on a per-environment key asks for one value and replaces every environment's value with it. The old values go to the encrypted backup, as with `init` and `move`.
- `ks env rm <name>` refuses while any key has a value in it and names them, unless `--force`, which moves them to the backup. `ks env rename <old> <new>` renames in place.
- `ks ls --env <name>` lists one environment. `ks ls` with environments shows a column per environment, with `shared` across all columns, `·` for a set value, and `missing` in the warning colour. No value is printed.

### 4.2 Which environment code runs in

References name a scope and a key, never an environment. The environment is decided where the code runs, in this order:

1. `--env <name>` on `run`, `exec`, `resolve`, `get` and `ui`, for one command.
2. The environment of the `kerstel run` or `kerstel exec` that started the process, carried in a ticket (below). It outranks step 3 so that `ks run --env staging -- npm run dev` keeps every wired script inside it in staging, even in a shell that exports `KERSTEL_ENV=dev`.
3. `KERSTEL_ENV` in the shell's environment. Like every `KERSTEL_*` setting, it is ignored when an env file in the working directory names it (product spec §5), so a committed file can't choose.
4. `ks env use <name>` in a checkout, stored on that checkout's `projects` row. `ks env use --reset` clears it.
5. The device's default: `dev` on your devices, and on a machine its only granted environment (§8.3).

`NODE_ENV` is never read. `NODE_ENV=production next build` on a laptop is a normal local build, not a request for prod values.

A project's files can't choose the environment at any step, which matters because a cloned repository is untrusted (product spec §6.2). The hook never sends a bare environment name. `kerstel exec` and `kerstel run` decide the environment on the CLI side and hand the child `KERSTEL_ENV_TICKET=<environment>.<mac>`. The MAC is an HMAC-SHA256 under a per-machine key in `~/.kerstel/env-ticket.key` (mode `0600`, inside the `0700` home, created on first use). The hook reads the ticket once, at startup, before app code can load a dotenv file over it, and passes it on with each read. The daemon and the CLI check the MAC, and refuse a ticket that fails, saying so, rather than ignoring it. So a committed `.env` that sets `KERSTEL_ENV_TICKET` gets an error, not prod values. Child processes inherit the ticket, so `npm run dev` and everything it spawns use one environment. A ticket is stateless: it survives daemon restarts and needs no cleanup, and a long-running app keeps working. A process started without one (a vault with no environments when it started, say) reads in the environment the daemon picks for its working directory, steps 4 and 5. *(Builder's call: the first draft kept tickets as files under `~/.kerstel/runs/`, which needed cleanup and broke apps that outlived their `exec`.)*

A per-environment key with no value in the chosen environment fails like a missing key, naming the environment: `DATABASE_URL has no value for staging. Set one with: ks set DATABASE_URL --env staging`. It never falls back to a shared or other value.

### 4.3 `init`

`init` reads environment files instead of collapsing them:

- A file with an environment suffix maps to that environment: `.env.production` and `.env.production.local` to one, `.env.staging` to another. `init` suggests names (`development` → `dev`, `production` → `prod`, an environment the vault already has under either name, anything else as written), shows the mapping, and lets the user rename or skip one. A skipped file's keys are handled as today. A suffix that can't be an environment name, such as `my_env` or the `prod.eu` of `.env.prod.eu.local`, is skipped unless the user names it, and its files load in no environment. Only `.env` and `.env.local` load in every environment. A skipped file whose values differ still brings up the question, so the user can name it.
- For each environment, a key's value is what the framework would load there: `.env.<env>.local`, then `.env.local`, then `.env.<env>`, then `.env`. `dev` is always one of the environments, so it loads `.env.local` and `.env` even with no `.env.development`. When every environment gets the same value, the key is stored shared. Otherwise it is stored per environment, and the overview says which environments have a value, without printing one. The classifier judges every environment's value: the key is suggested for plain text only when each one would be. A key no environment loads keeps the highest-precedence value, as today. A key where any file already holds a reference, even one another file overrides, keeps one value, as today.
- The mapping is asked only when some key would differ, before the overview: "Keep a value per environment?", with yes (the default, and `--yes`), rename or skip, or no. `--no-environments` answers no without asking. A vault that syncs gets one value per key, with a warning, until part B. `init` adds the environments it uses, `dev` included, when it applies the plan, and only if a value is going in one. It records the mapping on the checkout's project row (`projects.env_files`, schema 7), and `env rename` and `env rm` keep it in step. `uninstall` restores each file from the environment recorded for it, so `.env.production` renamed to `live` gets `live`'s value; a file with no record falls back to its suffix, as A1 does.
- Every file is rewritten to the same references. The mapping step notes that the files no longer hold what differs.
- On a re-run, a key the vault holds with other values asks which stay, as for a shared key (checkouts spec §6.3): the file's values per environment, or the vault's, shared or not. The loser goes in the backup, one entry per environment.
- On a clone, the teammate flow (product spec §8) asks only for keys missing in the device's environment, `dev` by default, and lists the environments it skipped.

### 4.4 Storage

Schema 6 rebuilds `secrets` so the unique key becomes `(scope, key, environment)`, with `''` for a shared value. SQLite can't drop the old `UNIQUE(scope, key)` in place. The rebuild keeps every `id` and follows the v3 migration's warning about `ON DELETE SET NULL`. A shared value is stored with `environment = ''`. The store enforces "shared or per-environment, never both" in the same transaction as each write.

It also adds an `environments(name PRIMARY KEY, created_at)` table, an `environment` column on `projects` (the checkout's `ks env use`), and one on `audit_log`. A shared value is logged with the environment it was read in. `sync_state` gains the environment in its primary key with part B, which is when per-environment values first sync.

## 5. What syncs, and to whom

| Data | Your devices | A machine |
| --- | --- | --- |
| Values in slices it may read | Every slice | Its granted slices, plus the shared slice of each granted scope |
| Values in other slices | | Never, not even as ciphertext |
| The environment list, slice names, device names | Yes, sealed with the directory key (§6) | No. It knows only its own grants. |
| The access list | Yes | Yes. It needs it to check signatures (§7). |
| `projects` rows, the audit log, backups | No, as today | No |

## 6. Keys

The single sync key per epoch (sync spec §5.1) becomes one key per slice, plus one key for owners only.

| Key | Sealed to | What it does |
| --- | --- | --- |
| **Data key** (unchanged) | Nothing. It stays in the device's credential store. | Encrypts `vault.db` on that device. |
| **Device keys** (unchanged) | Nothing. X25519 and Ed25519, private halves sealed with the data key. | Receive sealed keys. Sign requests, records and access lists. |
| **Slice key** (new) | Every owner, and every machine whose grants cover the slice | Encrypts that slice's records and derives their IDs. Each slice has its own epoch. |
| **Directory key** (replaces the sync key's other jobs) | Owners only | Seals device names, slice names and the environment list, so a machine can't learn what other projects or environments exist. |

- A slice has a random 16-byte ID. Its name (`myapp:prod`) is sealed with the directory key for owners, and with the slice key itself for its readers, so a machine learns the names of its own slices and no others.
- Record IDs are `HMAC(sliceIdKey, scope ‖ 0x00 ‖ key ‖ 0x00 ‖ environment)`. `sliceIdKey` comes from HKDF over the slice key, with info `kerstel record-id v2`. A record's associated data adds the slice ID and slice epoch to today's vault ID and record ID.
- Sealing a slice key to a device works like sealing the sync key does today (sync spec §5.2). The associated data names the slice and the slice epoch as well as the device.
- Number of slices: scopes × (environments + 1). Fifty projects with three environments make 200 slice keys, sealed once per device that can read each one. That is small next to the record limits.

## 7. Signatures: why a read-only machine can't write

A slice key lets its holder both decrypt and encrypt. On its own, then, a machine with read access could push a fake value that every other device would decrypt and accept. Sealing each value to each machine's own public key doesn't help either: public keys are public, so anyone can encrypt to them. Encryption controls who can read, not who wrote.

So every record and every access-list change is signed, and every device checks the signature against the access list before accepting anything.

### 7.1 The access list

A JSON document with a version number, the SHA-256 of the previous version, and one entry per device:

```json
{ "v": 1, "version": 12, "prev": "<sha256 of version 11>", "vaultId": "…",
  "devices": [
    { "id": "…", "signPub": "…", "encPub": "…", "role": "owner" },
    { "id": "…", "signPub": "…", "encPub": "…", "role": "machine",
      "grants": [ { "slice": "<slice id>", "access": "read" } ],
      "expiresAt": 1766300000000, "noReveal": true }
  ] }
```

- **Only an owner signs a new version,** and only an owner listed in the previous version. A device accepts version *n + 1* only with a valid owner signature from version *n*, and never accepts a version lower than the highest it has seen.
- **It is signed, not encrypted.** It holds random IDs, public keys and flags, no names. The server reads it so it can refuse what the list doesn't allow (§9). That is a first check only. Devices are the real check, since a hostile server could skip its own.
- **The server keeps every version,** so a device that missed some can check the chain from the last version it trusts.
- **The first version** is signed by the device that creates the vault, or by the device that upgrades an existing vault (§11). On upgrade, every device accepts version 1 only from a device whose keys match its verified sealed name under the old sync key (sync spec §4). That carries today's trust forward. The upgrading device also sends an HMAC under the old sync key over the vault ID, the new epoch and the hash of version 1, which the server keeps and returns from `GET /keys`; a device still on format 1 checks it before it trusts version 1, so only a device that held the old key can start the chain.
- **A new device or machine** learns the current list's hash in its pairing confirmation, which is bound to the pairing secret (sync spec §7.1). So it starts from a list the owner vouched for, not one the server picked.

### 7.2 Signed records

A record's plaintext becomes an envelope: the payload, the ID of the device that signed it, and an Ed25519 signature over `"kerstel record-sig v1" ‖ vaultId ‖ sliceId ‖ sliceEpoch ‖ recordId ‖ SHA-256(payload)`. The whole envelope is padded and encrypted as payloads are today, so the server can't see who wrote a record.

The payload gains `env`, and keeps `device` as the author: the device that set the value. The signer is usually the author. After a rotation it is the owner who re-encrypted the record (§8.5).

A device accepts a record only when:

1. it decrypts under the slice key, with the record's slice, epoch and ID as associated data;
2. the signer is in the current access list with write access to that slice, which every owner has. A machine's end time is not checked here: the server refuses an expired machine's pushes, so what it signed went up while it could write, and its removal (§8.5) signs those records again;
3. the signature checks out against the signer's listed key;
4. for a shared value (slice `scope:*`), the signer is an owner. Machines never write shared values, because a shared value reaches every environment (*my call*).

A record that fails any check is not applied. `ks sync` and `doctor` report it the way they report a blob that fails to decrypt today, naming the signing device when the list knows it.

### 7.3 Deletions are signed too

Today a deletion is a record with no blob, and a device applies it. So a hostile server can delete a value on every device, even though the value survives in the sync backup. With signatures, a deletion is a signed envelope with `deleted: true`, and a missing blob deletes nothing. The server still prunes deletions after 90 days, and a device behind that point does a full pull, as today.

### 7.4 Rolling back a value

A device with read access holds old, validly signed records, and could push one back to reset a key to an older value. Two things stop that. A read-only machine can't push at all, because the server refuses and other devices reject its signature. And each payload carries the key's write counter, so a device refuses a lower counter than the one it holds for that key. A hostile server can still serve a new device an old record, as the sync spec says (§4). Signed device logs remain later work.

### 7.5 What a compromised device can do

| Who | Can |
| --- | --- |
| A machine with read access | Read its granted slices until it is revoked or expires. Nothing else: it can't write, can't learn other slice names, and has no other keys. |
| A machine with write access | Also write per-environment values in its granted slices. Each value records it as author, and `ks audit` and `ks sync` show `set by ci-runner`. |
| One of your devices | Everything, as today. It signs access lists. |
| The sync server | Withhold or delay changes, and serve a new device an old record (sync spec §4). It can't read, write, delete or grant. |

### 7.6 What #20 adds

Shared vaults add a `person` to each device entry and more than one person among the owners, plus a rule for who may sign (any owner, or more than one). The format here leaves that room: entries are typed by `role`, and the list version and chain don't change.

## 8. Machines

### 8.1 Adding one

On one of your devices:

```
ks machine add prod-1 --grant myapp:prod
ks machine add ci --grant myapp:test --write
ks machine add agent-box --grant myapp:dev --expires 8h --no-reveal
```

- `--grant` takes one or more `<scope>:<environment>`, repeated or comma-separated. Missing environments and scopes are refused and named. A project's references to `global` keys aren't granted implicitly. When the project references any, `machine add` lists them: `myapp references 2 global keys. Grant global:prod too? (y/N)`.
- Access is read-only unless `--write`. `--expires` takes `30m`, `8h`, `7d`, or an ISO date. `--no-reveal` is described in §10.
- It opens a pairing slot, as `sync add-device` does, and prints one line, `kerstel machine join ks1-…`, copying it to the clipboard when it can. The value is a bearer credential for this one pairing: it holds the server URL, the pin, and a one-time secret. It is single-use, and valid for 10 minutes by default or up to 24 hours with `--valid 24h`.
- **With `--ssh <host>`,** it does the rest over SSH using the easy-sync spec's SSH machinery: installs `kerstel` on the host if needed and runs `kerstel machine join -` with the value on stdin, so it never appears in a process list or shell history. *(My call: the common case is "a VPS I can already SSH to", and this makes it one command.)*

### 8.2 Joining

On the machine, `kerstel machine join <value>`, or `-` to read it from stdin.

- The machine creates its vault (data key in the credential store, or the key file with its warning on a headless Linux server), generates device keys, and answers the pairing slot, sealed under the pairing secret as today.
- The owner device that opened the slot completes it. It checks the machine's answer against the pairing secret (sync spec §7.1), seals the granted slice keys to the machine, writes and signs the new access list, and sends the pairing confirmation with the list's hash. There is no fingerprint question: the pairing secret already proves the answer came from whoever holds the value, so the value must travel privately (over SSH, or pasted once into a terminal).
- If `machine add` is still waiting, it completes at once. Otherwise the next sync of the device that ran `machine add` completes it, including the five-minute background pull. That device keeps the pending join in its own vault until then: the pairing ID, the pairing secret, the grants, the end time and `--no-reveal`, sealed with its data key like every value. Only it holds the secret, so only it can check the answer; the join expires with the pairing slot. *(My call: a server is often set up after the laptop has moved on.)*
- The machine pulls its slices, sets up the background pull timer, and prints what it can read: `prod-1 can read myapp in prod (12 keys). Apps here use prod.`

### 8.3 Running on a machine

- A machine's environment is its granted one. With grants in more than one environment (`myapp:staging` and `myapp:prod` on one box), each checkout must name one with `ks env use`, and an unset checkout fails with a message that lists them. `--env` and `KERSTEL_ENV` can pick only a granted environment.
- Wiring is unchanged. The committed launcher finds `kerstel` and runs `kerstel exec`, so `npm start` resolves `ks:myapp` references with prod values. This is the case the deploy hosts spec left out ("Install Kerstel on the host", rejected there because it would create a vault for nothing). Now the vault holds what the host needs.
- `kerstel run -- <cmd>` works for non-Node apps, as on any device.
- Kerstel never pushes from a read-only machine. `ks set` there refuses: `prod-1 can only read myapp:prod. Change values from one of your devices.`

### 8.4 Looking after machines

| Command | Does |
| --- | --- |
| `ks machine ls` | Machines, their grants, end times, last sync, and Kerstel version |
| `ks machine show <name>` | One machine, with the keys its grants cover, by name |
| `ks machine grant <name> <scope:env>... [--write]` | Add grants, or add write to existing ones |
| `ks machine revoke <name> <scope:env>...` | Remove grants (§8.5) |
| `ks machine extend <name> --expires <when>` | Move an end time |
| `ks machine remove <name>` | Remove the machine (§8.5) |
| `ks machine join <value>` | On the machine: join |

`ks sync devices` lists your devices and machines together, with a role column. `doctor` gains a line per machine on your devices: last sync, expired, or older than this Kerstel. On a machine it shows its grants and environment.

### 8.5 Revoking, removing, and end times

Removing a machine, or revoking a grant, rotates every slice the machine could read and no longer may: one request, prepared like today's epoch rotation (sync spec §7.3). The request includes the new slice keys sealed to the remaining readers, every record in those slices re-encrypted and re-signed, and the new access list. It names the vault revision it was prepared from, and the server rejects it if the vault has moved on.

Taking away write access without read access changes no key. The owner re-signs every record in that slice that the machine signed, in the same request as the new list, so rule 2 of §7.2 still holds for them.

**End times:**
- The machine checks its own `expiresAt` and stops resolving after it. That is courtesy, not enforcement.
- The server refuses the machine's requests after it, which is a first check.
- The first of your devices to sync after the end time removes the machine as above, including the background pull, so a machine that ignores its own end time gets no new values. Until one of your devices syncs, only the server's check stands between an expired machine and new values. `doctor` says so when an expired machine hasn't been removed yet.

Every removal ends with what Kerstel can't do: `prod-1 could read 12 keys in myapp:prod. Rotate any it should no longer hold at the provider: STRIPE_SECRET_KEY, DATABASE_URL, …`

## 9. The server

- **New tables:** `slices(vault_id, id, epoch, sealed_name)`; `slice_keys` keyed by `(vault_id, device_id, slice_id)`, while `sealed_keys` keeps one row per owner for the directory key; `access_lists(vault_id, version, body, signer, signature)`; `directories(vault_id, rev, blob)` for the sealed environment list; and `records` gains `slice_id`, `slice_epoch` and `gone`, the writer's mark that a record is a deletion, so old ones can be pruned. `vaults` gains `format` (1 or 2).
- **Pull** returns only records in slices the device's grants cover, and **push** accepts records only in slices it may write, per the latest access list. Clients don't rely on either.
- **A rotation** names slices instead of the whole vault. A whole-vault rotation (removing one of your devices) rotates every slice and the directory key at once. Removing a machine or revoking a grant replaces only the keys of the slices some device loses (`POST /slice-epochs`), and a grant, an end time or write access taken away changes the list without new keys (`POST /access-lists`). See the [machines plan](../plans/2026-12-21-machines.md), decisions 1 and 2.
- **A machine past its end time** is refused on every request (403 `machine_expired`), and in format 2 only owners list the vault's devices.
- **Every request** carries `Kerstel-Version` and `Kerstel-Sync-Format`, which the server stores per device. `ks machine ls` shows the version, and the upgrade waits until every device speaks format 2 (§11). A format-2 vault answers a client that doesn't with 409 `format_upgraded`, which tells it to update. `GET /v1/health` lists the formats the server speaks.
- **Limits:** 128 devices per vault, of which at most 32 are owners, and 2,000 slices. Other limits stay as in sync spec §9.2. *(My call; the builder may tune them.)*
- **What the server now also sees:** how many slices a vault has; which device can read or write which slice, by random ID; which slice each record belongs to; each device's role, end time and `noReveal` flag; and each device's Kerstel version. It still never sees a scope, environment, key or device name.

## 10. Agents, `--no-reveal`, and access gating

**An agent's sandbox is a machine.** Give it the narrowest grant (`myapp:dev`), an end time, and `--no-reveal`. Its apps and tests get dev values. It never holds a prod key, so nothing it does there can leak prod. When the time ends, the keys it held are replaced.

**`--no-reveal`** makes Kerstel on that machine refuse to print a value: `get --reveal`, `resolve`, a reveal in `ui` or Kerstel Terminal, `move --to plaintext`, `uninstall`'s restore, and `sync --reveal`. Apps still get their values through `exec` and `run`. `sync off` on such a machine keeps its end time and `--no-reveal` with what it pulled, and `sync setup` and `sync join` refuse that vault. It is a guardrail, not a boundary. A program running as the same OS user can read the machine's data key and decrypt its slices directly, and an app can print its own `process.env`. The docs, `machine add --no-reveal`'s output, and the security page all say so, and recommend running an agent as a different OS user from the one that owns `~/.kerstel` where that's possible.

**Access gating** (the access gating spec) runs on your devices, where a person can answer an OS dialog. Machines are usually headless, so gating there stays off, as that spec already says for headless devices. The grant is what protects them. On a machine with a prover, gating works as on any device.

## 11. Upgrading an existing vault

- A vault that doesn't sync gets schema 6 and nothing else. Every value is shared, and nothing changes until `ks env add`.
- **Synced vaults need every device on the new release first.** Payload format 1 can't carry environments or signatures, and today's client refuses any other format, so a device that doesn't update stops syncing until it does. On a synced vault, `ks env add` and `ks set --env` refuse and point at `ks sync upgrade`, which runs the upgrade on purpose rather than as a side effect. It checks the formats the server stores (§9). If any device is older, it refuses and names it, asking to update Kerstel there and sync once. A device that hasn't synced since the server started storing formats counts as older.
- The upgrade then runs once, from that device, as one rotation request: it creates a slice per scope (`scope:*`, all values shared), the directory key, and access list version 1 with every current device as an owner. It re-encrypts and signs every record, and switches the vault to the sliced format. A device that was already on the new release but still synced in format 1 follows on its next sync, once the upgrade proof (§7.1) checks out under the key it holds. The server needs the new release first. `kerstel update` already offers to update a server this device installed.

## 12. Copy, docs, and roadmap

- **CLI reference:** `env`, `machine`, and the new flags on `set`, `ls`, `run`, `exec`, `resolve` and `init`. New docs pages: "Environments" and "Machines", with an agent sandbox recipe. "Deploying" gains a section on running Kerstel on your own server. The security page gains §7's table and §10's limits. README and `apps/website/src/pages/` change with each part, per AGENTS.md.
- **`kerstel ui` and Kerstel Terminal** get an environment switcher and the per-environment column. Marking a key per-environment from the UI works like `set --env`.
- **Order of work,** one PR each:

| Part | Delivers | Depends on |
| --- | --- | --- |
| A1. Environments, local | §4.1, §4.2, §4.4: values, `env`, `--env`, schema 6, the ticket. Until B, a synced vault refuses environments, and `sync setup` and `join` refuse a vault that has them. `move` skips per-environment keys. `uninstall` restores each file from its environment (`environmentForEnvFile`). | none |
| A2. `init` reads environments | §4.3 | A1 |
| B. Sliced, signed sync | §6, §7, §9, §11, with owners only: no visible change except environments syncing | A1 |
| C. Machines | §8, §10 | B |

## 13. Open questions

1. **Placement.** Settled, 2026-12-20: environments and sliced sync (A, B) in 0.6.0, machines (C) in 0.7.0, both ahead of access gating, which stays in Next. #20 stays in Later. Later on 2026-12-20, machines moved to 0.8.0 so that Kerstel Terminal's tabs, splits and windows ([terminal sessions spec](2026-12-20-terminal-sessions-design.md)) ship first as 0.7.0.
2. **Machines with no disk.** CI runners and fresh containers would need to join on every start. One option: `ks machine add ci --identity` prints a long-lived machine identity as one value, its private keys plus the vault and server, for the host's secret store. `kerstel run` and `exec` would use it from `KERSTEL_MACHINE` without writing a vault, pulling the granted slices into memory. It is powerful and dangerous (a leaked value is a leaked machine), so it should be its own design.
3. **Hosts that can't run Kerstel.** `ks export --env prod --format dotenv` for a host's own secret store. It is simple, but it prints values, so it belongs with presence (#16).
4. **Seeing what a machine read.** The audit log stays on each device, so your devices can't see what prod-1 resolved. A machine could push a sealed audit summary to the owners. Left for later.
5. **One-value grants for `global`.** Granting `global:prod` gives every global prod value. If that proves too wide, a project could get its own copy of a global key instead of a per-key grant.

## 14. Testing

- **Environments:** precedence (§4.2), including a committed env file that names `KERSTEL_ENV` and a forged run-ticket path; the missing-value error never falling back; shared and per-environment conversion; `init` mapping on fixture projects with `.env.production`, `.env.staging` and `.local` variants.
- **Crypto:** slice key sealing round trips; a record moved to another slice or epoch fails; access list chain checks, including an unsigned, wrongly signed, lower or forked version; record signatures from a read-only machine, a revoked writer, a machine writing a shared value, and the server.
- **Machines against an in-process server:** add, join (waiting, and completed by a later sync), pull filtered by grant, push refused from read-only, revoke and remove rotating only the right slices, write revoked with re-signing, expiry removal by the next owner sync, and `--no-reveal` on every reveal path.
- **Upgrade:** refused while a device is older; a full upgrade with conflicts open; a device on the old release seeing a clear error.
- As always, no test prints a value, and every temporary home and server database is removed.
