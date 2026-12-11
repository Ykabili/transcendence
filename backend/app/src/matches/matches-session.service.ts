import { forwardRef, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { MatchStatus, RoomStatus } from '../generated/prisma/enums.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { MatchGateway } from '../socket/match.gateway.js';
import {
  applyRaceActions,
  calculateProgress,
  createPlayerInputState,
  PlayerInputState,
  RaceAction,
  validateRaceActions,
} from './race-progress.js';
import { MatchFinalParticipantResult, MatchesService } from './matches.service.js';

const ACTIONS_PER_SECOND_LIMIT_MS = 100;
const DISCONNECT_GRACE_MS = 10_000;

type RacePlayer = PlayerInputState & {
  userId: number;
  name: string;
  hasStarted: boolean;
  finishedAt: number | null;
  forfeited: boolean;
  socketIds: Set<string>;
  disconnectTimer?: ReturnType<typeof setTimeout>;
};

type RaceRankingRow = {
  id: number;
  placement: number;
  progress: number;
  wpm: number;
  accuracy: number;
  mistakes: number;
};

type RaceState = {
  sessionId: number;
  roomId: number | null;
  passage: string[];
  duration: number;
  startAt: number | null;
  endAt: number | null;
  status: MatchStatus;
  players: Map<number, RacePlayer>;
  ranking: RaceRankingRow[] | null;
  finalizing: boolean;
};

export interface RaceProgressAck {
  ok: boolean;
  sessionId: number;
  lastProcessedSequence: number;
  typed: string;
  correctAttempts: number;
  mistakes: number;
  code?: string;
  message?: string;
}

function calculateAccuracy(player: Pick<RacePlayer, 'correctAttempts' | 'mistakes'>): number {
  const attempts = player.correctAttempts + player.mistakes;
  if (attempts === 0) return 0;
  return (player.correctAttempts / attempts) * 100;
}

interface MatchSnapshot {
  sessionId: number;
  roomId: number | null;
  selfId: number;
  phase: 'countdown' | 'running' | 'finished' | 'aborted';
  passage: string | null;
  duration: number;
  serverNow: number;
  startAt: number | null;
  endAt: number | null;
  players: { id: number; name: string; progress: number; hasStarted: boolean }[];
  selfInput: {
    typed: string;
    correctAttempts: number;
    mistakes: number;
    lastProcessedSequence: number;
  };
  ranking: RaceRankingRow[] | null;
}

@Injectable()
export class MatchesSessionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MatchesSessionService.name);
  private readonly raceStates = new Map<number, RaceState>();
  private readonly startTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly endTimers = new Map<number, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly matchesService: MatchesService,
    @Inject(forwardRef(() => MatchGateway))
    private readonly matchGateway: MatchGateway,
  ) {}

  async onModuleInit(): Promise<void> {
    const abortedCount = await this.matchesService.abortInterruptedMatches(new Date());
    if (abortedCount > 0) {
      this.logger.warn(`Aborted ${abortedCount} active match(es) left by the previous backend process`);
    }
  }

  async isMatchParticipant(matchId: number, userId: number): Promise<boolean> {
    const participant = await this.prisma.matchParticipant.findUnique({
      where: { matchId_userId: { matchId, userId } },
      select: { id: true },
    });
    return participant !== null;
  }

  async markPlayerStarted(matchId: number, userId: number): Promise<boolean> {
    const state = await this.getOrCreateRaceState(matchId);
    const player = state?.players.get(userId);
    if (!player) return false;
    player.hasStarted = true;
    return true;
  }

  hasPlayerStarted(matchId: number, userId: number): boolean {
    return this.raceStates.get(matchId)?.players.get(userId)?.hasStarted ?? false;
  }

  async scheduleRaceStart(roomId: number | null, matchId: number): Promise<void> {
    const match = await this.prisma.match.findFirst({
      where: { id: matchId, roomId, status: MatchStatus.STARTING },
      select: { startedAt: true, maxTime: true },
    });
    if (!match?.startedAt) {
      this.logger.warn(`Cannot schedule start for match ${matchId}: no starting match or start time found`);
      return;
    }

    this.scheduleStartTimer(roomId, matchId, match.startedAt.getTime());
    this.scheduleEndTimer(matchId, match.startedAt.getTime() + match.maxTime * 1000);
  }

  onModuleDestroy(): void {
    for (const timer of this.startTimers.values()) clearTimeout(timer);
    for (const timer of this.endTimers.values()) clearTimeout(timer);
    for (const state of this.raceStates.values()) this.clearDisconnectTimers(state);
    this.startTimers.clear();
    this.endTimers.clear();
    this.raceStates.clear();
  }

  async registerSocket(sessionId: number, userId: number, socketId: string): Promise<void> {
    const state = await this.getOrCreateRaceState(sessionId);
    const player = state?.players.get(userId);
    if (!player) return;

    player.socketIds.add(socketId);
    if (player.disconnectTimer) {
      clearTimeout(player.disconnectTimer);
      player.disconnectTimer = undefined;
    }
  }

  async unregisterSocket(sessionId: number, userId: number, socketId: string): Promise<void> {
    const state = await this.getOrCreateRaceState(sessionId);
    const player = state?.players.get(userId);
    if (!state || !player || !player.socketIds.delete(socketId)) return;
    if (state.status === MatchStatus.ABORTED) return;
    if (player.socketIds.size > 0 || player.finishedAt !== null || player.forfeited) return;

    player.disconnectTimer = setTimeout(() => {
      player.disconnectTimer = undefined;
      if (player.socketIds.size > 0 || player.finishedAt !== null || state.status === MatchStatus.FINISHED) return;
      player.forfeited = true;
      void this.finalizeIfEveryoneDone(state, Date.now());
    }, DISCONNECT_GRACE_MS);
  }

  async processRaceProgress(
    sessionId: number,
    userId: number,
    sequence: unknown,
    actions: unknown,
  ): Promise<RaceProgressAck> {
    const state = await this.getOrCreateRaceState(sessionId);
    const player = state?.players.get(userId);
    if (!state || !player) return this.errorAck(sessionId, player, 'NOT_MATCH_PARTICIPANT', 'You are not a participant in this match.');

    const now = Date.now();
    if (!Number.isInteger(sequence) || (sequence as number) < 1) {
      return this.errorAck(sessionId, player, 'INVALID_SEQUENCE', 'sequence must be a positive integer.');
    }
    if (!validateRaceActions(actions)) {
      return this.errorAck(sessionId, player, 'INVALID_ACTIONS', 'actions must contain 1 to 50 valid input actions.');
    }
    if (state.status === MatchStatus.FINISHED || state.status === MatchStatus.ABORTED) {
      return this.errorAck(sessionId, player, 'MATCH_NOT_ACTIVE', 'This match is no longer active.');
    }
    if (state.startAt === null || now < state.startAt) {
      return this.errorAck(sessionId, player, 'RACE_NOT_STARTED', 'The server countdown has not finished.');
    }
    if (state.endAt !== null && now >= state.endAt) {
      await this.finalizeRaceAtDeadline(state);
      return this.errorAck(sessionId, player, 'MATCH_TIME_EXPIRED', 'The match time has expired.');
    }

    const incomingSequence = sequence as number;
    if (incomingSequence <= player.lastProcessedSequence) {
      return this.errorAck(sessionId, player, 'DUPLICATE_SEQUENCE', 'This sequence was already processed.');
    }
    if (incomingSequence !== player.lastProcessedSequence + 1) {
      return this.errorAck(sessionId, player, 'OUT_OF_ORDER_SEQUENCE', 'Send the next sequence number in order.');
    }
    if (player.lastBatchAt !== 0 && now - player.lastBatchAt < ACTIONS_PER_SECOND_LIMIT_MS) {
      return this.errorAck(sessionId, player, 'RATE_LIMITED', 'Send input batches at most once every 100 milliseconds.');
    }

    applyRaceActions(state.passage, player, actions as RaceAction[]);
    player.lastProcessedSequence = incomingSequence;
    player.lastBatchAt = now;

    return {
      ok: true,
      sessionId,
      lastProcessedSequence: player.lastProcessedSequence,
      typed: player.typed,
      correctAttempts: player.correctAttempts,
      mistakes: player.mistakes,
    };
  }

  getRaceProgress(sessionId: number): { id: number; progress: number }[] {
    const state = this.raceStates.get(sessionId);
    if (!state) return [];
    return [...state.players.values()].map((player) => ({
      id: player.userId,
      progress: calculateProgress(state.passage, player.typed),
    }));
  }

  async finishRace(sessionId: number, userId: number): Promise<{ ok: boolean; code?: string; message?: string }> {
    const state = await this.getOrCreateRaceState(sessionId);
    const player = state?.players.get(userId);
    if (!state || !player) {
      return { ok: false, code: 'NOT_MATCH_PARTICIPANT', message: 'You are not a participant in this match.' };
    }
    if (state.status === MatchStatus.FINISHED || state.status === MatchStatus.ABORTED) {
      return { ok: false, code: 'MATCH_NOT_ACTIVE', message: 'This match is no longer active.' };
    }
    if (state.startAt === null || Date.now() < state.startAt) {
      return { ok: false, code: 'RACE_NOT_STARTED', message: 'The server countdown has not finished.' };
    }
    if (state.endAt !== null && Date.now() >= state.endAt) {
      await this.finalizeRaceAtDeadline(state);
      return { ok: false, code: 'MATCH_TIME_EXPIRED', message: 'The match time has expired.' };
    }
    if (Array.from(player.typed).length !== state.passage.length) {
      return { ok: false, code: 'INCOMPLETE_PASSAGE', message: 'The server has not accepted the full passage.' };
    }

    if (player.finishedAt === null) player.finishedAt = Date.now();
    await this.finalizeIfEveryoneDone(state, Date.now());
    return { ok: true };
  }

  async getMatchSnapshot(sessionId: number, userId: number): Promise<MatchSnapshot | null> {
    const state = await this.getOrCreateRaceState(sessionId);
    if (!state || !state.players.has(userId)) return null;

    const serverNow = Date.now();
    if (state.status !== MatchStatus.FINISHED && state.status !== MatchStatus.ABORTED
      && state.endAt !== null && serverNow >= state.endAt) {
      await this.finalizeRaceAtDeadline(state);
    }

    const self = state.players.get(userId)!;
    let phase: MatchSnapshot['phase'];
    if (state.status === MatchStatus.FINISHED) phase = 'finished';
    else if (state.status === MatchStatus.ABORTED) phase = 'aborted';
    else if (state.startAt !== null && serverNow >= state.startAt) phase = 'running';
    else phase = 'countdown';

    return {
      roomId: state.roomId,
      sessionId: state.sessionId,
      selfId: userId,
      phase,
      passage: state.passage.join(''),
      duration: state.duration,
      serverNow,
      startAt: state.startAt,
      endAt: state.endAt,
      players: [...state.players.values()].map((player) => ({
        id: player.userId,
        name: player.name,
        progress: calculateProgress(state.passage, player.typed),
        hasStarted: player.hasStarted,
      })),
      selfInput: {
        typed: self.typed,
        correctAttempts: self.correctAttempts,
        mistakes: self.mistakes,
        lastProcessedSequence: self.lastProcessedSequence,
      },
      ranking: state.ranking,
    };
  }

  private async getOrCreateRaceState(sessionId: number): Promise<RaceState | null> {
    const cached = this.raceStates.get(sessionId);
    if (cached) return cached;

    const match = await this.prisma.match.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        roomId: true,
        paragraphText: true,
        maxTime: true,
        status: true,
        startedAt: true,
        participants: {
          orderBy: { id: 'asc' },
          select: {
            userId: true,
            user: { select: { username: true } },
          },
        },
      },
    });
    if (!match) return null;

    const startAt = match.startedAt?.getTime() ?? null;
    const state: RaceState = {
      sessionId: match.id,
      roomId: match.roomId,
      passage: Array.from(match.paragraphText),
      duration: match.maxTime,
      startAt,
      endAt: startAt === null ? null : startAt + match.maxTime * 1000,
      status: match.status,
      players: new Map(match.participants.map(({ userId, user }) => [userId, {
        ...createPlayerInputState(),
        userId,
        name: user.username,
        hasStarted: false,
        finishedAt: null,
        forfeited: false,
        socketIds: new Set<string>(),
      }])),
      ranking: null,
      finalizing: false,
    };
    this.raceStates.set(sessionId, state);

    if (state.status === MatchStatus.STARTING && state.startAt !== null) {
      this.scheduleStartTimer(state.roomId, state.sessionId, state.startAt);
    }
    if (state.endAt !== null && state.status !== MatchStatus.FINISHED && state.status !== MatchStatus.ABORTED) {
      this.scheduleEndTimer(state.sessionId, state.endAt);
    }
    return state;
  }

  private scheduleStartTimer(roomId: number | null, matchId: number, startAt: number): void {
    const previousTimer = this.startTimers.get(matchId);
    if (previousTimer) clearTimeout(previousTimer);

    const timer = setTimeout(() => {
      this.startTimers.delete(matchId);
      void this.transitionToRacing(roomId, matchId).catch((error: unknown) => {
        this.logger.error(`Failed to transition match ${matchId} to racing`, error instanceof Error ? error.stack : undefined);
      });
    }, Math.max(0, startAt - Date.now()));
    this.startTimers.set(matchId, timer);
  }

  private scheduleEndTimer(matchId: number, endAt: number): void {
    const previousTimer = this.endTimers.get(matchId);
    if (previousTimer) clearTimeout(previousTimer);

    const timer = setTimeout(() => {
      this.endTimers.delete(matchId);
      void this.finishAtDeadline(matchId).catch((error: unknown) => {
        this.logger.error(`Failed to finish match ${matchId} at its deadline`, error instanceof Error ? error.stack : undefined);
      });
    }, Math.max(0, endAt - Date.now()));
    this.endTimers.set(matchId, timer);
  }

  private async finishAtDeadline(matchId: number): Promise<void> {
    const state = await this.getOrCreateRaceState(matchId);
    if (state) await this.finalizeRaceAtDeadline(state);
  }

  private async finalizeIfEveryoneDone(state: RaceState, endedAt: number): Promise<void> {
    const everyoneDone = [...state.players.values()].every(
      (player) => player.finishedAt !== null || player.forfeited,
    );
    if (everyoneDone) await this.finalizeRace(state, endedAt);
  }

  private async finalizeRaceAtDeadline(state: RaceState): Promise<void> {
    if (state.status === MatchStatus.FINISHED || state.status === MatchStatus.ABORTED) return;
    await this.finalizeRace(state, state.endAt ?? Date.now());
  }

  private async finalizeRace(state: RaceState, endedAt: number): Promise<void> {
    if (state.finalizing || state.status === MatchStatus.FINISHED || state.status === MatchStatus.ABORTED) return;
    state.finalizing = true;

    const ranking = this.buildRanking(state, endedAt);
    const results: MatchFinalParticipantResult[] = ranking.map((row) => {
      const player = state.players.get(row.id)!;
      return {
        userId: player.userId,
        wpm: row.wpm,
        accuracy: row.accuracy,
        position: row.placement,
        finishedAt: player.finishedAt === null ? null : new Date(player.finishedAt),
      };
    });
    // An unfinished player loses to a finisher. If nobody finishes, the race
    // has no winner and does not change Elo, even when one player forfeited.
    const winner = ranking
      .map((row) => state.players.get(row.id)!)
      .find((player) => player.finishedAt !== null);

    try {
      const saved = await this.matchesService.finalizeMatch(
        state.sessionId,
        results,
        winner?.userId ?? null,
        new Date(endedAt),
      );
      if (!saved) {
        state.finalizing = false;
        return;
      }

      state.status = MatchStatus.FINISHED;
      state.ranking = ranking;
      this.clearMatchTimers(state);
      this.matchGateway.publishRaceResults(state.sessionId, ranking);
    } catch (error) {
      state.finalizing = false;
      throw error;
    }
  }

  private buildRanking(state: RaceState, endedAt: number): RaceRankingRow[] {
    const players = [...state.players.values()];
    // Pick one random value per player so the sort comparator stays consistent.
    const randomTieBreak = new Map(players.map((player) => [player.userId, Math.random()]));
    players.sort((a, b) => {
      if (a.forfeited !== b.forfeited) return a.forfeited ? 1 : -1;
      if (a.finishedAt !== null && b.finishedAt !== null) {
        const finishTimeDifference = a.finishedAt - b.finishedAt;
        if (finishTimeDifference !== 0) return finishTimeDifference;
        if (a.mistakes !== b.mistakes) return a.mistakes - b.mistakes;
        const accuracyDifference = calculateAccuracy(b) - calculateAccuracy(a);
        if (accuracyDifference !== 0) return accuracyDifference;
        return randomTieBreak.get(a.userId)! - randomTieBreak.get(b.userId)!;
      }
      if (a.finishedAt !== null) return -1;
      if (b.finishedAt !== null) return 1;
      const progressDifference = calculateProgress(state.passage, b.typed) - calculateProgress(state.passage, a.typed);
      if (progressDifference !== 0) return progressDifference;
      return a.userId - b.userId;
    });

    return players.map((player, index) => {
      const elapsedMs = Math.max(1, Math.min(endedAt, player.finishedAt ?? endedAt) - (state.startAt ?? endedAt));
      const elapsedMinutes = elapsedMs / 60_000;
      const accuracy = calculateAccuracy(player);
      return {
        id: player.userId,
        placement: index + 1,
        progress: calculateProgress(state.passage, player.typed),
        wpm: Math.round((player.correctAttempts / 5) / elapsedMinutes),
        accuracy: Math.round(accuracy * 100) / 100,
        mistakes: player.mistakes,
      };
    });
  }

  private async transitionToRacing(roomId: number | null, matchId: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      if (roomId !== null) {
        const roomTransition = await tx.room.updateMany({
          where: { id: roomId, currentMatchId: matchId, status: RoomStatus.STARTING },
          data: { status: RoomStatus.RACING },
        });
        if (roomTransition.count !== 1) return;
      }

      const matchTransition = await tx.match.updateMany({
        where: { id: matchId, roomId, status: MatchStatus.STARTING },
        data: { status: MatchStatus.RACING },
      });
      if (matchTransition.count === 1) {
        const state = this.raceStates.get(matchId);
        if (state) state.status = MatchStatus.RACING;
      }
    });
  }

  private clearDisconnectTimers(state: RaceState): void {
    for (const player of state.players.values()) {
      if (player.disconnectTimer) clearTimeout(player.disconnectTimer);
      player.disconnectTimer = undefined;
    }
  }

  private clearMatchTimers(state: RaceState): void {
    const startTimer = this.startTimers.get(state.sessionId);
    if (startTimer) clearTimeout(startTimer);
    this.startTimers.delete(state.sessionId);

    const endTimer = this.endTimers.get(state.sessionId);
    if (endTimer) clearTimeout(endTimer);
    this.endTimers.delete(state.sessionId);
    this.clearDisconnectTimers(state);
  }

  private errorAck(
    sessionId: number,
    player: RacePlayer | undefined,
    code: string,
    message: string,
  ): RaceProgressAck {
    return {
      ok: false,
      sessionId,
      lastProcessedSequence: player?.lastProcessedSequence ?? 0,
      typed: player?.typed ?? '',
      correctAttempts: player?.correctAttempts ?? 0,
      mistakes: player?.mistakes ?? 0,
      code,
      message,
    };
  }
}
