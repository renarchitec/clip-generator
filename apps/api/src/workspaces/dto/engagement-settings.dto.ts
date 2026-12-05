import { YOUTUBE_CATEGORY_ID_PATTERN, type HookDisplayMode, type HookOverlayDuration, type MicroPromptConfig } from '@clipper/shared';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Matches, registerDecorator } from 'class-validator';
import type { z } from 'zod';
import { hookDisplayModeSchema, hookOverlayDurationSchema, microPromptSchema } from '../engagement-settings';

export function IsSetting(schema: z.ZodTypeAny) {
  return (object: object, propertyName: string) => registerDecorator({
    name: 'isEngagementSetting',
    target: object.constructor,
    propertyName,
    validator: { validate: (value: unknown) => schema.safeParse(value).success },
  });
}

export class YoutubeCategoryDto {
  @IsOptional()
  @IsString()
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @Matches(YOUTUBE_CATEGORY_ID_PATTERN)
  youtubeCategoryId?: string | null;
}

export class WorkspaceEngagementSettingsDto extends YoutubeCategoryDto {
  @IsOptional()
  @IsSetting(hookDisplayModeSchema)
  hookDisplayMode?: HookDisplayMode | null;

  @IsOptional()
  @IsSetting(hookOverlayDurationSchema)
  hookOverlayDuration?: HookOverlayDuration | null;

  @IsOptional()
  @IsSetting(microPromptSchema)
  microPrompt?: MicroPromptConfig | null;
}
