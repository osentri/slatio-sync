import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const sourceRoot = join(pluginRoot, 'src');

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : entry.isFile() ? [path] : [];
  }))).flat();
}

describe('bundled Obsidian imports', () => {
  it('keeps dynamic Obsidian loaders out of source', async () => {
    const files = await sourceFiles(sourceRoot);
    for (const file of files) {
      const source = await readFile(file, 'utf8');
      expect(source, relative(pluginRoot, file)).not.toContain('new Function(');
      expect(source, relative(pluginRoot, file)).not.toContain('import("obsidian")');
    }
  });

  it('bundles the plugin with its protocol handler intact', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'slatio-sync-build-'));
    try {
      const outfile = join(directory, 'main.js');
      // Keep these options aligned with plugin/build.mjs; only the output path differs.
      await esbuild.build({
        entryPoints: [join(pluginRoot, 'src/main.ts')],
        bundle: true,
        outfile,
        format: 'cjs',
        target: 'es2020',
        external: ['obsidian'],
        loader: { '.json': 'json' },
        logLevel: 'silent',
      });
      const bundle = await readFile(outfile, 'utf8');
      expect(bundle).not.toContain('new Function(');
      expect(bundle).toContain('registerObsidianProtocolHandler');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
