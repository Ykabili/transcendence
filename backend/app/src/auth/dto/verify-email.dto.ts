import {
  IsString,
  IsNotEmpty,
  Matches,
} from 'class-validator';

export class VerifyEmailDto {
  @IsString()
  @IsNotEmpty()
  @Matches(/^[a-f0-9]{64}$/, {
    message: 'Invalid verification token format.',
  })
  token!: string;
}