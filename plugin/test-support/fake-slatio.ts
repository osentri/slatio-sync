import { authProof, b32, b64u, buildPairLink, exportPublicRaw, formatCode, generateAuthorityKey, generateDeviceKey, newOvid, newVaultId, newVaultKey, pairCommit, pairContext, pairSecrets, sealBundle, verifyProof } from '../../packages/sync-format/src/index.js';
import { sealBundlePlaintextWithNonce } from '../../packages/sync-format/src/pairing.js';
import { fromB64u } from '../../packages/sync-format/src/encoding.js';

type ClaimBody = { pv: number; c: string; t: string; name: string; platform: string; lpk: string; ovid?: string; ovname: string };
type RevealBody = { t: string; sid: string; dpk: string; nd: string };
type AckBody = { sid: string };

/** Test server speaking pairing protocol 2 (claim with a commitment, then reveal). `bound` is the vault binding already stored for this Slatio vault; `bundleVersion: 1` seals an old-format bundle. */
export async function fakeSlatio(options: { bound?: string; bundleVersion?: 1 | 2; base?: string } = {}) {
  const token = new Uint8Array(32).fill(9), link = buildPairLink(options.base ?? 'https://slatio.test', token);
  const server = await generateDeviceKey(), authority = await generateAuthorityKey();
  const sid = new Uint8Array(16).fill(4), kid = 'v1', vaultKey = newVaultKey();
  const floor = { headerGen: 3, checkpointGen: 2, checkpointDigest: b64u(new Uint8Array(32).fill(7)), checkpointV: 1 as const };
  const vid = b32(newVaultId());
  const base = { vid, vaultName: 'Test vault', authorityPublic: b64u(await exportPublicRaw(authority.publicKey)), keys: { [kid]: b64u(vaultKey) }, activeKid: kid, couch: { url: 'https://couch.test', db: 'vault-db', user: 'device-user', password: 'private-password' }, deviceId: b32(new Uint8Array(16).fill(4)), floor };
  let bound = options.bound;
  const claims: ClaimBody[] = [];
  let claim: ClaimBody | undefined, session: { kAuth: Uint8Array; n: string; ct: string; spk: Uint8Array; dpk: Uint8Array; commit: Uint8Array } | undefined;
  const now = Date.now();
  const requestUrl = async (request: { url: string; body?: string }) => {
    if (request.url.endsWith('/claim')) {
      const body = JSON.parse(request.body!) as ClaimBody;
      claims.push(body);
      // Shortcut: the fake checks the binding at claim and binds at reveal; the real server binds at Allow.
      if (bound && body.ovid && body.ovid !== bound) return { status: 409, json: { error: 'binding_mismatch' } };
      if (body.pv !== 2 || typeof body.c !== 'string' || 'dpk' in body) return { status: 400, json: { error: 'bad_request' } };
      claim = body;
      return { status: 200, json: { pv: 2, sid: b64u(sid), spk: b64u(await exportPublicRaw(server.publicKey)), exp: new Date(now + 10_000).toISOString() } };
    }
    if (request.url.endsWith('/reveal')) {
      if (!claim) return { status: 404, json: { error: 'pair_unavailable' } };
      const body = JSON.parse(request.body!) as RevealBody, dpk = fromB64u(body.dpk), spk = await exportPublicRaw(server.publicKey);
      const commit = await pairCommit({ token, dpk, nd: fromB64u(body.nd), name: claim.name, platform: claim.platform, lpk: claim.lpk, ovid: claim.ovid, ovname: claim.ovname });
      if (body.t !== claim.t || body.sid !== b64u(sid) || !verifyProof(commit, fromB64u(claim.c))) return { status: 404, json: { error: 'pair_unavailable' } };
      const ovid = bound ?? claim.ovid ?? newOvid();
      bound = ovid;
      const keys = await pairSecrets({ ownPrivate: server.privateKey, otherPublicRaw: dpk, token, sid, dpk, spk, commit });
      const ctx = pairContext(sid, dpk, spk, commit);
      const sealed = options.bundleVersion === 1
        ? await sealBundlePlaintextWithNonce(keys.kSeal, ctx, JSON.stringify({ v: 1, ...base }), new Uint8Array(12).fill(5))
        : await sealBundle(keys.kSeal, ctx, { v: 2, ovid, ...base });
      session = { kAuth: keys.kAuth, ...sealed, spk, dpk, commit };
      return { status: 204, json: null };
    }
    if (request.url.includes('/result?')) return { status: 200, json: { state: 'allowed', n: session!.n, ct: session!.ct } };
    if (request.url.endsWith('/ack')) {
      const ack = JSON.parse(request.body!) as AckBody;
      await authProof(session!.kAuth, 'ack', sid);
      return { status: ack.sid === b64u(sid) ? 200 : 400, json: {} };
    }
    throw new Error('unexpected request');
  };
  return {
    link, requestUrl, claims, vid,
    binding: () => bound,
    code: async () => session ? formatCode((await pairSecrets({ ownPrivate: server.privateKey, otherPublicRaw: session.dpk, token, sid, dpk: session.dpk, spk: session.spk, commit: session.commit })).code) : '',
  };
}
