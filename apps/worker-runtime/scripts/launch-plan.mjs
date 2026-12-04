// Builds the restricted launch plan for the untrusted Worker Runtime (ADR-021 security assessment F-04, F-05).
// Pure apart from reading the file system to resolve dependencies: no process is started here, so the plan is
// unit-testable (src/isolation.test.ts runs it for real).
//
// 1. Environment: the child receives ONLY the Worker Runtime settings and the OS variables Node needs.
//    Everything else (DATABASE_URL, TEMPORAL_*, session or CI secrets, ...) is dropped.
// 2. Permissions: `--permission` with read access limited to the compiled runtime, its package.json, the
//    packages in its runtime dependency closure (package.json `dependencies`, resolved like Node does) and
//    the configured key files. No file-system writes, child processes, worker threads, native add-ons or WASI.
// 3. Links: the Node.js permission model follows symbolic links and Windows junctions even when their target
//    is outside the allowlist (documented Node.js limitation). npm workspaces put such links in the repository
//    `node_modules` (`@forgeops/api` -> apps/api, including apps/api/.env). So the repository `node_modules`
//    is never allowed as a whole, and the plan is refused if any allowed directory contains a link whose
//    target is outside the allowlist (security re-review F-04a).
//
// Limits: the Node.js permission model is a guard rail, not a sandbox against malicious code, and it does
// not restrict the network in Node.js 24. Production still needs OS/container isolation (R-01, R-02).
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const PASS_THROUGH = [
  'NODE_ENV',
  'WORKER_RUNTIME_PORT',
  'CONTROL_PLANE_PUBLIC_KEY_PATH',
  'CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH',
  'WORKER_RUNTIME_PRIVATE_KEY_PATH',
];
export const OS_VARIABLES = ['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'TZ', 'LANG'];

/** Upper bound on directory entries inspected by the link audit; a larger tree is refused, not skipped. */
export const MAX_AUDITED_ENTRIES = 100_000;

const KEY_SETTINGS = [
  ['CONTROL_PLANE_PUBLIC_KEY_PATH', '../../.secrets/control-plane-ed25519.pub.pem'],
  ['WORKER_RUNTIME_PRIVATE_KEY_PATH', '../../.secrets/worker-runtime-ed25519.pem'],
  ['CONTROL_PLANE_PREVIOUS_PUBLIC_KEY_PATH', undefined],
];

export class LaunchPlanError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LaunchPlanError';
  }
}

/**
 * @param {{ appDir: string, env: Record<string, string | undefined>, entry?: string, extraReadPaths?: string[], repoRoot?: string }} options
 * @returns {{ args: string[], env: Record<string, string>, readAllow: string[] }}
 */
export function buildLaunchPlan({ appDir, env, entry = join(appDir, 'dist', 'main.js'), extraReadPaths = [], repoRoot = resolve(appDir, '..', '..') }) {
  const production = env.NODE_ENV === 'production';

  /** @type {Record<string, string>} */
  const childEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (PASS_THROUGH.includes(upper) || OS_VARIABLES.includes(upper)) childEnv[name] = value;
  }

  const readAllow = [join(appDir, 'dist'), join(appDir, 'package.json'), ...runtimeDependencyPaths(appDir, repoRoot), ...extraReadPaths];
  // Key paths become absolute so the read allowlist and the runtime agree on the same files. In production
  // a missing key path stays missing: the runtime then refuses to start (no development default).
  for (const [setting, devDefault] of KEY_SETTINGS) {
    const configured = childEnv[setting];
    const path = configured !== undefined && configured.trim() !== '' ? configured : production ? undefined : devDefault;
    if (path === undefined) continue;
    const absolute = resolve(appDir, path);
    childEnv[setting] = absolute;
    readAllow.push(absolute);
  }

  const allow = [...new Set(readAllow)];
  assertNoEscapingLinks(allow);
  return { args: ['--permission', ...allow.map((p) => `--allow-fs-read=${p}`), entry], env: childEnv, readAllow: allow };
}

/**
 * The packages the runtime loads: package.json `dependencies` of the app, then of each dependency, resolved
 * through `node_modules` the way Node does (from the package's real path upwards, inside the repository).
 * Each package contributes its link path (where Node finds it) and its real path (where Node reads it).
 */
export function runtimeDependencyPaths(appDir, repoRoot) {
  const paths = [];
  const visited = new Set();
  const visit = (fromDir, name) => {
    const { location, misses } = findPackage(fromDir, name, repoRoot);
    if (location === undefined) throw new LaunchPlanError(`Runtime dependency ${name} is not installed; run npm ci`);
    const real = realpathSync(location);
    // Node reads `<candidate>/package.json` at every lookup location before the one that exists, and the
    // permission model throws (instead of "not found") when that path is not allowed. The candidates do
    // not exist, so allowing them exposes nothing.
    for (const miss of misses) paths.push(miss, join(miss, 'package.json'));
    paths.push(location);
    if (real !== location) paths.push(real);
    if (visited.has(real)) return;
    visited.add(real);
    for (const dep of dependenciesOf(real)) visit(real, dep);
  };
  for (const dep of dependenciesOf(appDir)) visit(appDir, dep);
  return paths;
}

function dependenciesOf(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  return Object.keys(manifest.dependencies ?? {});
}

function findPackage(fromDir, name, repoRoot) {
  const root = resolve(repoRoot);
  const misses = [];
  let dir = resolve(fromDir);
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return { location: candidate, misses };
    if (!existsSync(candidate)) misses.push(candidate);
    if (dir === root || !isInside(root, dir)) return { location: undefined, misses };
    const parent = dirname(dir);
    if (parent === dir) return { location: undefined, misses };
    dir = parent;
  }
}

/**
 * Refuses the plan if an allowed directory contains a symbolic link or junction whose target is outside
 * every allowed path: Node.js would follow it and grant reads there. Fails closed on an unreadable entry
 * or an oversized tree.
 */
export function assertNoEscapingLinks(allowed) {
  const allowedReal = allowed.map((p) => (existsSync(p) ? realpathSync(p) : resolve(p)));
  const permitted = (target) => allowedReal.some((root) => isInside(root, target));
  let inspected = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      inspected += 1;
      if (inspected > MAX_AUDITED_ENTRIES) throw new LaunchPlanError('Refusing to launch: the read allowlist is too large to audit');
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = realpathSync(path);
        } catch {
          continue; // dangling link: nothing to read through it
        }
        if (!permitted(target)) {
          throw new LaunchPlanError(`Refusing to launch: ${path} links outside the Worker Runtime read allowlist`);
        }
      } else if (entry.isDirectory()) {
        walk(path);
      }
    }
  };
  const walked = new Set();
  for (const root of allowedReal) {
    if (walked.has(root) || !existsSync(root) || !statSync(root).isDirectory()) continue;
    walked.add(root);
    if (lstatSync(root).isSymbolicLink()) continue; // realpath already resolved; defensive
    walk(root);
  }
}

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}
