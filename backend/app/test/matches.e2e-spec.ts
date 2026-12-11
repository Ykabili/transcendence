import { ValidationPipe } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthGuard } from '../src/auth/auth.guard.js';
import { TokenService } from '../src/auth/token.service.js';
import { AppException } from '../src/common/app.exception.js';
import { CatchEverythingFilter } from '../src/common/filters/global-exception.filter.js';
import { MatchesController } from '../src/matches/matches.controller.js';
import { MatchesService } from '../src/matches/matches.service.js';
import { QuickRaceService } from '../src/matches/quick-race.service.js';
import { RoomsController } from '../src/rooms/rooms.controller.js';
import { RoomsService } from '../src/rooms/rooms.service.js';

describe('Match routes (e2e)', () => {
  let app: INestApplication;

  const tokenService = { verifyAccessToken: vi.fn() };
  const roomsService = { start: vi.fn() };
  const matchesService = { getMatchForParticipant: vi.fn(), getMatchResultsForParticipant: vi.fn() };
  const quickRaceService = { join: vi.fn(), leave: vi.fn(), getStatus: vi.fn() };

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      controllers: [RoomsController, MatchesController],
      providers: [
        AuthGuard,
        { provide: TokenService, useValue: tokenService },
        { provide: RoomsService, useValue: roomsService },
        { provide: MatchesService, useValue: matchesService },
        { provide: QuickRaceService, useValue: quickRaceService },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ transform: true }));
    app.useGlobalFilters(new CatchEverythingFilter());
    await app.init();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    tokenService.verifyAccessToken.mockImplementation(async (token: unknown) => {
      if (token !== 'valid-test-token') {
        throw new AppException(401, 'UNAUTHENTICATED', 'Access token required.');
      }
      return { id: 7, elor: 'R', exp: 1_800_000_000 };
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('starts a room match using the authenticated owner ID', async () => {
    const response = {
      matchId: 500,
      roomId: 42,
      status: 'starting',
      paragraph: { paragraphId: 12, text: 'Stored paragraph.' },
      maxTime: 60,
      players: [{ id: 7, name: 'Othman' }, { id: 9, name: 'Sara' }],
    };
    roomsService.start.mockResolvedValue(response);

    await request(app.getHttpServer())
      .post('/api/rooms/42/start')
      .set('Authorization', 'Bearer valid-test-token')
      .expect(200)
      .expect(response);

    expect(roomsService.start).toHaveBeenCalledWith(42, 7);
  });

  it('returns stored match details for the authenticated participant', async () => {
    const response = {
      matchId: 500,
      roomId: 42,
      status: 'starting',
      paragraph: { paragraphId: null, text: 'Exact custom text.' },
      maxTime: 60,
      startedAt: null,
      players: [{ id: 7, name: 'Othman', avatarUrl: null }],
    };
    matchesService.getMatchForParticipant.mockResolvedValue(response);

    await request(app.getHttpServer())
      .get('/api/matches/500')
      .set('Authorization', 'Bearer valid-test-token')
      .expect(200)
      .expect(response);

    expect(matchesService.getMatchForParticipant).toHaveBeenCalledWith(500, 7);
  });

  it('returns final results for an authenticated match participant', async () => {
    const response = {
      matchId: 500,
      roomId: null,
      status: 'finished',
      winnerId: 7,
      endedAt: '2026-12-10T12:01:00.000Z',
      results: [{
        userId: 7,
        username: 'Othman',
        wpm: 42,
        accuracy: 98.5,
        position: 1,
        finishedAt: '2026-12-10T12:00:48.000Z',
      }],
    };
    matchesService.getMatchResultsForParticipant.mockResolvedValue(response);

    await request(app.getHttpServer())
      .get('/api/matches/500/results')
      .set('Authorization', 'Bearer valid-test-token')
      .expect(200)
      .expect(response);

    expect(matchesService.getMatchResultsForParticipant).toHaveBeenCalledWith(500, 7);
  });

  it('returns MATCH_NOT_FINISHED when results are requested during a race', async () => {
    matchesService.getMatchResultsForParticipant.mockRejectedValue(
      new AppException(409, 'MATCH_NOT_FINISHED', 'Match results are not available yet.'),
    );

    await request(app.getHttpServer())
      .get('/api/matches/500/results')
      .set('Authorization', 'Bearer valid-test-token')
      .expect(409)
      .expect({ error: { code: 'MATCH_NOT_FINISHED', message: 'Match results are not available yet.' } });
  });

  it('returns the standard authentication error envelope when no token is supplied', async () => {
    await request(app.getHttpServer())
      .get('/api/matches/500')
      .expect(401)
      .expect({
        error: { code: 'UNAUTHENTICATED', message: 'Access token required.' },
      });
  });

  it('rejects a malformed match ID with the standard error envelope', async () => {
    await request(app.getHttpServer())
      .get('/api/matches/not-a-number')
      .set('Authorization', 'Bearer valid-test-token')
      .expect(400)
      .expect((response) => {
        expect(response.body.error.code).toBe('BAD_REQUEST');
      });
  });
});
