import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { CsrfGuard } from './csrf.guard';
import { IdentityDirectoryService } from './identity-directory.service';
import { InvitationsController } from './invitations.controller';
import { InvitationsService } from './invitations.service';
import { LoginThrottlerGuard } from './login-throttler.guard';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';
import { PasswordService } from './password.service';
import { PermissionsGuard } from './permissions.guard';
import { SessionGuard } from './session.guard';
import { SessionsService } from './sessions.service';

/**
 * Identity module: authentication, sessions, users and RBAC enforcement.
 * Guard order: CSRF → session → permissions, applied to every route.
 * Public interface for other modules: IdentityDirectoryService (read-only user lookups).
 */
@Global()
@Module({
  controllers: [AuthController, MembersController, InvitationsController],
  providers: [
    AuthService,
    MembersService,
    InvitationsService,
    PasswordService,
    SessionsService,
    IdentityDirectoryService,
    LoginThrottlerGuard,
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useClass: SessionGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
  exports: [IdentityDirectoryService, PasswordService, SessionsService],
})
export class IdentityModule {}
