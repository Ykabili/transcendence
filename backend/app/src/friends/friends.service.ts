import { HttpStatus, Injectable } from '@nestjs/common';
import { AppException } from '../common/app.exception.js';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto.js';
import { paginated, toPaginationOptions } from '../common/pagination.js';
import { Prisma, FriendshipStatus } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { FriendRequestsQueryDto } from './dto/friend-requests-query.dto.js';
import { SearchPlayersDto } from './dto/search-players.dto.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { SocketGateway } from '../socket/socket.gateway.js';
import {
  RelationshipRecord,
  toFriendRequestItem,
  toRelationshipState,
  toUserSummary,
} from './mappers/friend.mapper.js';

const SEARCH_MIN_LENGTH = 2;

@Injectable()
export class FriendsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    private readonly socketGateway: SocketGateway,
  ) { }

  async sendRequest(senderId: number, receiverUserId: number) {
    if (senderId === receiverUserId) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        'SELF_FRIEND_REQUEST',
        'You cannot send a friend request to yourself.',
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const receiver = await tx.user.findUnique({
        where: { id: receiverUserId },
        select: { id: true, role: true, status: true },
      });

      if (
        !receiver ||
        receiver.role !== 'PLAYER' ||
        receiver.status !== 'ACTIVE'
      ) {
        throw new AppException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'User not found.',
        );
      }

      const pairLowId = Math.min(senderId, receiverUserId);
      const pairHighId = Math.max(senderId, receiverUserId);

      const existing = await tx.friendship.findUnique({
        where: {
          pairLowId_pairHighId: {
            pairLowId,
            pairHighId,
          },
        },
      });

      if (existing?.status === 'ACCEPTED') {
        throw new AppException(
          HttpStatus.CONFLICT,
          'ALREADY_FRIENDS',
          'These users are already friends.',
        );
      }

      if (existing?.status === 'PENDING') {
        const isOpposingRequest =
          existing.requesterId === receiverUserId &&
          existing.addresseeId === senderId;

        throw new AppException(
          HttpStatus.CONFLICT,
          isOpposingRequest
            ? 'INCOMING_REQUEST_EXISTS'
            : 'REQUEST_ALREADY_EXISTS',
          isOpposingRequest
            ? 'This user has already sent you a friend request.'
            : 'A friend request is already pending.',
        );
      }

      if (existing?.status === 'BLOCKED') {
        throw new AppException(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          'A request cannot be sent for this relationship.',
        );
      }

      let request: {
        id: number;
        requesterId: number;
        addresseeId: number;
        createdAt: Date;
      };

      if (existing) {
        const reopened = await tx.friendship.updateMany({
          where: {
            id: existing.id,
            status: {
              in: ['DECLINED', 'CANCELLED'],
            },
          },
          data: {
            requesterId: senderId,
            addresseeId: receiverUserId,
            status: FriendshipStatus.PENDING,
            createdAt: new Date(),
            respondedAt: null,
          },
        });

        if (reopened.count !== 1) {
          throw new AppException(
            HttpStatus.CONFLICT,
            'RELATIONSHIP_CHANGED',
            'The relationship changed while sending this request.',
          );
        }

        request = await tx.friendship.findUniqueOrThrow({
          where: { id: existing.id },
          select: {
            id: true,
            requesterId: true,
            addresseeId: true,
            createdAt: true,
          },
        });
      } else {
        request = await tx.friendship.create({
          data: {
            requesterId: senderId,
            addresseeId: receiverUserId,
            pairLowId,
            pairHighId,
          },
          select: {
            id: true,
            requesterId: true,
            addresseeId: true,
            createdAt: true,
          },
        });
      }

      // Remove outdated notifications for this friendship
      await tx.notification.deleteMany({
        where: {
          type: 'FRIEND_REQUEST',
          referenceId: request.id,
        },
      });

      // Create the new notification
      await this.notificationsService
        .createFriendRequestNotification(
          senderId,
          receiverUserId,
          request.id,
          tx,
        );

      return {
        requestId: request.id,
        senderUserId: request.requesterId,
        receiverUserId: request.addresseeId,
        status: 'pending' as const,
        createdAt: request.createdAt,
      };
    });

    this.socketGateway.emitNotificationUpdated(receiverUserId);

    return result;
  }

  async listRequests(userId: number, query: FriendRequestsQueryDto) {
    const options = toPaginationOptions(query);
    const where: Prisma.FriendshipWhereInput = {
      status: 'PENDING',
      ...(query.direction === 'incoming'
        ? { addresseeId: userId }
        : { requesterId: userId }),
    };

    const [requests, total] = await this.prisma.$transaction([
      this.prisma.friendship.findMany({
        where,
        select: {
          id: true,
          requesterId: true,
          addresseeId: true,
          createdAt: true,
          requester: { select: { id: true, username: true, eloRating: true, avatarUrl: true } },
          addressee: { select: { id: true, username: true, eloRating: true, avatarUrl: true } },
        },
        skip: options.skip,
        take: options.take,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.friendship.count({ where }),
    ]);

    return paginated(
      requests.map((request) => toFriendRequestItem(request, query.direction)),
      total,
      options,
    );
  }

  async listFriends(userId: number, query: PaginationQueryDto) {
    const options = toPaginationOptions(query);
    const where: Prisma.UserWhereInput = {
      OR: [
        {
          requestedFriends: {
            some: { addresseeId: userId, status: 'ACCEPTED' },
          },
        },
        {
          receivedFriends: {
            some: { requesterId: userId, status: 'ACCEPTED' },
          },
        },
      ],
    };

    const [friends, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        select: { id: true, username: true, eloRating: true, avatarUrl: true},
        skip: options.skip,
        take: options.take,
        orderBy: { username: 'asc' },
      }),
      this.prisma.user.count({ where }),
    ]);

    return paginated(friends.map(toUserSummary), total, options);
  }

  async searchPlayers(userId: number, query: SearchPlayersDto) {
    const search = query.username.trim();
    if (search.length < SEARCH_MIN_LENGTH) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'Search must contain at least 2 characters.',
      );
    }

    const options = toPaginationOptions(query);
    const where: Prisma.UserWhereInput = {
      id: { not: userId },
      role: 'PLAYER',
      status: 'ACTIVE',
      username: { contains: search, mode: 'insensitive' },
      AND: [
        { requestedFriends: { none: { addresseeId: userId, status: 'BLOCKED' } } },
        { receivedFriends: { none: { requesterId: userId, status: 'BLOCKED' } } },
      ],
    };

    const result = await this.prisma.$transaction(async (tx) => {
      const [users, total] = await Promise.all([
        tx.user.findMany({
          where,
          select: { id: true, username: true, eloRating: true, avatarUrl: true },
          skip: options.skip,
          take: options.take,
          orderBy: { username: 'asc' },
        }),
        tx.user.count({ where }),
      ]);

      const relationships = users.length
        ? await tx.friendship.findMany({
          where: {
            OR: [
              { requesterId: userId, addresseeId: { in: users.map((u) => u.id) } },
              { addresseeId: userId, requesterId: { in: users.map((u) => u.id) } },
            ],
          },
          select: { id: true, requesterId: true, addresseeId: true, status: true },
        })
        : [];

      return { users, total, relationships };
    });

    const data = result.users.map((user) => {
      const relationships = result.relationships as RelationshipRecord[];
      const relationship = toRelationshipState(userId, user.id, relationships);
      const outgoingRequestId = relationships.find(
        (item) =>
          item.requesterId === userId &&
          item.addresseeId === user.id &&
          item.status === 'PENDING',
      )?.id;

      return {
        ...toUserSummary(user),
        relationship,
        ...(relationship === 'outgoing_pending' && outgoingRequestId !== undefined
          ? { requestId: outgoingRequestId }
          : {}),
      };
    });

    return paginated(data, result.total, options);
  }

  async acceptRequest(userId: number, requestId: number) {
    return this.resolveRequest(userId, requestId, 'ACCEPTED');
  }

  async declineRequest(userId: number, requestId: number) {
    await this.resolveRequest(userId, requestId, 'DECLINED');
    return { requestId, status: 'declined' as const };
  }

  async cancelRequest(userId: number, requestId: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      const request = await tx.friendship.findUnique({
        where: { id: requestId },
        select: {
          requesterId: true,
          addresseeId: true,
          status: true,
        },
      });

      if (!request) {
        throw new AppException(
          HttpStatus.NOT_FOUND,
          'NOT_FOUND',
          'Friend request not found',
        );
      }

      if (request.requesterId !== userId) {
        throw new AppException(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          'Only the sender can cancel this request',
        );
      }

      if (request.status !== 'PENDING') {
        throw new AppException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          'Only pending friend requests can be cancelled',
        );
      }

      const updated = await tx.friendship.updateMany({
        where: {
          id: requestId,
          requesterId: userId,
          status: 'PENDING',
        },
        data: {
          status: FriendshipStatus.CANCELLED,
          respondedAt: new Date(),
        },
      });

      if (updated.count !== 1) {
        throw new AppException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          'Only pending friend requests can be cancelled',
        );
      }

      await tx.notification.deleteMany({
        where: {
          type: 'FRIEND_REQUEST',
          referenceId: requestId,
          senderId: userId,
          recipientId: request.addresseeId,
        },
      });

      return {
        requestId,
        status: 'CANCELLED' as const,
        recipientId: request.addresseeId,
      };
    });

    this.socketGateway.emitNotificationUpdated(result.recipientId);

    return {
      requestId: result.requestId,
      status: result.status,
    };
  }

  async removeFriend(userId: number, otherUserId: number): Promise<void> {
    if (userId === otherUserId) {
      throw new AppException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        'You cannot remove yourself as a friend.',
      );
    }

    const pairLowId = Math.min(userId, otherUserId);
    const pairHighId = Math.max(userId, otherUserId);
    const result = await this.prisma.friendship.deleteMany({
      where: {
        pairLowId,
        pairHighId,
        status: 'ACCEPTED',
      },
    });
    if (result.count === 0) {
      throw new AppException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Friend not found.');
    }
  }

  private async resolveRequest(
    userId: number,
    requestId: number,
    status: 'ACCEPTED' | 'DECLINED',
  ) {
    const result = await this.prisma.$transaction(async (tx) => {
      const request = await tx.friendship.findUnique({
        where: { id: requestId },
        select: {
          id: true,
          requesterId: true,
          addresseeId: true,
          status: true,
        },
      });
      if (!request) {
        throw new AppException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Request not found.');
      }
      if (request.addresseeId !== userId) {
        throw new AppException(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          'Only the recipient can resolve this request.',
        );
      }
      if (request.status !== 'PENDING') {
        throw new AppException(
          HttpStatus.CONFLICT,
          'REQUEST_ALREADY_RESOLVED',
          'This friend request is no longer pending.',
        );
      }

      const updated = await tx.friendship.updateMany({
        where: { id: requestId, addresseeId: userId, status: 'PENDING' },
        data: { status, respondedAt: new Date() },
      });
      if (updated.count !== 1) {
        throw new AppException(
          HttpStatus.CONFLICT,
          'REQUEST_ALREADY_RESOLVED',
          'This friend request is no longer pending.',
        );
      }

      await tx.notification.deleteMany({
        where: {
          type: 'FRIEND_REQUEST',
          referenceId: requestId,
          recipientId: userId,
        },
      });

      return {
        requestId,
        status: status.toLowerCase() as 'accepted' | 'declined',
        ...(status === 'ACCEPTED' ? { friendUserId: request.requesterId } : {}),
      };
    });

    this.socketGateway.emitNotificationUpdated(userId);

    return result;
  }
}
