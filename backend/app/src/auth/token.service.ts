import {
    Injectable,
    HttpStatus,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { AppException } from '../common/app.exception.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { AuthenticatedUser } from './types.js';

@Injectable()
export class TokenService {
    constructor(
        private readonly jwtService: JwtService,
        private readonly prisma: PrismaService,
    ) { }

    async verifyAccessToken(token: unknown): Promise<AuthenticatedUser> {
        if (!token || typeof token !== 'string') {
            throw new AppException(
                HttpStatus.UNAUTHORIZED,
                'TOKEN_MISSING',
                'Access token required',
            );
        }

        let payload;

        try {
            payload = await this.jwtService.verifyAsync(
                token,
                {
                    secret: process.env.JWT_ACCESS_SECRET!,
                    algorithms: ['HS256'],
                },
            );
        } catch {
            throw new AppException(
                HttpStatus.UNAUTHORIZED,
                'TOKEN_INVALID',
                'Invalid or expired access token',
            );
        }

        if (
            payload.type !== 'access' ||
            !Number.isSafeInteger(payload.sub) ||
            payload.sub <= 0 ||
            !Number.isSafeInteger(payload.exp) ||
            payload.exp <= 0 ||
            typeof payload.elor !== 'string'
        ) {
            throw new AppException(
                HttpStatus.UNAUTHORIZED,
                'TOKEN_PAYLOAD_INVALID',
                'Invalid access token payload',
            );
        }

        const user = await this.prisma.user.findUnique({
            where: {
                id: payload.sub,
            },
            select: {
                id: true,
                status: true,
                role: true,
            },
        });

        if (!user) {
            throw new AppException(
                HttpStatus.UNAUTHORIZED,
                'USER_NOT_FOUND',
                'User no longer exists',
            );
        }

        if (user.status !== 'ACTIVE') {
            throw new AppException(
                HttpStatus.FORBIDDEN,
                'ACCOUNT_RESTRICTED',
                'Account is not active',
            );
        }

        return {
            id: user.id,
            elor: user.role === 'ADMIN' ? 'N' : 'R',
            exp: payload.exp,
        };
    }
}