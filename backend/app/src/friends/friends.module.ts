import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { FriendsController } from './friends.controller.js';
import { FriendsService } from './friends.service.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { SocketModule } from '../socket/socket.module.js';

@Module({
  imports: [AuthModule, PrismaModule, NotificationsModule, SocketModule],
  controllers: [FriendsController],
  providers: [FriendsService],
  exports: [FriendsService],
})
export class FriendsModule {}
