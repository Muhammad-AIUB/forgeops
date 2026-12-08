/**
 * Runs the real restricted launch plan (scripts/launch-plan.mjs) against a probe script and checks what a
 * process started that way can and cannot do (ADR-021 security assessment F-04, F-05).
 *
 * This proves the Node.js permission model restrictions and the environment allowlist. It does NOT prove
 * OS or container isolation, and network access is not restricted (Node.js 24 has no network permission).
 */
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

interface LaunchPlan {
  args: string[];
  env: Record<string, string>;
}
type BuildLaunchPlan = (options: { appDir: string; env: NodeJS.ProcessEnv; entry?: string; extraReadPaths?: string[] }) => LaunchPlan & {
  readAllow: string[];
};
interface LaunchPlanModule {
  buildLaunchPlan: BuildLaunchPlan;
  assertNoEscapingLinks: (allowed: string[]) => void;
}

const appDir = resolve(__dirname, '..');

const PROBE = `
const fs = require('node:fs');
const out = { env: Object.keys(process.env).sort() };
const attempt = (name, fn) => { try { fn(); out[name] = 'allowed'; } catch (e) { out[name] = e.code || 'error'; } };
attempt('readOwnKey', () => fs.readFileSync(process.env.CONTROL_PLANE_PUBLIC_KEY_PATH));
attempt('readControlPlanePrivateKey', () => fs.readFileSync(process.argv[2]));
attempt('readRepoEnvFile', () => fs.readdirSync(process.argv[3]));
// npm workspace links (junctions on Windows) in the repository node_modules point at the other apps; the
// permission model follows links, so these must not be reachable (security re-review F-04a).
attempt('readApiThroughWorkspaceLink', () => fs.readFileSync(process.argv[5] + '/node_modules/@forgeops/api/package.json'));
attempt('listApiThroughWorkspaceLink', () => fs.readdirSync(process.argv[5] + '/node_modules/@forgeops/api'));
attempt('readRepoRootManifest', () => fs.readFileSync(process.argv[5] + '/package.json'));
attempt('writeFile', () => fs.writeFileSync(process.argv[4], 'x'));
attempt('childProcess', () => require('node:child_process').spawnSync(process.execPath, ['-v']));
attempt('workerThread', () => new (require('node:worker_threads').Worker)('1', { eval: true }));
out.permission = typeof process.permission === 'object';
process.stdout.write(JSON.stringify(out));
`;

describe('restricted Worker Runtime launch (real process)', () => {
  let dir: string;
  let probeDir: string;
  let secretDir: string;
  let result: Record<string, unknown>;
  let mod: LaunchPlanModule;
  let readAllow: string[];

  beforeAll(async () => {
    // Real path: on macOS tmpdir() is under /var, a symlink to /private/var, and the permission model would need read
    // access to /var itself to resolve the probe's path.
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'forgeops-isolation-')));
    probeDir = join(dir, 'probe');
    secretDir = join(dir, 'control-plane-only');
    mkdirSync(probeDir);
    mkdirSync(secretDir);
    const cp = generateKeyPairSync('ed25519');
    const wr = generateKeyPairSync('ed25519');
    const cpPub = join(dir, 'cp.pub.pem');
    const wrPriv = join(dir, 'wr.pem');
    const cpPriv = join(secretDir, 'cp.pem');
    writeFileSync(cpPub, cp.publicKey.export({ type: 'spki', format: 'pem' }));
    writeFileSync(wrPriv, wr.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    writeFileSync(cpPriv, cp.privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const probe = join(probeDir, 'probe.cjs');
    writeFileSync(probe, PROBE);

    mod = (await import(pathToFileURL(join(appDir, 'scripts', 'launch-plan.mjs')).href)) as LaunchPlanModule;
    const plan = mod.buildLaunchPlan({
      appDir,
      entry: probe,
      extraReadPaths: [probeDir],
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        NODE_ENV: 'production',
        CONTROL_PLANE_PUBLIC_KEY_PATH: cpPub,
        WORKER_RUNTIME_PRIVATE_KEY_PATH: wrPriv,
        DATABASE_URL: 'postgres://forgeops:secret@db/forgeops',
        TEMPORAL_API_KEY: 'temporal-secret',
        DISPATCH_PRIVATE_KEY_PATH: cpPriv,
        SESSION_SECRET: 'session-secret',
        GITHUB_TOKEN: 'ghs_secret',
        UNRELATED_SETTING: 'x',
      },
    });
    readAllow = plan.readAllow;
    const repoRoot = resolve(appDir, '..', '..');
    const run = spawnSync(process.execPath, [...plan.args, cpPriv, resolve(appDir, '..', 'api'), join(dir, 'written.txt'), repoRoot], {
      cwd: appDir,
      env: plan.env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(run.status, run.stderr).toBe(0);
    result = JSON.parse(run.stdout) as Record<string, unknown>;
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('runs under the permission model', () => {
    expect(result.permission).toBe(true);
  });

  it('passes only Worker Runtime settings and OS variables; no credentials or unrelated settings', () => {
    const env = (result.env as string[]).map((n) => n.toUpperCase());
    for (const forbidden of ['DATABASE_URL', 'TEMPORAL_API_KEY', 'DISPATCH_PRIVATE_KEY_PATH', 'SESSION_SECRET', 'GITHUB_TOKEN', 'UNRELATED_SETTING']) {
      expect(env).not.toContain(forbidden);
    }
    expect(env).toContain('CONTROL_PLANE_PUBLIC_KEY_PATH');
    expect(env).toContain('WORKER_RUNTIME_PRIVATE_KEY_PATH');
  });

  it('can read its own key files', () => {
    expect(result.readOwnKey).toBe('allowed');
  });

  it('cannot read the Control Plane private key or other parts of the repository', () => {
    expect(result.readControlPlanePrivateKey).toBe('ERR_ACCESS_DENIED');
    expect(result.readRepoEnvFile).toBe('ERR_ACCESS_DENIED');
  });

  it('cannot reach other workspaces through npm workspace links, nor the repository root', () => {
    expect(result.readApiThroughWorkspaceLink).toBe('ERR_ACCESS_DENIED');
    expect(result.listApiThroughWorkspaceLink).toBe('ERR_ACCESS_DENIED');
    expect(result.readRepoRootManifest).toBe('ERR_ACCESS_DENIED');
  });

  it('allows only the runtime dependency closure, never the whole repository node_modules', () => {
    const repoModules = resolve(appDir, '..', '..', 'node_modules');
    expect(readAllow).not.toContain(repoModules);
    expect(readAllow).toContain(join(repoModules, 'zod'));
    expect(readAllow).toContain(join(repoModules, '@forgeops', 'contracts'));
    expect(readAllow.some((p) => p.includes(join('@forgeops', 'api')) || p.includes(join('@forgeops', 'web')))).toBe(false);
  });

  it('refuses a launch whose allowlist contains a link to a path outside it', () => {
    const allowed = join(dir, 'allowed');
    const outside = join(dir, 'outside');
    mkdirSync(allowed);
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.txt'), 'x');
    // A junction needs no privileges on Windows; elsewhere the type is ignored and a directory link is made.
    symlinkSync(outside, join(allowed, 'escape'), 'junction');
    expect(() => mod.assertNoEscapingLinks([allowed])).toThrow(/links outside the Worker Runtime read allowlist/);
    expect(() => mod.assertNoEscapingLinks([allowed, outside])).not.toThrow();
  });

  it('cannot write files, spawn child processes or start worker threads', () => {
    expect(result.writeFile).toBe('ERR_ACCESS_DENIED');
    expect(result.childProcess).toBe('ERR_ACCESS_DENIED');
    expect(result.workerThread).toBe('ERR_ACCESS_DENIED');
  });
});
