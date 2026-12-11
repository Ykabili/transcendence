import { Module } from '@nestjs/common';
import { RoomStateService } from './room-state.service.js';
import { RoomLockService } from './room-lock.service.js';

@Module({
  providers: [
    RoomStateService,
    RoomLockService,
  ],
  exports: [
    RoomStateService,
    RoomLockService,
  ],
})
export class RoomStateModule {}