import { CLIP_GOALS, WORKSPACE_CAPTION_TEXT_LIMITS, type ClipGoal } from '@clipper/shared';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { MediaSourcesDto } from '../../media/media.dto';

export class ClipSelectionDto extends MediaSourcesDto {
  @IsOptional()
  @IsString()
  workspaceId?: string | null;

  @IsOptional()
  @IsIn(CLIP_GOALS)
  clipGoal?: ClipGoal;

  @IsOptional()
  @IsString()
  @MaxLength(WORKSPACE_CAPTION_TEXT_LIMITS.niche)
  niche?: string;

  @IsOptional()
  @IsString()
  @MaxLength(WORKSPACE_CAPTION_TEXT_LIMITS.brandVoice)
  brandVoice?: string;

  @IsOptional()
  @IsString()
  @MaxLength(WORKSPACE_CAPTION_TEXT_LIMITS.channelHandle)
  channelHandle?: string;
}
