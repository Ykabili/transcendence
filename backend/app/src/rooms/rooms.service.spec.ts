import { describe, beforeEach, expect, it, vi } from 'vitest';
import { AppException } from '../common/app.exception.js';
import {
  MatchStatus,
  ParagraphMode,
  RoomStatus,
} from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MatchGateway } from '../socket/match.gateway.js';
import { RoomsService } from './rooms.service.js';

const room = {
  id: 42,
  ownerId: 7,
  status: RoomStatus.WAITING,
  paragraphMode: ParagraphMode.CUSTOM,
  difficulty: null,
  customParagraph: '  custom text, exactly as stored  ',
  maxTime: 60,
};

const participants = [
  { userId: 7, isReady: true, user: { username: 'Othman' } },
  { userId: 9, isReady: true, user: { username: 'Sara' } },
];

const transaction = {
  room: {
    findUnique: vi.fn(),
    updateMany: vi.fn(),
  },
  match: {
    findFirst: vi.fn(),
    create: vi.fn(),
  },
  roomParticipant: {
    findMany: vi.fn(),
  },
  paragraph: {
    findMany: vi.fn(),
  },
};

let transactionCommitted = false;

const prisma = {
  $transaction: vi.fn(
    async (operation: (tx: typeof transaction) => Promise<unknown>) => {
      const result = await operation(transaction);
      transactionCommitted = true;
      return result;
    },
  ),
};

const socketGateway = {};
const matchGateway = { publishMatchStarting: vi.fn().mockResolvedValue(undefined) };

describe('RoomsService.start', () => {
  let service: RoomsService;

  beforeEach(() => {
    vi.clearAllMocks();
    transactionCommitted = false;
    matchGateway.publishMatchStarting.mockImplementation(() => {
      expect(transactionCommitted).toBe(true);
    });
    service = new RoomsService(
      prisma as unknown as PrismaService,
      socketGateway as never,
      matchGateway as unknown as MatchGateway,
    );
    transaction.room.findUnique.mockResolvedValue(room);
    transaction.room.updateMany.mockResolvedValue({ count: 1 });
    transaction.match.findFirst.mockResolvedValue(null);
    transaction.match.create.mockResolvedValue({ id: 500 });
    transaction.roomParticipant.findMany.mockResolvedValue(participants);
    transaction.paragraph.findMany.mockResolvedValue([]);
  });

  it('creates a custom-text match and updates the room atomically', async () => {
    const result = await service.start(42, 7);

    expect(result).toEqual({
      matchId: 500,
      roomId: 42,
      status: 'starting',
      paragraph: {
        paragraphId: null,
        text: '  custom text, exactly as stored  ',
      },
      maxTime: 60,
      players: [
        { id: 7, name: 'Othman' },
        { id: 9, name: 'Sara' },
      ],
    });
    expect(transaction.roomParticipant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { roomId: 42, leftAt: null } }),
    );
    expect(transaction.match.create).toHaveBeenCalledWith({
      data: {
        roomId: 42,
        paragraphId: null,
        paragraphText: '  custom text, exactly as stored  ',
        maxTime: 60,
        startedAt: expect.any(Date),
        status: MatchStatus.STARTING,
        participants: {
          create: [{ userId: 7 }, { userId: 9 }],
        },
      },
      select: { id: true },
    });
    expect(transaction.room.updateMany).toHaveBeenCalledWith({
      where: { id: 42, status: RoomStatus.WAITING },
      data: { status: RoomStatus.STARTING, currentMatchId: 500 },
    });
    expect(matchGateway.publishMatchStarting).toHaveBeenCalledWith(42, 500, [7, 9]);
  });

  it('selects and stores a paragraph matching a random room difficulty', async () => {
    transaction.room.findUnique.mockResolvedValue({
      ...room,
      paragraphMode: ParagraphMode.RANDOM,
      difficulty: 'MEDIUM',
      customParagraph: null,
    });
    transaction.paragraph.findMany.mockResolvedValue([
      { id: 12, text: 'Selected database paragraph.' },
    ]);

    const result = await service.start(42, 7);

    expect(transaction.paragraph.findMany).toHaveBeenCalledWith({
      where: { difficulty: 'MEDIUM' },
      select: { id: true, text: true },
    });
    expect(result.paragraph).toEqual({
      paragraphId: 12,
      text: 'Selected database paragraph.',
    });
    expect(transaction.match.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paragraphId: 12,
          paragraphText: 'Selected database paragraph.',
        }),
      }),
    );
  });

  it('rejects a caller who is not the room owner', async () => {
    await expect(service.start(42, 99)).rejects.toMatchObject({
      response: {
        error: { code: 'NOT_ROOM_OWNER' },
      },
    });
    expect(transaction.match.create).not.toHaveBeenCalled();
  });

  it('rejects when fewer than two active players are in the room', async () => {
    transaction.roomParticipant.findMany.mockResolvedValue([participants[0]]);

    await expect(service.start(42, 7)).rejects.toMatchObject({
      response: {
        error: { code: 'NOT_ENOUGH_PLAYERS' },
      },
    });
    expect(transaction.match.create).not.toHaveBeenCalled();
  });

  it('rejects a room when an active player is not ready', async () => {
    transaction.roomParticipant.findMany.mockResolvedValue([
      participants[0],
      { ...participants[1], isReady: false },
    ]);

    await expect(service.start(42, 7)).rejects.toMatchObject({
      response: {
        error: { code: 'PLAYERS_NOT_READY' },
      },
    });
    expect(transaction.match.create).not.toHaveBeenCalled();
  });

  it('rejects when no random paragraph exists', async () => {
    transaction.room.findUnique.mockResolvedValue({
      ...room,
      paragraphMode: ParagraphMode.RANDOM,
      difficulty: 'HARD',
      customParagraph: null,
    });

    await expect(service.start(42, 7)).rejects.toMatchObject({
      response: {
        error: { code: 'NO_PARAGRAPH_AVAILABLE' },
      },
    });
    expect(transaction.match.create).not.toHaveBeenCalled();
  });

  it('rejects a concurrent start when the conditional room update loses', async () => {
    transaction.room.updateMany.mockResolvedValue({ count: 0 });

    const error = await service.start(42, 7).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(AppException);
    if (error instanceof AppException) {
      expect(error.getStatus()).toBe(409);
      expect(error.getResponse()).toMatchObject({
        error: { code: 'ROOM_NOT_WAITING' },
      });
    }
    expect(matchGateway.publishMatchStarting).not.toHaveBeenCalled();
  });
});
