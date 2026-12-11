import { Controller, Get, Post, Body, Patch, Param, ParseIntPipe, UseGuards, Req, HttpCode, HttpStatus } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { RoomsService } from './rooms.service.js';
import { CreateRoomDto } from './dto/create-room.dto.js';
import { playerStatusDto, RoomCodeDto, UpdateRoomDto } from './dto/update-room.dto.js';
import { AuthGuard } from '../auth/auth.guard.js';
import type { AuthenticatedRequest } from '../auth/types.js';
import { InvitePlayerDto } from './dto/invite-player.dto.js';

@UseGuards(AuthGuard)
@Controller('rooms')
export class RoomsController {
  constructor(
    private readonly roomsService: RoomsService,
  ) { }

  @Get('me')
  async getMyActiveRoom(@Req() req: AuthenticatedRequest) {
    return this.roomsService.getMyActiveRoom(req.user.id);
  }

  @Post('create')
  async create(@Body() createRoomDto: CreateRoomDto, @Req() req: AuthenticatedRequest) {
    return await this.roomsService.create(createRoomDto, req.user.id);
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.roomsService.findOne(+id);
  }

  @Post('join')
  async join(@Body() roomCodeDto: RoomCodeDto, @Req() req: AuthenticatedRequest) {
    return await this.roomsService.join(roomCodeDto, req.user.id);
  }

  @Post(':id/invite')
  async invitePlayer(@Body() invitePlayerDto: InvitePlayerDto, @Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return await this.roomsService.invitePlayer(req.user.id, +id, invitePlayerDto.receiverUserId);
  }

  @Patch(':id')
  async edit(@Body() UpdateRoomDto: UpdateRoomDto, @Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return await this.roomsService.edit(+id, UpdateRoomDto, req.user.id);
  }

  @Post(':id/ready')
  async ready(@Body() playerStatusDto: playerStatusDto, @Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return await this.roomsService.ready(playerStatusDto, +id, req.user.id);
  }

  @Post(':id/leave')
  async leave(@Param('id') id: string, @Req() req: AuthenticatedRequest) {
    return await this.roomsService.leave(+id, req.user.id);
  }

  @Post(':roomId/start')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Start a match for a ready room' })
  @ApiParam({ name: 'roomId', type: Number, example: 42 })
  @ApiOkResponse({
    description: 'The match has been created and the room moved to starting.',
    schema: {
      example: {
        matchId: 500,
        roomId: 42,
        status: 'starting',
        paragraph: { paragraphId: 12, text: 'The quick brown fox jumps over the lazy dog.' },
        maxTime: 60,
        players: [
          { id: 1, name: 'Othman' },
          { id: 2, name: 'Sara' },
        ],
      },
    },
  })
  @ApiBadRequestResponse({ description: 'The room has an invalid custom paragraph configuration.' })
  @ApiUnauthorizedResponse({ description: 'A valid access token is required.' })
  @ApiForbiddenResponse({ description: 'Only the room owner can start a match.' })
  @ApiNotFoundResponse({ description: 'The room does not exist.' })
  @ApiConflictResponse({ description: 'The room is not ready, players are not ready, or no paragraph is available.' })
  async start(
    @Param('roomId', ParseIntPipe) roomId: number,
    @Req() req: AuthenticatedRequest,
  ) {
    return this.roomsService.start(roomId, req.user.id);
  }
}
