import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { API_TOKEN_EXPIRES_DAYS_MAX, API_TOKEN_NAME_MAX } from '@clipper/shared';

/** Body POST /api/api-tokens. */
export class CreateApiTokenDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty()
  @MaxLength(API_TOKEN_NAME_MAX)
  name: string;

  /** Kosong/absen = tanpa kedaluwarsa. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(API_TOKEN_EXPIRES_DAYS_MAX)
  expiresInDays?: number;
}
