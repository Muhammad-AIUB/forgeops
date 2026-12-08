import { z } from 'zod';

/**
 * Process configuration, validated once at startup. Secrets (DATABASE_URL, key paths) are never logged
 * and never returned by any API (SystemInfo exposes only the safe subset).
 */
const booleanString = z
  .enum(['true', 'false'])
  .transform((v) => v === 'true');

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  /**
   * Interface the HTTP API binds to. Default loopback: the API is reached only through a reverse proxy on
   * the same host. Set to 0.0.0.0 only on a platform that routes traffic to the container port.
   */
  HOST: z.string().min(1).default('127.0.0.1'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
  /** `Secure` cookie flag. Must be true behind HTTPS; false only for local HTTP development. */
  COOKIE_SECURE: booleanString.default(false),
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(1).default(30),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).default(12),
  LOGIN_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(5),
  /** Invitation lifetime in hours (ADR-026 §5): 1 hour to 7 days. */
  INVITATION_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(72),
  /** Workspace-wide cap on PENDING invitations (ADR-026 §8, §8.1). */
  INVITATION_MAX_PENDING: z.coerce.number().int().min(1).default(50),
  /** Public invitation endpoints, per client IP, preview and accept together (ADR-026 §8). Per API instance. */
  INVITATION_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(10),
  /** Public invitation endpoints, per token (keyed by its SHA-256), preview and accept together (ADR-026 §8). Per API instance. */
  INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES: z.coerce.number().int().min(1).default(5),
  TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().default('default'),
  /** TLS to the Temporal frontend. Required for any Temporal service reached over a network (e.g. Temporal Cloud). */
  TEMPORAL_TLS: booleanString.default(false),
  /** Temporal Cloud API key (secret). Implies TLS. Never logged and never returned by any API. */
  TEMPORAL_API_KEY: z.string().min(1).optional(),
  /** When false the API runs without Temporal (execution start returns 503). Used by API-only tests. */
  TEMPORAL_ENABLED: booleanString.default(true),
  /**
   * Worker Runtime base URL. http(s) only; production requires https unless the host is loopback (ADR-021 §4.1).
   * No userinfo (security re-review F-09), no query and no fragment: the client builds `<origin>/jobs` and would
   * silently drop them, so a token placed there would only give a false sense of authentication. Validation
   * never throws and never reports the value (C-2).
   */
  WORKER_RUNTIME_URL: z
    .string()
    .superRefine((value, ctx) => {
      const url = parseUrl(value);
      if (url === undefined) {
        ctx.addIssue({ code: 'custom', message: 'must be an absolute http or https URL' });
        return;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') ctx.addIssue({ code: 'custom', message: 'must be http or https' });
      if (url.username !== '' || url.password !== '') ctx.addIssue({ code: 'custom', message: 'must not contain credentials' });
      if (url.search !== '' || url.hash !== '') ctx.addIssue({ code: 'custom', message: 'must not contain a query or fragment' });
    })
    .default('http://127.0.0.1:4100'),
  /**
   * Dispatch keys (Control Plane Worker only; the API never dispatches). Outside production they default to
   * the local-development `.secrets/` files; in production the Control Plane Worker refuses to start
   * without explicit paths (DispatchKeyStore, ADR-021 security assessment F-03).
   */
  DISPATCH_PRIVATE_KEY_PATH: z.string().min(1).optional(),
  WORKER_RUNTIME_PUBLIC_KEY_PATH: z.string().min(1).optional(),
  /** Previous Worker Runtime public key, accepted during a key rotation only (F-06). */
  WORKER_RUNTIME_PREVIOUS_PUBLIC_KEY_PATH: z.string().min(1).optional(),
  APPROVAL_TIMEOUT_SECONDS: z.coerce.number().int().min(60).default(24 * 60 * 60),
  /**
   * A committed approval decision whose signal is still undelivered this long after the decision needs
   * operator attention (L4.3). The default (15 min) is well past the ~5 min that the first five backoff
   * attempts take, so a short Temporal outage that the retries absorb is not reported as stuck.
   */
  APPROVAL_SIGNAL_STUCK_AFTER_SECONDS: z.coerce.number().int().min(60).max(7 * 24 * 60 * 60).default(15 * 60),
  /** Failed delivery attempts after which an undelivered decision needs operator attention (L4.3). */
  APPROVAL_SIGNAL_ATTENTION_ATTEMPTS: z.coerce.number().int().min(2).max(1000).default(5),
  APP_VERSION: z.string().default('0.1.0'),
  GIT_COMMIT: z.string().optional(),
  /**
   * Express `trust proxy`. Default false: the client IP is the socket address, so a spoofed
   * X-Forwarded-For cannot defeat the login rate limit (security review M1). Set it (e.g. "loopback")
   * only when a reverse proxy that overwrites X-Forwarded-For sits in front of the API.
   */
  TRUST_PROXY: z.string().default('false'),
})
  .refine((c) => c.NODE_ENV !== 'production' || c.COOKIE_SECURE, {
    message: 'COOKIE_SECURE must be true in production',
    path: ['COOKIE_SECURE'],
  })
  .refine((c) => c.NODE_ENV !== 'production' || isTlsOrLoopback(c.WORKER_RUNTIME_URL), {
    // Jobs and results are signed, but a plaintext channel off the host still exposes job input and output.
    message: 'WORKER_RUNTIME_URL must use https in production unless it is a loopback address',
    path: ['WORKER_RUNTIME_URL'],
  });

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Parses a URL without throwing. `new URL()` throws a TypeError whose `input` property holds the whole value
 * (credentials, query and all); thrown from inside a Zod refinement it escaped `safeParse` and could be printed
 * by an uncaught-exception handler (C-2). Every URL check in this schema goes through here.
 */
function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function isTlsOrLoopback(url: string): boolean {
  const parsed = parseUrl(url);
  // An unparsable URL already has its own issue on WORKER_RUNTIME_URL; do not add a second one here.
  return parsed === undefined || parsed.protocol === 'https:' || LOOPBACK_HOSTS.has(parsed.hostname);
}

export type AppConfig = z.infer<typeof configSchema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Disabling TLS certificate verification process-wide would silently defeat the https requirement for
  // the Worker Runtime and every other outbound TLS connection (Temporal, PostgreSQL). Refused in production.
  if (env.NODE_ENV === 'production' && env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Invalid configuration: NODE_TLS_REJECT_UNAUTHORIZED must not disable TLS verification in production');
  }
  let parsed: ReturnType<typeof configSchema.safeParse>;
  try {
    parsed = configSchema.safeParse(env);
  } catch {
    // Defence in depth (C-2): a refinement that throws must not carry a raw error (and the value inside it) out.
    throw new Error('Invalid configuration: validation failed');
  }
  if (!parsed.success) {
    // Report field names only; never echo values (they may be secrets).
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Invalid configuration: ${fields}`);
  }
  return parsed.data;
}

/**
 * Temporal connection options shared by the API client and the Control Plane Worker. TLS is enabled when
 * TEMPORAL_TLS is true or an API key is configured (an API key must never travel in plaintext).
 */
export function temporalConnectionOptions(config: Pick<AppConfig, 'TEMPORAL_ADDRESS' | 'TEMPORAL_TLS' | 'TEMPORAL_API_KEY'>): {
  address: string;
  tls?: true;
  apiKey?: string;
} {
  const tls = config.TEMPORAL_TLS || config.TEMPORAL_API_KEY !== undefined;
  return {
    address: config.TEMPORAL_ADDRESS,
    ...(tls ? { tls: true as const } : {}),
    ...(config.TEMPORAL_API_KEY !== undefined ? { apiKey: config.TEMPORAL_API_KEY } : {}),
  };
}
