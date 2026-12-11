import { ApiProperty } from '@nestjs/swagger';
import { Allow } from 'class-validator';

export class LeaveQuickRaceDto {
  @ApiProperty({ example: 'queue-123' })
  @Allow()
  queueId?: unknown;
}
