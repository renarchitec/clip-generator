import { BadRequestException } from '@nestjs/common';
import { PickType } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { z } from 'zod';
import {
  ASPECT_RATIOS,
  CAPTION_LANGUAGES,
  EDITOR_CAPTION_EDIT_MAX,
  EDITOR_ID_REGEX,
  EDITOR_MAX_MOTION_SEGMENTS,
  EDITOR_MAX_PREP_RANGES,
  EDITOR_MAX_PREP_SPAN_SEC,
  EDITOR_MIN_SEGMENT_FRAMES,
  HOOK_MOTION_PRESETS,
  HOOK_TEMPLATES,
  MOTION_EASINGS,
  MOTION_PRESETS,
  REFRAME_MODES,
  TRANSCRIPT_SOURCES,
  editorSegmentFrames,
  normalizeCaptionStyle,
  normalizeCustomHashtags,
  normalizeHookMotion,
} from '@clipper/shared';
import type { ClipEditorSettings, MediaCutSegment, SaveClipEditorRequest } from '@clipper/shared';
import { CreateJobDto } from '../jobs/dto/create-job.dto';
import { watermarkListSchema, watermarkSettingsSchema } from '../watermarks/watermark-helpers';
import { hookDisplayModeSchema, hookOverlayDurationSchema, microPromptSchema } from '../workspaces/engagement-settings';
import {
  canonicalizePrimaryCuts,
  normalizeCaptionCueEditsSyntax,
  validateMotionSegmentsSyntax,
} from './clip-editor-nle.helpers';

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

const captionCueEditSchema = z.object({
  cueId: z.string().regex(EDITOR_ID_REGEX, 'Invalid cueId.'),
  startSec: time.optional(),
  endSec: z.number().finite().positive().optional(),
  text: z.string().optional(),
  hidden: z.boolean().optional(),
}).strict();

const motionSegmentSchema = z.object({
  id: z.string().regex(EDITOR_ID_REGEX, 'Invalid motion segment id.'),
  startSec: time,
  endSec: z.number().finite().positive(),
  preset: z.enum(MOTION_PRESETS),
  intensity: z.number().finite(),
  easing: z.enum(MOTION_EASINGS),
}).strict();

const settingsSchema = z.object({
  start: z.number().finite().nonnegative(),
  end: z.number().finite().positive(),
  primarySegments: primarySegmentsSchema.nullable().optional(),
  splitTimeline: splitTimelineSchema.nullable().optional(),
  captionCueEdits: z.array(captionCueEditSchema).max(EDITOR_CAPTION_EDIT_MAX).nullable().optional(),
  motionSegments: z.array(motionSegmentSchema).max(EDITOR_MAX_MOTION_SEGMENTS).nullable().optional(),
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
}).strict().refine(({ start, end, primarySegments }) => {
  if (primarySegments != null) return true;
  return end - start >= 0.2 - 1e-9 && editorSegmentFrames(start, end) >= EDITOR_MIN_SEGMENT_FRAMES;
}, { path: ['end'], message: 'End must be at least 0.2 seconds (6 frames) after start.' });

const requestSchema = z.object({
  mode: z.enum(['overwrite', 'new']),
  settings: settingsSchema,
  compositionPreviewKey: z.string().regex(EDITOR_ID_REGEX, 'Invalid compositionPreviewKey.').optional(),
}).strict();

const compositionPreviewSchema = z.object({
  settings: settingsSchema,
  baseRevision: z.number().int().nonnegative(),
}).strict();

const captionPrepSchema = z.object({
  ranges: z.array(z.object({ startSec: time, endSec: z.number().finite().positive() }).strict())
    .min(1)
    .max(EDITOR_MAX_PREP_RANGES)
    .optional(),
}).strict();

function normalizeValidatedSettings(
  parsedSettings: z.infer<typeof settingsSchema>,
): SaveClipEditorRequest['settings'] {
  const { captionStyle, sourceWatermark, splitScreen, primarySegments, captionCueEdits, motionSegments, ...rest } = parsedSettings;
  const job = plainToInstance(ClipEditorJobFields, { captionStyle, sourceWatermark, splitScreen });
  const errors = validateSync(job, { whitelist: true, forbidNonWhitelisted: true });
  if (errors.length) throw new BadRequestException(`Pengaturan ${errors[0].property} tidak valid.`);

  let normalizedPrimarySegments: MediaCutSegment[] | null | undefined = primarySegments;
  if (Array.isArray(primarySegments)) {
    const canonical = canonicalizePrimaryCuts(primarySegments);
    if (!canonical) {
      throw new BadRequestException('primarySegments: Primary cuts must be sorted, at least 6 frames long, and non-overlapping.');
    }
    normalizedPrimarySegments = canonical;
  }

  let normalizedCaptionCueEdits: ClipEditorSettings['captionCueEdits'] | undefined = undefined;
  if (captionCueEdits !== undefined) {
    if (captionCueEdits === null || captionCueEdits.length === 0) {
      normalizedCaptionCueEdits = null;
    } else {
      normalizedCaptionCueEdits = normalizeCaptionCueEditsSyntax(captionCueEdits);
    }
  }

  let normalizedMotionSegments: ClipEditorSettings['motionSegments'] | undefined = undefined;
  if (motionSegments !== undefined) {
    if (motionSegments === null || motionSegments.length === 0) {
      normalizedMotionSegments = null;
    } else {
      normalizedMotionSegments = validateMotionSegmentsSyntax(motionSegments);
    }
  }

  return {
    ...rest,
    ...(normalizedPrimarySegments !== undefined ? { primarySegments: normalizedPrimarySegments } : {}),
    ...(normalizedCaptionCueEdits !== undefined ? { captionCueEdits: normalizedCaptionCueEdits } : {}),
    ...(normalizedMotionSegments !== undefined ? { motionSegments: normalizedMotionSegments } : {}),
    ...(rest.customHashtags !== undefined ? { customHashtags: normalizeCustomHashtags(rest.customHashtags) } : {}),
    ...(rest.hookMotion !== undefined ? { hookMotion: normalizeHookMotion(rest.hookMotion) } : {}),
    ...(captionStyle !== undefined ? { captionStyle: normalizeCaptionStyle(captionStyle) } : {}),
    ...(sourceWatermark !== undefined ? { sourceWatermark: sourceWatermark as ClipEditorSettings['sourceWatermark'] } : {}),
    ...(splitScreen !== undefined ? { splitScreen: splitScreen as ClipEditorSettings['splitScreen'] } : {}),
  };
}

export function parseClipEditorRequest(input: unknown): SaveClipEditorRequest {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequestException(`${issue.path.join('.') || 'editor'}: ${issue.message}`);
  }
  return {
    mode: parsed.data.mode,
    settings: normalizeValidatedSettings(parsed.data.settings),
    ...(parsed.data.compositionPreviewKey !== undefined
      ? { compositionPreviewKey: parsed.data.compositionPreviewKey }
      : {}),
  };
}

export function parseCompositionPreviewRequest(input: unknown): {
  settings: SaveClipEditorRequest['settings'];
  baseRevision: number;
} {
  const parsed = compositionPreviewSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequestException(`${issue.path.join('.') || 'compositionPreview'}: ${issue.message}`);
  }
  return {
    settings: normalizeValidatedSettings(parsed.data.settings),
    baseRevision: parsed.data.baseRevision,
  };
}

export function parseCaptionPrepRequest(input: unknown): { ranges?: MediaCutSegment[] } {
  const parsed = captionPrepSchema.safeParse(input ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequestException(`${issue.path.join('.') || 'captionPrep'}: ${issue.message}`);
  }
  if (!parsed.data.ranges) return {};
  let totalSpan = 0;
  for (let i = 0; i < parsed.data.ranges.length; i++) {
    const r = parsed.data.ranges[i];
    if (r.endSec <= r.startSec) {
      throw new BadRequestException(`ranges.${i}: endSec must be greater than startSec.`);
    }
    totalSpan += r.endSec - r.startSec;
  }
  if (totalSpan > EDITOR_MAX_PREP_SPAN_SEC + 1e-6) {
    throw new BadRequestException(`ranges: Total requested span must not exceed ${EDITOR_MAX_PREP_SPAN_SEC} seconds.`);
  }
  return { ranges: parsed.data.ranges };
}
