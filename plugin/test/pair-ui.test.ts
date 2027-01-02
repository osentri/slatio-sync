import { describe, expect, it } from 'vitest';
import { mergeWarning, pairResultMessage, rebuildPairLink, redactPairingError } from '../src/pair-ui.js';
import { PAIR_REFUSED } from '../src/pair-glue.js';
import { buildPairLink, parsePairLink } from '../../packages/sync-format/src/index.js';

describe('merge warning', () => {
  const OVID = 'a'.repeat(26);
  it('warns only for a never-paired vault with more than three notes', () => {
    expect(mergeWarning('', 0)).toBeNull();
    expect(mergeWarning('', 3)).toBeNull();
    expect(mergeWarning('', 4)).toBe('This Obsidian vault already holds 4 notes. If the Slatio vault has notes, both sets are merged into one vault. Continue only if this is the right vault.');
    expect(mergeWarning('', 400)).toContain('already holds 400 notes');
    expect(mergeWarning(OVID, 400)).toBeNull();
  });
});

describe('pair UI pure helpers', () => {
  it('maps visible pairing failures to plain messages and keeps cancellations silent', () => {
    expect(pairResultMessage('unavailable')).toBe('This link is no longer valid. Create a new one in Slatio.');
    expect(pairResultMessage('denied')).toBe('Slatio did not allow this device.');
    expect(pairResultMessage('expired')).toBe('The code expired before you confirmed it. Nothing was paired. Start again.');
    expect(pairResultMessage('network', 'claim: HTTP 400 bad_request')).toBe('Could not reach Slatio. (claim: HTTP 400 bad_request)');
    expect(pairResultMessage('internal', 'internal error at store: Error: fail')).toBe('Pairing failed inside the plugin (internal error at store: Error: fail)');
    expect(pairResultMessage('refused')).toBeUndefined();
    expect(pairResultMessage('aborted')).toBeUndefined();
  });

  it('ignores Obsidian routing params and rebuilds a parseable pairing link', () => {
    const params = { action: 'slatio-sync', v: '1', u: 'https://slatio.example.test', t: 'A'.repeat(43) };
    const result = rebuildPairLink(params);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(parsePairLink(result.link).u).toBe(params.u);
    expect(result.link).toContain('u=https%3A%2F%2Fslatio.example.test&');
    expect(result.link).not.toContain('%252F');
    expect(rebuildPairLink({ ...params, vault: 'test-vault' })).toEqual(result);
    expect(rebuildPairLink({ ...params, x: 'ignored' })).toEqual({ ok: false, reason: 'The link has an unexpected parameter: x' });
  });

  it('reports each required parameter and unsupported version', () => {
    const full = { v: '1', u: 'https://slatio.example', t: 'A'.repeat(43) };
    expect(rebuildPairLink({ u: full.u, t: full.t })).toEqual({ ok: false, reason: 'The link is missing v' });
    expect(rebuildPairLink({ v: full.v, t: full.t })).toEqual({ ok: false, reason: 'The link is missing u (the Slatio address)' });
    expect(rebuildPairLink({ v: full.v, u: full.u })).toEqual({ ok: false, reason: 'The link is missing its pairing code' });
    expect(rebuildPairLink({ ...full, v: '2' })).toEqual({ ok: false, reason: 'Unsupported link version' });
  });

  it('explains a vault binding mismatch and the way out', () => {
    expect(pairResultMessage('binding_mismatch')).toBe('This Obsidian vault is paired with another Slatio vault, or this Slatio vault belongs to another Obsidian vault. Release the binding in Slatio (Devices), or use Forget vault binding here.');
  });

  it('round-trips a link from the server builder through Obsidian query decoding', () => {
    const link = buildPairLink('https://slatio.example.test', crypto.getRandomValues(new Uint8Array(32)));
    const decoded = Object.fromEntries(new URL(link).searchParams.entries());
    const result = rebuildPairLink({ ...decoded, action: 'slatio-sync' });
    expect(result.ok).toBe(true);
    if (result.ok) expect(parsePairLink(result.link).u).toBe('https://slatio.example.test');
  });
});

describe('pairing refusal text', () => {
  it('reaches the user whole, so the way out is not cut off by the 200-char redaction', () => {
    // Shown as the notice for a refused key write, whichever secret name was refused.
    const shown = pairResultMessage('key_refused') as string;
    expect(shown).toBe(PAIR_REFUSED);
    expect(redactPairingError(shown)).toBe(PAIR_REFUSED);
    expect(redactPairingError(shown).endsWith('in this dialog.')).toBe(true);
  });
});
