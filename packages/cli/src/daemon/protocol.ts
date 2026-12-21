import { StringDecoder } from "node:string_decoder";

export const PROTOCOL_VERSION = 1;

/**
 * Maximum line length in UTF-16 code units (JavaScript string length).
 * Bounds the in-memory buffer from a malicious or buggy peer. Not a byte-denominated wire limit.
 * One megabyte is far beyond any legitimate request or secret.
 *
 * It caps SUSTAINED growth, not peak allocation: `LineDecoder.push` appends the
 * whole chunk before checking, so a single enormous chunk is held in memory
 * once before it is rejected. Bounding the peak would require checking the
 * incoming chunk's size before concatenation.
 */
export const MAX_LINE_CHARS = 1_048_576;

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "not_found"
  | "locked"
  /** A machine past its end time, or a reveal on a machine added with --no-reveal (machines spec §8.5, §10). */
  | "refused"
  | "unsupported_version"
  | "internal";

interface Envelope {
  v: typeof PROTOCOL_VERSION;
  id: string;
  /** Per-session bearer token read from ~/.kerstel/session.token. */
  token: string;
}

export interface ResolveRequest extends Envelope {
  op: "resolve";
  scope: string;
  key: string;
  /** Caller metadata, recorded in the audit log. Access gating will key on these. */
  pid: number | null;
  processName: string | null;
  /** The caller's working directory; selects the audit row's project. Trusted until the socket peer's is used. */
  cwd?: string | null;
  /** "reveal" marks a person asking to see the value (`ks resolve`); anything else is an app read. */
  purpose?: "reveal";
  /**
   * The environment to read in, as a ticket `kerstel exec` or `run` issued
   * (environment.ts), never a bare name: the hook passes on what it found in
   * its environment, which a project's files could have set. Absent, the
   * daemon picks the environment for `cwd` as the CLI would with no flag.
   */
  ticket?: string;
}

export interface StatusRequest extends Envelope {
  op: "status";
}

export interface LockRequest extends Envelope {
  op: "lock";
}

export interface ShutdownRequest extends Envelope {
  op: "shutdown";
}

export type Request = ResolveRequest | StatusRequest | LockRequest | ShutdownRequest;

export interface ResolveOk {
  v: typeof PROTOCOL_VERSION;
  id: string;
  ok: true;
  op: "resolve";
  value: string;
  /** The environment the value was read in, or null for a vault with no environments. */
  environment?: string | null;
}

export interface StatusOk {
  v: typeof PROTOCOL_VERSION;
  id: string;
  ok: true;
  op: "status";
  pid: number;
  unlocked: boolean;
  backend: string;
  secretCount: number;
  uptimeMs: number;
}

export interface AckOk {
  v: typeof PROTOCOL_VERSION;
  id: string;
  ok: true;
  op: "lock" | "shutdown";
}

export interface ErrorResponse {
  v: typeof PROTOCOL_VERSION;
  id: string;
  ok: false;
  error: { code: ErrorCode; message: string };
}

export type Response = ResolveOk | StatusOk | AckOk | ErrorResponse;

export function encodeMessage(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

export function errorResponse(id: string, code: ErrorCode, message: string): ErrorResponse {
  return { v: PROTOCOL_VERSION, id, ok: false, error: { code, message } };
}

/** Accumulates socket chunks and yields complete newline-delimited lines. */
export class LineDecoder {
  private buffer = "";

  /**
   * Persistent across chunks, and that is the whole point.
   *
   * `chunk.toString("utf8")` decodes each chunk in isolation, so a multi-byte
   * character split across a socket boundary -- an "e" whose two bytes land in
   * different reads -- decodes as two U+FFFD replacement characters and the
   * value is silently corrupted. Nothing downstream can tell: it is a
   * well-formed string, just not the one that was sent. StringDecoder holds
   * the incomplete tail back until the continuation bytes arrive.
   */
  private readonly decoder = new StringDecoder("utf8");

  constructor(private readonly maxChars: number = MAX_LINE_CHARS) {}

  push(chunk: Buffer | string): string[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);

    const lines: string[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) lines.push(line);
      newline = this.buffer.indexOf("\n");
    }

    if (this.buffer.length > this.maxChars) {
      this.buffer = "";
      throw new Error(`Kerstel protocol line too large (> ${this.maxChars} characters)`);
    }
    return lines;
  }
}
