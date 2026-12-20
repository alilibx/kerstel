/**
 * Request validation and responses, shared by the server's handlers. Every
 * check throws an HttpError, which `createApp` turns into a JSON error body.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { LIMITS, base64urlBytes, isId, isPublicKey, type DeviceInput, type ErrorCode } from "./protocol";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const fail = (status: number, code: ErrorCode, message: string): never => {
  throw new HttpError(status, code, message);
};

// ---- Validation ----------------------------------------------------------------

export type Json = Record<string, unknown>;

export function object(value: unknown, field: string): Json {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(400, "bad_request", `${field} must be an object.`);
  }
  return value as Json;
}

export function id(value: unknown, field: string): string {
  if (!isId(value)) fail(400, "bad_request", `${field} must be a 22-character base64url ID.`);
  return value as string;
}

export function sealed(value: unknown, field: string, maxBytes: number): string {
  const bytes = base64urlBytes(value);
  if (bytes < 1) fail(400, "bad_request", `${field} must be base64url.`);
  if (bytes > maxBytes) fail(413, "too_large", `${field} is over ${maxBytes} bytes.`);
  return value as string;
}

export function count(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    fail(400, "bad_request", `${field} must be a whole number, 0 or more.`);
  }
  return value as number;
}

export function array(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(400, "bad_request", `${field} must be an array.`);
  const list = value as unknown[];
  if (list.length > max) fail(413, "too_large", `${field} holds more than ${max} entries.`);
  return list;
}

export function unique(ids: string[], field: string): void {
  if (new Set(ids).size !== ids.length) fail(400, "bad_request", `${field} lists an ID twice.`);
}

export function device(value: unknown, field: string): DeviceInput {
  const d = object(value, field);
  if (!isPublicKey(d.signPub)) fail(400, "bad_request", `${field}.signPub must be a 32-byte key.`);
  if (!isPublicKey(d.encPub)) fail(400, "bad_request", `${field}.encPub must be a 32-byte key.`);
  return {
    id: id(d.id, `${field}.id`),
    signPub: d.signPub as string,
    encPub: d.encPub as string,
    sealedName: sealed(d.sealedName, `${field}.sealedName`, LIMITS.sealedBytes),
  };
}

export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}


export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export function empty(): Response {
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
