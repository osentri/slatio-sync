// Checks vectors/header-floor-v1.json: a remembered header floor may lack its digest (pairing); a checkpoint may not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromB64u } from '../src/encoding.js';
import { type Doc } from '../src/envelope.js';
import { FormatError } from '../src/errors.js';
import { importAuthorityPublic } from '../src/keys.js';
import { type SeenSigned, verifyCheckpoint, verifyHeader } from '../src/signed.js';

const V = JSON.parse(readFileSync(new URL('../../vectors/v1.json', import.meta.url), 'utf8'));
const F = JSON.parse(readFileSync(new URL('../../vectors/header-floor-v1.json', import.meta.url), 'utf8'));
const authPub = await importAuthorityPublic(fromB64u(V.inputs.authority.publicRaw));
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

for (const c of F.cases) {
  test(`header floor: ${c.name}`, async () => {
    const doc = clone(c.document === 'header' ? F.header.doc : F.checkpoint.doc) as Doc;
    const remembered = c.remembered as SeenSigned;
    const run: Promise<{ seen: SeenSigned }> = c.document === 'header'
      ? verifyHeader(doc, V.inputs.vid, authPub, remembered)
      : verifyCheckpoint(doc, V.inputs.vid, authPub, remembered);
    if (c.expect === 'ok') assert.equal((await run).seen.digest, c.digest);
    else await assert.rejects(run, (e: unknown) => e instanceof FormatError && e.code === c.expect);
  });
}
