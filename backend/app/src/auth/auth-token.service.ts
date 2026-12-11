import { Injectable, Logger } from '@nestjs/common';
import { randomBytes, createHash } from 'node:crypto';
import { Cron, CronExpression } from '@nestjs/schedule';

import {
  Prisma,
  AuthTokenPurpose,
} from '../generated/prisma/client.js';

import { PrismaService } from '../prisma/prisma.service.js';
import { AppException } from '../common/app.exception.js';

@Injectable()
export class AuthTokenService {
  private readonly verificationTTL = 24 * 60 * 60 * 1000;
  private readonly resetTTL = 15 * 60 * 1000;
  private readonly logger = new Logger(AuthTokenService.name);

  constructor(
    private readonly prisma: PrismaService,
  ) { }

  private generateToken(): string {
    return randomBytes(32).toString('hex');
  }

  private hashToken(token: string): string {
    return createHash('sha256')
      .update(token)
      .digest('hex');
  }

  private getTTL(purpose: AuthTokenPurpose): number {
    switch (purpose) {
      case AuthTokenPurpose.EMAIL_VERIFICATION:
        return this.verificationTTL;

      case AuthTokenPurpose.PASSWORD_RESET:
        return this.resetTTL;
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async cleanupExpiredTokens(): Promise<void> {
    const result = await this.prisma.authToken.deleteMany({
      where: {
        expiresAt: {
          lt: new Date(
            Date.now() - 7 * 24 * 60 * 60 * 1000,
          ),
        },
      },
    });

    this.logger.log(
      `Deleted ${result.count} expired authentication tokens.`,
    );
  }

  async createToken(
    userId: number,
    purpose: AuthTokenPurpose,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<string> {

    const token = this.generateToken();

    await tx.authToken.create({
      data: {
        userId,
        purpose,
        tokenHash: this.hashToken(token),
        expiresAt: new Date(
          Date.now() + this.getTTL(purpose),
        ),
      },
    });

    return token;
  }

  async validateToken(
    token: string,
    purpose: AuthTokenPurpose,
    tx: Prisma.TransactionClient,
  ) {
    const isVerification =
      purpose === AuthTokenPurpose.EMAIL_VERIFICATION;

    const invalidCode = isVerification
      ? 'INVALID_VERIFICATION_TOKEN'
      : 'INVALID_RESET_TOKEN';

    const expiredCode = isVerification
      ? 'VERIFICATION_TOKEN_EXPIRED'
      : 'RESET_TOKEN_EXPIRED';

    if (!/^[a-f0-9]{64}$/.test(token)) {
      throw new AppException(
        400,
        invalidCode,
        'Invalid token.',
      );
    }

    const record = await tx.authToken.findUnique({
      where: {
        tokenHash: this.hashToken(token),
      },
    });

    if (
      !record ||
      record.purpose !== purpose ||
      record.consumedAt !== null
    ) {
      throw new AppException(
        400,
        invalidCode,
        'Invalid or already used token.',
      );
    }

    if (record.expiresAt <= new Date()) {
      throw new AppException(
        400,
        expiredCode,
        'Token has expired.',
      );
    }

    return record;
  }

  async consumeToken(
    tokenId: number,
    purpose: AuthTokenPurpose,
    tx: Prisma.TransactionClient,
  ): Promise<void> {

    const now = new Date();

    const result = await tx.authToken.updateMany({
      where: {
        id: tokenId,
        purpose,
        consumedAt: null,
        expiresAt: {
          gt: now,
        },
      },
      data: {
        consumedAt: now,
      },
    });

    if (result.count !== 1) {
      throw new AppException(
        400,
        purpose === AuthTokenPurpose.EMAIL_VERIFICATION
          ? 'INVALID_VERIFICATION_TOKEN'
          : 'INVALID_RESET_TOKEN',
        'Token is no longer valid.',
      );
    }
  }

  async invalidateTokens(
    userId: number,
    purpose: AuthTokenPurpose,
    tx: Prisma.TransactionClient,
  ): Promise<void> {

    await tx.authToken.updateMany({
      where: {
        userId,
        purpose,
        consumedAt: null,
      },
      data: {
        consumedAt: new Date(),
      },
    });
  }
}