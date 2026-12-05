import { BadRequestException } from '@nestjs/common';
import { PickType } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { z } from 'zod';
import {
  ASPECT_RATIOS, CAPTION_LANGUAGES, HOOK_MOTION_PRESETS, HOOK_TEMPLATES, REFRAME_MODES, TRANSCRIPT_SOURCES,
  normalizeCaptionStyle, normalizeCustomHashtags, normalizeHookMotion,
} from '@clipper/shared';
import type { ClipEditorSettings, SaveClipEditorRequest } from '@clipper/shared';
import { CreateJobDto } from '../jobs/dto/create-job.dto';
import { watermarkListSchema, watermarkSettingsSchema } from '../watermarks/watermark-helpers';
import { hookDisplayModeSchema, hookOverlayDurationSchema, microPromptSchema } from '../workspaces/engagement-settings';

const ClipEditorJobFields = PickType(CreateJobDto, ['captionStyle', 'sourceWatermark', 'splitScreen'] as const);

const unit = z.number().finite().min(0).max(1);
const rect = z.object({ x: unit, y: unit, w: unit.positive(), h: unit.positive() }).strict()
  .refine(({ x, y, w, h }) => x + w <= 1 + 1e-9 && y + h <= 1 + 1e-9, 'Crop must fit inside the source.');

const time = z.number().finite().nonnegative();
function validCuts(windows: [number, number][]) {
  return windows.every(([start, end], i) => end - start >= 0.2 - 1e-9
    && (i === 0 || start >= windows[i - 1][1] - 0.001));
}

export const primarySegmentsSchema = z.array(z.object({ startSec: time, endSec: time }).strict())
  .min(1).max(30).refine((cuts) => validCuts(cuts.map(({ startSec, endSec }) => [startSec, endSec])),
    'Primary cuts must be sorted, at least 0.2 seconds long, and non-overlapping.');

export function validSecondarySourceEnd({ sourceStartSec, sourceEndSec }: { sourceStartSec?: number; sourceEndSec?: number }) {
  return sourceEndSec == null || sourceEndSec > (sourceStartSec ?? 0) + 0.05;
}

const splitTimelineSchema = z.array(z.object({
  clipId: z.string().min(1),
  atStart: time,
  atEnd: time,
  sourceStartSec: time.optional(),
  sourceEndSec: time.optional(),
  reason: z.string().optional(),
}).strict().refine(validSecondarySourceEnd, 'The secondary source end must be more than 0.05 seconds after its start.'))
  .min(1).max(30).refine((cuts) => validCuts(cuts.map(({ atStart, atEnd }) => [atStart, atEnd])),
    'Secondary cuts must be sorted, at least 0.2 seconds long, and non-overlapping.');

const requestSchema = z.object({
  mode: z.enum(['overwrite', 'new']),
  settings: z.object({
    start: z.number().finite().nonnegative(),
    end: z.number().finite().positive(),
    primarySegments: primarySegmentsSchema.nullable().optional(),
    splitTimeline: splitTimelineSchema.nullable().optional(),
    reframe: z.enum(REFRAME_MODES).optional(),
    freeCrop: z.object({ centerX: unit, centerY: unit, scale: z.number().finite().min(1).max(8) }).nullable().optional(),
    captions: z.boolean().optional(),
    hookBanner: z.boolean().optional(),
    hookDisplayMode: hookDisplayModeSchema.optional(),
    hookOverlayDuration: hookOverlayDurationSchema.optional(),
    microPrompt: microPromptSchema.optional(),
    hookTemplate: z.enum(HOOK_TEMPLATES).optional(),
    hookMotion: z.object({
      entrance: z.enum(HOOK_MOTION_PRESETS),
      exit: z.enum(HOOK_MOTION_PRESETS),
    }).strict().optional(),
    hookText: z.string().trim().refine((text) => Array.from(text).length <= 80 && !text.includes('\u0000'),
      'Hook must have at most 80 characters and contain no NUL.').nullable().optional(),
    normalizeAudio: z.boolean().optional(),
    twoSpeakers: z.boolean().optional(),
    facecam: z.boolean().optional(),
    facecamLayout: z.object({ facecam: rect, content: rect, ratio: unit.gt(0).lt(1), swap: z.boolean() }).strict().nullable().optional(),
    aspectRatio: z.enum(ASPECT_RATIOS).optional(),
    captionLanguage: z.enum(CAPTION_LANGUAGES).optional(),
    transcriptSource: z.enum(TRANSCRIPT_SOURCES).optional(),
    customHashtags: z.array(z.string().max(100)).max(30).optional(),
    captionStyle: z.record(z.unknown()).nullable().optional(),
    watermark: z.union([watermarkSettingsSchema, watermarkListSchema]).nullable().optional(),
    sourceWatermark: z.record(z.unknown()).nullable().optional(),
    outro: z.object({ outroId: z.string().min(1).max(64) }).strict().nullable().optional(),
    splitScreen: z.record(z.unknown()).nullable().optional(),
  }).strict().refine(({ start, end, primarySegments }) => primarySegments != null || end > start,
    { path: ['end'], message: 'End must be after start.' }),
}).strict();

export function parseClipEditorRequest(input: unknown): SaveClipEditorRequest {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequestException(`${issue.path.join('.') || 'editor'}: ${issue.message}`);
  }
  const { captionStyle, sourceWatermark, splitScreen, ...rest } = parsed.data.settings;
  // Reuse job validation, including nested split media references (no filePath allowed).
  const job = plainToInstance(ClipEditorJobFields, { captionStyle, sourceWatermark, splitScreen });
  const errors = validateSync(job, { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length) throw new BadRequestException(`Pengaturan ${errors[0].property} tidak valid.`);
  return {
    mode: parsed.data.mode,
    settings: {
      ...rest,
      ...(rest.customHashtags !== undefined ? { customHashtags: normalizeCustomHashtags(rest.customHashtags) } : {}),
      ...(rest.hookMotion !== undefined ? { hookMotion: normalizeHookMotion(rest.hookMotion) } : {}),
      ...(captionStyle !== undefined ? { captionStyle: normalizeCaptionStyle(captionStyle) } : {}),
      ...(sourceWatermark !== undefined ? { sourceWatermark: sourceWatermark as ClipEditorSettings['sourceWatermark'] } : {}),
      ...(splitScreen !== undefined ? { splitScreen: splitScreen as ClipEditorSettings['splitScreen'] } : {}),
    },
  };
}
