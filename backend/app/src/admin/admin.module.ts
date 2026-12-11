import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller.js';
import { AdminService } from './admin.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { SocketModule } from '../socket/socket.module.js';

@Module({
  imports: [
    AuthModule,
    PrismaModule,
    SocketModule,
  ],
  controllers: [AdminController],
  providers: [AdminService],
})
export class AdminModule { }