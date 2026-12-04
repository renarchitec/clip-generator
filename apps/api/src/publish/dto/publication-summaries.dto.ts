import { ArrayMaxSize, IsArray, IsString } from 'class-validator';

export class PublicationSummariesDto {
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  clipIds!: string[];
}
