import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { listNotificationsQuerySchema, type NotificationDto, type Page } from '@forgeops/contracts';
import { CurrentUser } from '../../common/auth/decorators';
import type { AuthUser } from '../../common/auth/auth-user';
import { UuidParamPipe, ZodPipe } from '../../common/validation/zod.pipe';
import { NotificationsInboxService, type ListNotificationsQuery } from './notifications-inbox.service';

/** In-app notifications for the signed-in user (Feature 12). Any authenticated user; own notifications only. */
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly inbox: NotificationsInboxService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query(new ZodPipe(listNotificationsQuerySchema)) query: ListNotificationsQuery): Promise<Page<NotificationDto>> {
    return this.inbox.list(user.id, query);
  }

  @Get('unread-count')
  unreadCount(@CurrentUser() user: AuthUser): Promise<{ count: number }> {
    return this.inbox.unreadCount(user.id);
  }

  @Post('read-all')
  @HttpCode(200)
  readAll(@CurrentUser() user: AuthUser): Promise<{ updated: number }> {
    return this.inbox.markAllRead(user.id);
  }

  @Post(':id/read')
  @HttpCode(200)
  read(@CurrentUser() user: AuthUser, @Param('id', new UuidParamPipe('Notification')) id: string): Promise<NotificationDto> {
    return this.inbox.markRead(user.id, id);
  }
}
