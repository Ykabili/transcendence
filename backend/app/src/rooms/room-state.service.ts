import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { Prisma, RoomStatus } from '../generated/prisma/client.js';
import { AppException } from '../common/app.exception.js';

@Injectable()
export class RoomStateService {
    constructor(
        private readonly prisma: PrismaService,
    ) { }

    private readonly logger = new Logger(RoomStateService.name);

    private roomClosedPublisher?: (
        roomId: number,
        reason: 'HOST_LEFT' | 'HOST_LOGOUT',
    ) => void;

    registerRoomClosedPublisher(
        publisher: (
            roomId: number,
            reason: 'HOST_LEFT' | 'HOST_LOGOUT',
        ) => void,
    ): void {
        this.roomClosedPublisher = publisher;
    }

    publishRoomClosed(
        roomId: number,
        reason: 'HOST_LEFT' | 'HOST_LOGOUT',
    ): void {
        try {
            if (!this.roomClosedPublisher) {
                this.logger.warn('Room closure publisher is not registered.');
                return;
            }

            this.roomClosedPublisher(roomId, reason);
        } catch (error) {
            this.logger.error(
                `Failed to publish closure for room:${roomId}`,
                error,
            );
        }
    }

    async closeOwnedRooms(
        userId: number,
        roomIds: number[],
        tx: Prisma.TransactionClient,
    ): Promise<number[]> {

        const rooms = await tx.room.findMany({
            where: {
                id: { in: roomIds },
                ownerId: userId,
                status: {
                    not: RoomStatus.CLOSED,
                },
            },
            select: {
                id: true,
            },
        });

        const closedRoomIds: number[] = [];

        for (const room of rooms) {
            const updated = await tx.room.updateMany({
                where: {
                    id: room.id,
                    ownerId: userId,
                    status: {
                        not: RoomStatus.CLOSED,
                    },
                },
                data: {
                    status: RoomStatus.CLOSED,
                },
            });

            if (updated.count !== 1)
                continue;

            await tx.roomParticipant.deleteMany({
                where: {
                    roomId: room.id,
                },
            });

            closedRoomIds.push(room.id);
        }

        return closedRoomIds;
    }

    canStart(
        status: RoomStatus,
        participants: { isReady: boolean }[],
    ): boolean {
        return (
            status === RoomStatus.WAITING &&
            participants.length >= 2 &&
            participants.every(participant => participant.isReady)
        );
    }

    async findOne(id: number, tx: Prisma.TransactionClient = this.prisma) {
        const room = await tx.room.findUnique({
            where: { id },
            include: {
                participants: {
                    where: {
                        leftAt: null,
                    },
                    select: {
                        isReady: true,
                        user: {
                            select: {
                                id: true,
                                username: true,
                                eloRating: true,
                                avatarUrl: true,
                            },
                        },
                    },
                },
            },
        });

        if (!room) {
            throw new AppException(404, 'ROOM_NOT_FOUND', `Room not found.`);
        }

        return {
            roomId: room.id,
            roomCode: room.roomCode,
            ownerId: room.ownerId,
            status: room.status,
            config: {
                paragraphMode: room.paragraphMode,
                difficulty: room.difficulty,
                paragraph: room.customParagraph ?? '',
                maxTime: room.maxTime,
                maxPlayers: room.maxPlayers,
            },
            players: room.participants.map((participant) => ({
                id: participant.user.id,
                name: participant.user.username,
                eloRating: participant.user.eloRating,
                avatarUrl: participant.user.avatarUrl,
                isReady: participant.isReady,
            })),
            currentMatchId: room.currentMatchId,
        };
    }


    async getSubscriptionState(roomId: number, userId: number) {
        const room = await this.findOne(roomId);

        if (room.status === 'CLOSED') {
            throw new AppException(409, 'ROOM_CLOSED', `Room is closed.`);
        }

        const isMember = room.players.some(
            player => player.id === userId,
        );

        if (!isMember) {
            throw new AppException(403, 'NOT_A_MEMBER', `You are not in this room.`);
        }

        return room;
    }

}