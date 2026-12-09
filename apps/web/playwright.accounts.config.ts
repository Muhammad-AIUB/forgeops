import { defineConfig } from '@playwright/test';
import base from './playwright.config';

/**
 * Runs only the account journeys (`e2e/accounts.spec.ts`): sign-up, invitations, roles, workspace isolation and
 * account switching. They create their own accounts through the UI, so this config has no global setup and needs
 * only the web app (:5173), the API (:3000) and PostgreSQL — no Temporal, workers, bootstrap Owner or env file.
 * The full suite (`npm run e2e`) runs the same file together with the rest.
 *
 * Run: npm run e2e:accounts
 */
export default defineConfig({
  ...base,
  globalSetup: undefined,
  testMatch: 'accounts.spec.ts',
});
