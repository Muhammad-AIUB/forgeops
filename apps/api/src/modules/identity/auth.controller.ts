import { randomBytes } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';

import type { Response } from 'express';
import {
  changePasswordRequestSchema,
  CSRF_COOKIE,
  loginRequestSchema,
  SESSION_COOKIE,
  signupRequestSchema,
  updateProfileRequestSchema,
  type ChangePasswordRequest,
  type LoginRequest,
  type MeDto,
  type SignupRequest,
  type UpdateProfileRequest,
} from '@forgeops/contracts';
import { APP_CONFIG, type AppConfig } from '../../common/config/config';
import { clearSessionCookieOptions, csrfCookieOptions, sessionCookieOptions } from '../../common/auth/cookies';
import { CurrentUser, Public, ReqContext, type AuthedRequest } from '../../common/auth/decorators';
import type { AuthUser, RequestContext } from '../../common/auth/auth-user';
import { ZodPipe } from '../../common/validation/zod.pipe';
import { AuthService } from './auth.service';
import { LoginThrottlerGuard } from './login-throttler.guard';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Issues the double-submit CSRF token. The SPA calls this before the first state-changing request. */
  @Public()
  @Get('csrf')
  csrf(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): { csrfToken: string } {
    const existing: unknown = req.cookies?.[CSRF_COOKIE];
    const token = typeof existing === 'string' && existing.length >= 32 ? existing : randomBytes(32).toString('base64url');
    res.cookie(CSRF_COOKIE, token, csrfCookieOptions(this.config.COOKIE_SECURE));
    return { csrfToken: token };
  }

  @Public()
  @UseGuards(LoginThrottlerGuard)
  @Post('login')
  @HttpCode(200)
  async login(
    @Body(new ZodPipe(loginRequestSchema)) body: LoginRequest,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeDto> {
    const { token, me } = await this.auth.login(body, req.headers['user-agent'], typeof req.id === 'string' ? req.id : null);
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(this.config.COOKIE_SECURE, this.config.SESSION_ABSOLUTE_HOURS * 3_600_000));
    return me;
  }

  /**
   * Self-service sign-up (ADR-027): a new account with its own new workspace, signed in on success (201). Shares the
   * login rate-limit buckets (per IP + email, per IP, per email). It never joins an existing workspace.
   */
  @Public()
  @UseGuards(LoginThrottlerGuard)
  @Post('signup')
  async signup(
    @Body(new ZodPipe(signupRequestSchema)) body: SignupRequest,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MeDto> {
    const { token, me } = await this.auth.signup(body, req.headers['user-agent'], typeof req.id === 'string' ? req.id : null);
    res.cookie(SESSION_COOKIE, token, sessionCookieOptions(this.config.COOKIE_SECURE, this.config.SESSION_ABSOLUTE_HOURS * 3_600_000));
    return me;
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser() user: AuthUser, @ReqContext() ctx: RequestContext, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(user, ctx);
    res.clearCookie(SESSION_COOKIE, clearSessionCookieOptions(this.config.COOKIE_SECURE));
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser): Promise<MeDto> {
    return this.auth.me(user);
  }

  @Patch('me')
  updateMe(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(updateProfileRequestSchema)) body: UpdateProfileRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<MeDto> {
    return this.auth.updateProfile(user, body.displayName, ctx);
  }

  @Post('password')
  @HttpCode(204)
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body(new ZodPipe(changePasswordRequestSchema)) body: ChangePasswordRequest,
    @ReqContext() ctx: RequestContext,
  ): Promise<void> {
    await this.auth.changePassword(user, body, ctx);
  }
}
