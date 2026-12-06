// ESLint flat config for the ForgeOps monorepo (one config for every workspace; see docs/CI.md "Lint").
//
// Each workspace runs `eslint .` from its own directory and ESLint finds this file by walking up.
// The root `npm run lint` runs every workspace's lint script, then lints the root `scripts/`.
//
// Rules: ESLint `recommended` + typescript-eslint `recommended` (syntax-only, not type-aware: `tsc` already
// typechecks every workspace in CI, and type-aware linting would need one parser project per tsconfig,
// including the API's decorator settings, for a large cost per run) + the two React hook rules for the web
// app. Formatting is not linted (no Prettier in this repository).
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  globalIgnores([
    '**/node_modules/',
    '**/dist/',
    '**/dist-check/',
    '**/coverage/',
    // Generated: drizzle-kit migration SQL and snapshots (no JS/TS, listed so they are never linted).
    'apps/api/drizzle/',
    // Playwright output and saved session state.
    'apps/web/test-results/',
    'apps/web/playwright-report/',
    'apps/web/e2e/.auth/',
    // Standalone manual SDK spike with its own lockfile; not a workspace and not run in CI (docs/CI.md).
    'smoke-tests/',
  ]),

  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },

  js.configs.recommended,
  tseslint.configs.recommended,

  {
    rules: {
      // `_`-prefixed names mark intentionally unused bindings (e.g. `const { executionId: _id, ...rest } = x`).
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_', destructuredArrayIgnorePattern: '^_' },
      ],
    },
  },

  // Node.js: API, Control Plane Worker, Worker Runtime, root scripts, Playwright suite and tool configs.
  {
    files: [
      'apps/api/**/*.{ts,mts,cts,js,mjs,cjs}',
      'apps/worker-runtime/**/*.{ts,js,mjs,cjs}',
      'scripts/**/*.{js,mjs,cjs}',
      'apps/web/e2e/**/*.ts',
      'apps/web/*.config.ts',
      'packages/contracts/*.{js,mjs,cjs,ts}',
      '*.{js,mjs,cjs}',
    ],
    languageOptions: { globals: { ...globals.node } },
  },

  // Vercel Function shim (CommonJS on purpose: it loads the `tsc` output of apps/api; see the file header).
  {
    files: ['api/**/*.js'],
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },

  // Shared contracts: imported by the API (Node) and the web app (browser), so neither environment's globals.
  {
    files: ['packages/contracts/src/**/*.ts'],
    languageOptions: { globals: { ...globals.es2022 } },
  },

  // Browser: the React SPA.
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },

  // Web unit tests run in Vitest's jsdom environment (browser globals plus Node's).
  {
    files: ['apps/web/src/**/*.test.{ts,tsx}', 'apps/web/src/test/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
  },
);
