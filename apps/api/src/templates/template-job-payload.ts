import {
  DEFAULT_CAPTION_STYLE,
  DEMO_LIMITS,
  normalizeCaptionStyle,
  normalizeSourceWatermark,
  type AspectRatio,
  type CaptionLanguage,
  type JobMode,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  type TranscriptSource,
  type WorkspaceTemplateSettings,
  type WorkspaceTemplateWatermark,
} from '@clipper/shared';

/**
 * Mengubah `WorkspaceTemplateSettings` menjadi body `POST /api/jobs` yang sama dengan yang dikirim
 * web (`routes/index.tsx` setelah `resolveTemplateForWorkspace`) untuk alur render langsung.
 * Dipakai MCP `create_job`; argumen eksplisit klien menimpa nilai template.
 */

/** Preset batas pindai di web (`SOURCE_PRESET_SECS`); nilai lain dibulatkan ke menit kustom. */
const SOURCE_PRESET_SECS = [600, 1200, 1800, 3600, 5400, 7200] as const;
const MAX_CUSTOM_MINUTES = 600;
const DEMO_MAX_CUSTOM_MINUTES = 120;
const MAX_TARGET_DURATION_SEC = 180;

export type TemplateWatermarkKind = 'image' | 'video';

export interface TemplateJobOptions {
  isDemo: boolean;
  /** Jenis tiap watermark milik user; id yang tidak ada = watermark sudah dihapus dan dilewati. */
  watermarkKinds?: ReadonlyMap<string, TemplateWatermarkKind>;
  /** Outro milik user; outroId yang tidak ada dilewati. */
  outroIds?: ReadonlySet<string>;
}

export interface TemplateJobOverrides {
  mode?: JobMode;
  clipCount?: number;
  targetDurationSec?: number;
  description?: string;
  aspectRatio?: AspectRatio;
  captionLanguage?: CaptionLanguage;
  customHashtags?: string | string[];
  transcriptSource?: TranscriptSource;
  ranges?: unknown[];
}

export interface TemplateJobPayloadResult {
  payload: Record<string, unknown>;
  /** Bagian template yang tidak diterapkan beserta alasannya (untuk klien MCP). */
  skipped: string[];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Sama dengan `selectedMaxSourceSec()` web setelah `resolveTemplateForWorkspace`. */
export function resolveTemplateMaxSourceSec(raw: number | null, isDemo: boolean): number | null {
  let value = raw;
  if (isDemo) value = value === null || value > DEMO_LIMITS.maxSourceSec ? DEMO_LIMITS.maxSourceSec : value;
  if (value === null) return null;
  if ((SOURCE_PRESET_SECS as readonly number[]).includes(value)) return value;
  const maxMinutes = isDemo ? DEMO_MAX_CUSTOM_MINUTES : MAX_CUSTOM_MINUTES;
  return clamp(Math.round(value / 60), 1, maxMinutes) * 60;
}

/** Gambar panel tiga layar seperti `threePanelDefault` di media resolver. */
function threePanelImage(split: SplitScreenConfig, side: 'top' | 'bottom'): SplitScreenClipSource | undefined {
  if (split.clips.length === 2) {
    return split.clips.find((clip) => clip.id === `panel-${side}`) ?? split.clips[side === 'top' ? 0 : 1];
  }
  return split.clips.find((clip) => clip.id === `panel-${side}`);
}

function isUploadedImage(clip: SplitScreenClipSource | undefined): boolean {
  return Boolean(clip && clip.kind === 'upload' && clip.mediaType === 'image' && clip.mediaId);
}

/**
 * Split screen hanya dikirim bila bisa dirender tanpa input per-video: dua panel butuh ≥1 sumber
 * sekunder; tiga panel butuh gambar atas dan bawah (rentang MCP tidak membawa `panelImages`).
 */
function usableSplitScreen(split: SplitScreenConfig | null): { split: SplitScreenConfig | null; reason?: string } {
  if (!split?.enabled) return { split: null };
  if (split.layout === 'three_panel') {
    const ok = isUploadedImage(threePanelImage(split, 'top')) && isUploadedImage(threePanelImage(split, 'bottom'));
    return ok ? { split } : { split: null, reason: 'splitScreen: three-panel layout is missing its top/bottom images' };
  }
  return split.clips.length > 0
    ? { split }
    : { split: null, reason: 'splitScreen: no secondary source saved in the template' };
}

/** `clampWatermark` web: watermark gambar kehilangan chromaKey, video mempertahankannya. */
function toJobWatermark(wm: WorkspaceTemplateWatermark, kind: TemplateWatermarkKind | undefined) {
  const { watermarkId, x, y, scale, opacity, text } = wm;
  const base = { watermarkId, x, y, scale, opacity, ...(text ? { text } : {}) };
  if (kind !== 'video' || wm.chromaKey === undefined) return base;
  return { ...base, chromaKey: wm.chromaKey };
}

export function buildTemplateJobPayload(
  settings: WorkspaceTemplateSettings,
  overrides: TemplateJobOverrides,
  options: TemplateJobOptions,
): TemplateJobPayloadResult {
  const skipped: string[] = [];
  const { isDemo } = options;

  let mode: JobMode;
  if (overrides.mode) {
    mode = overrides.mode;
  } else if (settings.mode === 'manual' && !overrides.ranges?.length) {
    mode = 'auto';
    skipped.push('mode: template is manual but no ranges were given; using auto');
  } else {
    mode = settings.mode;
  }

  if (settings.reviewFirst && mode === 'auto' && !isDemo) {
    skipped.push('reviewFirst: review mode needs the web app; clips are rendered directly');
  }

  const aspectRatio = overrides.aspectRatio ?? settings.aspectRatio;
  const vertical = aspectRatio === '9:16';
  const split = vertical ? usableSplitScreen(settings.splitScreen) : { split: null };
  if (split.reason) skipped.push(split.reason);
  // Template dengan split aktif menyimpan twoSpeakers/facecam = false; tetap false bila split dilewati.
  const twoSpeakers = vertical && !split.split && settings.twoSpeakers;
  const facecam = vertical && !split.split && !twoSpeakers && settings.facecam;

  const maxTargetDurationSec = isDemo ? DEMO_LIMITS.maxTargetDurationSec : MAX_TARGET_DURATION_SEC;
  const targetDurationSec =
    overrides.targetDurationSec ?? clamp(settings.targetDurationSec, 15, maxTargetDurationSec);
  const clipCount =
    overrides.clipCount ?? (isDemo ? Math.min(DEMO_LIMITS.maxClipsPerJob, settings.clipCount) : settings.clipCount);
  const transcriptSource: TranscriptSource =
    overrides.transcriptSource ?? (isDemo ? 'youtube' : settings.transcriptSource);

  const watermarks: ReturnType<typeof toJobWatermark>[] = [];
  for (const wm of settings.watermarks) {
    if (options.watermarkKinds && !options.watermarkKinds.has(wm.watermarkId)) {
      skipped.push(`watermark ${wm.watermarkId}: deleted from the library`);
      continue;
    }
    watermarks.push(toJobWatermark(wm, options.watermarkKinds?.get(wm.watermarkId)));
  }
  const watermark = watermarks.length === 0 ? null : watermarks.length === 1 ? watermarks[0] : watermarks;

  let outro: { outroId: string } | null = settings.outroId ? { outroId: settings.outroId } : null;
  if (outro && options.outroIds && !options.outroIds.has(outro.outroId)) {
    skipped.push(`outro ${outro.outroId}: deleted from the library`);
    outro = null;
  }

  let sourceWatermark = normalizeSourceWatermark(settings.sourceWatermark, { stripResolved: true });
  if (sourceWatermark?.format === 'custom' && !sourceWatermark.text?.trim()) {
    skipped.push('sourceWatermark: custom format without text');
    sourceWatermark = null;
  }

  const payload: Record<string, unknown> = {
    mode,
    reframe: settings.reframe,
    ...(settings.freeCrop ? { freeCrop: settings.freeCrop } : {}),
    captions: settings.captions,
    hookBanner: settings.hookBanner,
    hookTemplate: settings.hookTemplate,
    hookMotion: settings.hookMotion,
    normalizeAudio: settings.normalizeAudio,
    twoSpeakers,
    facecam,
    aspectRatio,
    captionLanguage: overrides.captionLanguage ?? settings.captionLanguage,
    transcriptSource,
    captionStyle: settings.captions
      ? normalizeCaptionStyle(settings.captionStyle ?? DEFAULT_CAPTION_STYLE)
      : null,
    customHashtags: overrides.customHashtags ?? [...settings.customHashtags],
    targetDurationSec,
    watermark,
    sourceWatermark,
    outro,
    primarySource: null,
    splitScreen: split.split,
  };

  if (mode === 'auto') {
    payload.maxSourceSec = resolveTemplateMaxSourceSec(settings.maxSourceSec, isDemo);
    payload.clipCount = clipCount;
    const description = (overrides.description ?? settings.description).trim();
    if (description) payload.description = description;
  } else if (overrides.ranges) {
    payload.ranges = overrides.ranges;
  }

  return { payload, skipped };
}

/** Ringkasan singkat untuk `list_templates`. */
export function summarizeTemplateSettings(settings: WorkspaceTemplateSettings): string {
  const parts: string[] = [settings.aspectRatio];
  if (settings.aspectRatio === '9:16') {
    if (settings.splitScreen?.enabled) {
      parts.push(settings.splitScreen.layout === 'three_panel' ? 'three-panel split screen' : 'split screen');
    } else if (settings.facecam) parts.push('facecam');
    else if (settings.twoSpeakers) parts.push('two speakers');
    else parts.push(`reframe ${settings.reframe}`);
  } else if (settings.reframe === "free_crop") {
    parts.push(`reframe ${settings.reframe}`);
  }
  parts.push(
    settings.mode === 'manual'
      ? `manual ranges, ${settings.targetDurationSec}s`
      : `${settings.clipCount} clips × ${settings.targetDurationSec}s`,
  );
  parts.push(
    settings.captions ? `captions on (${settings.captionStyle?.preset ?? DEFAULT_CAPTION_STYLE.preset})` : 'captions off',
  );
  parts.push(settings.hookBanner ? `hook ${settings.hookTemplate}` : 'no hook');
  const wmCount = settings.watermarks.length;
  parts.push(wmCount === 0 ? 'no watermark' : `${wmCount} watermark${wmCount > 1 ? 's' : ''}`);
  if (settings.sourceWatermark) parts.push('source credit');
  parts.push(settings.outroId ? 'outro' : 'no outro');
  parts.push(`language ${settings.captionLanguage}`);
  if (settings.reviewFirst) parts.push('review first (web only)');
  if (settings.description.trim()) parts.push('brief');
  return parts.join(' · ');
}
