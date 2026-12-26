import { createHash } from 'node:crypto';
import { existsSync, readFileSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(scriptDir, '..');
const repoDir = resolve(pluginDir, '..');
const vaultDir = process.env.SLATIO_TEST_VAULT;
if (!vaultDir) throw new Error('Set SLATIO_TEST_VAULT to the test vault folder.');
const destination = join(vaultDir, '.obsidian', 'plugins', 'slatio-sync');

if (!existsSync(destination)) {
  throw new Error(`Test vault plugin folder does not exist: ${destination}`);
}

const build = spawnSync('npm', ['run', 'build'], { cwd: pluginDir, stdio: 'inherit' });
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

const files = ['main.js', 'manifest.json', 'styles.css'];
const sourceOf = name => join(repoDir, name); // release assets sit at the repo root for the store
for (const name of files) {
  copyFileSync(sourceOf(name), join(destination, name));
}

const digest = name => createHash('sha256').update(readFileSync(join(destination, name))).digest('hex');
for (const name of files) {
  if (digest(name) !== createHash('sha256').update(readFileSync(sourceOf(name))).digest('hex')) {
    throw new Error(`Installed file failed SHA-256 verification: ${name}`);
  }
}

const { version } = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'));
console.log(`installed v${version} (sha256 ${digest('main.js').slice(0, 12)})`);
