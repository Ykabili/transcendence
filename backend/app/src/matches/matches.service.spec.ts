import { describe, beforeEach, expect, it, vi } from 'vitest';
import { AppException } from '../common/app.exception.js';
import { MatchStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MatchesService } from './matches.service.js';

const prisma = {
  match: { findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
  matchParticipant: { updateMany: vi.fn() },
  user: { update: vi.fn() },
  room: { updateMany: vi.fn() },
  roomParticipant: { updateMany: vi.fn() },
  $transaction: vi.fn(),
};

describe('MatchesService.getMatchForParticipant', () => {
  let service: MatchesService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new MatchesService(prisma as unknown as PrismaService);
  });

  it('returns the stored paragraph and players for a participant', async () => {
    const startedAt = new Date('2026-12-01T12:00:00.000Z');
    prisma.match.findFirst.mockResolvedValue({
      id: 500,
      roomId: 42,
      paragraphId: null,
      paragraphText: 'The exact custom text.',
      maxTime: 60,
      status: MatchStatus.RACING,
      startedAt,
      participants: [
        {
          userId: 7,
          user: { username: 'Othman', avatarUrl: null },
        },
        {
          userId: 9,
          user: { username: 'Sara', avatarUrl: '/uploads/sara.png' },
        },
      ],
    });

    const result = await service.getMatchForParticipant(500, 7);

    expect(prisma.match.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 500, participants: { some: { userId: 7 } } },
      }),
    );
    expect(result).toEqual({
      matchId: 500,
      roomId: 42,
      status: 'racing',
      paragraph: { paragraphId: null, text: 'The exact custom text.' },
      maxTime: 60,
      startedAt,
      players: [
        { id: 7, name: 'Othman', avatarUrl: null },
        { id: 9, name: 'Sara', avatarUrl: '/uploads/sara.png' },
      ],
    });
    expect(result.players[0]).not.toHaveProperty('email');
  });

  it('returns MATCH_NOT_FOUND for an unknown match or nonparticipant', async () => {
    prisma.match.findFirst.mockResolvedValue(null);

    const error = await service
      .getMatchForParticipant(500, 99)
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AppException);
    if (error instanceof AppException) {
      expect(error.getStatus()).toBe(404);
      expect(error.getResponse()).toEqual({
        error: { code: 'MATCH_NOT_FOUND', message: 'Match not found.' },
      });
    }
  });

  it('returns final results to a match participant', async () => {
    const endedAt = new Date('2026-12-10T12:01:00.000Z');
    prisma.match.findFirst.mockResolvedValue({
      id: 500,
      roomId: null,
      status: MatchStatus.FINISHED,
      winnerId: 7,
      endedAt,
      participants: [{
        userId: 7,
        wpm: 42,
        accuracy: 98.5,
        position: 1,
        finishedAt: endedAt,
        user: { username: 'Othman' },
      }],
    });

    const result = await service.getMatchResultsForParticipant(500, 7);

    expect(prisma.match.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 500, participants: { some: { userId: 7 } } },
    }));
    expect(result).toEqual({
      matchId: 500,
      roomId: null,
      status: 'finished',
      winnerId: 7,
      endedAt,
      results: [{
        userId: 7,
        username: 'Othman',
        wpm: 42,
        accuracy: 98.5,
        position: 1,
        finishedAt: endedAt,
      }],
    });
    expect(result.results[0]).not.toHaveProperty('email');
  });

  it('returns MATCH_NOT_FINISHED until the match is finished', async () => {
    prisma.match.findFirst.mockResolvedValue({ id: 500, status: MatchStatus.RACING });

    const error = await service.getMatchResultsForParticipant(500, 7).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AppException);
    if (error instanceof AppException) {
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse()).toEqual({
        error: { code: 'MATCH_NOT_FINISHED', message: 'Match results are not available yet.' },
      });
    }
  });

  it('returns MATCH_NOT_FOUND when the caller is not a participant', async () => {
    prisma.match.findFirst.mockResolvedValue(null);

    const error = await service.getMatchResultsForParticipant(500, 99).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AppException);
    if (error instanceof AppException) {
      expect(error.getStatus()).toBe(404);
      expect(error.getResponse()).toEqual({
        error: { code: 'MATCH_NOT_FOUND', message: 'Match not found.' },
      });
    }
  });
});

describe('MatchesService.finalizeMatch', () => {
  let service: MatchesService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new MatchesService(prisma as unknown as PrismaService);
  });

  it('stores participant results and returns a room match to its lobby', async () => {
    const tx = {
      match: {
        findUnique: vi.fn().mockResolvedValue({ roomId: 42, participants: [] }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      matchParticipant: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      user: { update: vi.fn() },
      room: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      roomParticipant: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
    };
    prisma.$transaction.mockImplementation((callback: (transaction: typeof tx) => unknown) => callback(tx));
    const endedAt = new Date('2026-12-10T12:00:10.000Z');
    const results = [
      { userId: 7, wpm: 20, accuracy: 100, position: 1, finishedAt: endedAt },
      { userId: 9, wpm: 12, accuracy: 75, position: 2, finishedAt: null },
    ];

    const finalized = await service.finalizeMatch(500, results, 7, endedAt);

    expect(finalized).toBe(true);
    expect(tx.match.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 500, status: { in: [MatchStatus.STARTING, MatchStatus.RACING] } },
      data: { status: MatchStatus.FINISHED, winnerId: 7, endedAt },
    }));
    expect(tx.matchParticipant.updateMany).toHaveBeenCalledTimes(2);
    expect(tx.room.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 42, currentMatchId: 500, status: { in: ['STARTING', 'RACING'] } },
      data: { status: 'WAITING', currentMatchId: null },
    }));
    expect(tx.roomParticipant.updateMany).toHaveBeenCalledWith({
      where: { roomId: 42, leftAt: null },
      data: { isReady: false },
    });
    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('updates both player ratings for a roomless Quick Race', async () => {
    const tx = {
      match: {
        findUnique: vi.fn().mockResolvedValue({
          roomId: null,
          participants: [
            { userId: 7, user: { eloRating: 1200 } },
            { userId: 9, user: { eloRating: 1300 } },
          ],
        }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      matchParticipant: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      user: { update: vi.fn().mockResolvedValue({}) },
      room: { updateMany: vi.fn() },
      roomParticipant: { updateMany: vi.fn() },
    };
    prisma.$transaction.mockImplementation((callback: (transaction: typeof tx) => unknown) => callback(tx));

    const finalized = await service.finalizeMatch(500, [
      { userId: 7, wpm: 20, accuracy: 100, position: 1, finishedAt: new Date() },
      { userId: 9, wpm: 12, accuracy: 90, position: 2, finishedAt: null },
    ], 7, new Date());

    expect(finalized).toBe(true);
    expect(tx.user.update).toHaveBeenNthCalledWith(1, {
      where: { id: 7 }, data: { eloRating: 1220 },
    });
    expect(tx.user.update).toHaveBeenNthCalledWith(2, {
      where: { id: 9 }, data: { eloRating: 1280 },
    });
    expect(tx.user.update).toHaveBeenCalledTimes(2);
  });

  it('does not change Elo when no winner is recorded', async () => {
    const tx = {
      match: {
        findUnique: vi.fn().mockResolvedValue({ roomId: null, participants: [] }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      matchParticipant: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      user: { update: vi.fn() },
      room: { updateMany: vi.fn() },
      roomParticipant: { updateMany: vi.fn() },
    };
    prisma.$transaction.mockImplementation((callback: (transaction: typeof tx) => unknown) => callback(tx));

    await service.finalizeMatch(500, [], null, new Date());

    expect(tx.user.update).not.toHaveBeenCalled();
  });

  it('does not finalize a match that another request already finished', async () => {
    const tx = {
      match: {
        findUnique: vi.fn().mockResolvedValue({ roomId: null }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      matchParticipant: { updateMany: vi.fn() },
      user: { update: vi.fn() },
      room: { updateMany: vi.fn() },
      roomParticipant: { updateMany: vi.fn() },
    };
    prisma.$transaction.mockImplementation((callback: (transaction: typeof tx) => unknown) => callback(tx));

    const finalized = await service.finalizeMatch(500, [], null, new Date());

    expect(finalized).toBe(false);
    expect(tx.matchParticipant.updateMany).not.toHaveBeenCalled();
    expect(tx.user.update).not.toHaveBeenCalled();
  });
});

describe('MatchesService.abortInterruptedMatches', () => {
  let service: MatchesService;

  beforeEach(() => {
    vi.clearAllMocks();
    service = new MatchesService(prisma as unknown as PrismaService);
  });

  it('marks active matches aborted and returns their rooms to waiting', async () => {
    const tx = {
      match: {
        findMany: vi.fn().mockResolvedValue([
          { id: 500, roomId: 42 },
          { id: 501, roomId: null },
        ]),
        updateMany: vi.fn().mockResolvedValue({ count: 2 }),
      },
      room: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      roomParticipant: { updateMany: vi.fn().mockResolvedValue({ count: 2 }) },
    };
    prisma.$transaction.mockImplementation((callback: (transaction: typeof tx) => unknown) => callback(tx));
    const endedAt = new Date('2026-12-10T12:00:10.000Z');

    const count = await service.abortInterruptedMatches(endedAt);

    expect(count).toBe(2);
    expect(tx.match.updateMany).toHaveBeenCalledWith({
      where: { id: { in: [500, 501] }, status: { in: [MatchStatus.STARTING, MatchStatus.RACING] } },
      data: { status: MatchStatus.ABORTED, endedAt },
    });
    expect(tx.room.updateMany).toHaveBeenCalledWith({
      where: {
        currentMatchId: { in: [500, 501] },
        id: { in: [42] },
        status: { in: ['STARTING', 'RACING'] },
      },
      data: { status: 'WAITING', currentMatchId: null },
    });
    expect(tx.roomParticipant.updateMany).toHaveBeenCalledWith({
      where: { roomId: { in: [42] }, leftAt: null },
      data: { isReady: false },
    });
  });

  it('does not write when no matches were interrupted', async () => {
    const tx = {
      match: { findMany: vi.fn().mockResolvedValue([]), updateMany: vi.fn() },
      room: { updateMany: vi.fn() },
      roomParticipant: { updateMany: vi.fn() },
    };
    prisma.$transaction.mockImplementation((callback: (transaction: typeof tx) => unknown) => callback(tx));

    await expect(service.abortInterruptedMatches(new Date())).resolves.toBe(0);
    expect(tx.match.updateMany).not.toHaveBeenCalled();
    expect(tx.room.updateMany).not.toHaveBeenCalled();
  });
});
