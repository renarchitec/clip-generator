import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNotEmpty, IsNumber, IsObject,
  IsOptional, IsString, IsUrl, Max, MaxLength, Min, ValidateIf, ValidateNested,
} from 'class-validator';
import {
  IMAGE_GEN_MODEL_MAX_LENGTH, MEDIA_SOURCE_KINDS, MEDIA_TYPES, MEDIA_UPLOAD_MAX_DURATION_SEC, SPLIT_MATCH_MODES, SPLIT_PANEL_FITS,
  SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_ZOOM_MAX, SPLIT_PANEL_ZOOM_MIN, SPLIT_SCREEN_MAX_CLIPS, SPLIT_SCREEN_RATIOS, SPLIT_THREE_PANEL_MAX_SIDE_PCT, SPLIT_THREE_PANEL_MIN_SIDE_PCT,
  SPLIT_SYNC_OFFSET_MIN, SPLIT_SYNC_OFFSET_MAX, SPLIT_TWO_PANEL_MAX_PCT,
} from '@clipper/shared';
import type {
  GenerateImageJobData, ImageGenSettingsPatch, MediaSourceKind, MediaType, SplitMatchMode, SplitPanelFit, SplitScreenRatio,
  SplitScreenSegment, WebImageOrientation, WebImageSearchSource,
} from '@clipper/shared';

const trim = ({ value }: { value: unknown }) => typeof value === 'string' ? value.trim() : value;
const imageAspectRatios = ['1:1', '16:9', '4:3'] as const;
const webImageOrientations = ['landscape', 'portrait', 'any'] as const;
const webImageSources = ['auto', 'web', 'wikimedia'] as const;
const promptMaxLength = 2000;

export class MediaActionSourceDto {
  @IsIn(MEDIA_SOURCE_KINDS)
  kind: MediaSourceKind;

  @ValidateIf((source: MediaActionSourceDto) => source.kind === 'url' || source.url !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(2048)
  url?: string;

  @ValidateIf((source: MediaActionSourceDto) => source.kind === 'upload' || source.mediaId !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  mediaId?: string;

  @ValidateIf((source: MediaActionSourceDto) => source.kind === 'clip' || source.clipId !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  clipId?: string;
}

export class CaptureMediaFrameDto extends MediaActionSourceDto {
  @IsNumber()
  @Min(0)
  @Max(MEDIA_UPLOAD_MAX_DURATION_SEC)
  atSec: number;
}

export class FindMediaMomentDto extends MediaActionSourceDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(promptMaxLength)
  prompt: string;

  @IsOptional()
  @IsNumber()
  @Min(2)
  @Max(MEDIA_UPLOAD_MAX_DURATION_SEC)
  targetDurationSec?: number;
}

export class GenerateMediaImageDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(promptMaxLength)
  prompt: string;

  @IsOptional()
  @IsIn(imageAspectRatios)
  aspectRatio?: GenerateImageJobData['aspectRatio'];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(IMAGE_GEN_MODEL_MAX_LENGTH)
  imageModel?: string;
}

export class ImageGenSettingsDto implements ImageGenSettingsPatch {
  @Transform(trim)
  @IsString()
  @MaxLength(IMAGE_GEN_MODEL_MAX_LENGTH)
  imageGenModel: string;
}

export class SearchWebImagesDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  query: string;

  @IsOptional()
  @IsIn(webImageOrientations)
  orientation?: WebImageOrientation;

  @IsOptional()
  @IsIn(webImageSources)
  source?: WebImageSearchSource;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  limit?: number;
}

export class ImportWebImageDto {
  @Transform(trim)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  url: string;

  @IsOptional()
  @Transform(trim)
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  fallbackUrl?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  name?: string;
}

export class PrimaryMediaSourceDto {
  @IsIn(MEDIA_SOURCE_KINDS)
  kind: MediaSourceKind;

  @IsOptional()
  @IsString()
  url?: string;

  @ValidateIf((source: PrimaryMediaSourceDto) => source.kind === 'upload')
  @IsString()
  @IsNotEmpty()
  mediaId?: string;

  @ValidateIf((source: PrimaryMediaSourceDto) => source.kind === 'clip')
  @IsString()
  @IsNotEmpty()
  clipId?: string;

  @IsOptional()
  @IsString()
  label?: string;
}

export class SplitScreenClipDto extends PrimaryMediaSourceDto {
  @IsOptional()
  @IsIn(MEDIA_TYPES)
  mediaType?: MediaType;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(promptMaxLength)
  momentPrompt?: string | null;

  @IsOptional()
  @IsString()
  id?: string;

  @IsOptional()
  @IsString()
  description?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  startSec?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  endSec?: number | null;
}

export class SplitScreenDto {
  @IsOptional()
  @IsIn(['three_panel'])
  layout?: 'three_panel';

  @IsBoolean()
  enabled: boolean;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsIn(SPLIT_SCREEN_RATIOS)
  ratio: SplitScreenRatio;

  @IsOptional()
  @IsInt()
  @Min(SPLIT_THREE_PANEL_MIN_SIDE_PCT)
  @Max(SPLIT_TWO_PANEL_MAX_PCT)
  topPct?: number;

  @IsOptional()
  @IsInt()
  @Min(SPLIT_THREE_PANEL_MIN_SIDE_PCT)
  @Max(SPLIT_THREE_PANEL_MAX_SIDE_PCT)
  bottomPct?: number;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsBoolean()
  swap: boolean;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsIn(SPLIT_PANEL_FITS)
  primaryFit: SplitPanelFit;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsIn(SPLIT_PANEL_FITS)
  secondaryFit: SplitPanelFit;

  @IsOptional()
  @IsIn(SPLIT_PANEL_FITS)
  topFit?: SplitPanelFit;

  @IsOptional()
  @IsIn(SPLIT_PANEL_FITS)
  bottomFit?: SplitPanelFit;

  @IsOptional()
  @IsNumber()
  @Min(SPLIT_PANEL_ZOOM_MIN)
  @Max(SPLIT_PANEL_ZOOM_MAX)
  topZoom?: number;

  @IsOptional()
  @IsNumber()
  @Min(-SPLIT_PANEL_PAN_LIMIT)
  @Max(SPLIT_PANEL_PAN_LIMIT)
  topPanX?: number;

  @IsOptional()
  @IsNumber()
  @Min(-SPLIT_PANEL_PAN_LIMIT)
  @Max(SPLIT_PANEL_PAN_LIMIT)
  topPanY?: number;

  @IsOptional()
  @IsNumber()
  @Min(SPLIT_PANEL_ZOOM_MIN)
  @Max(SPLIT_PANEL_ZOOM_MAX)
  bottomZoom?: number;

  @IsOptional()
  @IsNumber()
  @Min(-SPLIT_PANEL_PAN_LIMIT)
  @Max(SPLIT_PANEL_PAN_LIMIT)
  bottomPanX?: number;

  @IsOptional()
  @IsNumber()
  @Min(-SPLIT_PANEL_PAN_LIMIT)
  @Max(SPLIT_PANEL_PAN_LIMIT)
  bottomPanY?: number;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsNumber()
  secondaryVolume: number;

  @ValidateIf((config: SplitScreenDto) => config.layout !== 'three_panel')
  @IsOptional()
  @IsNumber()
  @Min(SPLIT_SYNC_OFFSET_MIN)
  @Max(SPLIT_SYNC_OFFSET_MAX)
  syncOffsetSec?: number;

  @ValidateIf((config: SplitScreenDto) => config.layout !== 'three_panel')
  @IsOptional()
  @IsBoolean()
  loopSecondary?: boolean;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsIn(SPLIT_MATCH_MODES)
  matchMode: SplitMatchMode;

  @ValidateIf((config: SplitScreenDto) => config.enabled)
  @IsArray()
  @ArrayMaxSize(SPLIT_SCREEN_MAX_CLIPS)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SplitScreenClipDto)
  clips: SplitScreenClipDto[];
}

export class ThreePanelImageSourceDto {
  @IsIn(['upload'])
  kind: 'upload';

  @IsOptional()
  @IsIn(['image'])
  mediaType?: 'image';

  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(128)
  mediaId: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(200)
  label?: string;
}

export class ThreePanelImagesDto {
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ThreePanelImageSourceDto)
  top?: ThreePanelImageSourceDto;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ThreePanelImageSourceDto)
  bottom?: ThreePanelImageSourceDto;
}

export class MediaSourcesDto {
  @ValidateIf((dto: MediaSourcesDto) => !dto.primarySource || (dto.primarySource.kind === 'url' && (!!dto.url || !dto.primarySource.url)))
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  url?: string;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => PrimaryMediaSourceDto)
  primarySource?: PrimaryMediaSourceDto | null;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SplitScreenDto)
  splitScreen?: SplitScreenDto | null;
}

export class SplitScreenSegmentDto implements SplitScreenSegment {
  @IsNumber()
  @Min(0)
  atStart: number;

  @IsNumber()
  @Min(0)
  atEnd: number;

  @IsString()
  @IsNotEmpty()
  clipId: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  sourceStartSec?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  sourceEndSec?: number;

  @IsOptional()
  @IsString()
  reason?: string;
}
