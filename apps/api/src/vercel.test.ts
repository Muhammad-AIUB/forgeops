import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// `__dirname` is the convention in this workspace's tests (the API compiles as CommonJS; `import.meta` is not allowed).
const here = __dirname;
const repoRoot = resolve(here, '..', '..', '..');

interface VercelConfig {
  framework?: string | null;
  installCommand?: string;
  buildCommand?: string;
  outputDirectory?: string;
  functions?: Record<string, { maxDuration?: number }>;
  rewrites?: Array<{ source: string; destination: string }>;
  headers?: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  env?: unknown;
}

function readJson(path: string): VercelConfig {
  return JSON.parse(readFileSync(path, 'utf8')) as VercelConfig;
}

/** Every module reachable from `entry` through relative imports, plus every bare package specifier it imports. */
function importGraph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const specifier = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(specifier)) {
      const spec = match[1] as string;
      if (!spec.startsWith('.')) {
        packages.add(spec);
        continue;
      }
      const base = resolve(dirname(file), spec);
      const next = [`${base}.ts`, join(base, 'index.ts')].find((candidate) => existsSync(candidate));
      if (next) queue.push(next);
    }
  }
  return { files, packages };
}

describe('Vercel Function entry point (apps/api/src/vercel.ts)', () => {
  const { files, packages } = importGraph(join(here, 'vercel.ts'));
  const relativeFiles = [...files].map((f) => relative(here, f).split('\\').join('/'));

  it('walks a real import graph (guards the checks below against a broken walker)', () => {
    expect(relativeFiles).toContain('app.module.ts');
    expect(relativeFiles).toContain('bootstrap.ts');
    expect(relativeFiles).toContain('modules/approvals/approvals.service.ts');
    expect(files.size).toBeGreaterThan(50);
  });

  it('never imports the Control Plane Worker, the Temporal Worker or the Worker Runtime (ADR-021)', () => {
    expect(relativeFiles.filter((f) => f.startsWith('orchestration/worker/') || f.includes('control-plane-worker'))).toEqual([]);
    expect(packages.has('@temporalio/worker')).toBe(false);
    expect([...packages].filter((p) => p.startsWith('@forgeops/worker-runtime'))).toEqual([]);
  });

  it('does not start a listener or a background loop of its own', () => {
    const source = readFileSync(join(here, 'vercel.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(source).not.toMatch(/\.listen\(/);
    expect(source).not.toMatch(/setInterval\(/);
  });
});

describe('Vercel project configuration (root vercel.json)', () => {
  const root = readJson(join(repoRoot, 'vercel.json'));
  const web = readJson(join(repoRoot, 'apps', 'web', 'vercel.json'));
  const spaRewrite = root.rewrites?.find((r) => r.destination === '/index.html');

  /** Vercel `source` patterns are path-to-regexp; this one is a plain regex group, so it maps directly. */
  const matchesSpaFallback = (path: string): boolean => new RegExp(`^${spaRewrite?.source}$`).test(path);

  it('serves the SPA fallback for client routes', () => {
    for (const path of ['/', '/login', '/workflows', '/workflows/3f2a', '/executions/9/logs', '/approvals', '/apixyz', '/not-api/v1/x']) {
      expect(matchesSpaFallback(path), path).toBe(true);
    }
  });

  it('never lets the SPA fallback swallow /api/*', () => {
    for (const path of ['/api/v1/health', '/api/v1/ready', '/api/v1/auth/csrf', '/api/v1/auth/login', '/api/v1/workflows/abc/versions', '/api/', '/api/unknown']) {
      expect(matchesSpaFallback(path), path).toBe(false);
    }
  });

  it('has the same rewrites and security headers as the web-only configuration', () => {
    expect(root.rewrites).toEqual(web.rewrites);
    expect(root.headers).toEqual(web.headers);
  });

  it('keeps the security headers and immutable asset caching', () => {
    const all = root.headers?.find((h) => h.source === '/(.*)')?.headers ?? [];
    expect(all).toEqual(
      expect.arrayContaining([
        { key: 'X-Content-Type-Options', value: 'nosniff' },
        { key: 'X-Frame-Options', value: 'DENY' },
        { key: 'Referrer-Policy', value: 'no-referrer' },
      ]),
    );
    const assets = root.headers?.find((h) => h.source === '/assets/(.*)')?.headers ?? [];
    expect(assets).toEqual([{ key: 'Cache-Control', value: 'public, max-age=31536000, immutable' }]);
  });

  it('builds contracts, then the API (tsc output the function loads), then the web app, and serves apps/web/dist', () => {
    const build = root.buildCommand ?? '';
    const order = ['@forgeops/contracts', '@forgeops/api', '@forgeops/web'].map((name) => build.indexOf(`-w ${name}`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(root.installCommand).toBe('npm ci');
    expect(root.outputDirectory).toBe('apps/web/dist');
    expect(root.framework).toBeNull();
  });

  it('declares a bounded function and no environment values (secrets belong in the Vercel project settings)', () => {
    expect(root.functions?.['api/*.js']?.maxDuration).toBeLessThanOrEqual(60);
    expect(root).not.toHaveProperty('env');
  });

  it('has a catch-all function file that loads the compiled handler', () => {
    const shim = join(repoRoot, 'api', '[...path].js');
    expect(existsSync(shim)).toBe(true);
    expect(readFileSync(shim, 'utf8')).toContain("require('../apps/api/dist/vercel.js').handler");
    expect(existsSync(join(repoRoot, 'apps', 'api', 'src', 'vercel.ts'))).toBe(true);
  });
});

describe('Web client stays same-origin with the API', () => {
  const client = readFileSync(join(repoRoot, 'apps', 'web', 'src', 'lib', 'api.ts'), 'utf8');

  it('calls the API with a relative prefix, so session and CSRF cookies stay first-party', () => {
    expect(readFileSync(join(repoRoot, 'packages', 'contracts', 'src', 'api.ts'), 'utf8')).toMatch(/API_PREFIX = '\/api\/v1'/);
    expect(client).not.toMatch(/https?:\/\//);
    expect(client).not.toMatch(/import\.meta\.env/);
  });

  it('never sends credentials to another origin', () => {
    const modes = [...client.matchAll(/credentials:\s*'([^']+)'/g)].map((m) => m[1]);
    expect(modes.length).toBeGreaterThan(0);
    expect(new Set(modes)).toEqual(new Set(['same-origin']));
  });
});
