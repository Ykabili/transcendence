import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { GoogleStrategy } from './oauth.strategy.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AuthGuard } from './auth.guard.js';
import { TokenService } from './token.service.js';
import { RoomStateModule } from '../rooms/room-state.module.js';
import { AuthTokenService } from './auth-token.service.js';
import { MailModule } from '../mail/mail.module.js';
import { ThrottlerModule } from '@nestjs/throttler';
import { EmailRateLimitService } from './email-rate-limit.service.js';
import { AdminGuard } from './admin.guard.js';

@Module({
  imports: [
    ConfigModule,
    JwtModule.register({}),
    PrismaModule,
    PassportModule,
    RoomStateModule,
    MailModule,
    ThrottlerModule.forRoot([
      {
        ttl: 60000,
        limit: 10,
      },
    ]),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthGuard,
    AdminGuard,
    GoogleStrategy,
    TokenService,
    AuthTokenService,
    EmailRateLimitService,
  ],
  exports: [AuthGuard, AdminGuard, JwtModule, TokenService],
})
export class AuthModule { }