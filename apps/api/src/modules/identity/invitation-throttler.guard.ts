import { Injectable } from '@nestjs/common';
import { ThrottlerGuard, type ThrottlerOptions, type ThrottlerRequest } from '@nestjs/throttler';
import type { Request } from 'express';
import type { AppConfig } from '../../common/config/config';
import { clientIp } from './login-throttler.guard';
import { hashToken } from './sessions.service';

/** The named throttlers of the public invitation endpoints (ADR-026 §8). */
export const INVITATION_THROTTLERS = ['invite-ip', 'invite-token'] as const;

/** Bucket definitions for ThrottlerModule. Both are in-memory, so they are per API instance (ADR-026 §8). */
export function invitationThrottlers(
  config: Pick<AppConfig, 'INVITATION_RATE_LIMIT_PER_MINUTE' | 'INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES'>,
): ThrottlerOptions[] {
  return [
    { name: 'invite-ip', ttl: 60_000, limit: config.INVITATION_RATE_LIMIT_PER_MINUTE },
    { name: 'invite-token', ttl: 15 * 60_000, limit: config.INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES },
  ];
}

/**
 * Tracker of the `invite-token` bucket: the SHA-256 of the submitted token, never the raw value, so the raw token is
 * never held in throttler storage or in a throttling exception. `null` when the body has no string token; such a
 * request is limited by the IP bucket only and is then rejected by validation.
 */
export function invitationTokenTracker(req: Record<string, unknown>): string | null {
  const body = (req as unknown as Request).body as { token?: unknown } | undefined;
  return typeof body?.token === 'string' ? hashToken(body.token) : null;
}

/**
 * Storage key of an invitation bucket. Unlike ThrottlerGuard's default key, it does not include the controller or
 * handler name, so preview and accept are counted together (ADR-026 §8).
 */
function invitationThrottleKey(_context: unknown, tracker: string, throttlerName: string): string {
  return hashToken(`forgeops-invitation|${throttlerName}|${tracker}`);
}

/**
 * Rate limits of `POST /auth/invitations/preview` and `/accept` (ADR-026 §8). Both buckets must pass:
 * - `invite-ip`: per client IP (INVITATION_RATE_LIMIT_PER_MINUTE, default 10 per minute);
 * - `invite-token`: per token, keyed by its SHA-256 (INVITATION_TOKEN_ATTEMPTS_PER_15_MINUTES, default 5 per 15 minutes).
 * Counters are held in memory per API instance and are not shared between instances; single use and expiry are
 * enforced by the database, not by these limits. Every other configured bucket (the login ones) is skipped.
 */
@Injectable()
export class InvitationThrottlerGuard extends ThrottlerGuard {
  protected override async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    switch (props.throttler.name) {
      case 'invite-ip':
        return super.handleRequest({ ...props, getTracker: (req) => clientIp(req), generateKey: invitationThrottleKey });
      case 'invite-token': {
        const { req } = this.getRequestResponse(props.context);
        const tracker = invitationTokenTracker(req);
        if (tracker === null) return true;
        return super.handleRequest({ ...props, getTracker: () => tracker, generateKey: invitationThrottleKey });
      }
      default:
        return true;
    }
  }
}
