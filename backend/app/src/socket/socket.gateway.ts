import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
  Ack,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { TokenService } from '../auth/token.service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { AuthenticationTimers } from '../auth/types.js';
import { RoomStateService } from '../rooms/room-state.service.js';
import { AppException } from '../common/app.exception.js';
import { RoomLockService } from '../rooms/room-lock.service.js';
type RoomSubscriptionAck =
  | { ok: true }
  | { ok: false; code: string; message: string };

@WebSocketGateway({
  cors: {
    origin: 'http://localhost:5173',
    credentials: true,
  },
})
export class SocketGateway implements
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(SocketGateway.name);
  private readonly expirationTimers = new Map<string, AuthenticationTimers>();
  private readonly warningBeforeExpiration = 60_000;

  private clearExpiration(socketId: string): void {
    const timers = this.expirationTimers.get(socketId);

    if (!timers)
      return;

    if (timers.warning !== undefined)
      clearTimeout(timers.warning);

    clearTimeout(timers.expiration);

    this.expirationTimers.delete(socketId);
  }

  private scheduleExpiration(client: Socket): void {
    this.clearExpiration(client.id);

    const user: AuthenticatedUser = client.data.user;

    const remainingTime = user.exp * 1000 - Date.now();

    if (remainingTime <= 0) {
      client.emit('auth:expired');
      client.disconnect();
      return;
    }

    const warningTime = remainingTime - this.warningBeforeExpiration;

    const expiration = setTimeout(() => {
      client.emit('auth:expired');
      client.disconnect();
    }, remainingTime);

    let warning: ReturnType<typeof setTimeout> | undefined;

    if (warningTime > 0) {
      warning = setTimeout(() => {
        client.emit('auth:expiring', {
          expiresAt: user.exp,
        });
      }, warningTime);
    } else {
      client.emit('auth:expiring', {
        expiresAt: user.exp,
      });
    }

    this.expirationTimers.set(client.id, {
      warning,
      expiration,
    });
  }

  private emitRoomError(
    client: Socket,
    code: string,
    message: string,
    roomId?: number,
  ): RoomSubscriptionAck {
    const error = {
      ...(roomId !== undefined ? { roomId } : {}),
      code,
      message,
    };

    client.emit('room:error', error);

    return {
      ok: false,
      code,
      message,
    };
  }

  private async getAuthorizedRoomSockets(
    roomId: number,
    playerIds: number[],
  ) {
    const roomName = `room:${roomId}`;

    const allowedUsers = new Set(playerIds);

    const sockets = await this.server
      .in(roomName)
      .fetchSockets();

    const authorizedSockets: typeof sockets = [];

    for (const socket of sockets) {
      const user = socket.data.user as AuthenticatedUser | undefined;

      if (
        !user ||
        user.exp * 1000 <= Date.now() ||
        !allowedUsers.has(user.id)
      ) {
        await socket.leave(roomName);
        continue;
      }

      authorizedSockets.push(socket);
    }

    return authorizedSockets;
  }

  constructor(
    private readonly tokenService: TokenService,
    private readonly roomStateService: RoomStateService,
    private readonly roomLockService: RoomLockService,
  ) { }

  afterInit(server: Server): void {
    server.use(async (client, next) => {
      console.log("Handshake received");

      try {
        const token = client.handshake.auth?.token;

        console.log("Has token:", Boolean(token));

        client.data.user =
          await this.tokenService.verifyAccessToken(token);

        console.log("Authentication successful");

        next();
      } catch (error) {
        console.error("Authentication failed:", error);
        next(new Error('Unauthorized'));
      }
    });

    this.roomStateService.registerRoomClosedPublisher(
      (roomId, reason) => {
        this.emitRoomClosed(roomId, reason);
      },
    );

    this.logger.log('WebSocket server initialized');
  }

  async handleConnection(client: Socket): Promise<void> {
    this.scheduleExpiration(client);

    if (!client.connected)
      return;

    const user: AuthenticatedUser = client.data.user;

    await client.join(`user:${user.id}`);

    this.logger.log(
      `User ${user.id} connected | Socket: ${client.id}`,
    );
  }

  handleDisconnect(client: Socket): void {
    this.clearExpiration(client.id);

    const user: AuthenticatedUser = client.data.user;

    this.logger.log(
      `User ${user.id} disconnected | Socket: ${client.id}`,
    );
  }

  emitNotificationUpdated(userId: number): void {
    this.server.to(`user:${userId}`).emit('notification:updated');
  }

  async emitRoomState(roomId: number): Promise<void> {
    try {
      const room = await this.roomStateService.findOne(roomId);

      if (room.status === 'CLOSED')
        return;

      const sockets = await this.getAuthorizedRoomSockets(
        roomId,
        room.players.map((player) => player.id),
      );

      for (const socket of sockets) {
        const user = socket.data.user as AuthenticatedUser;

        if (user.exp * 1000 <= Date.now())
          continue;

        socket.emit('room:state', room);
      }

    } catch (error) {
      this.logger.error(
        `Failed to broadcast state for room:${roomId}`,
        error,
      );
    }
  }

  async removePlayerFromRoom(
    roomId: number,
    userId: number,
  ): Promise<boolean> {
    try {
      this.server
        .in(`user:${userId}`)
        .socketsLeave(`room:${roomId}`);

      return true;
    } catch (error) {
      this.logger.error(
        `Failed to remove user:${userId} from room:${roomId}`,
        error,
      );

      return false;
    }
  }

  emitRoomClosed(
    roomId: number,
    reason: 'HOST_LEFT' | 'HOST_LOGOUT',
  ): void {
    try {
      const roomName = `room:${roomId}`;

      this.server.to(roomName).emit('room:closed', {
        roomId,
        reason,
      });

      this.server.in(roomName).socketsLeave(roomName);

      this.logger.log(`Room ${roomId} closed: ${reason}`);
    } catch (error) {
      this.logger.error(
        `Failed to publish closure for room:${roomId}`,
        error,
      );
    }
  }

  async emitRoomStarted(
    roomId: number,
    matchId: number,
  ): Promise<void> {
    try {
      const room = await this.roomStateService.findOne(roomId);

      if (
        room.status !== 'STARTING' ||
        room.currentMatchId !== matchId
      ) {
        return;
      }

      const sockets = await this.getAuthorizedRoomSockets(
        roomId,
        room.players.map((player) => player.id),
      );

      for (const socket of sockets) {
        const user = socket.data.user as AuthenticatedUser;

        if (user.exp * 1000 <= Date.now())
          continue;

        socket.emit('room:started', {
          roomId,
          matchId,
        });
      }

      this.logger.log(
        `Room ${roomId} started match ${matchId}`,
      );

    } catch (error) {
      this.logger.error(
        `Failed to publish start for room:${roomId}`,
        error,
      );
    }
  }

  async getOnlineUsersCount(): Promise<number> {
    const sockets = await this.server.fetchSockets();

    const userIds = new Set<number>();

    for (const socket of sockets) {
      const user = socket.data.user as AuthenticatedUser | undefined;

      if (user && user.exp * 1000 > Date.now()) {
        userIds.add(user.id);
      }
    }

    return userIds.size;
  }

  disconnectUser(userId: number): void {
    this.server
      .in(`user:${userId}`)
      .disconnectSockets(true);
  }

  @SubscribeMessage('room:subscribe')
  async subscribeToRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: number },
    @Ack() ack?: (response: RoomSubscriptionAck) => void,
  ): Promise<void> {
    const user: AuthenticatedUser = client.data.user;

    if (!user || user.exp * 1000 <= Date.now()) {
      const error = this.emitRoomError(
        client,
        'UNAUTHORIZED',
        'Invalid or expired authentication.',
      );

      ack?.(error);
      return;
    }

    if (!Number.isSafeInteger(data?.roomId) || data.roomId <= 0) {
      const error = this.emitRoomError(
        client,
        'INVALID_ROOM_ID',
        'Invalid room ID.',
      );

      ack?.(error);
      return;
    }

    const roomId = data.roomId;

    await this.roomLockService.runExclusive(roomId, async () => {
      try {
        if (!client.connected || user.exp * 1000 <= Date.now()) {
          const error = this.emitRoomError(
            client,
            'UNAUTHORIZED',
            'Connection is no longer authenticated.',
            roomId,
          );

          ack?.(error);
          return;
        }

        const room = await this.roomStateService.getSubscriptionState(
          roomId,
          user.id,
        );

        if (!client.connected || user.exp * 1000 <= Date.now()) {
          const error = this.emitRoomError(
            client,
            'UNAUTHORIZED',
            'Connection is no longer authenticated.',
            roomId,
          );

          ack?.(error);
          return;
        }

        await client.join(`room:${roomId}`);

        if (!client.connected || user.exp * 1000 <= Date.now()) {
          await client.leave(`room:${roomId}`);

          const error = this.emitRoomError(
            client,
            'UNAUTHORIZED',
            'Connection is no longer authenticated.',
            roomId,
          );

          ack?.(error);
          return;
        }

        this.logger.log(
          `User ${user.id} subscribed to room:${roomId}`,
        );

      } catch (error) {
        if (error instanceof AppException) {
          const response = error.getResponse() as {
            error: {
              code: string;
              message: string;
            };
          };

          const result = this.emitRoomError(
            client,
            response.error.code,
            response.error.message,
            roomId,
          );

          ack?.(result);
          return;
        }

        this.logger.error(error);

        const result = this.emitRoomError(
          client,
          'INTERNAL_ERROR',
          'Failed to subscribe to room.',
          roomId,
        );

        ack?.(result);
        return;
      }

      // Retrieve and publish the initial state while holding the lock.
      try {
        const room = await this.roomStateService.getSubscriptionState(
          roomId,
          user.id,
        );

        if (!client.connected || user.exp * 1000 <= Date.now()) {
          await client.leave(`room:${roomId}`);

          const error = this.emitRoomError(
            client,
            'UNAUTHORIZED',
            'Connection is no longer authenticated.',
            roomId,
          );

          ack?.(error);
          return;
        }

        ack?.({ ok: true });

        client.emit('room:state', room);

      } catch (error) {
        await client.leave(`room:${roomId}`);

        this.logger.error(error);

        this.emitRoomError(
          client,
          'INTERNAL_ERROR',
          'Failed to synchronize room state.',
          roomId,
        );
      }
    });
  }

  @SubscribeMessage('room:unsubscribe')
  async unsubscribeFromRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { roomId: number },
  ) {
    const user: AuthenticatedUser = client.data.user;

    if (!user || user.exp * 1000 <= Date.now()) {
      return this.emitRoomError(
        client,
        'UNAUTHORIZED',
        'Invalid or expired authentication.',
      );
    }

    if (!Number.isSafeInteger(data?.roomId) || data.roomId <= 0) {
      return this.emitRoomError(
        client,
        'INVALID_ROOM_ID',
        'Invalid room ID.',
      );
    }

    const roomId = data.roomId;

    return await this.roomLockService.runExclusive(roomId, async () => {
      try {
        await client.leave(`room:${roomId}`);

        this.logger.log(
          `User ${user.id} unsubscribed from room:${roomId}`,
        );

        return {
          ok: true,
        };

      } catch (error) {
        this.logger.error(error);

        return this.emitRoomError(
          client,
          'INTERNAL_ERROR',
          'Failed to unsubscribe from room.',
          roomId,
        );
      }
    });
  }

  @SubscribeMessage('auth:refresh')
  async refreshAuthentication(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: { token: unknown },
  ): Promise<void> {
    try {
      const newUser =
        await this.tokenService.verifyAccessToken(data?.token);

      const currentUser: AuthenticatedUser = client.data.user;

      if (!client.connected)
        return;

      if (currentUser.exp * 1000 <= Date.now()) {
        client.emit('auth:expired');
        client.disconnect();
        return;
      }

      if (newUser.id !== currentUser.id) {
        client.emit('auth:refresh_failed', {
          message: 'User identity mismatch',
        });
        return;
      }

      if (
        newUser.exp <= currentUser.exp ||
        newUser.exp * 1000 <= Date.now()
      ) {
        client.emit('auth:refresh_failed', {
          message: 'A newer access token is required',
        });
        return;
      }

      client.data.user = newUser;

      this.scheduleExpiration(client);

      if (!client.connected)
        return;

      client.emit('auth:refreshed', {
        expiresAt: newUser.exp,
      });

      this.logger.log(
        `Authentication refreshed for user ${newUser.id}`,
      );
    } catch {
      client.emit('auth:refresh_failed', {
        message: 'Invalid or expired access token',
      });
    }
  }
}
