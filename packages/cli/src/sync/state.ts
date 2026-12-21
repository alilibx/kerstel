import { formatPin, isHttps, parsePin } from "../../../server/src/pin";
import { cliName } from "../ui/cli-name";
import { decrypt, encrypt } from "../vault/crypto";
import type { SignedAccessList } from "../../../server/src/access-list";
import { SYNC_FORMAT_META, SYNC_VAULT_META, type Vault } from "../vault/store";
import { exportPrivateKey, importPrivateKey, type DeviceKeys } from "./crypto";

/**
 * Where a device keeps its sync settings: `vault_meta`. Sync spec §5.1 and
 * §6.3. The sync key and the device's private keys are sealed with the data
 * key, as every value in the vault is; the rest is not secret.
 */

export const SYNC_META = {
  vaultId: SYNC_VAULT_META,
  /** The server's first address, as 0.3 reads it. */
  server: "sync_server",
  /** Every address of the server, in the order they are tried, one per line. No row: `server` alone, as 0.3 wrote it. */
  servers: "sync_servers",
  /** The address that answered the last successful sync. */
  lastAddress: "sync_last_address",
  /** The server's key pin (#112), as `formatPin` writes it. No row: the server is not pinned. */
  pin: "sync_pin",
  deviceId: "sync_device_id",
  epoch: "sync_epoch",
  syncKey: "sync_key",
  signKey: "sync_sign_key",
  encKey: "sync_enc_key",
  head: "sync_head",
  lastOk: "sync_last_ok",
  lastError: "sync_last_error",
  /** When a sync last finished, either way: `run` and `exec` also count when one started (the `sync-spawned` file), since a child that crashes never writes this. */
  lastTry: "sync_last_try",
  /** Set with a new key until the full pull that follows it finishes. */
  fullPull: "sync_full_pull",
  /** When the pull timer last started a sync, in ms. */
  lastTimer: "sync_last_timer",
  /** Set once this device has been told it can't schedule pulls. */
  timerNoted: "sync_timer_noted",
  /** "2" for a format-2 vault; no row for format 1. */
  format: SYNC_FORMAT_META,
  /** Format 2: every slice key this device holds, with its name and epoch, as sealed JSON. */
  slices: "sync_slices",
  /** Format 2: the latest access list version this device trusts, as JSON. */
  accessList: "sync_access_list",
  /** Format 2: the environment list as this device last synced it, and its revision, as JSON. */
  directory: "sync_directory",
  /** Format 2: every owner any trusted access list version named, ID to signing key, as JSON. */
  signers: "sync_signers",
  /** Format 2: the owners whose signed key seals this device accepts, ID to signing key, as JSON. */
  sealers: "sync_sealers",
  /** "1" on a machine (machines plan decision 5). Also read without the data key, by `environment.ts`. */
  machine: "sync_machine",
  /** On one of your devices: the machine joins `machine add` opened, as sealed JSON (plan decision 6). */
  machineJoins: "sync_machine_joins",
} as const;

/** A slice key this device holds. Environments spec §6. */
export interface SliceState {
  id: string;
  /** `scope:env`, or `scope:*` for the scope's shared values. */
  name: string;
  epoch: number;
  key: Buffer;
}

/** Format 2's own settings. Absent on a format-1 vault. */
export interface Format2State {
  slices: SliceState[];
  /** The latest version this device has checked and trusts. */
  accessList: SignedAccessList;
  /** The environment list as last synced: the base of the three-way merge (plan decision 8). */
  directory: { rev: number; environments: string[] };
  /**
   * Every owner a version this device trusted named, ID to Ed25519 key. A
   * record stays signed by its author until a rotation re-signs it, and an
   * owner that left with `sync off` is no longer listed: its records still
   * check out against this. One removed by a rotation holds no current
   * slice key, so it can't sign anything readable.
   */
  signers: Record<string, string>;
  /**
   * The owners whose signed seals of a directory or slice key this device
   * accepts, besides the current list's owners: every owner a version named
   * since the last rotation this device saw. A rotation resets it to the
   * owners then, so a device removed by one can't hand out a key afterwards.
   */
  sealers: Record<string, string>;
}

export interface SyncConfig {
  /** The server's addresses, at least one, in the order they are tried: its `.local` name and its LAN IP, say. */
  servers: string[];
  /** The SHA-256 of the server's public key, when this device pins it (#112). */
  pin: Buffer | null;
  vaultId: string;
  deviceId: string;
  epoch: number;
  syncKey: Buffer;
  keys: DeviceKeys;
  /** The highest server revision this device has pulled. */
  head: number;
  /**
   * Format 2: `syncKey` is the directory key (plan decision 5), and these
   * are the slices, access list and directory. Null on a format-1 vault.
   */
  v2: Format2State | null;
}

/** A value sealed with the data key, as the vault seals sync settings. */
export function sealed(value: string, dataKey: Buffer): string {
  const { ciphertext, nonce } = encrypt(value, dataKey);
  return `${nonce.toString("base64")}.${ciphertext.toString("base64")}`;
}

export function unsealed(value: string, dataKey: Buffer): string {
  const [nonce, ciphertext] = value.split(".");
  return decrypt({ nonce: Buffer.from(nonce ?? "", "base64"), ciphertext: Buffer.from(ciphertext ?? "", "base64") }, dataKey);
}

/**
 * This vault's sync settings are incomplete or cannot be read. Every sync
 * command says to run `sync off`, which turns sync off on this one alone.
 */
export class SyncSettingsError extends Error {
  constructor(problem: string) {
    super(`This vault's sync settings are ${problem}. Run ${cliName()} sync off, then set sync up again.`);
    this.name = "SyncSettingsError";
  }
}

/**
 * The sync settings, or null when sync is off. Settings that are missing or
 * can't be read throw a SyncSettingsError; an error reading the vault itself
 * is thrown as it is.
 */
export function loadSync(vault: Vault, dataKey: Buffer): SyncConfig | null {
  const get = (k: string) => vault.getMeta(k);
  const vaultId = get(SYNC_META.vaultId);
  if (vaultId === null) return null;
  const need = (k: string): string => {
    const v = get(k);
    if (v === null) throw new SyncSettingsError(`incomplete (${k} is missing)`);
    return v;
  };
  /** The sealed setting `k`, opened and read with `read`. */
  const open = <T>(k: string, read: (text: string) => T): T => {
    const text = need(k);
    try {
      return read(unsealed(text, dataKey));
    } catch {
      throw new SyncSettingsError(`damaged (${k} cannot be read)`);
    }
  };
  const pinText = get(SYNC_META.pin);
  const pin = pinText === null ? null : parsePin(pinText);
  // Never read as unpinned: that would drop the pin's protection without a word.
  if (pinText !== null && pin === null) throw new SyncSettingsError(`damaged (${SYNC_META.pin} is not a pin)`);
  const servers = readServers(need(SYNC_META.server), get(SYNC_META.servers));
  if (pin && !servers.every(isHttps)) throw new SyncSettingsError(`damaged (${SYNC_META.pin} is set for an http:// server)`);
  return {
    servers,
    pin,
    vaultId,
    deviceId: need(SYNC_META.deviceId),
    epoch: Number(need(SYNC_META.epoch)),
    syncKey: open(SYNC_META.syncKey, (text) => Buffer.from(text, "base64")),
    keys: {
      sign: open(SYNC_META.signKey, importPrivateKey),
      enc: open(SYNC_META.encKey, importPrivateKey),
    },
    head: Number(get(SYNC_META.head) ?? "0"),
    v2: get(SYNC_META.format) === "2" ? readFormat2(need, open) : null,
  };
}

function readFormat2(need: (k: string) => string, open: <T>(k: string, read: (text: string) => T) => T): Format2State {
  const slices = open(SYNC_META.slices, (text) =>
    (JSON.parse(text) as { id: string; name: string; epoch: number; key: string }[]).map((s) => ({
      id: s.id,
      name: s.name,
      epoch: s.epoch,
      key: Buffer.from(s.key, "base64"),
    })),
  );
  const json = <T>(k: string): T => {
    try {
      return JSON.parse(need(k)) as T;
    } catch {
      throw new SyncSettingsError(`damaged (${k} cannot be read)`);
    }
  };
  return {
    slices,
    accessList: json(SYNC_META.accessList),
    directory: json(SYNC_META.directory),
    signers: json(SYNC_META.signers),
    sealers: json(SYNC_META.sealers),
  };
}

/**
 * The addresses in `sync_servers` (`row`), or `[server]` for a vault without
 * the row. A row that does not start with `server` was left by an older
 * Kerstel, which knows only `sync_server`: its `sync off` keeps the row and
 * its `setup` writes `sync_server` alone. It names another server, so it is
 * not used. Checks nothing else, and never throws.
 */
export function serversOf(server: string, row: string | null): string[] {
  const servers = row === null ? [] : row.split("\n");
  return servers[0] === server ? servers : [server];
}

/** `serversOf`, refusing a row that is empty or names an unsafe server. */
function readServers(server: string, row: string | null): string[] {
  if (row !== null) {
    const servers = row.split("\n");
    if (servers.some((url) => url === "")) throw new SyncSettingsError(`damaged (${SYNC_META.servers} is empty)`);
    if (!servers.every(isSafeServerUrl)) {
      throw new SyncSettingsError(`damaged (${SYNC_META.servers} names a server Kerstel will not send your vault to)`);
    }
  }
  return serversOf(server, row);
}

/**
 * The address to name for this device's server: the one that answered last,
 * while it is still one of `servers`, or the first.
 */
export function shownAddress(servers: string[], last: string | null): string {
  return last !== null && servers.includes(last) ? last : servers[0]!;
}

/**
 * The order a client tries `servers` in: the one that answered last first,
 * while it is still one of them, then the rest in their saved order.
 */
export function triedOrder(servers: string[], last: string | null): string[] {
  if (last === null || !servers.includes(last)) return servers;
  return [last, ...servers.filter((url) => url !== last)];
}

/**
 * Writes every setting in one transaction, so an interrupted write never pairs
 * a new epoch with the old key. The vault ID turns sync, and change tracking, on.
 */
export function saveSync(vault: Vault, dataKey: Buffer, config: SyncConfig): void {
  vault.transaction(() => writeSync(vault, dataKey, config));
}

/** `saveSync` without its own transaction, for a caller that holds one. */
export function writeSync(vault: Vault, dataKey: Buffer, config: SyncConfig): void {
  // The first address stays in `sync_server`, so an older Kerstel still reads this vault.
  vault.setMeta(SYNC_META.server, config.servers[0]!);
  vault.setMeta(SYNC_META.servers, config.servers.join("\n"));
  if (config.pin) vault.setMeta(SYNC_META.pin, formatPin(config.pin));
  else vault.deleteMeta(SYNC_META.pin);
  vault.setMeta(SYNC_META.deviceId, config.deviceId);
  vault.setMeta(SYNC_META.epoch, String(config.epoch));
  vault.setMeta(SYNC_META.syncKey, sealed(config.syncKey.toString("base64"), dataKey));
  vault.setMeta(SYNC_META.signKey, sealed(exportPrivateKey(config.keys.sign), dataKey));
  vault.setMeta(SYNC_META.encKey, sealed(exportPrivateKey(config.keys.enc), dataKey));
  vault.setMeta(SYNC_META.head, String(config.head));
  if (config.v2) {
    const slices = config.v2.slices.map((s) => ({ id: s.id, name: s.name, epoch: s.epoch, key: s.key.toString("base64") }));
    vault.setMeta(SYNC_META.slices, sealed(JSON.stringify(slices), dataKey));
    vault.setMeta(SYNC_META.accessList, JSON.stringify(config.v2.accessList));
    vault.setMeta(SYNC_META.directory, JSON.stringify(config.v2.directory));
    vault.setMeta(SYNC_META.signers, JSON.stringify(config.v2.signers));
    vault.setMeta(SYNC_META.sealers, JSON.stringify(config.v2.sealers));
    vault.setMeta(SYNC_META.format, "2");
  } else {
    for (const k of [SYNC_META.format, SYNC_META.slices, SYNC_META.accessList, SYNC_META.directory, SYNC_META.signers, SYNC_META.sealers]) {
      vault.deleteMeta(k);
    }
  }
  vault.setMeta(SYNC_META.vaultId, config.vaultId);
}

export function needsFullPull(vault: Vault): boolean {
  return vault.getMeta(SYNC_META.fullPull) !== null;
}

export function setFullPull(vault: Vault, on: boolean): void {
  if (on) vault.setMeta(SYNC_META.fullPull, "1");
  else vault.deleteMeta(SYNC_META.fullPull);
}

export function saveHead(vault: Vault, head: number): void {
  vault.setMeta(SYNC_META.head, String(head));
}

/** Records how a sync ended. `address` is the one that answered a sync that succeeded, when the client knows it. */
export function recordResult(vault: Vault, error: string | null, address: string | null = null): void {
  vault.setMeta(SYNC_META.lastTry, String(Date.now()));
  if (error === null) {
    vault.setMeta(SYNC_META.lastOk, String(Date.now()));
    if (address !== null) vault.setMeta(SYNC_META.lastAddress, address);
    vault.deleteMeta(SYNC_META.lastError);
  } else {
    vault.setMeta(SYNC_META.lastError, error);
  }
}

export function lastResult(vault: Vault): { lastOk: number | null; lastError: string | null } {
  const ok = vault.getMeta(SYNC_META.lastOk);
  return { lastOk: ok === null ? null : Number(ok), lastError: vault.getMeta(SYNC_META.lastError) };
}

/** Turns sync off here: every setting and every row of `sync_state`. Secrets stay. */
export function forgetSync(vault: Vault): void {
  vault.deleteMeta(SYNC_META.vaultId);
  for (const key of Object.values(SYNC_META)) vault.deleteMeta(key);
  vault.sync.clear();
}

/** A server URL must be `https://`, or `http://` to this machine. Sync spec §7.1. */
export function isSafeServerUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
}

/** The URL without a trailing slash, so paths join cleanly. */
export function normaliseServerUrl(url: string): string {
  return url.replace(/\/+$/, "");
}
