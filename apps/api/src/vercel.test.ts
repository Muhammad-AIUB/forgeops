import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { API_PATH_PARAM, restoreApiUrl } from './vercel-routing';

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

  it('has the same SPA fallback and security headers as the web-only configuration, plus only the API rewrite', () => {
    // The web-only project (apps/web/vercel.json) has no function, so it has no API rewrite.
    expect(web.rewrites).toEqual([spaRewrite]);
    expect(root.rewrites).toEqual([
      { source: '/api/(.*)', destination: `/api/index?${API_PATH_PARAM}=$1` },
      spaRewrite,
    ]);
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
    expect(root.installCommand).toBe('npm ci --include=dev');
    expect(root.outputDirectory).toBe('apps/web/dist');
    expect(root.framework).toBeNull();
  });

  it('declares a bounded function and no environment values (secrets belong in the Vercel project settings)', () => {
    expect(root.functions?.['api/*.js']?.maxDuration).toBeLessThanOrEqual(60);
    expect(root).not.toHaveProperty('env');
  });

  it('has exactly one function file, api/index.js, which loads the compiled handler', () => {
    // No bracketed file names: outside Next.js, Vercel's api/ route generator turns every `[segment]` (including
    // `[...path]`) into a single-segment match, so such a file never receives /api/v1/... (the bug this replaces).
    expect(readdirSync(join(repoRoot, 'api'))).toEqual(['index.js']);
    const shim = join(repoRoot, 'api', 'index.js');
    expect(readFileSync(shim, 'utf8')).toContain("require('../apps/api/dist/vercel.js').handler");
    expect(existsSync(join(repoRoot, 'apps', 'api', 'src', 'vercel.ts'))).toBe(true);
  });

  it('applies the function settings to that file (the `functions` glob matches api/index.js)', () => {
    const globs = Object.keys(root.functions ?? {});
    const toRegExp = (glob: string): RegExp =>
      new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/(?<!\.)\*/g, '[^/]*')}$`);
    expect(globs.filter((g) => toRegExp(g).test('api/index.js'))).toEqual(['api/*.js']);
  });
});

describe('API routing on Vercel: rewrite in vercel.json + restoreApiUrl in the handler', () => {
  const root = readJson(join(repoRoot, 'vercel.json'));
  const apiRewrite = root.rewrites?.find((r) => r.source.startsWith('/api/'));
  const spaRewrite = root.rewrites?.find((r) => r.destination === '/index.html');

  /**
   * Applies the API rewrite to a request the way Vercel's documentation describes rewrites: the `source` is matched
   * against the pathname only, and `$1` in the destination is replaced by the first capture group.
   */
  function rewrite(original: string): { path: string; query: string; capture: string } | undefined {
    const [path = '', query = ''] = original.split(/\?(.*)/s);
    const match = new RegExp(`^${apiRewrite?.source}$`).exec(path);
    return match ? { path, query, capture: match[1] ?? '' } : undefined;
  }

  /**
   * Vercel's documentation does not say which URL a function sees after a rewrite. These are the forms it could
   * take; the handler must restore the original URL from every one of them.
   */
  const deliveredForms: Record<string, (r: { path: string; query: string; capture: string }) => string> = {
    'original URL, untouched': (r) => (r.query ? `${r.path}?${r.query}` : r.path),
    'original URL, rewrite parameter appended': (r) => `${r.path}?${[r.query, `${API_PATH_PARAM}=${r.capture}`].filter(Boolean).join('&')}`,
    'original URL, rewrite parameter first': (r) => `${r.path}?${[`${API_PATH_PARAM}=${r.capture}`, r.query].filter(Boolean).join('&')}`,
    'destination URL, then original query': (r) => [apiRewrite?.destination.replace('$1', r.capture), r.query].filter(Boolean).join('&'),
    'destination URL, original query first': (r) => {
      const [destPath, destQuery] = (apiRewrite?.destination.replace('$1', r.capture) ?? '').split('?');
      return `${destPath}?${[r.query, destQuery].filter(Boolean).join('&')}`;
    },
    'destination URL, capture percent-encoded': (r) =>
      [apiRewrite?.destination.replace('$1', encodeURIComponent(r.capture)), r.query].filter(Boolean).join('&'),
  };

  const originals = [
    '/api/v1/health',
    '/api/v1/ready',
    '/api/v1/auth/csrf',
    '/api/test',
    '/api/test/nested',
    '/api/v1/health/',
    '/api/v1/workflows/3f2a9c1e-0000-4000-8000-000000000001/versions',
    '/api/v1/projects?page=2&pageSize=5',
    '/api/v1/audit?q=a%20b&sort=createdAt&order=asc',
    '/api/v1/projects?q=x%2By&empty=&flag',
    '/api/v1/workflows/my%20flow',
    '/api/',
  ];

  it('the rewrite catches every /api/ path, nested or not, and nothing the SPA owns', () => {
    for (const original of originals) {
      expect(rewrite(original), original).toBeDefined();
    }
    for (const path of ['/', '/login', '/workflows/3f2a', '/apixyz', '/not-api/v1/x', '/api']) {
      expect(rewrite(path), path).toBeUndefined();
    }
    // The rewrite destination itself must not be caught by the SPA fallback (so it can only reach the function).
    expect(new RegExp(`^${spaRewrite?.source}$`).test('/api/index')).toBe(false);
  });

  for (const [form, deliver] of Object.entries(deliveredForms)) {
    it(`restores the original URL (path and query) when Vercel delivers the ${form}`, () => {
      for (const original of originals) {
        const r = rewrite(original);
        expect(r, original).toBeDefined();
        expect(restoreApiUrl(deliver(r!)), `${form}: ${original}`).toBe(original);
      }
    });
  }
});

describe('restoreApiUrl', () => {
  const p = API_PATH_PARAM;

  it('leaves a URL without the rewrite parameter untouched (local server, tests, direct calls)', () => {
    for (const url of ['/api/v1/health', '/api/v1/projects?page=2', '/api/v1/x?__forgeops_api_pathx=1&a=b', '/', '/api']) {
      expect(restoreApiUrl(url)).toBe(url);
    }
  });

  it('only strips the parameter when the path is already the original one (no path switching)', () => {
    expect(restoreApiUrl(`/api/v1/health?${p}=v1/members`)).toBe('/api/v1/health');
    expect(restoreApiUrl(`/api/v1/projects?page=2&${p}=v1/members&pageSize=5`)).toBe('/api/v1/projects?page=2&pageSize=5');
  });

  it('rebuilds the original path when the function sees its own path', () => {
    expect(restoreApiUrl(`/api/index?${p}=v1/health`)).toBe('/api/v1/health');
    expect(restoreApiUrl(`/api?${p}=v1/auth/csrf`)).toBe('/api/v1/auth/csrf');
    expect(restoreApiUrl(`/api/index?${p}=v1%2Fhealth`)).toBe('/api/v1/health');
  });

  it('refuses ambiguous or unsafe values by routing to the bare /api path (the API answers 404)', () => {
    for (const value of ['v1/../../etc', '..%2Fx', './v1', '%2Fv1/health', 'v1//health', 'v1%5Chealth', 'v1%00x', 'v1%3Fx', 'v1%23x', '%E0%A4%A']) {
      expect(restoreApiUrl(`/api/index?${p}=${value}&a=1`), value).toBe('/api?a=1');
    }
    // Two values (for example one injected by the client next to Vercel's): never guess which one is real.
    expect(restoreApiUrl(`/api/index?${p}=v1/health&${p}=v1/members`)).toBe('/api');
    expect(restoreApiUrl(`/api/v1/health?${p}=v1/health&${p}=v1/members`)).toBe('/api');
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
