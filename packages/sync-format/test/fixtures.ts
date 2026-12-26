// Shared helpers for the vector generator and the tests.
import { ab, b64u, fromB64u } from '../src/encoding.js';
import { setRandomSourceForTests } from '../src/random.js';

/** Deterministic pseudo-random bytes (xorshift32), as in docs/FORMAT.md section 12. */
export function xorshiftBytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    out[i] = x & 0xff;
  }
  return out;
}

export type ByteSpec = { xorshift: number; seed: number } | { zero: number } | { text: string } | { b64u: string };

export function bytesOf(spec: ByteSpec): Uint8Array {
  if ('xorshift' in spec) return xorshiftBytes(spec.xorshift, spec.seed);
  if ('zero' in spec) return new Uint8Array(spec.zero);
  if ('text' in spec) return new TextEncoder().encode(spec.text);
  return fromB64u(spec.b64u);
}

/** Makes the next randomBytes() calls return exactly these values, in order. */
export function queueRandom(...values: Uint8Array[]): void {
  const q = [...values];
  setRandomSourceForTests((n) => {
    const v = q.shift();
    if (!v || v.length !== n) throw new Error(`test random queue: wanted ${n} bytes`);
    return v.slice();
  });
}

export function resetRandom(): void {
  setRandomSourceForTests(null);
}

export async function importEcdhPrivate(pkcs8: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('pkcs8', ab(fromB64u(pkcs8)), { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
}

/** Rebuilds an ECDH key pair from its PKCS#8 private key and raw public key. */
export async function ecdhPair(pkcs8: string, publicRaw: string): Promise<CryptoKeyPair> {
  return {
    privateKey: await importEcdhPrivate(pkcs8),
    publicKey: await crypto.subtle.importKey('raw', ab(fromB64u(publicRaw)), { name: 'ECDH', namedCurve: 'P-256' }, true, []),
  };
}

export async function exportPkcs8(key: CryptoKey): Promise<string> {
  return b64u(new Uint8Array(await crypto.subtle.exportKey('pkcs8', key)));
}
