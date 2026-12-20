import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { cliName } from "../ui/cli-name";
import { decrypt, encrypt } from "./crypto";
import { keyFilePath } from "./keychain/file";
import { SYNC_FORMAT_META, SYNC_VAULT_META } from "./store";

/** Which credential store minted the data key this vault is encrypted with. */
export const META_KEYCHAIN_BACKEND = "keychain_backend";
/** A fixed constant sealed with the data key, used to detect a wrong key. */
export const META_KEY_CHECK = "key_check";

/**
 * The plaintext behind `key_check`. A fixed, non-secret 32-byte constant: its
 * only job is to be something we can try to decrypt. Never change it -- every
 * vault in the field has this sealed under its own key, and a different value
 * here would read as "wrong key" on every existing install.
 */
const KEY_CHECK_PLAINTEXT = "kerstel/key-check/v1/aaaaaaaaaa";

/**
 * Reads `vault_meta` WITHOUT the data key.
 *
 * The ordering problem this solves: `vault_meta` says whether it is safe to go
 * and fetch a key, so it cannot be behind the key. openVault() needs a key to
 * hand out secrets, but the metadata is not secret and the table is plain
 * SQLite, so a separate read-only handle answers the question before any
 * keychain call happens.
 *
 * Returns an empty map for a vault that does not exist yet, and for an older vault
 * that predates the table. Both mean "nothing recorded", which the caller
 * handles by recording the current state rather than by refusing.
 */
export function readVaultMeta(file: string): Record<string, string> {
  if (!existsSync(file)) return {};

  let db: Database | null = null;
  try {
    // readonly so this can never create the file, migrate it, or take a write
    // lock on a vault another process is using.
    db = new Database(file, { readonly: true });
    const rows = db
      .query<{ key: string; value: string }, []>("SELECT key, value FROM vault_meta")
      .all();
    const out: Record<string, string> = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  } catch {
    // No such table (an older vault), or an unreadable file. Either way there is
    // nothing recorded; the caller must not treat that as a mismatch.
    return {};
  } finally {
    db?.close();
  }
}

/**
 * Every `scope/KEY` the vault holds, read WITHOUT the data key.
 *
 * Scope and key names are stored in the clear (only values are encrypted), so
 * `init --dry-run` can tell which references a vault lacks without opening the
 * vault, touching the credential store, or writing anything. Empty for a vault
 * that does not exist yet.
 */
export function readStoredReferences(file: string): Set<string> {
  if (!existsSync(file)) return new Set();

  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    const rows = db.query<{ scope: string; key: string }, []>("SELECT scope, key FROM secrets").all();
    return new Set(rows.map((row) => `${row.scope}/${row.key}`));
  } catch {
    return new Set();
  } finally {
    db?.close();
  }
}

/**
 * Whether the vault syncs in the older format, which refuses environments,
 * read without the key, so `init --dry-run` can say so. False for a vault
 * that does not exist, or one that syncs in format 2.
 */
export function readVaultSyncs(file: string): boolean {
  if (!existsSync(file)) return false;
  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    if (db.query("SELECT 1 FROM vault_meta WHERE key = ?").get(SYNC_VAULT_META) === null) return false;
    // A vault in sync format 2 carries environments.
    return db.query<{ value: string }, [string]>("SELECT value FROM vault_meta WHERE key = ?").get(SYNC_FORMAT_META)?.value !== "2";
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * Why the vault's names cannot be read without the key, or null when they
 * can. `readStoredReferences` and `readProjectRows` answer "empty" for an
 * unreadable file, which is right for their callers' defaults but would let a
 * corrupt or permission-denied vault pass for an empty one.
 */
export function vaultReadError(file: string): string | null {
  let db: Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    db.query("SELECT count(*) FROM secrets").get();
    db.query("SELECT count(*) FROM projects").get();
    return null;
  } catch (error) {
    return (error as Error).message;
  } finally {
    db?.close();
  }
}

/** Seals the key-check constant for storage in `vault_meta`. */
export function sealKeyCheck(dataKey: Buffer): string {
  const { ciphertext, nonce } = encrypt(KEY_CHECK_PLAINTEXT, dataKey);
  return `${nonce.toString("base64")}.${ciphertext.toString("base64")}`;
}

/**
 * True when `stored` was sealed with `dataKey`.
 *
 * A malformed or truncated value answers false: it is not evidence the key is
 * right, and the safe reading of "cannot verify" is "do not proceed".
 */
export function verifyKeyCheck(stored: string, dataKey: Buffer): boolean {
  const [nonce, ciphertext] = stored.split(".");
  if (!nonce || !ciphertext) return false;
  try {
    const plaintext = decrypt(
      { nonce: Buffer.from(nonce, "base64"), ciphertext: Buffer.from(ciphertext, "base64") },
      dataKey,
    );
    return plaintext === KEY_CHECK_PLAINTEXT;
  } catch {
    // GCM auth failure -- the expected shape of "wrong key".
    return false;
  }
}

/**
 * The error raised when the session's credential store is not the one holding
 * the vault's key. Carries no key material, only backend names and the key
 * file's path.
 *
 * The advice depends on which store holds the key, because the two directions
 * need opposite fixes. A key in a native store that this session cannot reach
 * (a locked login Keychain over SSH, no D-Bus session bus) is found again by
 * unlocking that store or running from a GUI session. A key in a FILE is right
 * here on disk; what happened is that this session CAN reach the native store,
 * so selection preferred it. Telling that user to "unlock the Keychain" sends
 * them to a store that has never held their key. The truthful fix is to pin
 * the backend to the file, the same advice `kerstel doctor` gives.
 *
 * A third case sits across both: `KERSTEL_KEYCHAIN_BACKEND` forced the
 * selection, so the native store may be perfectly reachable. Then the store is
 * not "unreachable" and the fix is the variable, which `selectBackend` reads
 * and this error reads again so it can name it.
 */
export function backendMismatchError(recorded: string, selected: string): Error {
  const consequence =
    `This session would otherwise use the "${selected}" backend instead, which holds a ` +
    "different key: every secret already in the vault would fail to decrypt, and anything " +
    "stored now would be unreadable from your normal session.";
  const refusal = "Kerstel will not create a second key.";
  const forced = process.env.KERSTEL_KEYCHAIN_BACKEND === selected;

  if (recorded === "file") {
    return new Error(
      `Kerstel's vault key lives in the file ${keyFilePath()}, because that is where it was created. ` +
        `${consequence} Run this command with KERSTEL_KEYCHAIN_BACKEND=file, and keep that set ` +
        `in your shell profile so every session opens the vault with the same key. ${refusal}`,
    );
  }

  const native =
    recorded === "macos"
      ? {
          store: "the macOS Keychain",
          unreachable: "locked keychain / no GUI",
          fix: "Unlock your login keychain, or run from a GUI session.",
        }
      : recorded === "linux"
        ? {
            store: "the Secret Service",
            unreachable: "no D-Bus session bus",
            fix: "Run from a desktop session, or one with a D-Bus session bus and a Secret Service provider.",
          }
        : recorded === "windows"
          ? {
              store: "the Windows Credential Manager",
              unreachable: null,
              fix: "Run from the Windows session of the user who set Kerstel up.",
            }
          : null;

  if (native && forced) {
    return new Error(
      `Kerstel's vault key was created in ${native.store}, but KERSTEL_KEYCHAIN_BACKEND=${selected} ` +
        `is set in this session. ${consequence} Unset KERSTEL_KEYCHAIN_BACKEND, or set it to ` +
        `"${recorded}". ${refusal}`,
    );
  }

  if (native) {
    const where = native.unreachable
      ? `${native.store}, which is not reachable in this session (${native.unreachable})`
      : `${native.store}, which is not reachable in this session`;
    return new Error(`Kerstel's vault key was created in ${where}. ${consequence} ${native.fix} ${refusal}`);
  }

  // A vault from before vault_meta, whose secrets a brand-new key cannot
  // decrypt: nothing recorded which store minted the key, so no store can be
  // named. `doctor` reports what it can see.
  return new Error(
    `Kerstel's vault key was created in a credential store this session did not select. ${consequence} ` +
      `Run \`${cliName()} doctor\` to see which store this session reaches, and open the vault from the ` +
      `session that set Kerstel up. ${refusal}`,
  );
}
