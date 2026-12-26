// Mirrors the Obsidian community directory scanner:
// eslint-plugin-obsidianmd, docs/configuration.md, "Community plugin scanner configuration".
import { defineConfig, globalIgnores } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';

export default defineConfig([
  { languageOptions: { parserOptions: { projectService: true } } },
  ...obsidianmd.configs.recommended,
  {
    files: ['**/*.{ts,js}'],
    rules: {
      'no-undef': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      'import/no-unresolved': 'off',
    },
  },
  globalIgnores([
    'main.js', '**/node_modules/**', '**/dist/**', '**/build/**', '**/test/**', '**/test-support/**', '**/dev-preview/**', '**/obsidian-runner/**', '**/scripts/**', '**/docs/**',
    '**/*.test.*', '**/*.mjs', '**/*.cjs', '**/*.mts', '**/vite*', '.claude/**',
    'spikes/**', // not part of the public copy
  ]),
]);
