import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server, Socket } from 'socket.io';
import { MatchGateway } from './match.gateway.js';

describe('MatchGateway', () => {
  let gateway: MatchGateway;
  const emit = vi.fn();
  const to = vi.fn(() => ({ emit }));
  const service = {
    getMatchSnapshot: vi.fn(),
    scheduleRaceStart: vi.fn().mockResolvedValue(undefined),
    processRaceProgress: vi.fn(),
    getRaceProgress: vi.fn(),
    finishRace: vi.fn(),
    registerSocket: vi.fn(),
    unregisterSocket: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    gateway = new MatchGateway(service as never);
    gateway.server = { to } as unknown as Server;
  });

  it('schedules the race before emitting the match start event to participant rooms', async () => {
    await gateway.publishMatchStarting(42, 500, [7, 9]);

    expect(service.scheduleRaceStart).toHaveBeenCalledWith(42, 500);
    expect(to).toHaveBeenNthCalledWith(1, 'user:7');
    expect(to).toHaveBeenNthCalledWith(2, 'user:9');
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenNthCalledWith(1, 'match:starting', { sessionId: 500 });
    expect(emit).toHaveBeenNthCalledWith(2, 'match:starting', { sessionId: 500 });
  });

  it('authorizes the match before joining and sends the snapshot to the caller', async () => {
    const snapshot = { roomId: 42, sessionId: 500, selfId: 7, phase: 'countdown' };
    service.getMatchSnapshot.mockResolvedValue(snapshot);
    const client = makeClient(7);

    await gateway.handleSyncMatch(client, { sessionId: 500 });

    expect(service.getMatchSnapshot).toHaveBeenCalledWith(500, 7);
    expect(client.join).toHaveBeenCalledWith('match:500');
    expect(client.emit).toHaveBeenCalledWith('match:snapshot', snapshot);
    expect(client.data.matchSessionId).toBe(500);
  });

  it('does not join a match room when the service denies access', async () => {
    service.getMatchSnapshot.mockResolvedValue(null);
    const client = makeClient(7);

    await gateway.handleSyncMatch(client, { sessionId: 500 });

    expect(client.join).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('match:error', {
      code: 'NOT_MATCH_PARTICIPANT',
      message: 'You are not a participant in this match.',
    });
    expect(client.emit).not.toHaveBeenCalledWith('match:snapshot', expect.anything());
  });

  it('rejects malformed session IDs before calling the service', async () => {
    const client = makeClient(7);

    await gateway.handleSyncMatch(client, { sessionId: '500' });

    expect(service.getMatchSnapshot).not.toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('match:error', {
      code: 'INVALID_SESSION',
      message: 'A valid sessionId is required.',
    });
  });

  it('leaves the previously synced match after authorizing a different match', async () => {
    service.getMatchSnapshot.mockResolvedValue({ roomId: null, sessionId: 501, selfId: 7, phase: 'countdown' });
    const client = makeClient(7);
    client.data.matchSessionId = 500;

    await gateway.handleSyncMatch(client, { sessionId: 501 });

    expect(client.leave).toHaveBeenCalledWith('match:500');
    expect(client.join).toHaveBeenCalledWith('match:501');
  });

  it('acknowledges accepted progress and broadcasts the server-computed state', async () => {
    const response = {
      ok: true,
      sessionId: 500,
      lastProcessedSequence: 1,
      typed: 'c',
      correctAttempts: 1,
      mistakes: 0,
    };
    service.processRaceProgress.mockResolvedValue(response);
    service.getRaceProgress.mockReturnValue([{ id: 7, progress: 33.33 }, { id: 9, progress: 0 }]);
    const client = makeClient(7);
    const acknowledge = vi.fn();

    await gateway.handleRaceProgress(
      client,
      { sessionId: 500, sequence: 1, actions: [{ kind: 'type', character: 'c' }] },
      acknowledge,
    );

    expect(service.processRaceProgress).toHaveBeenCalledWith(500, 7, 1, [{ kind: 'type', character: 'c' }]);
    expect(acknowledge).toHaveBeenCalledWith(response);
    expect(to).toHaveBeenCalledWith('match:500');
    expect(emit).toHaveBeenCalledWith('race:state', {
      sessionId: 500,
      players: [{ id: 7, progress: 33.33 }, { id: 9, progress: 0 }],
    });
  });

  it('does not broadcast progress when the service rejects the batch', async () => {
    service.processRaceProgress.mockResolvedValue({
      ok: false,
      sessionId: 500,
      lastProcessedSequence: 0,
      typed: '',
      correctAttempts: 0,
      mistakes: 0,
      code: 'INVALID_ACTIONS',
      message: 'Invalid actions.',
    });
    const client = makeClient(7);
    const acknowledge = vi.fn();

    await gateway.handleRaceProgress(client, { sessionId: 500, sequence: 1, actions: [] }, acknowledge);

    expect(acknowledge).toHaveBeenCalledWith(expect.objectContaining({ ok: false, code: 'INVALID_ACTIONS' }));
    expect(service.getRaceProgress).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalledWith('race:state', expect.anything());
  });

  function makeClient(userId: number): Socket {
    return {
      data: { user: { id: userId }, matchRoomId: undefined },
      emit: vi.fn(),
      join: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
    } as unknown as Socket;
  }
});
