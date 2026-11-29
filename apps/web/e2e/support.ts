import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, type Browser, type BrowserContext, type Page } from '@playwright/test';

export const BASE_URL = 'http://localhost:5173';
export const API = `${BASE_URL}/api/v1`;
export const AUTH_DIR = fileURLToPath(new URL('./.auth/', import.meta.url));

export type Role = 'owner' | 'approver' | 'operator' | 'operator-logout';

export interface RunInfo {
  run: string;
  approverName: string;
  operatorName: string;
}

export function statePath(role: Role): string {
  return `${AUTH_DIR}${role}.json`;
}

export function runInfo(): RunInfo {
  return JSON.parse(readFileSync(`${AUTH_DIR}run.json`, 'utf8')) as RunInfo;
}

/** Reads a required env var without ever printing its value. */
export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing environment variable ${name} (run with --env-file=../api/.env)`);
  return v;
}

export async function contextFor(browser: Browser, role: Role): Promise<BrowserContext> {
  return browser.newContext({ storageState: statePath(role), baseURL: BASE_URL });
}

export async function pageFor(browser: Browser, role: Role): Promise<Page> {
  const ctx = await contextFor(browser, role);
  return ctx.newPage();
}

export function mainNav(page: Page) {
  return page.getByRole('navigation', { name: 'Main' });
}

/** Waits for the execution monitor header to show a status pill with this label. */
export async function expectExecutionStatus(page: Page, label: string, timeout = 120_000) {
  await expect(page.getByRole('heading', { level: 1 })).toContainText(label, { timeout });
}

/** Execution id from a /executions/:id URL. */
export function executionIdFromUrl(url: string): string {
  const m = /\/executions\/([0-9a-f-]{36})/.exec(url);
  if (!m?.[1]) throw new Error(`Not an execution URL: ${url}`);
  return m[1];
}
