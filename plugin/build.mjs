import * as esbuild from 'esbuild';

await esbuild.build({
  entryPoints: ['src/main.ts'],
  bundle: true,
  outfile: '../main.js', // release assets sit at the repo root
  format: 'cjs',
  target: 'es2020',
  external: ['obsidian'],
  loader: { '.json': 'json' },
  logLevel: 'info',
});
