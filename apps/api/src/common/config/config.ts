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
  TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
  TEMPORAL_NAMESPACE: z.string().default('default'),
  /** TLS to the Temporal frontend. Required for any Temporal service reached over a network (e.g. Temporal Cloud). */
  TEMPORAL_TLS: booleanString.default(false),
  /** Temporal Cloud API key (secret). Implies TLS. Never logged and never returned by any API. */
  TEMPORAL_API_KEY: z.string().min(1).optional(),
  /** When false the API runs without Temporal (execution start returns 503). Used by API-only tests. */
  TEMPORAL_ENABLED: booleanString.default(true),
  WORKER_RUNTIME_URL: z.string().url().default('http://127.0.0.1:4100'),
  DISPATCH_PRIVATE_KEY_PATH: z.string().default('../../.secrets/control-plane-ed25519.pem'),
  WORKER_RUNTIME_PUBLIC_KEY_PATH: z.string().default('../../.secrets/worker-runtime-ed25519.pub.pem'),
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
}).refine((c) => c.NODE_ENV !== 'production' || c.COOKIE_SECURE, {
  message: 'COOKIE_SECURE must be true in production',
  path: ['COOKIE_SECURE'],
});

export type AppConfig = z.infer<typeof configSchema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchema.safeParse(env);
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
