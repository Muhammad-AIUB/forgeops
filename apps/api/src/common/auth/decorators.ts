import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Permission } from '@forgeops/contracts';
import type { Request } from 'express';
import { AppError } from '../errors/app-error';
import type { AuthUser, RequestContext } from './auth-user';

export const IS_PUBLIC = 'forgeops:isPublic';
export const REQUIRED_PERMISSIONS = 'forgeops:requiredPermissions';

/** Route needs no session. CSRF is still enforced for state-changing methods. */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

/** Every listed permission is required (checked server-side by PermissionsGuard). */
export const RequirePermissions = (...permissions: Permission[]): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_PERMISSIONS, permissions);

export type AuthedRequest = Request & { user?: AuthUser; id?: string };

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.user) throw AppError.unauthorized();
  return req.user;
});

/** Actor + request id for audit/correlation. */
export const ReqContext = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestContext => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  return {
    actor: req.user ? { id: req.user.id, name: req.user.displayName } : null,
    requestId: typeof req.id === 'string' ? req.id : null,
    workspaceId: req.user?.workspaceId ?? null,
  };
});

/** The authenticated caller's workspace id (ADR-027). Only on routes behind the SessionGuard. */
export const WorkspaceId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const req = ctx.switchToHttp().getRequest<AuthedRequest>();
  if (!req.user?.workspaceId) throw AppError.unauthorized();
  return req.user.workspaceId;
});
