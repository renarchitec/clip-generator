import { CLIP_GOALS, HOOK_MOTION_PRESETS, HOOK_TEMPLATES, type ClipCandidateScores, type ClipGoal, type HookMotionPreset, type HookTemplate, type HookVariant, type MicroPromptConfig, type SplitPart } from '@clipper/shared';
import { SplitScreenSegmentDto, ThreePanelImagesDto } from '../../media/media.dto';
import { registerDecorator, ValidateIf, ValidationArguments, ValidationOptions } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiExtraModels, ApiPropertyOptional } from '@nestjs/swagger';
import { ClipSelectionDto } from './clip-selection.dto';
import { IsSetting } from '../../workspaces/dto/engagement-settings.dto';
import { clipScoresSchema, hookVariantsSchema, microPromptSchema } from '../../workspaces/engagement-settings';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import type {
  AspectRatio,
  CaptionLanguage,
  CaptionStyle,
  JobMode,
  FreeCrop,
  ReframeMode,
  SourceWatermarkFormat,
  SourceWatermarkIcon,
  SourceWatermarkPlatform,
  SourceWatermarkStyle,
  TranscriptSource,
} from '@clipper/shared';
import {
  ASPECT_RATIOS,
  CAPTION_LANGUAGES,
  CAPTION_POSITION_Y_MAX,
  CAPTION_POSITION_Y_MIN,
  DEFAULT_ASPECT,
  DEFAULT_CAPTION_LANGUAGE,
  DEFAULT_REFRAME,
  MAX_SOURCE_SEC,
  MIN_SOURCE_SEC,
  REFRAME_MODES,
  SOURCE_WATERMARK_FONT_SIZE_MAX,
  SOURCE_WATERMARK_FONT_SIZE_MIN,
  SOURCE_WATERMARK_FORMATS,
  SOURCE_WATERMARK_ICONS,
  SOURCE_WATERMARK_OPACITY_MAX,
  SOURCE_WATERMARK_OPACITY_MIN,
  SOURCE_WATERMARK_PLATFORMS,
  SOURCE_WATERMARK_PREFIX_MAX,
  SOURCE_WATERMARK_STYLES,
  SOURCE_WATERMARK_TEXT_MAX,
  TRANSCRIPT_SOURCES,
  isLayeredFreeCropInput,
  normalizeCaptionStyle,
  normalizeFreeCrop,
  normalizeSourceWatermark,
} from '@clipper/shared';
import { parseWatermarkList, WATERMARK_MAX_PER_JOB, type WatermarkText } from '../../watermarks/watermark-helpers';

class MediaCutSegmentDto {
  @IsNumber()
  @Min(0)
  startSec: number;

  @IsNumber()
  @Min(0)
  endSec: number;
}

export class ManualRangeDto {
  @IsNumber()
  @Min(0)
  start: number;

  @IsNumber()
  @Min(0)
  end: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MediaCutSegmentDto)
  primarySegments?: MediaCutSegmentDto[];

  /** Judul hasil tinjauan LLM; opsional agar rentang transkrip tetap valid. */
  @IsOptional()
  @IsString()
  @MaxLength(70)
  title?: string;

  /** Alasan hasil tinjauan LLM; opsional. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  hookText?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  viralScore?: number;

  @IsOptional()
  @IsSetting(clipScoresSchema)
  scores?: ClipCandidateScores;

  @IsOptional()
  @IsIn(CLIP_GOALS)
  primaryGoalFit?: ClipGoal;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  selectionReason?: string;

  @IsOptional()
  @IsSetting(hookVariantsSchema)
  hookVariants?: HookVariant[];

  @IsOptional()
  @IsSetting(microPromptSchema)
  microPrompt?: MicroPromptConfig;

  @IsOptional()
  @IsArray()
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => SplitScreenSegmentDto)
  splitTimeline?: SplitScreenSegmentDto[];

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => ThreePanelImagesDto)
  panelImages?: ThreePanelImagesDto;

  @ValidateIf((o: ManualRangeDto) => o.splitParts !== undefined)
  @IsArray()
  splitParts?: SplitPart[];
}

/** Pengaturan chroma key (greenscreen) untuk video watermark. */
export class WatermarkChromaKeyDto {
  @IsOptional()
  enabled?: boolean;

  @IsOptional()
  color?: string;

  @IsOptional()
  similarity?: number;

  @IsOptional()
  blend?: number;
}

/** Objek pengaturan watermark; prop didefinisikan agar tidak dihapus ValidationPipe(whitelist). */
export class WatermarkSettingsDto {
  @IsOptional()
  watermarkId?: string;

  @IsOptional()
  x?: number;

  @IsOptional()
  y?: number;

  @IsOptional()
  scale?: number;

  @IsOptional()
  opacity?: number;

  @IsOptional()
  chromaKey?: WatermarkChromaKeyDto | null;

  @IsOptional()
  text?: WatermarkText;
}

/** Pengaturan source watermark (kredit channel/URL sumber); prop didefinisikan untuk whitelist ValidationPipe. */
export class SourceWatermarkDto {
  @IsOptional()
  prefix?: string;

  @IsOptional()
  format?: SourceWatermarkFormat;

  @IsOptional()
  icon?: SourceWatermarkIcon;

  @IsOptional()
  text?: string | null;

  @IsOptional()
  resolvedText?: string | null;

  @IsOptional()
  resolvedPlatform?: SourceWatermarkPlatform | null;

  @IsOptional()
  x?: number;

  @IsOptional()
  y?: number;

  @IsOptional()
  fontSize?: number;

  @IsOptional()
  opacity?: number;

  @IsOptional()
  style?: SourceWatermarkStyle;
}

export class HookMotionDto {
  @IsIn(HOOK_MOTION_PRESETS)
  entrance: HookMotionPreset;

  @IsIn(HOOK_MOTION_PRESETS)
  exit: HookMotionPreset;
}

@ApiExtraModels(WatermarkSettingsDto, WatermarkChromaKeyDto, SourceWatermarkDto, HookMotionDto)
export class CreateJobDto extends ClipSelectionDto {
  @IsIn(['auto', 'manual'])
  mode: JobMode;

  @IsOptional()
  @Matches(/^[\w-]{11}\.\d{1,12}$/)
  liveStreamId?: string | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10)
  clipCount: number = 3;

  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(180)
  targetDurationSec: number = 45;

  /** Wajib untuk mode manual; dicek di service karena bergantung pada `mode`. */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ManualRangeDto)
  ranges?: ManualRangeDto[];

  /** Instruksi preferensi konten untuk pemilihan momen; opsional. */
  @IsOptional()
  @IsString()
  description?: string;

  /** Cara mengubah video landscape jadi portrait; default mengikuti DEFAULT_REFRAME. */
  @IsOptional()
  @IsIn(REFRAME_MODES)
  reframe: ReframeMode = DEFAULT_REFRAME;

  @IsOptional()
  @IsFreeCrop()
  freeCrop?: FreeCrop | null;

  /** Apakah subtitle dibakar ke clip; default true untuk kompatibilitas. */
  @IsOptional()
  @IsBoolean()
  captions: boolean = true;

  @IsOptional()
  @IsBoolean()
  hookBanner?: boolean;

  @IsOptional()
  @IsIn(HOOK_TEMPLATES)
  hookTemplate?: HookTemplate;

  /** Hook entrance/exit presets. Defaults to none/none. */
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => HookMotionDto)
  hookMotion?: HookMotionDto;

  @IsOptional()
  @IsBoolean()
  normalizeAudio?: boolean;

  /** Tata letak dua pembicara (panel atas/bawah); default false. Hanya berlaku untuk aspectRatio 9:16. */
  @IsOptional()
  @IsBoolean()
  twoSpeakers: boolean = false;

  /** Tata letak streamer (facecam di atas); default false. Hanya 9:16; eksklusif dengan twoSpeakers. */
  @IsOptional()
  @IsBoolean()
  facecam: boolean = false;

  /** Rasio output klip; default 9:16. Untuk 1:1 dan 16:9, twoSpeakers dinormalisasi ke false. */
  @IsOptional()
  @IsIn(ASPECT_RATIOS)
  aspectRatio: AspectRatio = DEFAULT_ASPECT;

  /** Bahasa caption sosial: auto (ikut transkrip), id, en; default auto. */
  @IsOptional()
  @IsIn(CAPTION_LANGUAGES)
  captionLanguage: CaptionLanguage = DEFAULT_CAPTION_LANGUAGE;

  @IsOptional()
  @IsIn(TRANSCRIPT_SOURCES)
  transcriptSource?: TranscriptSource;

  /** Hashtag kustom per job (string dipisah spasi/koma atau array string). */
  @IsOptional()
  @IsCustomHashtags()
  customHashtags?: string[] | string | null;

  /**
   * Batas pemindaian sumber dalam detik (60–36000); null/absent = durasi penuh.
   * Hanya berlaku untuk mode auto & preview; mode manual mengabaikannya.
   */
  @IsOptional()
  @IsInt()
  @Min(MIN_SOURCE_SEC)
  @Max(MAX_SOURCE_SEC)
  maxSourceSec?: number | null;

  @IsOptional()
  @IsCaptionStyle()
  captionStyle?: CaptionStyle | null;

  /** Watermark dari pustaka pengguna; null = tanpa watermark. Divalidasi lewat zod. */
  @IsOptional()
  @IsWatermarkSettings()
  @ApiPropertyOptional({ type: Object, nullable: true, description: `Single watermark settings object or array of up to ${WATERMARK_MAX_PER_JOB} layers. Use null for none.` })
  watermark?: WatermarkSettingsDto | WatermarkSettingsDto[] | null;

  /** Watermark kredit sumber channel/URL; null = tidak aktif. */
  @IsOptional()
  @IsSourceWatermark()
  @ApiPropertyOptional({ type: SourceWatermarkDto, nullable: true, description: 'Source channel/URL watermark overlay settings; null for none.' })
  sourceWatermark?: SourceWatermarkDto | null;

  /** Outro dari pustaka pengguna; null = tanpa outro. Divalidasi lewat zod di service. */
  @IsOptional()
  @IsOutroSettings()
  outro?: OutroSettingsDto | null;
}

/** Objek outro; prop didefinisikan agar tidak dihapus ValidationPipe(whitelist). */
export class OutroSettingsDto {
  outroId?: string;
}

/** Izinkan null atau { outroId: string }. */
export function IsOutroSettings(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isOutroSettings',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown, _args: ValidationArguments) {
          if (value === null) return true;
          if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
          return typeof (value as Record<string, unknown>).outroId === 'string';
        },
        defaultMessage() {
          return 'outro harus null atau { outroId }.';
        },
      },
    });
  };
}

/** Izinkan null atau pengaturan watermark yang lolos skema zod. */
export function IsWatermarkSettings(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isWatermarkSettings',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          return value === null || parseWatermarkList(value).ok;
        },
        defaultMessage({ value }: ValidationArguments) {
          const parsed = parseWatermarkList(value);
          return parsed.ok ? 'Pengaturan watermark tidak valid.' : parsed.message;
        },
      },
    });
  };
}


/** Izinkan null atau objek SourceWatermark yang valid. */
export function IsSourceWatermark(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isSourceWatermark',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          if (value === null) return true;
          if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
          const obj = value as Record<string, unknown>;
          if (obj.prefix !== undefined && (typeof obj.prefix !== 'string' || obj.prefix.length > SOURCE_WATERMARK_PREFIX_MAX)) {
            return false;
          }
          if (obj.format !== undefined && (typeof obj.format !== 'string' || !(SOURCE_WATERMARK_FORMATS as readonly string[]).includes(obj.format))) {
            return false;
          }
          if (obj.icon !== undefined && (typeof obj.icon !== 'string' || !(SOURCE_WATERMARK_ICONS as readonly string[]).includes(obj.icon))) {
            return false;
          }
          if (
            obj.resolvedPlatform !== undefined &&
            obj.resolvedPlatform !== null &&
            (typeof obj.resolvedPlatform !== 'string' ||
              !(SOURCE_WATERMARK_PLATFORMS as readonly string[]).includes(obj.resolvedPlatform))
          ) {
            return false;
          }
          if (obj.text !== undefined && obj.text !== null && (typeof obj.text !== 'string' || obj.text.length > SOURCE_WATERMARK_TEXT_MAX)) {
            return false;
          }
          if (obj.format === 'custom' && (typeof obj.text !== 'string' || !obj.text.trim())) {
            return false;
          }
          if (obj.style !== undefined && (typeof obj.style !== 'string' || !(SOURCE_WATERMARK_STYLES as readonly string[]).includes(obj.style))) {
            return false;
          }
          for (const coord of ['x', 'y'] as const) {
            const v = obj[coord];
            if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) {
              return false;
            }
          }
          if (
            obj.fontSize !== undefined &&
            (typeof obj.fontSize !== 'number' ||
              !Number.isFinite(obj.fontSize) ||
              obj.fontSize < SOURCE_WATERMARK_FONT_SIZE_MIN ||
              obj.fontSize > SOURCE_WATERMARK_FONT_SIZE_MAX)
          ) {
            return false;
          }
          if (
            obj.opacity !== undefined &&
            (typeof obj.opacity !== 'number' ||
              !Number.isFinite(obj.opacity) ||
              obj.opacity < SOURCE_WATERMARK_OPACITY_MIN ||
              obj.opacity > SOURCE_WATERMARK_OPACITY_MAX)
          ) {
            return false;
          }
          return normalizeSourceWatermark(value) !== null;
        },
        defaultMessage() {
          return 'sourceWatermark harus null atau objek pengaturan source watermark yang valid.';
        },
      },
    });
  };
}

/** Allow null, legacy freeCrop, or valid layered freeCrop (1..=4 layers with unit bounds). */
export function IsFreeCrop(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isFreeCrop',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          if (value === null || value === undefined) return true;
          if (typeof value !== 'object' || Array.isArray(value)) return false;
          if (isLayeredFreeCropInput(value)) return normalizeFreeCrop(value) !== null;
          return true;
        },
        defaultMessage() {
          return 'freeCrop must be null, a legacy crop, or 1-4 valid normalized layers within [0, 1].';
        },
      },
    });
  };
}

/** Izinkan null atau objek CaptionStyle yang bisa dinormalisasi. */
export function IsCaptionStyle(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({ name: 'isCaptionStyle', target: object.constructor, propertyName, options: validationOptions,
      validator: {
        validate(value: unknown) {
          if (value === null) return true;
          if (normalizeCaptionStyle(value) === null) return false;
          const { positionY } = value as Record<string, unknown>;
          return positionY === undefined || positionY === null || (
            typeof positionY === 'number' && Number.isFinite(positionY) &&
            positionY >= CAPTION_POSITION_Y_MIN && positionY <= CAPTION_POSITION_Y_MAX
          );
        },
        defaultMessage() {
          return 'captionStyle harus null atau objek gaya subtitle yang valid (positionY: 0,05–0,95 atau null).';
        },
      },
    });
  };
}

/** Izinkan null, undefined, string (<= 500 chars), atau array string (<= 30 item, masing-masing <= 100 chars). */
export function IsCustomHashtags(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string): void {
    registerDecorator({
      name: 'isCustomHashtags',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          if (value === null || value === undefined) return true;
          if (typeof value === 'string') return value.length <= 500;
          if (Array.isArray(value)) {
            return (
              value.length <= 30 &&
              value.every((item) => typeof item === 'string' && item.length <= 100)
            );
          }
          return false;
        },
        defaultMessage() {
          return 'customHashtags harus string (maks 500 karakter) atau array string (maks 30 item, maks 100 karakter per item).';
        },
      },
    });
  };
}
