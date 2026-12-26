// Byte and text encodings from docs/FORMAT.md section 2. Decoders are strict: they accept exactly
// one spelling of each value, so two different strings never decode to the same bytes.
import { fail } from './errors.js';

const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });

export function utf8(s: string): Uint8Array {
  return te.encode(s);
}

export function fromUtf8(b: Uint8Array): string {
  try {
    return td.decode(b);
  } catch {
    return fail('bad-encoding', 'invalid UTF-8');
  }
}

/** WebCrypto wants an ArrayBuffer-backed view; copy so offsets and shared buffers never leak in. */
export function ab(b: Uint8Array): ArrayBuffer {
  return new Uint8Array(b).buffer as ArrayBuffer;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!;
  return d === 0;
}

// ---- base64url without padding (RFC 4648 section 5) ----

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64U_INDEX = new Map([...B64U].map((c, i) => [c, i]));

export function b64u(b: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 3 <= b.length; i += 3) {
    const n = (b[i]! << 16) | (b[i + 1]! << 8) | b[i + 2]!;
    out += B64U[(n >> 18) & 63]! + B64U[(n >> 12) & 63]! + B64U[(n >> 6) & 63]! + B64U[n & 63]!;
  }
  const rest = b.length - i;
  if (rest === 1) {
    const n = b[i]! << 16;
    out += B64U[(n >> 18) & 63]! + B64U[(n >> 12) & 63]!;
  } else if (rest === 2) {
    const n = (b[i]! << 16) | (b[i + 1]! << 8);
    out += B64U[(n >> 18) & 63]! + B64U[(n >> 12) & 63]! + B64U[(n >> 6) & 63]!;
  }
  return out;
}

export function fromB64u(s: string): Uint8Array {
  if (s.length % 4 === 1) fail('bad-encoding', 'base64url length');
  const out = new Uint8Array(Math.floor((s.length * 3) / 4));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (const c of s) {
    const v = B64U_INDEX.get(c);
    if (v === undefined) fail('bad-encoding', 'base64url character');
    acc = ((acc << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  // Leftover bits must be zero, or two strings would decode to the same bytes.
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) fail('bad-encoding', 'base64url trailing bits');
  return out;
}

// ---- base32 lower case without padding (RFC 4648 section 6 alphabet) ----

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
const B32_INDEX = new Map([...B32].map((c, i) => [c, i]));

export function b32(b: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of b) {
    acc = ((acc << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(acc >> bits) & 31]!;
    }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31]!;
  return out;
}

export function fromB32(s: string): Uint8Array {
  const out = new Uint8Array(Math.floor((s.length * 5) / 8));
  if (b32Length(out.length) !== s.length) fail('bad-encoding', 'base32 length');
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (const c of s) {
    const v = B32_INDEX.get(c);
    if (v === undefined) fail('bad-encoding', 'base32 character');
    acc = ((acc << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  if (bits > 0 && (acc & ((1 << bits) - 1)) !== 0) fail('bad-encoding', 'base32 trailing bits');
  return out;
}

function b32Length(bytes: number): number {
  return Math.ceil((bytes * 8) / 5);
}

/** A b32 identifier of exactly 16 bytes (26 characters): fid, cid, deviceId, vid. */
export function isId16(s: unknown): s is string {
  if (typeof s !== 'string' || s.length !== 26) return false;
  try {
    return fromB32(s).length === 16;
  } catch {
    return false;
  }
}

// ---- LP: 2-byte big-endian length, then the bytes ----

export type LpPart = string | number | Uint8Array;

export function lp(...parts: LpPart[]): Uint8Array {
  const encoded = parts.map((p) => {
    if (typeof p === 'number') {
      if (!Number.isSafeInteger(p) || p < 0) fail('bad-encoding', 'LP integer');
      return utf8(String(p));
    }
    return typeof p === 'string' ? utf8(p) : p;
  });
  const out: Uint8Array[] = [];
  for (const e of encoded) {
    if (e.length > 0xffff) fail('bad-encoding', 'LP part longer than 65535 bytes');
    out.push(new Uint8Array([e.length >> 8, e.length & 0xff]), e);
  }
  return concat(...out);
}

// ---- Canonical JSON (RFC 8785) for the JSON this format uses ----
// Values: null, booleans, safe integers, strings, arrays and plain objects. Other numbers are
// rejected, so the ECMAScript number serialisation rules of RFC 8785 reduce to String(n).

export function jcs(value: unknown): string {
  if (value === null || typeof value === 'boolean') return String(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('bad-encoding', 'canonical JSON allows integers only');
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(jcs).join(',')}]`;
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    // RFC 8785 sorts keys by UTF-16 code units, which is JavaScript's default string order.
    const keys = Object.keys(value).sort();
    const obj = value as Record<string, unknown>;
    return `{${keys.filter((k) => obj[k] !== undefined).map((k) => `${JSON.stringify(k)}:${jcs(obj[k])}`).join(',')}}`;
  }
  return fail('bad-encoding', 'value not allowed in canonical JSON');
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail('bad-encoding', 'invalid JSON');
  }
}

export async function sha256(b: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', ab(b)));
}
