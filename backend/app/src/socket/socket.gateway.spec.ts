import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import { TokenService } from '../auth/token.service.js';
import { SocketGateway } from './socket.gateway.js';

describe('SocketGateway.handleConnection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('joins each authenticated socket to its private user room', async () => {
    const client = {
      id: 'socket-1',
      connected: true,
      data: { user: { id: 7, elor: 'R', exp: Math.floor(Date.now() / 1000) + 600 } },
      join: vi.fn(),
      emit: vi.fn(),
      disconnect: vi.fn(),
    };
    const gateway = new SocketGateway({} as TokenService);

    await gateway.handleConnection(client as unknown as Socket);

    expect(client.join).toHaveBeenCalledWith('user:7');
    gateway.handleDisconnect(client as unknown as Socket);
  });
});
