import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBody,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/types.js';
import { MatchesService } from './matches.service.js';
import { LeaveQuickRaceDto } from './dto/leave-quick-race.dto.js';
import { QuickRaceService } from './quick-race.service.js';

@ApiTags('matches')
@ApiBearerAuth()
@UseGuards(AuthGuard)
@Controller()
export class MatchesController {
  constructor(
    private readonly matchesService: MatchesService,
    private readonly quickRaceService: QuickRaceService,
  ) {}

  @Post('match/join')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Join or recover a Quick Race search' })
  @ApiOkResponse({
    description: 'The authenticated player’s searching or matched state.',
    schema: {
      oneOf: [
        {
          example: {
            status: 'searching',
            queueId: 'queue-123',
            joinedAt: '2026-12-09T15:00:00.000Z',
            expiresAt: '2026-12-09T15:02:00.000Z',
          },
        },
        {
          example: {
            status: 'matched',
            queueId: 'queue-123',
            sessionId: 42,
            opponent: { id: 15, username: 'player2', avatarUrl: null, eloRating: 1250 },
          },
        },
      ],
    },
  })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  @ApiConflictResponse({ description: 'The player is in a room or no race paragraph is available.' })
  joinQuickRace(@Req() request: AuthenticatedRequest) {
    return this.quickRaceService.join(request.user.id);
  }

  @Delete('match/leave')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Cancel the authenticated player’s Quick Race search' })
  @ApiBody({ type: LeaveQuickRaceDto })
  @ApiOkResponse({
    description: 'The cancellation result, or the matched state if pairing already committed.',
    schema: {
      oneOf: [
        { example: { status: 'cancelled', queueId: 'queue-123' } },
        {
          example: {
            status: 'matched',
            queueId: 'queue-123',
            sessionId: 42,
            opponent: { id: 15, username: 'player2', avatarUrl: null, eloRating: 1250 },
          },
        },
      ],
    },
  })
  @ApiBadRequestResponse({ description: 'The queueId is missing or malformed.' })
  @ApiConflictResponse({ description: 'The queueId does not match the current search.' })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  leaveQuickRace(
    @Body() body: LeaveQuickRaceDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.quickRaceService.leave(request.user.id, body.queueId);
  }

  @Get('match/status')
  @ApiOperation({ summary: 'Recover the authenticated player’s Quick Race state' })
  @ApiOkResponse({
    description: 'The current search, match, terminal state, or idle state.',
    schema: {
      oneOf: [
        { example: { status: 'idle' } },
        { example: { status: 'cancelled', queueId: 'queue-123' } },
        { example: { status: 'timeout', queueId: 'queue-123' } },
        {
          example: {
            status: 'searching',
            queueId: 'queue-123',
            joinedAt: '2026-12-09T15:00:00.000Z',
            expiresAt: '2026-12-09T15:02:00.000Z',
          },
        },
        {
          example: {
            status: 'matched',
            queueId: 'queue-123',
            sessionId: 42,
            opponent: { id: 15, username: 'player2', avatarUrl: null, eloRating: 1250 },
          },
        },
      ],
    },
  })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  getQuickRaceStatus(@Req() request: AuthenticatedRequest) {
    return this.quickRaceService.getStatus(request.user.id);
  }

  @Get('matches/:matchId/results')
  @ApiOperation({ summary: 'Get final results for a match participant' })
  @ApiParam({ name: 'matchId', type: Number, example: 500 })
  @ApiOkResponse({
    description: 'The final match results. Only match participants may read them.',
    schema: {
      example: {
        matchId: 500,
        roomId: null,
        status: 'finished',
        winnerId: 7,
        endedAt: '2026-12-10T12:01:00.000Z',
        results: [
          { userId: 7, username: 'Othman', wpm: 42, accuracy: 98.5, position: 1, finishedAt: '2026-12-10T12:00:48.000Z' },
          { userId: 9, username: 'Sara', wpm: 35, accuracy: 95, position: 2, finishedAt: null },
        ],
      },
    },
  })
  @ApiBadRequestResponse({ description: 'The matchId path parameter must be an integer.' })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  @ApiNotFoundResponse({ description: 'The match does not exist or the caller is not a participant.' })
  @ApiConflictResponse({ description: 'The match has not finished yet.' })
  getMatchResults(
    @Param('matchId', ParseIntPipe) matchId: number,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.matchesService.getMatchResultsForParticipant(matchId, request.user.id);
  }

  @Get('matches/:matchId')
  @ApiOperation({ summary: 'Get a match for one of its participants' })
  @ApiParam({ name: 'matchId', type: Number, example: 500 })
  @ApiOkResponse({
    description: 'The stored match paragraph and players.',
    schema: {
      example: {
        matchId: 500,
        roomId: 42,
        status: 'starting',
        paragraph: {
          paragraphId: 12,
          text: 'The quick brown fox jumps over the lazy dog.',
        },
        maxTime: 60,
        startedAt: null,
        players: [
          { id: 1, name: 'Othman', avatarUrl: null },
          { id: 2, name: 'Sara', avatarUrl: '/uploads/sara.png' },
        ],
      },
    },
  })
  @ApiBadRequestResponse({ description: 'The matchId path parameter must be an integer.' })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  @ApiNotFoundResponse({ description: 'The match does not exist or the caller is not a participant.' })
  getMatch(
    @Param('matchId', ParseIntPipe) matchId: number,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.matchesService.getMatchForParticipant(matchId, request.user.id);
  }
}
