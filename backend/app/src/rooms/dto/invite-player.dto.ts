import { IsInt, Min } from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

export class InvitePlayerDto {
    @ApiProperty({ example: 5 })
    @IsInt()
    @Min(1)
    receiverUserId: number;
}