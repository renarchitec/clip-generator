import { IsString, ValidateIf } from 'class-validator';

export class SetJobWorkspaceDto {
  @ValidateIf((_, value) => value !== null)
  @IsString()
  workspaceId!: string | null;
}
