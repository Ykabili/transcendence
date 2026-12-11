import { Injectable, HttpStatus } from '@nestjs/common';
import { CreateRoomDto } from './dto/create-room.dto.js';
import { playerStatusDto, RoomCodeDto, UpdateRoomDto } from './dto/update-room.dto.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  MatchStatus,
  ParagraphMode,
  RoomStatus,
} from '../generated/prisma/enums.js';
import { AppException } from '../common/app.exception.js';
import { Prisma } from '../generated/prisma/client.js';
import { SocketGateway } from '../socket/socket.gateway.js';
import { RoomStateService } from './room-state.service.js';
import { MatchGateway } from '../socket/match.gateway.js';
import { RoomLockService } from './room-lock.service.js';

@Injectable()
export class RoomsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly socketGateway: SocketGateway,
    private readonly roomStateService: RoomStateService,
    private readonly matchGateway: MatchGateway,
    private readonly roomLockService: RoomLockService,
  ) { }

  // Create a new room

  async create(createRoomDto: CreateRoomDto, id: number) {
    const result = await this.prisma.$transaction(async (tx) => {

      let roomCode = generateRoomCode();

      while (await tx.room.findUnique({
        where: { roomCode },
      })) {
        roomCode = generateRoomCode();
      }

      const existingParticipant = await tx.roomParticipant.findFirst({
        where: {
          userId: id,
          room: {
            status: {
              not: RoomStatus.CLOSED,
            },
          },
        },
      });

      if (existingParticipant) {
        throw new AppException(400, 'ALREADY_IN_ROOM', `User is already in a room.`);
      }

      const room = await tx.room.create({
        data: {
          roomCode,
          ownerId: id,
          difficulty: createRoomDto.difficulty,
          paragraphMode: createRoomDto.paragraphMode,
          maxTime: createRoomDto.maxTime,
          maxPlayers: createRoomDto.maxPlayers,
          customParagraph: createRoomDto.paragraph || generateRandomParagraph(createRoomDto.difficulty),
          status: RoomStatus.WAITING,
        },
      });

      await tx.roomParticipant.create({
        data: {
          roomId: room.id,
          userId: id,
          isReady: false,
        },
      });

      return await this.findOne(room.id, tx);

    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });

    await this.roomLockService.runExclusive(result.roomId, async () => {
      await this.socketGateway.emitRoomState(result.roomId);
    });

    return result;
  }

  // Find a room by its ID and return its details

  async findOne(id: number, tx: Prisma.TransactionClient = this.prisma) {
    return await this.roomStateService.findOne(id, tx);
  }

  // Join a room by its code and add the user as a participant

  async join(
    updateRoomDto: RoomCodeDto,
    userId: number,
    tx?: Prisma.TransactionClient,
  ): Promise<Awaited<ReturnType<RoomsService['findOne']>>> {

    if (!tx) {
      const room = await this.prisma.room.findUnique({
        where: { roomCode: updateRoomDto.roomCode },
        select: {
          id: true,
        },
      });

      if (!room) {
        throw new AppException(404, 'ROOM_NOT_FOUND', `Room not found.`);
      }

      return await this.roomLockService.runExclusive(room.id, async () => {

        const result = await this.prisma.$transaction(
          (tx) => this.join(updateRoomDto, userId, tx),
          {
            isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
          },
        );

        await this.socketGateway.emitRoomState(result.roomId);

        return result;

      });
    }

    const room = await tx.room.findUnique({
      where: { roomCode: updateRoomDto.roomCode },
    });

    if (!room) {
      throw new AppException(404, 'ROOM_NOT_FOUND', `Room not found.`);
    }

    if (room.status !== RoomStatus.WAITING) {
      throw new AppException(400, 'ROOM_NOT_JOINABLE', `Room is not accepting players.`);
    }

    if (room.maxPlayers <= await tx.roomParticipant.count({
      where: { roomId: room.id },
    })) {
      throw new AppException(400, 'ROOM_FULL', `Room is full.`);
    }

    const existingParticipant = await tx.roomParticipant.findUnique({
      where: {
        roomId_userId: {
          roomId: room.id,
          userId: userId,
        },
      },
    });

    const participantInAnotherRoom = await tx.roomParticipant.findFirst({
      where: {
        userId: userId,
        room: {
          status: {
            not: RoomStatus.CLOSED,
          },
        },
      },
    });

    if (existingParticipant || participantInAnotherRoom) {
      throw new AppException(400, 'ALREADY_JOINED', `User is already in a room.`);
    }

    await tx.roomParticipant.create({
      data: {
        roomId: room.id,
        userId: userId,
        isReady: false,
      },
    });

    return await this.findOne(room.id, tx);
  }

  // Invite a player to a room

  async invitePlayer(
    senderId: number,
    roomId: number,
    receiverUserId: number,
  ) {
    if (senderId === receiverUserId) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        'SELF_ROOM_INVITE',
        'You cannot invite yourself.',
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const room = await tx.room.findUnique({
        where: { id: roomId },
        select: {
          id: true,
          ownerId: true,
          status: true,
          maxPlayers: true,
          participants: {
            select: {
              userId: true,
            },
          },
        },
      });

      if (!room) {
        throw new AppException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Room not found.',
        );
      }

      if (room.status !== 'WAITING') {
        throw new AppException(
          HttpStatus.CONFLICT,
          'ROOM_NOT_AVAILABLE',
          'The room is not accepting players.',
        );
      }

      if (room.participants.length >= room.maxPlayers) {
        throw new AppException(
          HttpStatus.CONFLICT,
          'ROOM_FULL',
          'The room is full.',
        );
      }

      if (
        room.participants.some(
          participant => participant.userId === receiverUserId,
        )
      ) {
        throw new AppException(
          HttpStatus.CONFLICT,
          'ALREADY_IN_ROOM',
          'This player is already in the room.',
        );
      }

      const receiver = await tx.user.findUnique({
        where: {
          id: receiverUserId,
        },
        select: {
          id: true,
          role: true,
          status: true,
        },
      });

      if (
        !receiver ||
        receiver.role !== 'PLAYER' ||
        receiver.status !== 'ACTIVE'
      ) {
        throw new AppException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Player not found.',
        );
      }

      const pairLowId = Math.min(senderId, receiverUserId);
      const pairHighId = Math.max(senderId, receiverUserId);

      const friendship = await tx.friendship.findUnique({
        where: {
          pairLowId_pairHighId: {
            pairLowId,
            pairHighId,
          },
        },
      });

      if (!friendship || friendship.status !== 'ACCEPTED') {
        throw new AppException(
          HttpStatus.FORBIDDEN,
          'NOT_FRIENDS',
          'You can only invite your friends.',
        );
      }

      const existingInvite = await tx.notification.findFirst({
        where: {
          roomId,
          recipientId: receiverUserId,
          type: 'ROOM_INVITE',
          status: 'PENDING',
        },
      });

      if (existingInvite) {
        throw new AppException(
          HttpStatus.CONFLICT,
          'INVITE_ALREADY_EXISTS',
          'A pending invitation already exists.',
        );
      }

      const notification = await tx.notification.create({
        data: {
          senderId,
          recipientId: receiverUserId,
          roomId,
          type: 'ROOM_INVITE',
          status: 'PENDING',
        },
      });

      return {
        notificationId: notification.id,
        roomId,
        receiverUserId,
        status: notification.status,
      };
    });

    this.socketGateway.emitNotificationUpdated(receiverUserId);

    return result;
  }

  // Edit room details if the user is the owner of the room

  async edit(id: number, updateRoomDto: UpdateRoomDto, userId: number) {
    return await this.roomLockService.runExclusive(id, async () => {

      const room = await this.prisma.room.findUnique({
        where: { id: id },
      });

      if (!room) {
        throw new AppException(404, 'ROOM_NOT_FOUND', `Room not found.`);
      }

      if (room.ownerId !== userId) {
        throw new AppException(403, 'FORBIDDEN', `User is not the owner of the room.`);
      }

      if (room.status !== RoomStatus.WAITING) {
        throw new AppException(
          409,
          'ROOM_NOT_EDITABLE',
          `Room configuration can only be changed while waiting.`,
        );
      }

      if (updateRoomDto.maxPlayers !== undefined) {
        const participantCount = await this.prisma.roomParticipant.count({
          where: {
            roomId: room.id,
          },
        });

        if (updateRoomDto.maxPlayers < participantCount) {
          throw new AppException(
            409,
            'INVALID_ROOM_CAPACITY',
            `Maximum players cannot be lower than the current participant count.`,
          );
        }
      }

      const updatedRoom = await this.prisma.room.update({
        where: { id: room.id },
        data: {
          difficulty: updateRoomDto?.difficulty,
          paragraphMode: updateRoomDto.paragraphMode,
          maxTime: updateRoomDto.maxTime,
          maxPlayers: updateRoomDto.maxPlayers,
          customParagraph: updateRoomDto.paragraph,
        },
      });

      await this.socketGateway.emitRoomState(updatedRoom.id);

      return await this.findOne(updatedRoom.id);

    });
  }

  // Mark a participant as ready or not ready in a room

  async ready(playerStatusDto: playerStatusDto, id: number, userId: number) {
    return await this.roomLockService.runExclusive(id, async () => {

      const room = await this.prisma.room.findUnique({
        where: { id },
      });

      if (!room) {
        throw new AppException(404, 'ROOM_NOT_FOUND', `Room not found.`);
      }

      if (room.status !== RoomStatus.WAITING) {
        throw new AppException(
          409,
          'ROOM_NOT_WAITING',
          `Readiness can only be changed while waiting.`,
        );
      }

      const participant = await this.prisma.roomParticipant.findUnique({
        where: {
          roomId_userId: {
            roomId: id,
            userId: userId,
          },
        },
      });

      if (!participant) {
        throw new AppException(404, 'PARTICIPANT_NOT_FOUND', `Participant not found in the room.`);
      }

      const updatedParticipant = await this.prisma.roomParticipant.update({
        where: {
          roomId_userId: {
            roomId: id,
            userId: userId,
          },
        },
        data: {
          isReady: playerStatusDto.isReady === 'true',
        },
      });

      const participants = await this.prisma.roomParticipant.findMany({
        where: {
          roomId: room.id,
        },
        select: {
          isReady: true,
        },
      });

      const canStart = this.roomStateService.canStart(
        room.status,
        participants,
      );

      await this.socketGateway.emitRoomState(room.id);

      return {
        roomId: room.id,
        playerId: updatedParticipant.userId,
        isReady: updatedParticipant.isReady,
        canStart,
      };

    });
  }

  // Remove a participant from a room and close the room if the owner leaves

  async leave(id: number, userId: number) {
    return await this.roomLockService.runExclusive(id, async () => {

      const result = await this.prisma.$transaction(async (tx) => {

        const room = await tx.room.findUnique({
          where: { id },
        });

        if (!room) {
          throw new AppException(404, 'ROOM_NOT_FOUND', `Room not found.`);
        }

        const participant = await tx.roomParticipant.findUnique({
          where: {
            roomId_userId: {
              roomId: id,
              userId: userId,
            },
          },
        });

        if (!participant) {
          throw new AppException(404, 'PARTICIPANT_NOT_FOUND', `Participant not found in the room.`);
        }

        const roomOwner = room.ownerId === userId;

        await tx.roomParticipant.delete({
          where: {
            roomId_userId: {
              roomId: id,
              userId: userId,
            },
          },
        });

        if (roomOwner) {
          await tx.room.update({
            where: { id },
            data: {
              status: RoomStatus.CLOSED,
            },
          });

          await tx.roomParticipant.deleteMany({
            where: { roomId: id },
          });
        }

        return {
          roomId: room.id,
          "left": true,
          "roomclose": roomOwner,
        };

      }, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });

      if (result.roomclose) {
        this.socketGateway.emitRoomClosed(id, 'HOST_LEFT');
      } else {
        const removed = await this.socketGateway.removePlayerFromRoom(
          id,
          userId,
        );

        if (removed) {
          await this.socketGateway.emitRoomState(id);
        }
      }

      return result;

    });
  }

  // Get the active room for the current user

  async getMyActiveRoom(userId: number) {
    const participant = await this.prisma.roomParticipant.findFirst({
      where: {
        userId,
        room: {
          status: { not: 'CLOSED' },
        },
      },
      select: {
        roomId: true,
      },
    });

    return {
      roomId: participant?.roomId ?? null,
    };
  }

  // Start the game in a room if the user is the owner and all participants are ready

  async start(id: number, userId: number) {

    return await this.roomLockService.runExclusive(id, async () => {

      const result = await this.prisma.$transaction(async (tx) => {
        const room = await tx.room.findUnique({ where: { id } });
        if (!room) {
          throw new AppException(404, 'ROOM_NOT_FOUND', 'Room not found.');
        }
        if (room.ownerId !== userId) {
          throw new AppException(403, 'NOT_ROOM_OWNER', 'Only the room owner can start a match.');
        }
        if (room.status !== RoomStatus.WAITING) {
          throw new AppException(409, 'ROOM_NOT_WAITING', 'The room is not waiting for a match.');
        }

        const unfinishedMatch = await tx.match.findFirst({
          where: {
            roomId: id,
            status: { in: [MatchStatus.STARTING, MatchStatus.RACING] },
          },
          select: { id: true },
        });
        if (unfinishedMatch) {
          throw new AppException(409, 'ROOM_NOT_WAITING', 'The room already has an unfinished match.');
        }

        const participants = await tx.roomParticipant.findMany({
          where: { roomId: id, leftAt: null },
          orderBy: { joinedAt: 'asc' },
          select: {
            userId: true,
            isReady: true,
            user: { select: { username: true } },
          },
        });
        if (participants.length < 2) {
          throw new AppException(409, 'NOT_ENOUGH_PLAYERS', 'At least two active players are required.');
        }
        if (!this.roomStateService.canStart(room.status, participants)) {
          throw new AppException(409, 'PLAYERS_NOT_READY', 'All active players must be ready.');
        }

        let paragraphId: number | null = null;
        let paragraphText: string;
        if (room.paragraphMode === ParagraphMode.CUSTOM) {
          if (!room.customParagraph?.trim()) {
            throw new AppException(400, 'INVALID_CONFIG', 'The room has no custom paragraph.');
          }
          paragraphText = room.customParagraph;
        } else {
          if (!room.difficulty) {
            throw new AppException(409, 'NO_PARAGRAPH_AVAILABLE', 'No paragraph is available for this room.');
          }
          const paragraphs = await tx.paragraph.findMany({
            where: { difficulty: room.difficulty },
            select: { id: true, text: true },
          });
          if (paragraphs.length === 0) {
            throw new AppException(409, 'NO_PARAGRAPH_AVAILABLE', 'No paragraph is available for this room.');
          }
          const paragraph = paragraphs[Math.floor(Math.random() * paragraphs.length)];
          paragraphId = paragraph.id;
          paragraphText = paragraph.text;
        }

        const match = await tx.match.create({
        data: {
          roomId: id,
          paragraphId,
          paragraphText,
          maxTime: room.maxTime,
          startedAt: new Date(Date.now() + 3000),
          status: MatchStatus.STARTING,
          participants: {
            create: participants.map(({ userId: participantId }) => ({
              userId: participantId,
            })),
          },
        },
        select: { id: true },
       });

        // The conditional transition makes concurrent start requests single-winner.
        const transition = await tx.room.updateMany({
          where: { id, status: RoomStatus.WAITING },
          data: { status: RoomStatus.STARTING, currentMatchId: match.id },
        });
        if (transition.count !== 1) {
          throw new AppException(409, 'ROOM_NOT_WAITING', 'The room is not waiting for a match.');
        }

        return {
          matchId: match.id,
          roomId: id,
          status: 'starting' as const,
          paragraph: { paragraphId, text: paragraphText },
          maxTime: room.maxTime,
          players: participants.map((participant) => ({
            id: participant.userId,
            name: participant.user.username,
          })),
        };
        }, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });

      await this.socketGateway.emitRoomState(result.roomId);

      await this.socketGateway.emitRoomStarted(
        result.roomId,
        result.matchId,
      );

    await this.matchGateway.publishMatchStarting(
      result.roomId,
      result.matchId,
      result.players.map((player) => player.id),
    );

      return result;

    });
  }
}


function generateRoomCode() {
  let roomCode = Math.random().toString(36).substring(2, 8).toUpperCase();
  return roomCode;
}

function generateRandomParagraph(difficulty: string): any {
  switch (difficulty) {
    case 'EASY':
      return 'The quick brown fox jumps over the lazy dog.';
    case 'MEDIUM':
      return 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.';
    case 'HARD':
      return 'In a village of La Mancha, the name of which I have no desire to call to mind, there lived not long since one of those gentlemen that keep a lance in the lance-rack, an old buckler, a lean hack, and a greyhound for coursing.';
    default:
      return 'The quick brown fox jumps over the lazy dog.';
  }
}
