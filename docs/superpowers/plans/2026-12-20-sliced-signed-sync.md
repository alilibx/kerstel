# Plan: sliced, signed sync (environments spec part B)

Spec: `docs/superpowers/specs/2026-12-20-environments-and-machines-design.md` §6, §7, §9 and §11, owners only. Machines (§8, part C) build on this, so the format carries grants and roles now, but every device in B is an owner.

Two PRs, stacked on part A1 (#136):

| PR | Delivers | User-visible |
| --- | --- | --- |
| **B1. Format 2 on the wire and the server** | The access list and its chain checks in `packages/server/src/access-list.ts`, shared by client and server like `protocol.ts`. The client's format-2 crypto in `packages/cli/src/sync/format2.ts`: slice keys, record IDs v2, signed envelopes, the directory. The server's schema 2 and every format-2 route (`packages/server/src/format2.ts`). The `Kerstel-Version` and `Kerstel-Sync-Format` headers. | Only to whoever runs a server: it speaks format 2. The client still speaks format 1. |
| **B2. The client on format 2** | Vault schema 7 (`sync_state` per environment), the format-2 engine, `setup`, `join`, `add-device`, `remove-device` and `off` on format 2, the upgrade of a format-1 vault, docs. | Yes: environments sync. |

## Decisions the spec leaves open

1. **Formats, not versions, gate the upgrade.** Every request carries `Kerstel-Version` (stored for display, and for `ks machine ls` in C) and `Kerstel-Sync-Format: 2`, the highest format the client speaks. The upgrade checks that every device's stored format is 2. A device that never sent the header counts as format 1. Comparing release numbers would break every development build, which reports the last release.
2. **The format-1 engine stays.** A vault is format 1 or 2 (`vaults.format` on the server, `sync_format` in `vault_meta`). Format 1 keeps today's engine, untouched, with environment `''` in every row. Format 2 has its own engine. A client never mixes them.
3. **The server says which formats it speaks.** `GET /v1/health` gains `formats: [1, 2]`. A new client set up against an old server creates a format-1 vault, and environments stay refused with "update the server first".
4. **A format-1 client is refused by a format-2 vault** with 409 `format_upgraded`: "This vault now uses a newer sync format. Update Kerstel on this device." The old client prints the server's message.
5. **The directory key is the format-1 sync key's successor.** It keeps `vaults.epoch`, `sealed_keys`, sealed device names and the pairing confirmation's epoch. So devices, pairing and names work as today, under the directory key.
6. **Slice IDs are pseudo-random:** `HMAC(directoryKey, "kerstel slice-id v1" ‖ name)`, 16 bytes. Two devices creating `myapp:prod` at once pick the same ID. The second gets 409 `exists`, fetches the key the first sealed to it, and goes on. A device looks a name up in the slices it already holds first, so a directory key rotation never splits a slice.
7. **Slice names are sealed with the slice key only.** Owners hold every slice key, so they read every name. The directory key seals device names and the environment list.
8. **The environment list is a vault-level blob,** sealed with the directory key, with compare-and-swap on a revision (`GET`/`PUT /directory`). Each device keeps the list it last synced as its base and merges three ways: `(remote − (base − local)) ∪ (local − base)`. A rename is a removal and an addition. Values move with their own records.
9. **Deletions are signed records** with `deleted: true`. The client also sends `gone: true`, so the server can prune old deletions. A record with no blob is refused on push and ignored on pull. A full pull still reconciles by absence, as today (spec §7.3 says "as today").
10. **The write counter** is per record row (`sync_state.counter`). A push sends `counter + 1`. A pull refuses a record whose counter is lower than the highest the row has seen, and reports it like a record that fails to decrypt.
11. **Mixed rows converge.** A remote per-environment value can arrive while a shared one is still here, mid-sync or in conflict. `applyRemote` writes rows without the "shared or per-environment" check, lookups prefer the shared value as they do now, and keeping the local shared value when settling also deletes the per-environment rows, as `set --shared` does.
12. **The access list changes** on vault creation (version 1, this device), the upgrade (version 1, every verified device), adding a device (with the new device), removing one (rotation, without it), and leaving (`sync off`, the leaving device signs a version without itself). The server checks the shape, `version = latest + 1`, `prev`, and an owner signature from the latest version. Devices check the same, from the version they trust.
13. **Pairing confirmation v2** adds the SHA-256 of the access list that includes the new device, so the new device starts from the list the owner vouched for (spec §7.1).
14. **Adding a device** seals every slice key to it in the same request. The server refuses the request unless it covers exactly the vault's slices, and refuses a new slice unless its key is sealed to exactly the owners (plus, in C, the machines granted it). A race with another device retries after a pull.

## B1: server routes (format 2)

| Route | Change |
| --- | --- |
| `GET /v1/health` | `formats: [1, 2]` |
| `POST /v1/vaults` | `format: 2` and `accessList` (version 1) |
| every `/v1/vaults/:id/...` | stores `Kerstel-Version` and `Kerstel-Sync-Format` on the device; a format-2 vault refuses a format-1 client |
| `GET /records` | each record gains `slice`, `sliceEpoch` and `gone`; only slices the caller's grants cover |
| `POST /records` | each record names its `slice` and `sliceEpoch`, has a blob, may say `gone`; only slices the caller may write; slice epoch must be current |
| `GET /keys` | adds `slices: [{ id, epoch, sealedName, sealedKey }]` sealed to the caller, and the `upgradeProof` of an upgraded vault |
| `POST /slices` | new slices with their names and keys sealed to the owners, and the `keyEpoch` the caller holds (409 `epoch_mismatch` after a rotation it missed, since slice IDs come from the directory key) |
| `GET /access-lists?since=n`, `GET /directory`, `PUT /directory` | new |
| `POST /devices` | adds `accessList` and `sliceKeys` for the new device |
| `DELETE /devices/:self` | adds `accessList` without the device |
| `POST /epochs` | a format-2 rotation, or a format-1 vault's upgrade: directory key, every slice with a new epoch and key, records re-signed, access list, directory blob and the `directoryRev` it merged. 409 `vault_moved` when the records, the directory or the slice list moved on since the device read them: a rotation must name exactly the vault's slices. An upgrade carries `upgradeProof`, an HMAC under the old sync key over `kerstel upgrade v1` ‖ vault ID ‖ new epoch ‖ the hash of access list version 1, which the server keeps for devices still on format 1 |
| `POST /pairings`, `GET` and `DELETE /pairings/:id`, `DELETE /v1/vaults/:id` | owners only, in a format-2 vault |
| any route that takes an access list | 409 `vault_moved` for a version the server already holds, so the caller fetches the list and tries again |

Limits: 128 devices of which 32 owners, 2,000 slices (spec §9).

## Tests

- B1: `format2.test.ts` (sealing round trips; a record moved to another slice, epoch or ID fails; envelope signatures; the access list chain: unsigned, wrongly signed, lower, forked, signed by a non-owner) and server tests for every route above, including grant filtering with a hand-made machine entry.
- B2: the engine against an in-process server: two owners syncing per-environment values, a conflict per environment, signed deletions, a forged record from the server, the counter, an add and a removal with rotation, the directory merge, the upgrade (refused while a device is on format 1, then a full upgrade with a conflict open), and a format-1 client against an upgraded vault.
