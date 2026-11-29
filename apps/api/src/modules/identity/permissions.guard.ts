import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { hasPermission, type Permission } from '@forgeops/contracts';
import { REQUIRED_PERMISSIONS, type AuthedRequest } from '../../common/auth/decorators';
import { AppError } from '../../common/errors/app-error';

/** RBAC enforcement at the API level (SECURITY_DESIGN.md §2–3). Runs after SessionGuard. */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const required = this.reflector.getAllAndOverride<Permission[] | undefined>(REQUIRED_PERMISSIONS, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!required || required.length === 0) return true;
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    if (!req.user) throw AppError.unauthorized();
    const user = req.user;
    if (!required.every((p) => hasPermission(user.role, p))) throw AppError.forbidden();
    return true;
  }
}
