import { WORKSPACE_COLORS, WORKSPACE_ICONS, type WorkspaceColor, type WorkspaceIcon } from '@clipper/shared';
import { IsIn, IsObject, IsOptional, IsString, ValidateIf } from 'class-validator';
import { WorkspaceEngagementSettingsDto } from './engagement-settings.dto';

class WorkspaceDetailsDto extends WorkspaceEngagementSettingsDto {
  @IsOptional()
  @IsIn(WORKSPACE_COLORS)
  color?: WorkspaceColor | null;

  @IsOptional()
  @IsIn(WORKSPACE_ICONS)
  icon?: WorkspaceIcon | null;

  @IsOptional()
  @IsObject()
  preset?: Record<string, unknown> | null;
}

export class CreateWorkspaceDto extends WorkspaceDetailsDto {
  @IsString()
  name!: string;
}

export class UpdateWorkspaceDto extends WorkspaceDetailsDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  name?: string;
}
