import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import type { User } from '../generated/prisma/client.js';
import { Prisma, RoomStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { SigninDto, SignupDto } from './dto/signin.dto.js';
import { Profile } from 'passport-google-oauth20';
import { RoomLockService } from '../rooms/room-lock.service.js';
import { RoomStateService } from '../rooms/room-state.service.js';
import { MailService } from '../mail/mail.service.js';
import { AuthTokenService } from './auth-token.service.js';
import { AuthTokenPurpose } from '../generated/prisma/client.js';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { AppException } from '../common/app.exception.js';
import { ResendVerificationDto } from './dto/resend-verification.dto.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { EmailRateLimitService } from './email-rate-limit.service.js';

@Injectable()
export class AuthService {

  private readonly verificationCooldown = 60 * 1000;
  private readonly maxVerificationTokens = 5;
  private readonly passwordResetCooldown = 60 * 1000;
  private readonly maxPasswordResetTokens = 5;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly roomStateService: RoomStateService,
    private readonly roomLockService: RoomLockService,
    private readonly mailService: MailService,
    private readonly authTokenService: AuthTokenService,
    private readonly emailRateLimitService: EmailRateLimitService,
  ) { }
  private readonly logger = new Logger(AuthService.name);

  private async sendVerificationEmail(
    email: string,
    token: string,
  ): Promise<void> {

    const verificationUrl = new URL(
      '/verify-email',
      this.config.getOrThrow<string>('FRONTEND_URL'),
    );

    verificationUrl.searchParams.set('token', token);

    await this.mailService.sendMail(
      email,
      'Verify your LeetSpeed account',
      [
        'Welcome to LeetSpeed!',
        '',
        'Please verify your email address using the link below:',
        '',
        verificationUrl.toString(),
        '',
        'This link expires in 24 hours.',
        '',
        'If you did not create this account, ignore this email.',
      ].join('\n'),
    );
  }

  async resendVerification(
    dto: ResendVerificationDto,
  ): Promise<void> {

    const email = dto.email.trim().toLowerCase();

    this.emailRateLimitService.check(email, 'resend-verification', 3, 60000,);

    const result = await this.prisma.$transaction(async (tx) => {

      const user = await tx.user.findUnique({
        where: { email },
        select: {
          id: true,
          email: true,
          emailVerifiedAt: true,
          passwordHash: true,
          status: true,
        },
      });

      if (
        !user ||
        user.emailVerifiedAt !== null ||
        !user.passwordHash ||
        user.status !== 'ACTIVE'
      ) {
        return null;
      }

      const now = new Date();

      // Check whether a token was recently generated.
      const recentToken = await tx.authToken.findFirst({
        where: {
          userId: user.id,
          purpose: AuthTokenPurpose.EMAIL_VERIFICATION,
          createdAt: {
            gt: new Date(
              now.getTime() - this.verificationCooldown,
            ),
          },
        },
        select: {
          id: true,
        },
      });

      if (recentToken) {
        return null;
      }

      // Limit the number of outstanding verification tokens.
      const activeTokens = await tx.authToken.count({
        where: {
          userId: user.id,
          purpose: AuthTokenPurpose.EMAIL_VERIFICATION,
          consumedAt: null,
          expiresAt: {
            gt: now,
          },
        },
      });

      if (activeTokens >= this.maxVerificationTokens) {
        return null;
      }

      const token = await this.authTokenService.createToken(
        user.id,
        AuthTokenPurpose.EMAIL_VERIFICATION,
        tx,
      );

      return {
        email: user.email,
        token,
      };

    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    }).catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      ) {
        return null;
      }

      throw error;
    });

    if (!result) {
      return;
    }

    try {
      await this.sendVerificationEmail(
        result.email,
        result.token,
      );
    } catch {
      this.logger.error(
        'Failed to deliver verification email.',
      );
    }
  }

  private async sendPasswordResetEmail(
    email: string,
    token: string,
  ): Promise<void> {

    const resetUrl = new URL(
      '/reset-password',
      this.config.getOrThrow<string>('FRONTEND_URL'),
    );

    resetUrl.searchParams.set('token', token);

    await this.mailService.sendMail(
      email,
      'Reset your LeetSpeed password',
      [
        'You requested a password reset for your LeetSpeed account.',
        '',
        'Use the link below to reset your password:',
        '',
        resetUrl.toString(),
        '',
        'This link expires in 15 minutes.',
        '',
        'If you did not request a password reset, ignore this email.',
        'Your password will remain unchanged.',
      ].join('\n'),
    );
  }

  private async sendPasswordChangedEmail(
    email: string,
  ): Promise<void> {

    await this.mailService.sendMail(
      email,
      'Your LeetSpeed password has been changed',
      [
        'Your LeetSpeed account password has been changed successfully.',
        '',
        'If you made this change, no further action is required.',
        '',
        'If you did not make this change, please reset your password immediately.',
        '',
        'LeetSpeed Security',
      ].join('\n'),
    );
  }

  async forgotPassword(
    dto: ForgotPasswordDto,
  ): Promise<void> {

    const email = dto.email.trim().toLowerCase();

    this.emailRateLimitService.check(email, 'forgot-password', 3, 60000,);

    const result = await this.prisma.$transaction(async (tx) => {

      const user = await tx.user.findUnique({
        where: { email },
        select: {
          id: true,
          email: true,
          emailVerifiedAt: true,
          passwordHash: true,
          status: true,
        },
      });

      // Only verified, active password-based accounts are eligible.
      if (
        !user ||
        !user.emailVerifiedAt ||
        !user.passwordHash ||
        user.status !== 'ACTIVE'
      ) {
        return null;
      }

      const now = new Date();

      // Prevent frequent password reset requests.
      const recentToken = await tx.authToken.findFirst({
        where: {
          userId: user.id,
          purpose: AuthTokenPurpose.PASSWORD_RESET,
          createdAt: {
            gt: new Date(
              now.getTime() - this.passwordResetCooldown,
            ),
          },
        },
        select: {
          id: true,
        },
      });

      if (recentToken) {
        return null;
      }

      // Limit outstanding password reset tokens.
      const activeTokens = await tx.authToken.count({
        where: {
          userId: user.id,
          purpose: AuthTokenPurpose.PASSWORD_RESET,
          consumedAt: null,
          expiresAt: {
            gt: now,
          },
        },
      });

      if (activeTokens >= this.maxPasswordResetTokens) {
        return null;
      }

      const token = await this.authTokenService.createToken(
        user.id,
        AuthTokenPurpose.PASSWORD_RESET,
        tx,
      );

      return {
        email: user.email,
        token,
      };

    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    }).catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2034'
      ) {
        return null;
      }

      throw error;
    });

    if (!result) {
      return;
    }

    try {
      await this.sendPasswordResetEmail(
        result.email,
        result.token,
      );
    } catch {
      this.logger.error(
        'Failed to deliver password reset email.',
      );
    }
  }

  async verifyEmail(dto: VerifyEmailDto): Promise<void> {

    await this.prisma.$transaction(async (tx) => {

      const record = await this.authTokenService.validateToken(
        dto.token,
        AuthTokenPurpose.EMAIL_VERIFICATION,
        tx,
      );

      const updated = await tx.user.updateMany({
        where: {
          id: record.userId,
          emailVerifiedAt: null,
        },
        data: {
          emailVerifiedAt: new Date(),
        },
      });

      if (updated.count !== 1) {
        throw new AppException(
          400,
          'INVALID_VERIFICATION_TOKEN',
          'Email is already verified or the token is invalid.',
        );
      }

      await this.authTokenService.consumeToken(
        record.id,
        AuthTokenPurpose.EMAIL_VERIFICATION,
        tx,
      );

      await this.authTokenService.invalidateTokens(
        record.userId,
        AuthTokenPurpose.EMAIL_VERIFICATION,
        tx,
      );

    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
  }

  async validateOAuthLogin(profile: Profile) {
    const googleId = profile.id;

    const googleEmail = profile.emails?.find(
      (email) => email.verified === true,
    )?.value;

    if (!googleId || !googleEmail) {
      throw new UnauthorizedException(
        'Verified Google account information required',
      );
    }

    const email = googleEmail.trim().toLowerCase();

    // 1. Search for an already linked Google account.
    const user = await this.prisma.user.findUnique({
      where: { googleId },
    });

    if (user) {
      if (user.status !== 'ACTIVE') {
        throw new ForbiddenException(
          'This account is suspended or banned',
        );
      }

      // Verify existing Google accounts if the email matches.
      if (!user.emailVerifiedAt && user.email === email) {
        return await this.prisma.user.update({
          where: { id: user.id },
          data: {
            emailVerifiedAt: new Date(),
          },
        });
      }

      return user;
    }

    // 2. Avoid silently linking an existing password account.
    const existingEmailUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingEmailUser) {
      throw new UnauthorizedException(
        'Account already exists. Sign in to link Google.',
      );
    }

    // 3. Create a unique username for the new account.
    let username = profile.displayName;

    while (await this.prisma.user.findUnique({
      where: { username },
    })) {
      username = profile.displayName + `_${randomUUID().slice(0, 8)}`;
    }

    console.log(`Creating new Google account with username: ${username}`);

    // 4. Create the verified Google account.
    return this.prisma.user.create({
      data: {
        googleId,
        email,
        username,
        emailVerifiedAt: new Date(),
      },
    });
  }

  async resetPassword(
    dto: ResetPasswordDto,
  ): Promise<void> {

    // Reject invalid tokens before performing expensive password hashing.
    await this.authTokenService.validateToken(
      dto.token,
      AuthTokenPurpose.PASSWORD_RESET,
      this.prisma,
    );

    const passwordHash = await argon2.hash(dto.newPassword);

    const result = await this.prisma.$transaction(async (tx) => {

      // Revalidate the token inside the transaction.
      const record = await this.authTokenService.validateToken(
        dto.token,
        AuthTokenPurpose.PASSWORD_RESET,
        tx,
      );

      const user = await tx.user.findUnique({
        where: {
          id: record.userId,
        },
        select: {
          id: true,
          email: true,
          emailVerifiedAt: true,
          passwordHash: true,
          status: true,
        },
      });

      // Only verified, active password-based accounts are eligible.
      if (
        !user ||
        !user.emailVerifiedAt ||
        !user.passwordHash ||
        user.status !== 'ACTIVE'
      ) {
        throw new AppException(
          400,
          'INVALID_RESET_TOKEN',
          'Invalid password reset token.',
        );
      }

      await tx.user.update({
        where: {
          id: user.id,
        },
        data: {
          passwordHash,
          refreshTokenHash: null,
        },
      });

      await this.authTokenService.consumeToken(
        record.id,
        AuthTokenPurpose.PASSWORD_RESET,
        tx,
      );

      await this.authTokenService.invalidateTokens(
        user.id,
        AuthTokenPurpose.PASSWORD_RESET,
        tx,
      );

      return {
        email: user.email,
      };

    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });

    // Notify the user only after the transaction commits.
    try {
      await this.sendPasswordChangedEmail(result.email);
    } catch {
      this.logger.error(
        'Failed to deliver password-change notification.',
      );
    }
  }

  async signup(dto: SignupDto) {
    const username = dto.username.trim();
    const email = dto.email.trim().toLowerCase();
    const passwordHash = await argon2.hash(dto.password);
  
    this.emailRateLimitService.check(email, 'signup', 5, 60000,);

    const result = await this.prisma.$transaction(async (tx) => {

      const user = await tx.user.create({
        data: {
          username,
          email,
          passwordHash,
          emailVerifiedAt: null,
        },
        select: {
          id: true,
          email: true,
        },
      });

      const token = await this.authTokenService.createToken(
        user.id,
        AuthTokenPurpose.EMAIL_VERIFICATION,
        tx,
      );

      return {
        email: user.email,
        token,
      };
    });

    try {
      await this.sendVerificationEmail(
        result.email,
        result.token,
      );
    } catch {
      this.logger.error(
        'Failed to deliver account verification email.',
      );
    }
  }

  async signin(dto: SigninDto) {
    const email = dto.email.trim().toLowerCase();

    this.emailRateLimitService.check(email, 'signin', 10, 60000,);

    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user || !user.passwordHash) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const validPassword = await argon2.verify(
      user.passwordHash,
      dto.password,
    );

    if (!validPassword) {
      throw new UnauthorizedException('Invalid email or password');
    }

    if (user.status !== 'ACTIVE') {
      throw new ForbiddenException('This account is suspended or banned');
    }

    if (!user.emailVerifiedAt) {
      throw new AppException(
        403,
        'EMAIL_NOT_VERIFIED',
        'Please verify your email before signing in.',
      );
    }

    const tokens = await this.generateTokens(user);
    const refreshTokenHash = await argon2.hash(tokens.refreshToken);
    const result = await this.prisma.user.updateMany({
      where: {
        id: user.id,
        passwordHash: user.passwordHash,
        status: 'ACTIVE',
        emailVerifiedAt: { not: null },
      },
      data: { refreshTokenHash },
    });

    if (result.count !== 1) {
      throw new UnauthorizedException(
        'Account credentials have changed. Please sign in again.',
      );
    }

    return tokens;
  }

  async refresh(refreshToken: unknown) {
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new UnauthorizedException('Refresh token is required');
    }

    const userId = await this.verifyRefreshToken(refreshToken);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || !user.refreshTokenHash) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const validToken = await argon2.verify(
      user.refreshTokenHash,
      refreshToken,
    );

    if (!validToken) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (user.status !== 'ACTIVE') {
      throw new ForbiddenException('This account is suspended or banned');
    }

    const tokens = await this.generateTokens(user);
    const refreshTokenHash = await argon2.hash(tokens.refreshToken);

    // Only replace the session if it has not changed since we read it.
    const result = await this.prisma.user.updateMany({
      where: {
        id: user.id,
        refreshTokenHash: user.refreshTokenHash,
      },
      data: { refreshTokenHash },
    });

    if (result.count === 0) {
      throw new UnauthorizedException('The session has already changed');
    }

    return tokens;
  }

  async logout(refreshToken: unknown, authenticatedUserId: number) {
    if (typeof refreshToken !== 'string' || !refreshToken) {
      return;
    }

    let userId: number;

    try {
      userId = await this.verifyRefreshToken(refreshToken);
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        return;
      }
      throw error;
    }

    if (userId !== authenticatedUserId) {
      return;
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || !user.refreshTokenHash) {
      return;
    }

    const validToken = await argon2.verify(
      user.refreshTokenHash,
      refreshToken,
    );

    if (!validToken) {
      return;
    }

    const ownedRooms = await this.prisma.room.findMany({
      where: {
        ownerId: user.id,
        status: {
          not: RoomStatus.CLOSED,
        },
      },
      select: {
        id: true,
      },
    });

    const roomIds = ownedRooms.map((room) => room.id);

    await this.roomLockService.runExclusiveMany(roomIds, async () => {

      const closedRoomIds = await this.prisma.$transaction(async (tx) => {

        // A stale logout must not revoke a newer login or refresh.
        const revoked = await tx.user.updateMany({
          where: {
            id: user.id,
            refreshTokenHash: user.refreshTokenHash,
          },
          data: { refreshTokenHash: null },
        });

        if (revoked.count !== 1) {
          return [];
        }

        return await this.roomStateService.closeOwnedRooms(
          user.id,
          roomIds,
          tx,
        );

      }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });

      // Publish room closure only after the transaction commits.
      for (const roomId of closedRoomIds) {
        this.roomStateService.publishRoomClosed(
          roomId,
          'HOST_LOGOUT',
        );
      }

    });
  }

  private async generateTokens(user: User) {
    // elor sets for role and R -> PLAYE'R' & N -> for ADMI'N'
    const elor = user.role === 'PLAYER' ? 'R' : 'N';
    const accessToken = await this.jwtService.signAsync(
      { sub: user.id, email: user.email, type: 'access', elor: elor },
      {
        secret: this.config.getOrThrow<string>('JWT_ACCESS_SECRET'),
        algorithm: 'HS256',
        expiresIn: '15m',
      },
    );

    const refreshToken = await this.jwtService.signAsync(
      { sub: user.id, type: 'refresh' },
      {
        secret: this.config.getOrThrow<string>('JWT_REFRESH_SECRET'),
        algorithm: 'HS256',
        expiresIn: '1d',
        // Prevent identical refresh tokens issued in the same second.
        jwtid: randomUUID(),
      },
    );

    return { accessToken, refreshToken };
  }

  private async verifyRefreshToken(refreshToken: string) {
    const secret = this.config.getOrThrow<string>('JWT_REFRESH_SECRET');
    let payload;

    try {
      payload = await this.jwtService.verifyAsync(refreshToken, {
        secret,
        algorithms: ['HS256'],
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    const userId = payload.sub;

    if (
      payload.type !== 'refresh' ||
      typeof userId !== 'number' ||
      !Number.isSafeInteger(userId) ||
      userId <= 0
    ) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    return userId;
  }

  async createSession(user: User) {
    if (user.status !== 'ACTIVE') {
      throw new ForbiddenException(
        'This account is suspended or banned',
      );
    }

    const tokens = await this.generateTokens(user);

    const refreshTokenHash = await argon2.hash(
      tokens.refreshToken,
    );

    await this.prisma.user.update({
      where: { id: user.id },
      data: { refreshTokenHash },
    });

    return tokens;
  }
}