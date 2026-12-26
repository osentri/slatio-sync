import { describe, expect, it } from 'vitest';
import { b32, b64u, buildPairLink, exportPublicRaw, generateAuthorityKey, openBundle, parsePairLink } from '../../packages/sync-format/src/index.js';
import { sealBundlePlaintextWithNonce } from '../../packages/sync-format/src/pairing.js';

const token = new Uint8Array(32).fill(7);
const roundTrip = (u: string) => parsePairLink(buildPairLink(u, token)).u;

describe('pairing link base address', () => {
  it('keeps the path of the Slatio address and drops trailing slashes', () => {
    expect(roundTrip('https://example.com/slatio')).toBe('https://example.com/slatio');
    expect(roundTrip('https://example.com/slatio/')).toBe('https://example.com/slatio');
    expect(roundTrip('https://example.com/')).toBe('https://example.com');
    // A link from a server that does not normalise its address yet.
    expect(parsePairLink(`obsidian://slatio-sync?v=1&u=https%3A%2F%2Fexample.com%2Fslatio%2F&t=${b64u(token)}`).u).toBe('https://example.com/slatio');
  });

  it('builds a link for a default port and for an international host name', () => {
    expect(roundTrip('https://example.com:443')).toBe('https://example.com');
    expect(roundTrip('https://bücher.example')).toBe('https://xn--bcher-kva.example');
  });

  it('still refuses credentials, a query, a fragment, a backslash and plain HTTP', () => {
    for (const u of ['https://u:p@example.com', 'https://@example.com', 'https://example.com/?', 'https://example.com/a?x=1', 'https://example.com/#', 'https://example.com\\@evil.com', 'http://example.com/slatio']) {
      expect(() => buildPairLink(u, token), u).toThrow('invalid pairing');
    }
    // The parser takes only the normal form, so the address shown is the address in the link.
    for (const u of ['https://example.com:443', 'https://bücher.example']) {
      expect(() => parsePairLink(`obsidian://slatio-sync?v=1&u=${encodeURIComponent(u)}&t=${b64u(token)}`), u).toThrow('invalid pairing link');
    }
  });
});

describe('pairing bundle floor', () => {
  it('refuses generation 0, which the stored trust floor cannot hold', async () => {
    const authority = await generateAuthorityKey();
    const id = b32(new Uint8Array(16).fill(2));
    const key = new Uint8Array(32).fill(8), ctx = new Uint8Array([1]), nonce = new Uint8Array(12).fill(4);
    const open = async (gens: { headerGen: number; checkpointGen: number }) => {
      const floor = { ...gens, checkpointDigest: b64u(new Uint8Array(32).fill(7)), checkpointV: 1 };
      const bundle = { v: 2, vid: id, ovid: id, vaultName: 'Vault', authorityPublic: b64u(await exportPublicRaw(authority.publicKey)), keys: { v1: b64u(new Uint8Array(32).fill(5)) }, activeKid: 'v1', couch: { url: 'https://db.example', db: 'vault', user: 'device', password: 'secret' }, deviceId: id, floor };
      const sealed = await sealBundlePlaintextWithNonce(key, ctx, JSON.stringify(bundle), nonce);
      return (await openBundle(key, ctx, sealed.n, sealed.ct)).floor;
    };
    await expect(open({ headerGen: 1, checkpointGen: 0 })).rejects.toThrow('invalid floor');
    await expect(open({ headerGen: 0, checkpointGen: 1 })).rejects.toThrow('invalid floor');
    expect(await open({ headerGen: 1, checkpointGen: 1 })).toMatchObject({ headerGen: 1, checkpointGen: 1 });
  });
});
