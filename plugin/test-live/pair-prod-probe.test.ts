import { expect, it } from 'vitest';
import { buildPairLink } from '../../packages/sync-format/src/index.js';
import { pairWithSlatio } from '../src/pair-client.js';

// Live probe: one harmless pairing request with an unknown token against production.
// Excluded from the default run (vitest.config.ts); run with `npm run test:live`.
const throwing = (name: string) => () => { throw new Error(`store.${name} must not be called`); };

it('production pairing probe: unknown token is refused as unavailable', async () => {
  const link = buildPairLink('https://slatio.example.test', new Uint8Array(32).fill(7));
  const result = await pairWithSlatio({
    link,
    deviceName: 'probe',
    platform: 'other',
    http: async (req) => {
      const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
      const text = await res.text();
      let json: any = null;
      try { json = JSON.parse(text); } catch { json = text; }
      console.log('PROBE_HTTP', req.method, req.url, res.status, text.slice(0, 300));
      return { status: res.status, json };
    },
    confirmHost: async () => true,
    showCode: () => {},
    alreadyPaired: () => false,
    store: {
      setSecret: throwing('setSecret') as any,
      clearSecret: throwing('clearSecret') as any,
      saveSettings: throwing('saveSettings') as any,
      seedRemembered: throwing('seedRemembered') as any,
    },
    now: Date.now,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  console.log('PROBE_RESULT', JSON.stringify(result));
  expect(result).toEqual({ ok: false, reason: 'unavailable' });
}, 60_000);
