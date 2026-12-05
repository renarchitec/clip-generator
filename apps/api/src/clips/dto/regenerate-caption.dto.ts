import { IsIn, IsOptional, IsUUID, ValidateIf } from 'class-validator';
import { CAPTION_LANGUAGES, CLIP_GOALS, SHARE_SAVE_ACTIONS, type CaptionLanguage, type ClipGoal, type ShareSaveAction } from '@clipper/shared';

/** Body POST /api/clips/:id/caption. */
export class RegenerateCaptionDto {
  @IsOptional()
  @IsIn(CAPTION_LANGUAGES)
  language?: CaptionLanguage;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(CLIP_GOALS)
  clipGoal?: ClipGoal;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(SHARE_SAVE_ACTIONS)
  shareSaveAction?: ShareSaveAction;

  @ValidateIf((_, value) => value !== undefined)
  @IsUUID('4')
  workspaceId?: string;
}
