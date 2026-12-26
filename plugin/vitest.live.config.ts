import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test-live/**/*.test.ts'],
    // This probe calls production, so no default run may pick it up.
    exclude: ['test-live/pair-prod-probe.test.ts'],
  },
});
