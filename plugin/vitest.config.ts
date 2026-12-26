import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Keep the live test (test-live/) out of the default run.
// Test-only: Vitest cannot resolve the obsidian package (empty main), so tests that load src/ get the stub. build.mjs does not read this file.
export default defineConfig({
  resolve: { alias: { obsidian: fileURLToPath(new URL('./test-support/obsidian-stub.ts', import.meta.url)) } },
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: [fileURLToPath(new URL('./test-support/window-global.ts', import.meta.url))],
  },
});
