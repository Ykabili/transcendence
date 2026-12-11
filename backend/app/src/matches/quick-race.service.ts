import { forwardRef, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MatchStatus, RoomStatus } from '../generated/prisma/enums.js';
import { AppException } from '../common/app.exception.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MatchGateway } from '../socket/match.gateway.js';

const SEARCH_DURATION_MS = 120_000;
const COUNTDOWN_MS = 3_000;
const QUICK_RACE_MAX_TIME_SECONDS = 60;

type PlayerSummary = {
  id: number;
  username: string;
  avatarUrl: string | null;
  eloRating: number;
};

type ActiveMatchRecord = {
  id: number;
  participants: { user: PlayerSummary }[];
};

type SearchingQueueEntry = {
  status: 'searching';
  user: PlayerSummary;
  queueId: string;
  joinedAt: Date;
  expiresAt: Date;
  timeout: ReturnType<typeof setTimeout>;
};

type MatchedQueueEntry = {
  status: 'matched';
  queueId: string;
  sessionId: number;
  opponent: PlayerSummary;
};

type TerminalQueueEntry = {
  status: 'cancelled' | 'timeout';
  queueId: string;
};

type QueueEntry = SearchingQueueEntry | MatchedQueueEntry | TerminalQueueEntry;

@Injectable()
export class QuickRaceService {
  private readonly entriesByUser = new Map<number, QueueEntry>();
  private operation = Promise.resolve();

  constructor(
    private readonly prisma: PrismaService,
    @Inject(forwardRef(() => MatchGateway))
    private readonly matchGateway: MatchGateway,
  ) {}

  join(userId: number) {
    return this.withQueueLock(() => this.joinLocked(userId));
  }

  leave(userId: number, queueId: unknown) {
    return this.withQueueLock(async () => {
      if (typeof queueId !== 'string' || queueId.length === 0 || queueId.length > 128) {
        throw new AppException(HttpStatus.BAD_REQUEST, 'INVALID_REQUEST', 'A valid queueId is required.');
      }

      const entry = this.entriesByUser.get(userId);
      if (!entry) {
        const activeMatch = await this.findActiveMatch(userId);
        if (activeMatch?.participants[0] && queueId === `active-${activeMatch.id}-${userId}`) {
          return this.activeMatchResponse(userId, activeMatch);
        }
      }
      if (!entry || entry.queueId !== queueId) {
        throw new AppException(HttpStatus.CONFLICT, 'QUEUE_MISMATCH', 'The queueId does not match the current search.');
      }

      if (entry.status === 'matched') return this.matchedResponse(entry);
      if (entry.status !== 'searching') {
        return { status: entry.status, queueId: entry.queueId };
      }

      clearTimeout(entry.timeout);
      const cancelled: TerminalQueueEntry = { status: 'cancelled', queueId: entry.queueId };
      this.entriesByUser.set(userId, cancelled);
      return { status: cancelled.status, queueId: cancelled.queueId };
    });
  }

  getStatus(userId: number) {
    return this.withQueueLock(async () => {
      const entry = this.entriesByUser.get(userId);
      if (entry?.status === 'searching' && entry.expiresAt.getTime() <= Date.now()) {
        clearTimeout(entry.timeout);
        const timedOut: TerminalQueueEntry = { status: 'timeout', queueId: entry.queueId };
        this.entriesByUser.set(userId, timedOut);
        this.matchGateway.publishMatchmakingTimeout(userId, entry.queueId);
        return { status: timedOut.status, queueId: timedOut.queueId };
      }
      if (entry?.status === 'searching') return this.searchingResponse(entry);
      if (entry?.status === 'matched') return this.matchedResponse(entry);
      if (entry) return { status: entry.status, queueId: entry.queueId };

      const activeMatch = await this.findActiveMatch(userId);
      if (activeMatch?.participants[0]) {
        return this.activeMatchResponse(userId, activeMatch);
      }
      return { status: 'idle' as const };
    });
  }

  private async joinLocked(userId: number) {
    const current = this.entriesByUser.get(userId);
    if (current?.status === 'searching' && current.expiresAt.getTime() > Date.now()) {
      return this.searchingResponse(current);
    }
    if (current?.status === 'matched') return this.matchedResponse(current);

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, avatarUrl: true, eloRating: true },
    });
    if (!user) {
      throw new AppException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Authentication is required.');
    }

    const privateRoomMembership = await this.prisma.roomParticipant.findFirst({
      where: { userId, leftAt: null, room: { status: { not: RoomStatus.CLOSED } } },
      select: { id: true },
    });
    if (privateRoomMembership) {
      throw new AppException(HttpStatus.CONFLICT, 'ALREADY_IN_ROOM', 'Leave your current room before starting a Quick Race.');
    }

    const activeMatch = await this.findActiveMatch(userId);
    if (activeMatch?.participants[0]) {
      return this.activeMatchResponse(userId, activeMatch);
    }

    const now = new Date();
    const entry: SearchingQueueEntry = {
      status: 'searching',
      user,
      queueId: randomUUID(),
      joinedAt: now,
      expiresAt: new Date(now.getTime() + SEARCH_DURATION_MS),
      timeout: setTimeout(() => this.expire(userId, now.getTime()), SEARCH_DURATION_MS),
    };

    const opponent = [...this.entriesByUser.values()]
      .filter((candidate): candidate is SearchingQueueEntry => candidate.status === 'searching')
      .filter((candidate) => candidate.user.id !== userId && candidate.expiresAt.getTime() > now.getTime())
      .filter((candidate) => this.ratingsAreCompatible(entry, candidate, now))
      .sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime())[0];

    if (!opponent) {
      this.entriesByUser.set(userId, entry);
      return this.searchingResponse(entry);
    }

    clearTimeout(entry.timeout);
    clearTimeout(opponent.timeout);
    let match: { id: number };
    try {
      match = await this.createRoomlessMatch(userId, opponent.user.id);
    } catch (error) {
      this.restoreSearchingEntry(entry);
      this.restoreSearchingEntry(opponent);
      throw error;
    }
    const ownMatched: MatchedQueueEntry = {
      status: 'matched',
      queueId: entry.queueId,
      sessionId: match.id,
      opponent: opponent.user,
    };
    const opponentMatched: MatchedQueueEntry = {
      status: 'matched',
      queueId: opponent.queueId,
      sessionId: match.id,
      opponent: user,
    };
    this.entriesByUser.set(userId, ownMatched);
    this.entriesByUser.set(opponent.user.id, opponentMatched);

    this.matchGateway.publishMatchFound([
      { userId, queueId: ownMatched.queueId, opponent: ownMatched.opponent },
      { userId: opponent.user.id, queueId: opponentMatched.queueId, opponent: opponentMatched.opponent },
    ], match.id);
    await this.matchGateway.publishMatchStarting(null, match.id, [userId, opponent.user.id]);

    return this.matchedResponse(ownMatched);
  }

  private async findActiveMatch(userId: number): Promise<ActiveMatchRecord | null> {
    return this.prisma.match.findFirst({
      where: {
        roomId: null,
        status: { in: [MatchStatus.STARTING, MatchStatus.RACING] },
        participants: { some: { userId } },
      },
      select: {
        id: true,
        participants: {
          where: { userId: { not: userId } },
          take: 1,
          select: {
            user: { select: { id: true, username: true, avatarUrl: true, eloRating: true } },
          },
        },
      },
    });
  }

  private activeMatchResponse(
    userId: number,
    match: ActiveMatchRecord,
  ) {
    return {
      status: 'matched' as const,
      queueId: `active-${match.id}-${userId}`,
      sessionId: match.id,
      opponent: match.participants[0]!.user,
    };
  }

  private async createRoomlessMatch(firstUserId: number, secondUserId: number) {
    return this.prisma.$transaction(async (tx) => {
      const paragraphs = await tx.paragraph.findMany({
        select: { id: true, text: true },
      });
      if (paragraphs.length === 0) {
        throw new AppException(HttpStatus.CONFLICT, 'NO_PARAGRAPH_AVAILABLE', 'No paragraph is available for a Quick Race.');
      }
      const paragraph = paragraphs[Math.floor(Math.random() * paragraphs.length)];
      return tx.match.create({
        data: {
          roomId: null,
          paragraphId: paragraph.id,
          paragraphText: paragraph.text,
          maxTime: QUICK_RACE_MAX_TIME_SECONDS,
          status: MatchStatus.STARTING,
          startedAt: new Date(Date.now() + COUNTDOWN_MS),
          participants: {
            create: [{ userId: firstUserId }, { userId: secondUserId }],
          },
        },
        select: { id: true },
      });
    });
  }

  private ratingsAreCompatible(a: SearchingQueueEntry, b: SearchingQueueEntry, now: Date): boolean {
    const ratingRange = (entry: SearchingQueueEntry) => {
      const seconds = Math.floor((now.getTime() - entry.joinedAt.getTime()) / 1000);
      if (seconds < 15) return 100;
      if (seconds < 30) return 200;
      if (seconds < 60) return 400;
      return 800;
    };
    const difference = Math.abs(a.user.eloRating - b.user.eloRating);
    return difference <= ratingRange(a) && difference <= ratingRange(b);
  }

  private searchingResponse(entry: SearchingQueueEntry) {
    return {
      status: entry.status,
      queueId: entry.queueId,
      joinedAt: entry.joinedAt.toISOString(),
      expiresAt: entry.expiresAt.toISOString(),
    };
  }

  private matchedResponse(entry: MatchedQueueEntry) {
    return {
      status: entry.status,
      queueId: entry.queueId,
      sessionId: entry.sessionId,
      opponent: entry.opponent,
    };
  }

  private expire(userId: number, joinedAt: number): void {
    void this.withQueueLock(async () => {
      const entry = this.entriesByUser.get(userId);
      if (entry?.status !== 'searching' || entry.joinedAt.getTime() !== joinedAt) return;
      this.entriesByUser.set(userId, { status: 'timeout', queueId: entry.queueId });
      this.matchGateway.publishMatchmakingTimeout(userId, entry.queueId);
    });
  }

  private restoreSearchingEntry(entry: SearchingQueueEntry): void {
    entry.timeout = setTimeout(
      () => this.expire(entry.user.id, entry.joinedAt.getTime()),
      Math.max(0, entry.expiresAt.getTime() - Date.now()),
    );
    this.entriesByUser.set(entry.user.id, entry);
  }

  private withQueueLock<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operation.then(operation);
    this.operation = result.then(() => undefined, () => undefined);
    return result;
  }
}
