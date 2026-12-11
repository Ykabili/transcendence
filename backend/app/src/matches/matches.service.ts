import { HttpStatus, Injectable } from '@nestjs/common';
import { MatchStatus, RoomStatus } from '../generated/prisma/enums.js';
import { AppException } from '../common/app.exception.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { calculateTwoPlayerElo } from './elo.js';

export interface MatchFinalParticipantResult {
  userId: number;
  wpm: number;
  accuracy: number;
  position: number;
  finishedAt: Date | null;
}

type EloParticipant = {
  userId: number;
  user: { eloRating: number };
};

type ApiMatchStatus = 'starting' | 'racing' | 'finished' | 'aborted';

const matchStatusToApi: Record<MatchStatus, ApiMatchStatus> = {
  [MatchStatus.STARTING]: 'starting',
  [MatchStatus.RACING]: 'racing',
  [MatchStatus.FINISHED]: 'finished',
  [MatchStatus.ABORTED]: 'aborted',
};

@Injectable()
export class MatchesService {
  constructor(private readonly prisma: PrismaService) { }

  async abortInterruptedMatches(endedAt: Date): Promise<number> {
    return this.prisma.$transaction(async (tx) => {
      const interruptedMatches = await tx.match.findMany({
        where: { status: { in: [MatchStatus.STARTING, MatchStatus.RACING] } },
        select: { id: true, roomId: true },
      });
      if (interruptedMatches.length === 0) return 0;

      const matchIds = interruptedMatches.map((match) => match.id);
      const roomIds = [...new Set(
        interruptedMatches.flatMap((match) => match.roomId === null ? [] : [match.roomId]),
      )];
      const aborted = await tx.match.updateMany({
        where: {
          id: { in: matchIds },
          status: { in: [MatchStatus.STARTING, MatchStatus.RACING] },
        },
        data: { status: MatchStatus.ABORTED, endedAt },
      });

      if (roomIds.length > 0) {
        await tx.room.updateMany({
          where: {
            currentMatchId: { in: matchIds },
            id: { in: roomIds },
            status: { in: [RoomStatus.STARTING, RoomStatus.RACING] },
          },
          data: { status: RoomStatus.WAITING, currentMatchId: null },
        });
        await tx.roomParticipant.updateMany({
          where: { roomId: { in: roomIds }, leftAt: null },
          data: { isReady: false },
        });
      }

      return aborted.count;
    });
  }

  async finalizeMatch(
    matchId: number,
    results: MatchFinalParticipantResult[],
    winnerId: number | null,
    endedAt: Date,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const match = await tx.match.findUnique({
        where: { id: matchId },
        select: {
          roomId: true,
          participants: {
            orderBy: { userId: 'asc' },
            select: { userId: true, user: { select: { eloRating: true } } },
          },
        },
      });
      if (!match) return false;

      // Claim finalization first. Only one caller can change an active match.
      const finishedMatch = await tx.match.updateMany({
        where: {
          id: matchId,
          status: { in: [MatchStatus.STARTING, MatchStatus.RACING] },
        },
        data: {
          status: MatchStatus.FINISHED,
          winnerId,
          endedAt,
        },
      });
      if (finishedMatch.count !== 1) return false;

      for (const result of results) {
        const participantUpdate = await tx.matchParticipant.updateMany({
          where: { matchId, userId: result.userId },
          data: {
            wpm: result.wpm,
            accuracy: result.accuracy,
            position: result.position,
            finishedAt: result.finishedAt,
          },
        });
        if (participantUpdate.count !== 1) {
          throw new Error(`Participant ${result.userId} is missing from match ${matchId}`);
        }
      }

      // A null roomId identifies a Quick Race. Room matches are never rated.
      // A null winner means neither player won, so this match does not change Elo.
      if (match.roomId === null && winnerId !== null) {
        if (match.participants.length !== 2) {
          throw new Error(`Quick Race ${matchId} must have exactly two participants`);
        }

        const [playerA, playerB] = match.participants as EloParticipant[];
        if (winnerId !== playerA.userId && winnerId !== playerB.userId) {
          throw new Error(`Winner ${winnerId} is not a participant in Quick Race ${matchId}`);
        }

        const scoreA = winnerId === playerA.userId ? 1 : 0;
        const newRatings = calculateTwoPlayerElo(
          playerA.user.eloRating,
          playerB.user.eloRating,
          scoreA,
        );
        await tx.user.update({
          where: { id: playerA.userId },
          data: { eloRating: newRatings.ratingA },
        });
        await tx.user.update({
          where: { id: playerB.userId },
          data: { eloRating: newRatings.ratingB },
        });
      }

      if (match.roomId !== null) {
        const roomUpdate = await tx.room.updateMany({
          where: {
            id: match.roomId,
            currentMatchId: matchId,
            status: { in: [RoomStatus.STARTING, RoomStatus.RACING] },
          },
          data: { status: RoomStatus.WAITING, currentMatchId: null },
        });
        if (roomUpdate.count === 1) {
          await tx.roomParticipant.updateMany({
            where: { roomId: match.roomId, leftAt: null },
            data: { isReady: false },
          });
        }
      }

      return true;
    });
  }

  async getMatchForParticipant(matchId: number, userId: number) {
    const match = await this.prisma.match.findFirst({
      where: {
        id: matchId,
        participants: { some: { userId } },
      },
      select: {
        id: true,
        roomId: true,
        paragraphId: true,
        paragraphText: true,
        maxTime: true,
        status: true,
        startedAt: true,
        participants: {
          orderBy: { id: 'asc' },
          select: {
            userId: true,
            user: { select: { username: true, avatarUrl: true } },
          },
        },
      },
    });

    if (!match) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        'MATCH_NOT_FOUND',
        'Match not found.',
      );
    }

    return {
      matchId: match.id,
      roomId: match.roomId,
      status: matchStatusToApi[match.status],
      paragraph: {
        paragraphId: match.paragraphId,
        text: match.paragraphText,
      },
      maxTime: match.maxTime,
      startedAt: match.startedAt,
      players: match.participants.map((participant) => ({
        id: participant.userId,
        name: participant.user.username,
        avatarUrl: participant.user.avatarUrl,
      })),
    };
  }

  async getMatchResultsForParticipant(matchId: number, userId: number) {
    const match = await this.prisma.match.findFirst({
      where: {
        id: matchId,
        participants: { some: { userId } },
      },
      select: {
        id: true,
        roomId: true,
        status: true,
        winnerId: true,
        endedAt: true,
        participants: {
          orderBy: { position: 'asc' },
          select: {
            userId: true,
            wpm: true,
            accuracy: true,
            position: true,
            finishedAt: true,
            user: { select: { username: true } },
          },
        },
      },
    });

    if (!match) {
      throw new AppException(HttpStatus.NOT_FOUND, 'MATCH_NOT_FOUND', 'Match not found.');
    }
    if (match.status !== MatchStatus.FINISHED) {
      throw new AppException(HttpStatus.CONFLICT, 'MATCH_NOT_FINISHED', 'Match results are not available yet.');
    }

    return {
      matchId: match.id,
      roomId: match.roomId,
      status: 'finished' as const,
      winnerId: match.winnerId,
      endedAt: match.endedAt,
      results: match.participants.map((participant) => ({
        userId: participant.userId,
        username: participant.user.username,
        wpm: participant.wpm,
        accuracy: participant.accuracy,
        position: participant.position,
        finishedAt: participant.finishedAt,
      })),
    };
  }
}
