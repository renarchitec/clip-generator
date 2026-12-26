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
  FREE_CROP_BOUNDARY_EPSILON,
  FREE_CROP_MAX_LAYERS,
  HOOK_MOTION_PRESETS,
  HOOK_TEMPLATES,
  MOTION_EASINGS,
  MOTION_PRESETS,
  REFRAME_MODES,
  SPLIT_SYNC_OFFSET_MAX,
  SPLIT_SYNC_OFFSET_MIN,
  TRANSCRIPT_SOURCES,
  editorSegmentFrames,
  normalizeCaptionStyle,
  normalizeCustomHashtags,
  normalizeFreeCrop,
  normalizeFreeCropLayer,
  normalizeHookMotion,
  normalizeSplitSyncOffset,
} from '@clipper/shared';
import type { ClipEditorSettings, MediaCutSegment, SaveClipEditorRequest, SplitPart, SplitScreenConfig } from '@clipper/shared';
import { CreateJobDto } from '../jobs/dto/create-job.dto';
import { watermarkListSchema, watermarkSettingsSchema } from '../watermarks/watermark-helpers';
import { hookDisplayModeSchema, hookOverlayDurationSchema, hookOverlayPositionSchema, microPromptSchema } from '../workspaces/engagement-settings';
import {
  canonicalizePrimaryCuts,
  normalizeCaptionCueEditsSyntax,
  validateMotionSegmentsSyntax,
} from './clip-editor-nle.helpers';

const ClipEditorJobFields = PickType(CreateJobDto, ['captionStyle', 'sourceWatermark', 'splitScreen'] as const);

const unit = z.number().finite().min(0).max(1);
const rect = z.object({ x: unit, y: unit, w: unit.positive(), h: unit.positive() }).strict()
  .refine(({ x, y, w, h }) => x + w <= 1 + 1e-9 && y + h <= 1 + 1e-9, 'Crop must fit inside the source.');

const freeCropLayerSchema = z.object({
  x: unit,
  y: unit,
  width: unit.gt(0),
  height: unit.gt(0),
  outX: unit,
  outY: unit,
  outWidth: unit.gt(0),
  outHeight: unit.gt(0),
}).superRefine((layer, ctx) => {
  if (layer.x + layer.width > 1 + FREE_CROP_BOUNDARY_EPSILON) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['width'], message: 'x + width must be <= 1.' });
  }
  if (layer.y + layer.height > 1 + FREE_CROP_BOUNDARY_EPSILON) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['height'], message: 'y + height must be <= 1.' });
  }
  if (layer.outX + layer.outWidth > 1 + FREE_CROP_BOUNDARY_EPSILON) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outWidth'], message: 'outX + outWidth must be <= 1.' });
  }
  if (layer.outY + layer.outHeight > 1 + FREE_CROP_BOUNDARY_EPSILON) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['outHeight'], message: 'outY + outHeight must be <= 1.' });
  }
  if (!normalizeFreeCropLayer(layer)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Layer geometry must have positive width and height inside [0, 1].' });
  }
});

const legacyFreeCropSchema = z.object({
  centerX: unit,
  centerY: unit,
  scale: z.number().finite().min(1).max(8),
});
const layeredFreeCropSchema = z.object({
  layers: z.array(freeCropLayerSchema).min(1).max(FREE_CROP_MAX_LAYERS),
});
const freeCropSchema = z.unknown().transform((val, ctx) => {
  if (!val || typeof val !== 'object' || Array.isArray(val)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'freeCrop must be an object.' });
    return z.NEVER;
  }
  const raw = val as Record<string, unknown>;
  const hasLayers = 'layers' in raw && raw.layers !== undefined;
  const parsed = hasLayers
    ? layeredFreeCropSchema.safeParse(val)
    : legacyFreeCropSchema.safeParse(val);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) ctx.addIssue(issue);
    return z.NEVER;
  }
  return parsed.data;
});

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

const primaryCutIndicesSchema = z.array(z.number().int().nonnegative())
  .min(1)
  .max(30)
  .refine(
    (indices) => indices.every((idx, i) => i === 0 || idx > indices[i - 1]),
    'primaryCutIndices must be unique and strictly ascending.',
  );

const threePanelImageSourceSchema = z.object({
  kind: z.literal('upload'),
  mediaType: z.literal('image'),
  mediaId: z.string().trim().min(1),
  label: z.string().max(200).optional(),
}).strict();

const threePanelImagesSchema = z.object({
  top: threePanelImageSourceSchema.optional(),
  bottom: threePanelImageSourceSchema.optional(),
}).strict();

const brollSplitPartSchema = z.object({
  kind: z.literal('broll'),
  primaryCutIndices: primaryCutIndicesSchema,
  splitTimeline: splitTimelineSchema,
  syncOffsetSec: z.number().finite().min(SPLIT_SYNC_OFFSET_MIN).max(SPLIT_SYNC_OFFSET_MAX).optional(),
  loopSecondary: z.boolean().optional(),
}).strict();

const emptySplitPartSchema = z.object({
  kind: z.literal('empty'),
  primaryCutIndices: primaryCutIndicesSchema,
}).strict();

const bannersSplitPartSchema = z.object({
  kind: z.literal('banners'),
  primaryCutIndices: primaryCutIndicesSchema,
  panelImages: threePanelImagesSchema.optional(),
}).strict();

export const splitPartsSchema = z.array(
  z.discriminatedUnion('kind', [
    brollSplitPartSchema,
    emptySplitPartSchema,
    bannersSplitPartSchema,
  ]),
).min(1).max(30);

export function validateAndNormalizeSplitParts(
  parts: SplitPart[],
  primaryCuts: readonly MediaCutSegment[],
  splitScreen: Pick<SplitScreenConfig, 'enabled' | 'layout' | 'clips'> | null | undefined,
): SplitPart[] {
  if (!splitScreen?.enabled) {
    throw new BadRequestException('splitParts requires splitScreen to be enabled.');
  }
  const cutCount = primaryCuts.length;
  if (cutCount < 1 || cutCount > 30) {
    throw new BadRequestException('Primary cuts count must be between 1 and 30.');
  }
  if (parts.length < 1 || parts.length > 30) {
    throw new BadRequestException('splitParts must contain between 1 and 30 entries.');
  }

  const seen = new Set<number>();
  let prevFirst = -1;
  for (let i = 0; i < parts.length; i++) {
    const indices = parts[i].primaryCutIndices;
    if (!indices.length) {
      throw new BadRequestException(`splitParts.${i}: primaryCutIndices must not be empty.`);
    }
    if (indices[0] <= prevFirst) {
      throw new BadRequestException('splitParts entries must be sorted by their first primaryCutIndex.');
    }
    prevFirst = indices[0];
    for (let j = 0; j < indices.length; j++) {
      const idx = indices[j];
      if (!Number.isInteger(idx) || idx < 0 || idx >= cutCount) {
        throw new BadRequestException(`splitParts.${i}: primaryCutIndex ${idx} is out of range.`);
      }
      if (j > 0 && idx <= indices[j - 1]) {
        throw new BadRequestException(`splitParts.${i}: primaryCutIndices must be strictly ascending.`);
      }
      if (seen.has(idx)) {
        throw new BadRequestException(`splitParts: primaryCutIndex ${idx} is duplicated.`);
      }
      seen.add(idx);
    }
  }
  if (seen.size !== cutCount) {
    throw new BadRequestException('splitParts must partition all primary cuts exactly once.');
  }

  const isThreePanel = splitScreen.layout === 'three_panel';
  const clipIds = new Set(splitScreen.clips.map((c) => c.id));

  return parts.map((part, i): SplitPart => {
    if (isThreePanel) {
      if (part.kind !== 'banners') {
        throw new BadRequestException(`splitParts.${i}: three-panel layout permits only banners entries.`);
      }
      const panelImages = part.panelImages && (part.panelImages.top || part.panelImages.bottom)
        ? {
            ...(part.panelImages.top ? { top: part.panelImages.top } : {}),
            ...(part.panelImages.bottom ? { bottom: part.panelImages.bottom } : {}),
          }
        : undefined;
      return {
        kind: 'banners',
        primaryCutIndices: [...part.primaryCutIndices],
        ...(panelImages ? { panelImages } : {}),
      };
    }

    if (part.kind === 'banners') {
      throw new BadRequestException(`splitParts.${i}: banners entries are only valid for three-panel layout.`);
    }
    if (part.kind === 'empty') {
      return {
        kind: 'empty',
        primaryCutIndices: [...part.primaryCutIndices],
      };
    }

    const partFrames = part.primaryCutIndices.reduce(
      (sum, idx) => sum + editorSegmentFrames(primaryCuts[idx].startSec, primaryCuts[idx].endSec),
      0,
    );
    const partDurationSec = partFrames / 30;
    const loopSecondary = part.loopSecondary === true;
    const syncOffsetSec = part.syncOffsetSec !== undefined
      ? normalizeSplitSyncOffset(part.syncOffsetSec)
      : undefined;

    const normalizedTimeline = part.splitTimeline.map((seg, segIdx) => {
      if (!clipIds.has(seg.clipId)) {
        throw new BadRequestException(`splitParts.${i}.splitTimeline.${segIdx}: unknown secondary clipId "${seg.clipId}".`);
      }
      let atEnd = seg.atEnd;
      if (!loopSecondary) {
        if (seg.atStart >= partDurationSec - 1e-6) {
          throw new BadRequestException(
            `splitParts.${i}.splitTimeline.${segIdx}: atStart (${seg.atStart}) exceeds part duration (${partDurationSec.toFixed(3)}s).`,
          );
        }
        if (atEnd > partDurationSec) {
          atEnd = Math.round(partDurationSec * 1000) / 1000;
        }
        if (atEnd - seg.atStart < 0.2 - 1e-9) {
          throw new BadRequestException(
            `splitParts.${i}.splitTimeline.${segIdx}: segment duration after clamping to part duration is shorter than 0.2s.`,
          );
        }
      }
      return {
        clipId: seg.clipId,
        atStart: seg.atStart,
        atEnd,
        ...(seg.sourceStartSec !== undefined ? { sourceStartSec: seg.sourceStartSec } : {}),
        ...(seg.sourceEndSec !== undefined ? { sourceEndSec: seg.sourceEndSec } : {}),
        ...(seg.reason !== undefined ? { reason: seg.reason } : {}),
      };
    });

    return {
      kind: 'broll',
      primaryCutIndices: [...part.primaryCutIndices],
      splitTimeline: normalizedTimeline,
      ...(syncOffsetSec !== undefined ? { syncOffsetSec } : {}),
      ...(loopSecondary ? { loopSecondary: true } : {}),
    };
  });
}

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
  resolvedSplitTimeline: splitTimelineSchema.nullable().optional(),
  splitParts: splitPartsSchema.nullable().optional(),
  captionCueEdits: z.array(captionCueEditSchema).max(EDITOR_CAPTION_EDIT_MAX).nullable().optional(),
  motionSegments: z.array(motionSegmentSchema).max(EDITOR_MAX_MOTION_SEGMENTS).nullable().optional(),
  reframe: z.enum(REFRAME_MODES).optional(),
  freeCrop: freeCropSchema.nullable().optional(),
  captions: z.boolean().optional(),
  hookBanner: z.boolean().optional(),
  hookDisplayMode: hookDisplayModeSchema.optional(),
  hookOverlayDuration: hookOverlayDurationSchema.optional(),
  hookOverlayPosition: hookOverlayPositionSchema.optional(),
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
}, { path: ['end'], message: 'End must be at least 0.2 seconds (6 frames) after start.' })
  .refine(({ splitParts, splitTimeline }) => !(splitParts != null && splitTimeline != null), {
    path: ['splitParts'],
    message: 'splitParts and splitTimeline are mutually exclusive.',
  });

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

  let normalizedFreeCrop: ClipEditorSettings['freeCrop'] | undefined = undefined;
  if (rest.freeCrop !== undefined) {
    if (rest.freeCrop === null) {
      normalizedFreeCrop = null;
    } else {
      const parsed = normalizeFreeCrop(rest.freeCrop);
      if (!parsed) {
        throw new BadRequestException('settings.freeCrop: Invalid freeCrop geometry.');
      }
      normalizedFreeCrop = parsed;
    }
  }

  return {
    ...rest,
    ...(normalizedFreeCrop !== undefined ? { freeCrop: normalizedFreeCrop } : {}),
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
