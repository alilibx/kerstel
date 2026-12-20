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
6. **Slice IDs are pseudo-random:** `HMAC(directoryKey, "kerstel slice-id v1" ‖ name)`, 16 bytes. Two devices creating `myapp:prod` at once pick the same ID. The second gets 409 `exists`, fetches the key the first sealed to it, and goes on. A device looks a name up in the slices it already holds first, so a directory key rotation never splits a slice. `POST /slices` names the key epoch the caller holds, so a device that missed a rotation can't make a second slice for a name, and a device refuses a set of slices that names one twice.
7. **Slice names are sealed with the slice key only.** Owners hold every slice key, so they read every name. The directory key seals device names and the environment list.
   **Key seals are signed.** Anyone can seal a key to a device's public key, the server included. So each sealed directory or slice key travels as `{k, s, g}`: the seal, the owner who handed it out, and an Ed25519 signature over `kerstel seal-sig v1` ‖ purpose ‖ vault ‖ recipient ‖ slice ‖ epoch ‖ SHA-256(seal). A device opens a key only when the signer is an owner of its current access list, or one a version named since the last rotation it saw (`sync_sealers`, reset at each rotation, so a device a rotation removed can't hand out keys afterwards). A device never goes back to an older key epoch, and keeps a slice key the server stops listing.
8. **The environment list is a vault-level blob,** sealed with the directory key, with compare-and-swap on a revision (`GET`/`PUT /directory`). Each device keeps the list it last synced as its base and merges three ways: `(remote − (base − local)) ∪ (local − base)`. A rename is a removal and an addition. Values move with their own records.
   The blob is signed by the owner who wrote it, and the revision it is written as (the base plus one) is in its associated data and signature, so the server can't serve an older list as a newer one; a device also refuses a revision below the one it synced. A sync merges the list before it pulls: the write goes first, then the list is applied here. An environment removed elsewhere takes its values with it, backed up and untracked (the device that removed it sends the deletions), except while this device has unsent changes or open conflicts in it: then it stays, and goes back into the list. A pulled value for an environment the list doesn't have is skipped; if the server's list has it after all (just added elsewhere), the next sync pulls in full.
9. **Deletions are signed records** with `deleted: true`. The client also sends `gone: true`, so the server can prune old deletions. A record with no blob is refused on push and ignored on pull; one the server answers a push with is a deletion. A full pull reconciles by absence, but unlike format 1 an absent record that still has a value here becomes a conflict, not a deletion: signatures can't vouch for a record that isn't there, and the server could drop one.
10. **The write counter** is per record row (`sync_state.counter`). A push sends `counter + 1`. A pull refuses a record whose counter is lower than the highest the row has seen, or equal to it with another value on a row with no changes here, and reports it like a record that fails to decrypt. An open conflict raises the row's counter to the other device's, so keeping the local value writes past it. A counter must be a whole number from 0 to below 2^53, and every payload has a numeric `updatedAt`.
11. **Mixed rows converge.** A remote per-environment value can arrive while a shared one is still here, mid-sync or in conflict. `applyRemote` writes rows without the "shared or per-environment" check, lookups prefer the shared value as they do now, and keeping the local shared value when settling also deletes the per-environment rows, as `set --shared` does.
12. **The access list changes** on vault creation (version 1, this device), the upgrade (version 1, every verified device), adding a device (with the new device), removing one (rotation, without it), and leaving (`sync off`, the leaving device signs a version without itself). The server checks the shape, `version = latest + 1`, `prev`, and an owner signature from the latest version. Devices check the same, from the version they trust.
13. **Pairing confirmation v2** adds the SHA-256 of the access list that includes the new device, so the new device starts from the list the owner vouched for (spec §7.1).
14. **Adding a device** seals every slice key to it in the same request. The server refuses the request unless it covers exactly the vault's slices, and refuses a new slice unless its key is sealed to exactly the owners (plus, in C, the machines granted it). A race with another device retries after a pull. A list signed against a version the server already holds gets 409 `vault_moved`, and adding a device, leaving and rotating fetch the list and sign again.
15. **A rotation stops, changing nothing,** when any record on the server doesn't open or check out, or when the directory moved since the sync it starts with: re-signing only what it can read would drop the rest.
16. **The upgrade is explicit:** `ks sync upgrade`, not a side effect of `env add`. It carries an upgrade proof, HMAC(old sync key, `kerstel upgrade v1` ‖ vault ‖ new epoch ‖ hash of access list version 1). A device still on format 1 finds the new epoch, checks the proof with the key it holds, checks that version 1 lists it with its own keys and that every later version follows, opens the directory key, converts its open conflicts, and pulls in full.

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
