import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { beforeAll, describe, expect, it } from 'vitest';
import { CouchClient } from '../src/couch.js';
import type { Transport } from '../src/transport.js';

// Read-only live test against the disposable slatio-sync-dev database. Never print values.
const ENV_PATH = process.env.SLATIO_SYNC_TEST_ENV ?? '';
const EXPECTED_DB = 'slatio-sync-dev';

function readEnv(path: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match) values[match[1]!] = match[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return values;
}

// Node transport on node:http/https; fetch stalls during an open long-poll on Node 26.5.
function nodeTransport(): Transport {
  return {
    request(req) {
      return new Promise((resolve, reject) => {
        const url = new URL(req.url);
        const lib = url.protocol === 'https:' ? https : http;
        const body = req.body;
        const headers: Record<string, string | number> = { ...req.headers };
        if (body !== undefined) headers['Content-Length'] = Buffer.byteLength(body);
        const r = lib.request({
          hostname: url.hostname,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: req.method,
          headers,
        }, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: unknown;
            try { json = JSON.parse(text); } catch { json = undefined; }
            resolve({ status: res.statusCode ?? 0, json, text });
          });
        });
        r.on('error', reject);
        if (body !== undefined) r.write(body);
        r.end();
      });
    },
  };
}

describe('CouchDB client against slatio-sync-dev (read-only)', () => {
  let client: CouchClient;

  beforeAll(() => {
    const env = readEnv(ENV_PATH);
    const { COUCHDB_URL, COUCHDB_USER, COUCHDB_PASS, SYNC_DEV_DB } = env;
    if (!COUCHDB_URL || !COUCHDB_USER || !COUCHDB_PASS || !SYNC_DEV_DB) {
      throw new Error('test env file lacks COUCHDB_URL, COUCHDB_USER, COUCHDB_PASS or SYNC_DEV_DB');
    }
    if (SYNC_DEV_DB !== EXPECTED_DB) throw new Error(`refusing to run: database is not ${EXPECTED_DB}`);
    client = new CouchClient({
      transport: nodeTransport(),
      baseUrl: COUCHDB_URL,
      db: SYNC_DEV_DB,
      username: COUCHDB_USER,
      password: COUCHDB_PASS,
    });
  });

  it('reads the vault header if present (GET only)', async () => {
    const header = await client.getDoc('vault:header');
    expect(header === null || header._id === 'vault:header').toBe(true);
  });

  it('fetches docs by ids through _all_docs (POST keys, read-only)', async () => {
    const docs = await client.docsByIds(['vault:header', 'slatio-sync-probe-missing-doc']);
    expect(docs).toHaveLength(2);
    expect(docs[1]).toBeNull();
  });

  it('reads _changes with since=0 limit=5', async () => {
    const feed = await client.changes({ since: 0, limit: 5 });
    expect(Array.isArray(feed.results)).toBe(true);
    expect(feed.results.length).toBeLessThanOrEqual(5);
  });

  it('long-polls _changes from last_seq with timeoutMs 3000 and returns empty after about 3 s', async () => {
    // limit=5 stops early, so take the feed head first: a short poll from now returns last_seq at the head.
    const head = await client.changes({ since: 'now', timeoutMs: 100 });
    const started = performance.now();
    const feed = await client.changes({ since: head.last_seq, timeoutMs: 3000 });
    const elapsed = Math.round(performance.now() - started);
    console.log(`long-poll elapsed ms: ${elapsed}`);
    expect(feed.results).toEqual([]);
    expect(elapsed).toBeGreaterThanOrEqual(2500);
  }, 20000);
});
