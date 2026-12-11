import { Transform } from 'class-transformer';
import {
  IsString,
  IsNotEmpty,
  IsIn,
} from 'class-validator';

export class CreateParagraphDto {
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value
  )
  @IsString()
  @IsNotEmpty()
  text!: string;

  @IsIn(['easy', 'medium', 'hard'])
  difficulty!: 'easy' | 'medium' | 'hard';
}