import { Injectable } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerRequest } from '@nestjs/throttler';
import type { Request } from 'express';

/** Client IP as seen by Express. With TRUST_PROXY=false (default) this is the socket address. */
export function clientIp(req: Record<string, unknown>): string {
  const r = req as unknown as Request;
  return r.ip ?? r.socket?.remoteAddress ?? 'unknown';
}

/** Submitted login email, normalised. */
export function loginEmail(req: Record<string, unknown>): string {
  const body = (req as unknown as Request).body as { email?: unknown } | undefined;
  return typeof body?.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
}

/** The named throttlers the login guard applies. Every other bucket (e.g. the invitation ones) is skipped. */
export const LOGIN_THROTTLERS: readonly string[] = ['login', 'login-ip', 'login-account'];

/**
 * Login rate limits (SECURITY_DESIGN.md §1, security review M2). Three buckets are configured in
 * AppModule and all must pass:
 * - `login`: per IP + email (default 5/min) — the default tracker below;
 * - `login-ip`: per IP across all emails (password spraying);
 * - `login-account`: per email across all IPs (distributed guessing against one account).
 */
@Injectable()
export class LoginThrottlerGuard extends ThrottlerGuard {
  /** ThrottlerGuard applies every configured bucket; this guard counts only the login ones. */
  protected override async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    if (!LOGIN_THROTTLERS.includes(props.throttler.name ?? 'default')) return true;
    return super.handleRequest(props);
  }

  protected override async getTracker(req: Record<string, unknown>): Promise<string> {
    return `${clientIp(req)}|${loginEmail(req)}`;
  }
}
