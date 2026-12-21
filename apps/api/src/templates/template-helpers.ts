import { BadRequestException } from '@nestjs/common';
import {
  ASPECT_RATIOS,
  CAPTION_LANGUAGES,
  DEFAULT_ASPECT,
  DEFAULT_CAPTION_LANGUAGE,
  DEFAULT_CAPTION_STYLE,
  DEFAULT_REFRAME,
  DEFAULT_SPLIT_MATCH_MODE,
  DEFAULT_SPLIT_SCREEN_RATIO,
  DEFAULT_TRANSCRIPT_SOURCE,
  MAX_SOURCE_SEC,
  MEDIA_SOURCE_KINDS,
  MEDIA_TYPES,
  MIN_SOURCE_SEC,
  normalizeCaptionStyle,
  normalizeCustomHashtags,
  normalizeFreeCrop,
  normalizeHookMotion,
  normalizeHookTemplate,
  normalizeSourceWatermark,
  REFRAME_MODES,
  SPLIT_MATCH_MODES,
  SPLIT_PANEL_FITS,
  SPLIT_PANEL_PAN_LIMIT,
  SPLIT_PANEL_ZOOM_MAX,
  SPLIT_PANEL_ZOOM_MIN,
  SPLIT_SCREEN_MAX_CLIPS,
  SPLIT_SCREEN_RATIOS,
  SPLIT_THREE_PANEL_MAX_SIDE_PCT,
  SPLIT_THREE_PANEL_MIN_CENTER_PCT,
  SPLIT_THREE_PANEL_MIN_SIDE_PCT,
  SPLIT_TWO_PANEL_MAX_PCT,
  SPLIT_TWO_PANEL_MIN_PCT,
  TRANSCRIPT_SOURCES,
  WORKSPACE_TEMPLATE_NAME_MAX,
  type AspectRatio,
  type CaptionLanguage,
  type JobMode,
  type MediaSourceKind,
  type MediaType,
  type ReframeMode,
  type SplitMatchMode,
  type SplitPanelFit,
  type SplitScreenClipSource,
  normalizeSplitSyncOffset,
  type SplitScreenConfig,
  type SplitScreenRatio,
  type TranscriptSource,
  type WorkspaceTemplateSettings,
  type WorkspaceTemplateWatermark,
  type WorkspaceTemplateWatermarkChromaKey,
} from '@clipper/shared';
import {
  WATERMARK_MAX_PER_JOB,
  WATERMARK_OPACITY_MAX,
  WATERMARK_OPACITY_MIN,
  WATERMARK_SCALE_MAX,
  WATERMARK_SCALE_MIN,
  watermarkSettingsSchema,
} from '../watermarks/watermark-helpers';

const CHROMA_SIMILARITY_MIN = 0.01;
const CHROMA_SIMILARITY_MAX = 0.5;
const CHROMA_BLEND_MIN = 0;
const CHROMA_BLEND_MAX = 0.5;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const HTTP_URL_RE = /^https?:\/\//i;
const BRIEF_MAX_LENGTH = 500;

const PANEL_FRAME_KEYS = ['topZoom', 'topPanX', 'topPanY', 'bottomZoom', 'bottomPanX', 'bottomPanY'] as const;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function sanitizeTemplateName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, WORKSPACE_TEMPLATE_NAME_MAX);
  return cleaned.length > 0 ? cleaned : null;
}

function sanitizeChromaKey(raw: unknown): WorkspaceTemplateWatermarkChromaKey | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const color =
    typeof obj.color === 'string' && HEX_COLOR_RE.test(obj.color.trim())
      ? obj.color.trim().toUpperCase()
      : '#00FF00';
  const similarity =
    typeof obj.similarity === 'number' && Number.isFinite(obj.similarity)
      ? clamp(obj.similarity, CHROMA_SIMILARITY_MIN, CHROMA_SIMILARITY_MAX)
      : 0.18;
  const blend =
    typeof obj.blend === 'number' && Number.isFinite(obj.blend)
      ? clamp(obj.blend, CHROMA_BLEND_MIN, CHROMA_BLEND_MAX)
      : 0.08;
  return {
    enabled: Boolean(obj.enabled),
    color,
    similarity,
    blend,
  };
}

export function sanitizeTemplateWatermarks(raw: unknown): WorkspaceTemplateWatermark[] {
  if (!Array.isArray(raw)) return [];
  const result: WorkspaceTemplateWatermark[] = [];
  for (const item of raw) {
    if (result.length >= WATERMARK_MAX_PER_JOB) break;
    const obj = asRecord(item);
    if (!obj) continue;
    const watermarkId =
      typeof obj.watermarkId === 'string' ? obj.watermarkId.trim().slice(0, 64) : '';
    if (!watermarkId) continue;
    const x = typeof obj.x === 'number' && Number.isFinite(obj.x) ? clamp(obj.x, 0, 1) : 0.5;
    const y = typeof obj.y === 'number' && Number.isFinite(obj.y) ? clamp(obj.y, 0, 1) : 0.5;
    const scale =
      typeof obj.scale === 'number' && Number.isFinite(obj.scale)
        ? clamp(obj.scale, WATERMARK_SCALE_MIN, WATERMARK_SCALE_MAX)
        : 0.18;
    const opacity =
      typeof obj.opacity === 'number' && Number.isFinite(obj.opacity)
        ? clamp(obj.opacity, WATERMARK_OPACITY_MIN, WATERMARK_OPACITY_MAX)
        : 0.8;
    const chromaKey = sanitizeChromaKey(obj.chromaKey);
    const text = watermarkSettingsSchema.shape.text.safeParse(obj.text);
    result.push({
      watermarkId,
      x,
      y,
      scale,
      opacity,
      ...(chromaKey !== undefined ? { chromaKey } : {}),
      ...(text.success && text.data ? { text: text.data } : {}),
    });
  }
  return result;
}

function sanitizeSplitClip(raw: unknown, index: number): SplitScreenClipSource | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const kind =
    typeof obj.kind === 'string' && (MEDIA_SOURCE_KINDS as readonly string[]).includes(obj.kind)
      ? (obj.kind as MediaSourceKind)
      : null;
  if (!kind) return null;

  const id =
    typeof obj.id === 'string' && obj.id.trim().length > 0
      ? obj.id.trim().slice(0, 64)
      : `clip-${index + 1}`;
  const label =
    typeof obj.label === 'string' && obj.label.trim().length > 0
      ? obj.label.trim().slice(0, 160)
      : `Clip ${index + 1}`;
  const mediaType =
    typeof obj.mediaType === 'string' && (MEDIA_TYPES as readonly string[]).includes(obj.mediaType)
      ? (obj.mediaType as MediaType)
      : undefined;

  const clip: SplitScreenClipSource = { id, kind, label };
  if (mediaType) clip.mediaType = mediaType;

  if (kind === 'url') {
    const url = typeof obj.url === 'string' ? obj.url.trim().slice(0, 2048) : '';
    if (!url || !HTTP_URL_RE.test(url)) return null;
    clip.url = url;
  } else if (kind === 'upload') {
    const mediaId = typeof obj.mediaId === 'string' ? obj.mediaId.trim().slice(0, 128) : '';
    if (!mediaId) return null;
    clip.mediaId = mediaId;
  } else if (kind === 'clip') {
    const clipId = typeof obj.clipId === 'string' ? obj.clipId.trim().slice(0, 128) : '';
    if (!clipId) return null;
    clip.clipId = clipId;
  }

  if (typeof obj.description === 'string') {
    const desc = obj.description.trim().slice(0, 500);
    clip.description = desc || null;
  } else if (obj.description === null) {
    clip.description = null;
  }

  if (typeof obj.momentPrompt === 'string') {
    const prompt = obj.momentPrompt.trim().slice(0, 2000);
    clip.momentPrompt = prompt || null;
  } else if (obj.momentPrompt === null) {
    clip.momentPrompt = null;
  }

  for (const numKey of ['startSec', 'endSec', 'durationSec'] as const) {
    const val = obj[numKey];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      clip[numKey] = val;
    } else if (val === null) {
      clip[numKey] = null;
    }
  }

  return clip;
}

export function sanitizeTemplateSplitScreen(
  raw: unknown,
  aspectRatio: AspectRatio,
): SplitScreenConfig | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const enabled = aspectRatio === '9:16' && Boolean(obj.enabled);
  const layout = obj.layout === 'three_panel' ? 'three_panel' : undefined;
  const ratio: SplitScreenRatio =
    typeof obj.ratio === 'string' && (SPLIT_SCREEN_RATIOS as readonly string[]).includes(obj.ratio)
      ? (obj.ratio as SplitScreenRatio)
      : DEFAULT_SPLIT_SCREEN_RATIO;

  const primaryFit: SplitPanelFit =
    typeof obj.primaryFit === 'string' && (SPLIT_PANEL_FITS as readonly string[]).includes(obj.primaryFit)
      ? (obj.primaryFit as SplitPanelFit)
      : 'cover';
  const secondaryFit: SplitPanelFit =
    typeof obj.secondaryFit === 'string' && (SPLIT_PANEL_FITS as readonly string[]).includes(obj.secondaryFit)
      ? (obj.secondaryFit as SplitPanelFit)
      : 'contain_blur';
  const secondaryVolume =
    typeof obj.secondaryVolume === 'number' && Number.isFinite(obj.secondaryVolume)
      ? clamp(obj.secondaryVolume, 0, 1)
      : 0;
  const matchMode: SplitMatchMode =
    typeof obj.matchMode === 'string' && (SPLIT_MATCH_MODES as readonly string[]).includes(obj.matchMode)
      ? (obj.matchMode as SplitMatchMode)
      : DEFAULT_SPLIT_MATCH_MODE;

  const clips: SplitScreenClipSource[] = [];
  if (Array.isArray(obj.clips)) {
    for (let i = 0; i < obj.clips.length && clips.length < SPLIT_SCREEN_MAX_CLIPS; i++) {
      const sanitized = sanitizeSplitClip(obj.clips[i], i);
      if (sanitized) clips.push(sanitized);
    }
  }

  if (!enabled && clips.length === 0) return null;

  let topPct: number | undefined;
  let bottomPct: number | undefined;
  let topFit: SplitPanelFit | undefined;
  let bottomFit: SplitPanelFit | undefined;
  const frames: Partial<Record<(typeof PANEL_FRAME_KEYS)[number], number>> = {};
  if (layout === 'three_panel') {
    const maxSum = 100 - SPLIT_THREE_PANEL_MIN_CENTER_PCT;
    if (typeof obj.topPct === 'number' && Number.isFinite(obj.topPct)) {
      topPct = clamp(Math.round(obj.topPct), SPLIT_THREE_PANEL_MIN_SIDE_PCT, SPLIT_THREE_PANEL_MAX_SIDE_PCT);
    }
    if (typeof obj.bottomPct === 'number' && Number.isFinite(obj.bottomPct)) {
      bottomPct = clamp(Math.round(obj.bottomPct), SPLIT_THREE_PANEL_MIN_SIDE_PCT, SPLIT_THREE_PANEL_MAX_SIDE_PCT);
    }
    if (topPct !== undefined && bottomPct !== undefined && topPct + bottomPct > maxSum) {
      bottomPct = Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, maxSum - topPct);
    }
    if (typeof obj.topFit === 'string' && (SPLIT_PANEL_FITS as readonly string[]).includes(obj.topFit)) {
      topFit = obj.topFit as SplitPanelFit;
    }
    if (typeof obj.bottomFit === 'string' && (SPLIT_PANEL_FITS as readonly string[]).includes(obj.bottomFit)) {
      bottomFit = obj.bottomFit as SplitPanelFit;
    }
    for (const key of PANEL_FRAME_KEYS) {
      const raw = obj[key];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
      frames[key] = key.endsWith('Zoom')
        ? clamp(Math.round(raw * 100) / 100, SPLIT_PANEL_ZOOM_MIN, SPLIT_PANEL_ZOOM_MAX)
        : clamp(Math.round(raw), -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT);
    }
  } else if (typeof obj.topPct === 'number' && Number.isFinite(obj.topPct)) {
    topPct = clamp(Math.round(obj.topPct), SPLIT_TWO_PANEL_MIN_PCT, SPLIT_TWO_PANEL_MAX_PCT);
  }

  const syncOffsetSec = layout ? undefined : normalizeSplitSyncOffset(obj.syncOffsetSec);
  const loopSecondary = !layout && obj.loopSecondary === true ? true : undefined;
  return {
    ...(layout ? { layout } : {}),
    ...(syncOffsetSec !== undefined ? { syncOffsetSec } : {}),
    ...(loopSecondary ? { loopSecondary: true } : {}),
    enabled,
    ratio,
    ...(topPct !== undefined ? { topPct } : {}),
    ...(bottomPct !== undefined ? { bottomPct } : {}),
    swap: Boolean(obj.swap),
    primaryFit,
    secondaryFit,
    ...(topFit ? { topFit } : {}),
    ...(bottomFit ? { bottomFit } : {}),
    ...frames,
    secondaryVolume,
    matchMode,
    clips,
  };
}

export function sanitizeTemplateSettings(
  raw: unknown,
  options?: { strictFreeCropWrite?: boolean },
): WorkspaceTemplateSettings {
  const obj = asRecord(raw) ?? {};

  if (
    options?.strictFreeCropWrite &&
    obj.freeCrop &&
    typeof obj.freeCrop === 'object' &&
    !Array.isArray(obj.freeCrop) &&
    'layers' in obj.freeCrop &&
    normalizeFreeCrop(obj.freeCrop) === null
  ) {
    throw new BadRequestException(
      'freeCrop.layers must contain 1 to 4 valid normalized crop layers.',
    );
  }

  const mode: JobMode = obj.mode === 'manual' ? 'manual' : 'auto';
  const reviewFirst = typeof obj.reviewFirst === 'boolean' ? obj.reviewFirst : true;
  const clipCount =
    typeof obj.clipCount === 'number' && Number.isFinite(obj.clipCount)
      ? clamp(Math.round(obj.clipCount), 1, 10)
      : 3;
  const targetDurationSec =
    typeof obj.targetDurationSec === 'number' && Number.isFinite(obj.targetDurationSec)
      ? clamp(Math.round(obj.targetDurationSec), 15, 180)
      : 45;
  const maxSourceSec =
    typeof obj.maxSourceSec === 'number' &&
    Number.isFinite(obj.maxSourceSec) &&
    obj.maxSourceSec >= MIN_SOURCE_SEC &&
    obj.maxSourceSec <= MAX_SOURCE_SEC
      ? Math.round(obj.maxSourceSec)
      : null;

  const aspectRatio: AspectRatio =
    typeof obj.aspectRatio === 'string' && (ASPECT_RATIOS as readonly string[]).includes(obj.aspectRatio)
      ? (obj.aspectRatio as AspectRatio)
      : DEFAULT_ASPECT;
  const reframe: ReframeMode =
    typeof obj.reframe === 'string' && (REFRAME_MODES as readonly string[]).includes(obj.reframe)
      ? (obj.reframe as ReframeMode)
      : DEFAULT_REFRAME;

  const splitScreen = sanitizeTemplateSplitScreen(obj.splitScreen, aspectRatio);
  const splitActive = Boolean(splitScreen?.enabled);
  const twoSpeakers = aspectRatio === '9:16' && !splitActive && Boolean(obj.twoSpeakers);
  const facecam = aspectRatio === '9:16' && !splitActive && !twoSpeakers && Boolean(obj.facecam);

  const captions = typeof obj.captions === 'boolean' ? obj.captions : true;
  const captionStyle = obj.captionStyle
    ? normalizeCaptionStyle(obj.captionStyle)
    : captions
      ? { ...DEFAULT_CAPTION_STYLE }
      : null;
  const captionLanguage: CaptionLanguage =
    typeof obj.captionLanguage === 'string' &&
    (CAPTION_LANGUAGES as readonly string[]).includes(obj.captionLanguage)
      ? (obj.captionLanguage as CaptionLanguage)
      : DEFAULT_CAPTION_LANGUAGE;
  const transcriptSource: TranscriptSource =
    typeof obj.transcriptSource === 'string' &&
    (TRANSCRIPT_SOURCES as readonly string[]).includes(obj.transcriptSource)
      ? (obj.transcriptSource as TranscriptSource)
      : DEFAULT_TRANSCRIPT_SOURCE;

  const hookBanner = typeof obj.hookBanner === 'boolean' ? obj.hookBanner : true;
  const hookTemplate = normalizeHookTemplate(obj.hookTemplate);
  const hookMotion = normalizeHookMotion(obj.hookMotion);
  const normalizeAudio = typeof obj.normalizeAudio === 'boolean' ? obj.normalizeAudio : true;
  const watermarks = sanitizeTemplateWatermarks(obj.watermarks);
  const sourceWatermark = normalizeSourceWatermark(obj.sourceWatermark, { stripResolved: true });
  const outroId =
    typeof obj.outroId === 'string' && obj.outroId.trim().length > 0
      ? obj.outroId.trim().slice(0, 64)
      : null;
  const customHashtags = normalizeCustomHashtags(obj.customHashtags);
  const description =
    typeof obj.description === 'string' ? obj.description.trim().slice(0, BRIEF_MAX_LENGTH) : '';

  return {
    mode,
    reviewFirst,
    clipCount,
    targetDurationSec,
    maxSourceSec,
    aspectRatio,
    reframe,
    ...(reframe === "free_crop" ? { freeCrop: normalizeFreeCrop(obj.freeCrop) } : {}),
    twoSpeakers,
    facecam,
    splitScreen,
    captions,
    captionStyle,
    captionLanguage,
    transcriptSource,
    hookBanner,
    hookTemplate,
    hookMotion,
    normalizeAudio,
    watermarks,
    sourceWatermark,
    outroId,
    customHashtags,
    description,
  };
}

export interface ValidTemplateAssetIds {
  watermarkIds: ReadonlySet<string>;
  outroIds: ReadonlySet<string>;
  mediaIds: ReadonlySet<string>;
  clipIds: ReadonlySet<string>;
}

export function collectTemplateAssetRefs(settingsList: readonly WorkspaceTemplateSettings[]): {
  watermarkIds: string[];
  outroIds: string[];
  mediaIds: string[];
  clipIds: string[];
} {
  const watermarkIds = new Set<string>();
  const outroIds = new Set<string>();
  const mediaIds = new Set<string>();
  const clipIds = new Set<string>();

  for (const settings of settingsList) {
    for (const wm of settings.watermarks) watermarkIds.add(wm.watermarkId);
    if (settings.outroId) outroIds.add(settings.outroId);
    if (settings.splitScreen) {
      for (const clip of settings.splitScreen.clips) {
        if (clip.kind === 'upload' && clip.mediaId) mediaIds.add(clip.mediaId);
        if (clip.kind === 'clip' && clip.clipId) clipIds.add(clip.clipId);
      }
    }
  }

  return {
    watermarkIds: [...watermarkIds],
    outroIds: [...outroIds],
    mediaIds: [...mediaIds],
    clipIds: [...clipIds],
  };
}

export function pruneTemplateAssets(
  settings: WorkspaceTemplateSettings,
  valid: ValidTemplateAssetIds,
): WorkspaceTemplateSettings {
  const watermarks = settings.watermarks.filter((wm) => valid.watermarkIds.has(wm.watermarkId));
  const outroId = settings.outroId && valid.outroIds.has(settings.outroId) ? settings.outroId : null;
  const splitScreen = settings.splitScreen
    ? {
        ...settings.splitScreen,
        clips: settings.splitScreen.clips.filter((clip) => {
          if (clip.kind === 'upload') return Boolean(clip.mediaId && valid.mediaIds.has(clip.mediaId));
          if (clip.kind === 'clip') return Boolean(clip.clipId && valid.clipIds.has(clip.clipId));
          return true;
        }),
      }
    : null;

  return {
    ...settings,
    watermarks,
    outroId,
    splitScreen,
  };
}
