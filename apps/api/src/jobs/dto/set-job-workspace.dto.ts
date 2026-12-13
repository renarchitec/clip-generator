import { JOB_BULK_MAX } from '@clipper/shared';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsNotEmpty, IsString, ValidateIf } from 'class-validator';

export class SetJobWorkspaceDto {
  @ValidateIf((_, value) => value !== null)
  @IsString()
  workspaceId!: string | null;
}

export class BulkDeleteJobsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(JOB_BULK_MAX)
  @IsString({ each: true })
  @IsNotEmpty({ each: true })
  jobIds!: string[];
}
