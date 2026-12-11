import {
  Body,
  Controller,
  Header,
  HttpCode,
  Post,
  Get,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service.js';
import { SigninDto, SignupDto } from './dto/signin.dto.js';
import { AuthGuard } from './auth.guard.js';
// import { AdminGuard } from './admin.guard.js';
import type { AuthenticatedRequest, GoogleAuthenticatedRequest } from './types.js';
import { AuthGuard as PassportAuthGuard } from '@nestjs/passport';
import { VerifyEmailDto } from './dto/verify-email.dto.js';
import { ResendVerificationDto } from './dto/resend-verification.dto.js';
import { ForgotPasswordDto } from './dto/forgot-password.dto.js';
import { ResetPasswordDto } from './dto/reset-password.dto.js';
import { Throttle, ThrottlerGuard, } from '@nestjs/throttler';
import { use } from 'passport';


@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) { }


  @Get('google')
  @UseGuards(PassportAuthGuard('google'))
  @Header('Cache-Control', 'no-store')
  async googleLogin() {
  }

  @Get('google/callback')
  @UseGuards(PassportAuthGuard('google'))
  @Header('Cache-Control', 'no-store')
  async googleCallback(
    @Req() req: GoogleAuthenticatedRequest,
    @Res() res: Response,
  ) {
    const tokens = await this.authService.createSession(req.user);

    this.setCookies(res, tokens.refreshToken);

    return res.redirect(
      303,
      `${process.env.FRONTEND_URL}/auth/google/callback`,
    );
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('signup')
  @HttpCode(201)
  @Header('Cache-Control', 'no-store')
  async signup(
    @Body() dto: SignupDto,
  ) {
    await this.authService.signup(dto);
    return {
      message: 'Check your email to verify your account.',
    };
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('verify-email')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async verifyEmail(
    @Body() dto: VerifyEmailDto,
  ) {
    await this.authService.verifyEmail(dto);

    return {
      message: 'Email verified successfully.',
    };
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @Post('resend-verification')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async resendVerification(
    @Body() dto: ResendVerificationDto,
  ) {
    await this.authService.resendVerification(dto);

    return {
      message: 'If eligible, a verification email will be sent.',
    };
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 3, ttl: 60000 } })
  @Post('forgot-password')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  async forgotPassword(
    @Body() dto: ForgotPasswordDto,
  ) {
    await this.authService.forgotPassword(dto);

    return {
      message: 'If an eligible account exists, a password reset link will be sent to your email.',
    };
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Post('reset-password')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async resetPassword(
    @Body() dto: ResetPasswordDto,
  ) {
    await this.authService.resetPassword(dto);

    return {
      message: 'Password reset successfully.',
    };
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @Post('signin')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async signin(
    @Body() dto: SigninDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tokens = await this.authService.signin(dto);
    this.setCookies(res, tokens.refreshToken);

    return {
      message: 'Signed in successfully',
      accessToken: tokens.accessToken
    };
  }

  @Post('refresh')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const tokens = await this.authService.refresh(
      req.cookies?.refresh_token,
    );
    this.setCookies(res, tokens.refreshToken);

    return {
      message: 'Session refreshed successfully',
      accessToken: tokens.accessToken
    };
  }

  @UseGuards(AuthGuard)
  @Post('logout')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async logout(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.authService.logout(
      req.cookies?.refresh_token,
      req.user.id,
    );

    res.clearCookie('access_token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/',
    });
    res.clearCookie('refresh_token', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/auth',
    });

    return { message: 'Signed out successfully' };
  }

  private setCookies(
    res: Response,
    refreshToken: string,
  ) {
    res.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 24 * 60 * 60 * 1000,
      path: '/api/auth',
    });
  }
}