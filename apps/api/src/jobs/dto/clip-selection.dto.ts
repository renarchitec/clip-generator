import { CLIP_GOALS, WORKSPACE_CAPTION_TEXT_LIMITS, type ClipGoal } from '@clipper/shared';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { IntersectionType } from '@nestjs/swagger';
import { MediaSourcesDto } from '../../media/media.dto';
import { WorkspaceEngagementSettingsDto } from '../../workspaces/dto/engagement-settings.dto';

export class ClipSelectionDto extends IntersectionType(MediaSourcesDto, WorkspaceEngagementSettingsDto) {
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
