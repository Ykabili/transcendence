import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { SocketGateway } from '../socket/socket.gateway.js';
import { MatchStatus } from '../generated/prisma/client.js';
import { AdminUsersDto } from './dto/admin-users.dto.js';
import { Prisma, UserRole, AccountStatus, } from '../generated/prisma/client.js';
import { AppException } from '../common/app.exception.js';
import { UpdateUserStatusDto } from './dto/update-user-status.dto.js';
import { AdminParagraphsDto } from './dto/admin-paragraphs.dto.js';
import { Difficulty } from '../generated/prisma/client.js';
import { CreateParagraphDto } from './dto/create-paragraph.dto.js';
import { UpdateParagraphDto } from './dto/update-paragraph.dto.js';

@Injectable()
export class AdminService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly socketGateway: SocketGateway,
    ) { }

    async getStats() {
        const [
            totalUsers,
            onlineUsers,
            activeRaces,
            completedRaces,
        ] = await Promise.all([
            this.prisma.user.count(),

            this.socketGateway.getOnlineUsersCount(),

            this.prisma.match.count({
                where: { status: MatchStatus.RACING },
            }),

            this.prisma.match.count({
                where: { status: MatchStatus.FINISHED },
            }),
        ]);

        return {
            totalUsers,
            onlineUsers,
            activeRaces,
            completedRaces,
        };
    }

    async getUsers(dto: AdminUsersDto) {
        const { page, limit } = dto;
        const search = dto.search?.trim();

        const where: Prisma.UserWhereInput = search
            ? {
                OR: [
                    {
                        username: {
                            contains: search,
                            mode: 'insensitive',
                        },
                    },
                    {
                        email: {
                            contains: search,
                            mode: 'insensitive',
                        },
                    },
                ],
            }
            : {};

        const [users, total] = await this.prisma.$transaction([
            this.prisma.user.findMany({
                where,
                skip: (page - 1) * limit,
                take: limit,
                orderBy: [
                    { createdAt: 'desc' },
                    { id: 'desc' },
                ],
                select: {
                    id: true,
                    username: true,
                    email: true,
                    avatarUrl: true,
                    role: true,
                    status: true,
                    createdAt: true,
                },
            }),

            this.prisma.user.count({ where }),
        ], {
            isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        });

        return {
            items: users.map((user) => ({
                userId: user.id,
                username: user.username,
                email: user.email,
                avatar: user.avatarUrl,
                role: user.role === UserRole.ADMIN ? 'admin' : 'user',
                isBanned: user.status === AccountStatus.BANNED,
                createdAt: user.createdAt,
            })),
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        };
    }

    async getUserDetails(userId: number) {
        const user = await this.prisma.user.findUnique({
            where: { id: userId },
            select: {
                id: true,
                username: true,
                email: true,
                avatarUrl: true,
                role: true,
                status: true,
                createdAt: true,
            },
        });

        if (!user) {
            throw new AppException(
                404,
                'USER_NOT_FOUND',
                'The requested user does not exist.',
            );
        }

        const where: Prisma.MatchParticipantWhereInput = {
            userId,
            match: {
                status: MatchStatus.FINISHED,
            },
        };

        const [aggregate, wins] = await this.prisma.$transaction([
            this.prisma.matchParticipant.aggregate({
                where,
                _avg: {
                    wpm: true,
                    accuracy: true,
                },
                _max: {
                    wpm: true,
                },
                _count: {
                    _all: true,
                },
            }),

            this.prisma.matchParticipant.count({
                where: {
                    ...where,
                    position: 1,
                },
            }),
        ], {
            isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
        });

        const totalRaces = aggregate._count._all;

        const round = (value: number | null) =>
            Math.round((value ?? 0) * 10) / 10;

        return {
            userId: user.id,
            username: user.username,
            email: user.email,
            avatar: user.avatarUrl,
            role: user.role === UserRole.ADMIN ? 'admin' : 'user',
            isBanned: user.status === AccountStatus.BANNED,
            createdAt: user.createdAt,

            stats: {
                averageWpm: round(aggregate._avg.wpm),
                bestWpm: aggregate._max.wpm ?? 0,
                averageAccuracy: round(aggregate._avg.accuracy),
                totalRaces,
                wins,
                losses: totalRaces - wins,
            },
        };
    }

    async updateUserStatus(
        userId: number,
        dto: UpdateUserStatusDto,
    ) {
        const result = await this.prisma.$transaction(async (tx) => {

            const user = await tx.user.findUnique({
                where: { id: userId },
                select: {
                    id: true,
                    role: true,
                    status: true,
                },
            });

            if (!user) {
                throw new AppException(
                    404,
                    'USER_NOT_FOUND',
                    'The requested user does not exist.',
                );
            }

            if (dto.isBanned && user.role === UserRole.ADMIN) {
                throw new AppException(
                    403,
                    'CANNOT_BAN_ADMIN',
                    'Administrators cannot be banned.',
                );
            }

            const currentlyBanned =
                user.status === AccountStatus.BANNED;

            // Avoid repeating an already applied operation.
            if (currentlyBanned === dto.isBanned) {
                return {
                    userId: user.id,
                    isBanned: currentlyBanned,
                    changed: false,
                };
            }

            await tx.user.update({
                where: { id: user.id },
                data: {
                    status: dto.isBanned
                        ? AccountStatus.BANNED
                        : AccountStatus.ACTIVE,

                    suspendedUntil: null,

                    ...(dto.isBanned
                        ? { refreshTokenHash: null }
                        : {}),
                },
            });

            return {
                userId: user.id,
                isBanned: dto.isBanned,
                changed: true,
            };

        }, {
            isolationLevel:
                Prisma.TransactionIsolationLevel.Serializable,
        });

        if (result.changed && result.isBanned) {
            this.socketGateway.disconnectUser(result.userId);
        }

        return {
            userId: result.userId,
            isBanned: result.isBanned,
        };
    }

    async getParagraphs(dto: AdminParagraphsDto) {
        const { page, limit, difficulty } = dto;

        const where: Prisma.ParagraphWhereInput = difficulty
            ? {
                difficulty: Difficulty[
                    difficulty.toUpperCase() as keyof typeof Difficulty
                ],
            }
            : {};

        const [paragraphs, total] = await this.prisma.$transaction([
            this.prisma.paragraph.findMany({
                where,
                skip: (page - 1) * limit,
                take: limit,
                orderBy: [
                    { createdAt: 'desc' },
                    { id: 'desc' },
                ],
                select: {
                    id: true,
                    text: true,
                    difficulty: true,
                    createdAt: true,
                },
            }),

            this.prisma.paragraph.count({ where }),
        ], {
            isolationLevel:
                Prisma.TransactionIsolationLevel.RepeatableRead,
        });

        return {
            items: paragraphs.map((paragraph) => ({
                paragraphId: paragraph.id,
                text: paragraph.text,
                difficulty: paragraph.difficulty.toLowerCase(),
                createdAt: paragraph.createdAt,
            })),
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
        };
    }

    async createParagraph(dto: CreateParagraphDto) {
        const paragraph = await this.prisma.paragraph.create({
            data: {
                text: dto.text,
                difficulty: Difficulty[
                    dto.difficulty.toUpperCase() as keyof typeof Difficulty
                ],
                language: 'en',
            },
            select: {
                id: true,
                text: true,
                difficulty: true,
                createdAt: true,
            },
        });

        return {
            paragraphId: paragraph.id,
            text: paragraph.text,
            difficulty: paragraph.difficulty.toLowerCase(),
            createdAt: paragraph.createdAt,
        };
    }

    async updateParagraph(
        paragraphId: number,
        dto: UpdateParagraphDto,
    ) {
        if (
            dto.text === undefined &&
            dto.difficulty === undefined
        ) {
            throw new AppException(
                400,
                'VALIDATION_ERROR',
                'At least one field must be provided.',
            );
        }

        const paragraph = await this.prisma.paragraph.update({
            where: {
                id: paragraphId,
            },
            data: {
                ...(dto.text !== undefined && {
                    text: dto.text,
                }),

                ...(dto.difficulty !== undefined && {
                    difficulty: Difficulty[
                        dto.difficulty.toUpperCase() as keyof typeof Difficulty
                    ],
                }),
            },
            select: {
                id: true,
                text: true,
                difficulty: true,
                createdAt: true,
            },
        });

        return {
            paragraphId: paragraph.id,
            text: paragraph.text,
            difficulty: paragraph.difficulty.toLowerCase(),
            createdAt: paragraph.createdAt,
        };
    }

    async deleteParagraph(paragraphId: number): Promise<void> {
        await this.prisma.paragraph.delete({
            where: {
                id: paragraphId,
            },
        });
    }
}