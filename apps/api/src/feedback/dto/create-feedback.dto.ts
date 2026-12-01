import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  FEEDBACK_CATEGORIES,
  FEEDBACK_COMMENT_MAX,
  FEEDBACK_RATING_MAX,
  FEEDBACK_RATING_MIN,
  FEEDBACK_SOURCES,
  type FeedbackCategory,
  type FeedbackSource,
} from '@clipper/shared';

export class CreateFeedbackDto {
  @Type(() => Number)
  @IsInt()
  @Min(FEEDBACK_RATING_MIN)
  @Max(FEEDBACK_RATING_MAX)
  rating: number;

  @IsOptional()
  @IsIn(FEEDBACK_CATEGORIES)
  category?: FeedbackCategory;

  @IsOptional()
  @IsString()
  @MaxLength(FEEDBACK_COMMENT_MAX)
  comment?: string;

  @IsOptional()
  @IsUUID()
  jobId?: string;

  @IsOptional()
  @IsIn(FEEDBACK_SOURCES)
  source?: FeedbackSource;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  pagePath?: string;
}
