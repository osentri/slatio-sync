import { Notice } from 'obsidian';
import { CouchClient, CouchError } from './couch.js';
import { isAllowedCouchUrl } from './settings.js';
import { obsidianTransport } from './transport.js';

type ProbePlugin = {
  settings: { couchUrl: string; dbName: string; username: string; vaultId: string };
  secrets: { get(name: 'password'): string | null };
};

export async function probeCouchConnection(plugin: ProbePlugin, requestUrl: typeof import('obsidian').requestUrl): Promise<void> {
  const missing = [
    !plugin.settings.couchUrl && 'CouchDB URL',
    !plugin.settings.dbName && 'Database name',
    !plugin.settings.username && 'Username',
    !plugin.secrets.get('password') && 'Password',
  ].filter(Boolean);
  if (missing.length) { new Notice(`Missing: ${missing.join(', ')}`); return; }
  if (!isAllowedCouchUrl(plugin.settings.couchUrl)) { new Notice('couchUrl must use https'); return; }

  const client = new CouchClient({
    transport: obsidianTransport(requestUrl), baseUrl: plugin.settings.couchUrl,
    db: plugin.settings.dbName, username: plugin.settings.username,
    password: plugin.secrets.get('password')!,
  });
  const lines: string[] = [];
  const measure = async (label: string, run: () => Promise<string | void>) => {
    const start = performance.now();
    try {
      const detail = await run();
      lines.push(`${label}: ok${detail ? ` (${detail})` : ''}, ${Math.round(performance.now() - start)} ms`);
    } catch (error) {
      const kind = error instanceof CouchError ? error.kind : 'network';
      lines.push(`${label}: failed (${kind}), ${Math.round(performance.now() - start)} ms`);
    }
  };
  await measure('header', async () => {
    const header = await client.getDoc<{ _id: string; gen?: unknown }>('vault:header');
    return header ? `found${typeof header.gen === 'number' ? `, gen ${header.gen}` : ''}` : 'missing';
  });
  await measure('changes long-poll', () => client.changes({ since: 'now', timeoutMs: 5000 }).then(() => undefined));
  await measure('checkpoint lookup', () => client.docsByIds(['vault:checkpoint']).then(() => undefined));
  new Notice(lines.join('\n'), 15000);
}
