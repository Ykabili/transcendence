import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { Logger } from '@nestjs/common';
import { TokenService } from '../auth/token.service.js';
import type { AuthenticatedUser } from '../auth/types.js';
import type { AuthenticationTimers } from '../auth/types.js';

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

  constructor(
    private readonly tokenService: TokenService,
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

    this.logger.log('WebSocket server initialized');
  }

  handleConnection(client: Socket): void {
    this.scheduleExpiration(client);

    if (!client.connected)
      return;

    const user: AuthenticatedUser = client.data.user;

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