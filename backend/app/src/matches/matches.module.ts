import { forwardRef, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { SocketModule } from '../socket/socket.module.js';
import { MatchesController } from './matches.controller.js';
import { MatchesService } from './matches.service.js';
import { MatchesSessionService } from './matches-session.service.js';
import { QuickRaceService } from './quick-race.service.js';

@Module({
  imports: [AuthModule, forwardRef(() => SocketModule)],
  controllers: [MatchesController],
  providers: [MatchesService, MatchesSessionService, QuickRaceService],
  exports: [MatchesSessionService]
})
export class MatchesModule { }
