// Mirrors the Obsidian community directory scanner:
// eslint-plugin-obsidianmd, docs/configuration.md, "Community plugin scanner configuration".
import { defineConfig, globalIgnores } from 'eslint/config';
import obsidianmd from 'eslint-plugin-obsidianmd';

export default defineConfig([
  { languageOptions: { parserOptions: { projectService: true } } },
  { linterOptions: { noInlineConfig: true } }, // the scanner refuses eslint-disable comments
  ...obsidianmd.configs.recommended,
  {
    files: ['**/*.{ts,js}'],
    rules: {
      'no-undef': 'off',
      '@typescript-eslint/restrict-template-expressions': 'off',
      '@typescript-eslint/no-base-to-string': 'off',
      'import/no-unresolved': 'off',
      'no-console': ['error', { allow: ['warn', 'error', 'debug'] }],
    },
  },
  globalIgnores([
    'main.js', '**/node_modules/**', '**/dist/**', '**/build/**', '**/test/**', '**/dev-preview/**', '**/obsidian-runner/**', '**/scripts/**', '**/docs/**',
    '**/*.test.*', '**/*.mjs', '**/*.cjs', '**/*.mts', '**/vite*', '.claude/**',
    'spikes/**', // not part of the public copy
  ]),
]);
