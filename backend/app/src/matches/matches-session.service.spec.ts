import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStatus } from '../generated/prisma/enums.js';
import { MatchesService } from './matches.service.js';
import { MatchesSessionService } from './matches-session.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MatchGateway } from '../socket/match.gateway.js';

const prisma = {
  match: { findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  room: { updateMany: vi.fn() },
  $transaction: vi.fn(),
};

const matchesService = { abortInterruptedMatches: vi.fn(), finalizeMatch: vi.fn() };
const matchGateway = { publishRaceResults: vi.fn() };

describe('MatchesSessionService race progress', () => {
  let service: MatchesSessionService;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T12:00:00.000Z'));
    vi.clearAllMocks();
    prisma.match.findUnique.mockResolvedValue({
      id: 500,
      roomId: null,
      paragraphText: 'cat',
      maxTime: 60,
      status: MatchStatus.RACING,
      startedAt: new Date('2026-12-10T11:59:59.000Z'),
      participants: [
        { userId: 7, user: { username: 'Othman' } },
        { userId: 9, user: { username: 'Sara' } },
      ],
    });
    service = new MatchesSessionService(
      prisma as unknown as PrismaService,
      matchesService as unknown as MatchesService,
      matchGateway as unknown as MatchGateway,
    );
  });

  afterEach(() => {
    service.onModuleDestroy();
    vi.useRealTimers();
  });

  it('accepts only the next sequence and advances server-owned progress', async () => {
    const outOfOrder = await service.processRaceProgress(500, 7, 2, [
      { kind: 'type', character: 'c' },
    ]);
    expect(outOfOrder).toMatchObject({ ok: false, code: 'OUT_OF_ORDER_SEQUENCE', lastProcessedSequence: 0 });

    const accepted = await service.processRaceProgress(500, 7, 1, [
      { kind: 'type', character: 'c' },
      { kind: 'type', character: 'a' },
      { kind: 'type', character: 't' },
    ]);

    expect(accepted).toMatchObject({
      ok: true,
      sessionId: 500,
      lastProcessedSequence: 1,
      typed: 'cat',
      correctAttempts: 3,
      mistakes: 0,
    });
    expect(service.getRaceProgress(500)).toEqual([
      { id: 7, progress: 100 },
      { id: 9, progress: 0 },
    ]);
  });

  it('aborts matches left active by the previous process during startup', async () => {
    matchesService.abortInterruptedMatches.mockResolvedValue(2);

    await service.onModuleInit();

    expect(matchesService.abortInterruptedMatches).toHaveBeenCalledWith(expect.any(Date));
  });

  it('does not change player state when the batch is malformed or rate-limited', async () => {
    const malformed = await service.processRaceProgress(500, 7, 1, [
      { kind: 'type', character: 'cat' },
    ]);
    expect(malformed).toMatchObject({ ok: false, code: 'INVALID_ACTIONS', lastProcessedSequence: 0 });

    const accepted = await service.processRaceProgress(500, 7, 1, [
      { kind: 'type', character: 'c' },
    ]);
    const rateLimited = await service.processRaceProgress(500, 7, 2, [
      { kind: 'type', character: 'a' },
    ]);

    expect(accepted.ok).toBe(true);
    expect(rateLimited).toMatchObject({ ok: false, code: 'RATE_LIMITED', typed: 'c', lastProcessedSequence: 1 });
  });

  it('refuses a finish until the server has accepted the full passage', async () => {
    const result = await service.finishRace(500, 7);

    expect(result).toEqual({
      ok: false,
      code: 'INCOMPLETE_PASSAGE',
      message: 'The server has not accepted the full passage.',
    });
    expect(matchesService.finalizeMatch).not.toHaveBeenCalled();
  });

  it('awards a Quick Race to the finisher when the opponent is unfinished at the deadline', async () => {
    matchesService.finalizeMatch.mockResolvedValue(true);
    await service.processRaceProgress(500, 7, 1, Array.from('cat').map((character) => ({ kind: 'type', character })));
    await service.finishRace(500, 7);

    expect(matchesService.finalizeMatch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(59_000);

    expect(matchesService.finalizeMatch).toHaveBeenCalledWith(
      500,
      expect.arrayContaining([
        expect.objectContaining({ userId: 7, position: 1, finishedAt: expect.any(Date) }),
        expect.objectContaining({ userId: 9, position: 2, finishedAt: null }),
      ]),
      7,
      expect.any(Date),
    );
  });

  it('finalizes and publishes results when every participant has finished', async () => {
    matchesService.finalizeMatch.mockResolvedValue(true);
    await service.processRaceProgress(500, 7, 1, Array.from('cat').map((character) => ({ kind: 'type', character })));
    await service.processRaceProgress(500, 9, 1, Array.from('cat').map((character) => ({ kind: 'type', character })));

    await service.finishRace(500, 7);
    await service.finishRace(500, 9);

    expect(matchesService.finalizeMatch).toHaveBeenCalledTimes(1);
    expect(matchGateway.publishRaceResults).toHaveBeenCalledWith(
      500,
      expect.arrayContaining([
        expect.objectContaining({ id: 7, progress: 100 }),
        expect.objectContaining({ id: 9, progress: 100 }),
      ]),
    );
  });

  it('breaks equal finish-time ties by fewer mistakes, then higher accuracy', async () => {
    matchesService.finalizeMatch.mockResolvedValue(true);
    await service.processRaceProgress(500, 7, 1, [
      { kind: 'type', character: 'x' },
      { kind: 'deleteCharacter' },
      { kind: 'type', character: 'c' },
      { kind: 'type', character: 'a' },
      { kind: 'type', character: 't' },
    ]);
    await service.processRaceProgress(500, 9, 1, Array.from('cat').map((character) => ({ kind: 'type', character })));
    await service.finishRace(500, 7);
    await service.finishRace(500, 9);

    expect(matchGateway.publishRaceResults).toHaveBeenCalledWith(
      500,
      expect.arrayContaining([
        expect.objectContaining({ id: 9, placement: 1, mistakes: 0 }),
        expect.objectContaining({ id: 7, placement: 2, mistakes: 1 }),
      ]),
    );
  });

  it('uses higher accuracy after equal finish time and mistake count', async () => {
    matchesService.finalizeMatch.mockResolvedValue(true);
    await service.processRaceProgress(500, 7, 1, [
      { kind: 'type', character: 'c' },
      { kind: 'deleteCharacter' },
      { kind: 'type', character: 'c' },
      { kind: 'type', character: 'a' },
      { kind: 'type', character: 't' },
      { kind: 'type', character: 'x' },
      { kind: 'deleteCharacter' },
    ]);
    await service.processRaceProgress(500, 9, 1, [
      { kind: 'type', character: 'x' },
      { kind: 'deleteCharacter' },
      { kind: 'type', character: 'c' },
      { kind: 'type', character: 'a' },
      { kind: 'type', character: 't' },
    ]);
    await service.finishRace(500, 7);
    await service.finishRace(500, 9);

    expect(matchGateway.publishRaceResults).toHaveBeenCalledWith(
      500,
      expect.arrayContaining([
        expect.objectContaining({ id: 7, placement: 1, mistakes: 1, accuracy: 80 }),
        expect.objectContaining({ id: 9, placement: 2, mistakes: 1, accuracy: 75 }),
      ]),
    );
  });

  it('uses a random tie-break when finish time, mistakes, and accuracy are equal', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValueOnce(0.8).mockReturnValueOnce(0.2);
    matchesService.finalizeMatch.mockResolvedValue(true);
    await service.processRaceProgress(500, 7, 1, Array.from('cat').map((character) => ({ kind: 'type', character })));
    await service.processRaceProgress(500, 9, 1, Array.from('cat').map((character) => ({ kind: 'type', character })));
    await service.finishRace(500, 7);
    await service.finishRace(500, 9);

    expect(matchGateway.publishRaceResults).toHaveBeenCalledWith(
      500,
      expect.arrayContaining([
        expect.objectContaining({ id: 9, placement: 1 }),
        expect.objectContaining({ id: 7, placement: 2 }),
      ]),
    );
    random.mockRestore();
  });
});
