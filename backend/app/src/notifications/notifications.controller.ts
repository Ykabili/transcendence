import {
    Controller,
    UseGuards,
    Get,
    Req,
    Header,
    Patch,
    Param,
    ParseIntPipe,
    Post,
    HttpCode,
} from '@nestjs/common';
import { NotificationsService } from './notifications.service.js';
import { AuthGuard } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/types.js';

@Controller('notifications')
@UseGuards(AuthGuard)
export class NotificationsController {
    constructor(
        private readonly notificationsService: NotificationsService,
    ) { }

    @Get()
    @Header('Cache-Control', 'no-store')
    async getNotifications(@Req() req: AuthenticatedRequest) {
        return await this.notificationsService.getNotifications(
            req.user.id,
        );
    }

    @Patch(':id/read')
    async markAsRead(@Param('id', ParseIntPipe) notificationId: number, @Req() req: AuthenticatedRequest,) {
        return await this.notificationsService.markAsRead(
            req.user.id,
            notificationId,
        );
    }

    @Post(':id/accept')
    @HttpCode(200)
    async acceptRoomInvite(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
        return await this.notificationsService.acceptRoomInvite(req.user.id, +id);
    }

    @Post(':id/decline')
    @HttpCode(200)
    async declineRoomInvite(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
        return await this.notificationsService.declineRoomInvite(req.user.id, +id);
    }
}