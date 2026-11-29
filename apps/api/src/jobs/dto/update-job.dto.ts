import { EXISTING_CLIPS_POLICIES, type ExistingClipsPolicy } from '@clipper/shared';
import { IsIn, IsOptional } from 'class-validator';
import { CreateJobDto } from './create-job.dto';

export class UpdateJobDto extends CreateJobDto {
  /** Nasib klip yang sudah selesai di job ini: 'replace' (hapus & render ulang) atau 'keep' (pertahankan). */
  @IsOptional()
  @IsIn(EXISTING_CLIPS_POLICIES)
  existingClips?: ExistingClipsPolicy;
}
