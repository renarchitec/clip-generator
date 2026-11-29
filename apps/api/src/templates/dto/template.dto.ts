import { Transform } from 'class-transformer';
import { IsBoolean, IsObject, IsOptional, IsString, Length } from 'class-validator';
import { WORKSPACE_TEMPLATE_NAME_MAX } from '@clipper/shared';

const trimName = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : value;

export class CreateWorkspaceTemplateDto {
  @Transform(trimName)
  @IsString()
  @Length(1, WORKSPACE_TEMPLATE_NAME_MAX)
  name: string;

  @IsObject()
  settings: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class UpdateWorkspaceTemplateDto {
  @IsOptional()
  @Transform(trimName)
  @IsString()
  @Length(1, WORKSPACE_TEMPLATE_NAME_MAX)
  name?: string;

  @IsOptional()
  @IsObject()
  settings?: Record<string, unknown>;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}
