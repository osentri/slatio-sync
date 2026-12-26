import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const [manifestText, packageText, versionsText, changelog] = await Promise.all([
  readFile(fileURLToPath(new URL('../../manifest.json', import.meta.url)), 'utf8'),
  readFile(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'),
  readFile(fileURLToPath(new URL('../../versions.json', import.meta.url)), 'utf8'),
  readFile(fileURLToPath(new URL('../../CHANGELOG.md', import.meta.url)), 'utf8'),
]);
const manifest = JSON.parse(manifestText) as { version: string };
const pkg = JSON.parse(packageText) as { version: string };
const versions = JSON.parse(versionsText) as Record<string, string>;

describe('community plugin guidelines', () => {
  const source = (name: string) => readFile(fileURLToPath(new URL(`../src/${name}`, import.meta.url)), 'utf8');

  it('names no command after the plugin: Obsidian adds that prefix', async () => {
    const names = [...(await source('main.ts')).matchAll(/addCommand\(\{\s*id: '[^']+',\s*name: '([^']+)'/g)].map(match => match[1]);
    expect(names).toEqual(['Pair with Slatio', 'Show connection settings status', 'Show last pairing error', 'Show last sync error', 'Rescan vault now', 'Forget vault binding', 'Network self-test', 'Probe CouchDB connection', 'Sync now', 'Open sync panel']);
  });

  it('the settings tab uses setHeading and CSS classes, not h2 elements or inline styles', async () => {
    expect((await source('settings-tab.ts')).match(/createEl\('h\d'|\.style\b/g)).toBeNull();
  });
});

describe('release version metadata', () => {
  it('keeps package and manifest versions in sync', () => {
    expect(pkg.version).toBe(manifest.version);
  });

  it('records the current version in versions.json', () => {
    expect(versions).toHaveProperty(manifest.version);
  });

  it('starts the changelog with a dated heading for the current version', () => {
    const firstVersionHeading = changelog.match(/^## v[^\n]*$/m)?.[0];
    expect(firstVersionHeading).toMatch(new RegExp(`^## v${manifest.version.replaceAll('.', '\\.')} - \\d{4}-\\d{2}-\\d{2}$`));
  });

  it('has no duplicate changelog bullets', () => {
    const bullets = changelog.split('\n').filter(line => /^- /.test(line));
    expect(new Set(bullets).size).toBe(bullets.length);
  });
});
