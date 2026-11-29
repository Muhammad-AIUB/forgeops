import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SESSION_COOKIE } from '@forgeops/contracts';
import { IS_PUBLIC, type AuthedRequest } from '../../common/auth/decorators';
import { AppError } from '../../common/errors/app-error';
import { SessionsService } from './sessions.service';

/** Authenticates every route except those marked @Public(). Never trusts client-side auth state. */
@Injectable()
export class SessionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token: unknown = req.cookies?.[SESSION_COOKIE];
    if (typeof token === 'string' && token.length > 0) {
      const user = await this.sessions.validate(token);
      if (user) req.user = user;
    }
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;
    if (!req.user) throw AppError.unauthorized('Your session is missing or has expired', 'UNAUTHENTICATED');
    return true;
  }
}
