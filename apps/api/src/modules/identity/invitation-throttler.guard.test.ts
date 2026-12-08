import { createHash, randomBytes } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerException, ThrottlerStorageService, type ThrottlerOptions } from '@nestjs/throttler';
import { afterEach, describe, expect, it } from 'vitest';
import { INVITATION_THROTTLERS, InvitationThrottlerGuard, invitationThrottlers, invitationTokenTracker } from './invitation-throttler.guard';
import { LOGIN_THROTTLERS, LoginThrottlerGuard } from './login-throttler.guard';

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');
const newToken = (): string => randomBytes(32).toString('base64url');

/** The two public invitation handlers; preview and accept must share their buckets (ADR-026 §8). */
class PublicInvitationsController {
  preview(): void {}
  accept(): void {}
}
class AuthController {
  login(): void {}
}

const LOGIN: ThrottlerOptions[] = [
  { name: 'login', ttl: 60_000, limit: 5 },
  { name: 'login-ip', ttl: 60_000, limit: 20 },
  { name: 'login-account', ttl: 15 * 60_000, limit: 10 },
];

function context(handler: 'preview' | 'accept' | 'login', body: unknown, ip = '203.0.113.7'): ExecutionContext {
  const req = { ip, body, headers: {} };
  const res = { header: () => undefined };
  const classRef = handler === 'login' ? AuthController : PublicInvitationsController;
  const fn = (classRef.prototype as unknown as Record<string, () => void>)[handler]!;
  return {
    getHandler: () => fn,
    getClass: () => classRef,
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
}

interface Hit {
  key: string;
  throttlerName: string;
}

function setup(ipLimit = 10, tokenLimit = 5) {
  const storage = new ThrottlerStorageService();
  const hits: Hit[] = [];
  const increment = storage.increment.bind(storage);
  storage.increment = (key, ttl, limit, blockDuration, throttlerName) => {
    hits.push({ key, throttlerName });
    return increment(key, ttl, limit, blockDuration, throttlerName);
  };
  const options = [...LOGIN, ...invitationThrottlers({ INVITATION_RATE_LIMIT_PER_MINUTE: ipLimit, INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES: tokenLimit })];
  const invitationGuard = new InvitationThrottlerGuard(options, storage, new Reflector());
  const loginGuard = new LoginThrottlerGuard(options, storage, new Reflector());
  return { storage, hits, invitationGuard, loginGuard };
}

describe('InvitationThrottlerGuard (ADR-026 §8)', () => {
  let cleanup: ThrottlerStorageService | undefined;
  afterEach(() => cleanup?.onApplicationShutdown());

  it('configures the invite-ip (per minute) and invite-token (per 15 minutes) buckets from the settings', () => {
    expect(invitationThrottlers({ INVITATION_RATE_LIMIT_PER_MINUTE: 10, INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES: 5 })).toEqual([
      { name: 'invite-ip', ttl: 60_000, limit: 10 },
      { name: 'invite-token', ttl: 15 * 60_000, limit: 5 },
    ]);
    expect([...INVITATION_THROTTLERS]).toEqual(['invite-ip', 'invite-token']);
  });

  it('tracks a token by its SHA-256 hash, never the raw value, and skips the token bucket when there is no token', () => {
    const token = newToken();
    expect(invitationTokenTracker({ body: { token } })).toBe(sha256(token));
    expect(invitationTokenTracker({ body: {} })).toBeNull();
    expect(invitationTokenTracker({ body: { token: 42 } })).toBeNull();
    expect(invitationTokenTracker({})).toBeNull();
  });

  it('allows 5 attempts per token across preview and accept together, then rejects with a throttling error', async () => {
    const { storage, invitationGuard } = setup(1000, 5);
    cleanup = storage;
    const token = newToken();
    const handlers = ['preview', 'accept', 'preview', 'accept', 'preview'] as const;
    for (const h of handlers) await expect(invitationGuard.canActivate(context(h, { token }))).resolves.toBe(true);
    await expect(invitationGuard.canActivate(context('accept', { token }))).rejects.toBeInstanceOf(ThrottlerException);
    await expect(invitationGuard.canActivate(context('preview', { token }, '198.51.100.9'))).rejects.toBeInstanceOf(ThrottlerException);
    // A different token is not affected.
    await expect(invitationGuard.canActivate(context('preview', { token: newToken() }))).resolves.toBe(true);
  });

  it('allows 10 requests per IP per minute across preview and accept, whatever the token', async () => {
    const { storage, invitationGuard } = setup(10, 1000);
    cleanup = storage;
    for (let i = 0; i < 10; i += 1) {
      await expect(invitationGuard.canActivate(context(i % 2 === 0 ? 'preview' : 'accept', { token: newToken() }))).resolves.toBe(true);
    }
    await expect(invitationGuard.canActivate(context('preview', { token: newToken() }))).rejects.toBeInstanceOf(ThrottlerException);
    await expect(invitationGuard.canActivate(context('accept', {}))).rejects.toBeInstanceOf(ThrottlerException);
    // Another IP is not affected.
    await expect(invitationGuard.canActivate(context('preview', { token: newToken() }, '198.51.100.9'))).resolves.toBe(true);
  });

  it('never puts the raw token into a throttle key, and counts only the invitation buckets', async () => {
    const { storage, hits, invitationGuard } = setup();
    cleanup = storage;
    const token = newToken();
    await invitationGuard.canActivate(context('preview', { token }));
    await invitationGuard.canActivate(context('accept', { token }));
    expect(hits.map((h) => h.throttlerName).sort()).toEqual(['invite-ip', 'invite-ip', 'invite-token', 'invite-token']);
    for (const h of hits) expect(h.key).not.toContain(token);
    for (const key of storage.storage.keys()) expect(key).not.toContain(token);
    // Preview and accept share one key per bucket.
    expect(new Set(hits.map((h) => h.key)).size).toBe(2);
  });

  it('keeps the login guard on its own buckets', async () => {
    const { storage, hits, loginGuard } = setup();
    cleanup = storage;
    await loginGuard.canActivate(context('login', { email: 'a@example.test', password: 'x' }));
    expect(hits.map((h) => h.throttlerName).sort()).toEqual([...LOGIN_THROTTLERS].sort());
  });
});
