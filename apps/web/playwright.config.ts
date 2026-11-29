import { defineConfig, devices } from '@playwright/test';

/**
 * Browser E2E tests against the already-running local stack (Vite :5173 → API :3000 →
 * Temporal → Control Plane Worker → Worker Runtime → PostgreSQL). No webServer block: the
 * stack is started separately. Local development only.
 *
 * Run: npm run e2e   (reads credentials from ../api/.env via --env-file)
 */
export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:5173',
    trace: 'on-first-retry',
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
