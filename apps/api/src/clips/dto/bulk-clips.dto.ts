import { ArrayMaxSize, ArrayMinSize, IsArray, IsNotEmpty, IsString, ValidateIf } from 'class-validator';
import { CLIP_BULK_MAX } from '@clipper/shared';

export class BulkDeleteClipsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CLIP_BULK_MAX)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  clipIds!: string[];
}

export class BulkMoveClipsWorkspaceDto extends BulkDeleteClipsDto {
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @IsNotEmpty()
  workspaceId!: string | null;
}
