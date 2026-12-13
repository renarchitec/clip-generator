import { JOB_BULK_MAX } from '@clipper/shared';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, ValidateBy, ValidateIf } from 'class-validator';

const ASCII_WS_EDGE = /^[ \t\r\n]+|[ \t\r\n]+$/g;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;

export function normalizeBulkJobId(raw: string): string | null {
  const trimmed = raw.replace(ASCII_WS_EDGE, '');
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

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
  @ValidateBy(
    {
      name: 'validBulkJobId',
      validator: {
        validate: (value: unknown) => typeof value === 'string' && normalizeBulkJobId(value) !== null,
        defaultMessage: () => 'jobIds must contain non-empty strings without control characters',
      },
    },
    { each: true },
  )
  jobIds!: string[];
}
