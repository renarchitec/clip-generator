// Sumber kebenaran bentuk data job. Worker Python (worker/clipper/models.py) wajib mengikuti file ini.

export const QUEUE_NAME = 'clip-jobs';

/** Antrean terpisah untuk pratinjau momen (subtitle + LLM saja, tanpa render). */
export const PREVIEW_QUEUE_NAME = 'previews';

/** Antrean render satu frame untuk pratinjau watermark. */
export const FRAME_QUEUE_NAME = 'clip-frames';

export const JOB_STAGES = [
  'download',
  'transcribe',
  'select',
  'render',
  'save',
] as const;

export type JobStage = (typeof JOB_STAGES)[number];
export type JobMode = 'auto' | 'manual';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

export const EXISTING_CLIPS_POLICIES = ['replace', 'keep'] as const;
export type ExistingClipsPolicy = (typeof EXISTING_CLIPS_POLICIES)[number];

export const REFRAME_MODES = ['center_crop', 'face_tracking', 'black_bars', 'blurred_fill', 'free_crop'] as const;
export type ReframeMode = (typeof REFRAME_MODES)[number];
export const DEFAULT_REFRAME: ReframeMode = 'center_crop';

export type LegacyFreeCrop = { centerX: number; centerY: number; scale: number };

export interface FreeCropLayer {
  x: number;
  y: number;
  width: number;
  height: number;
  outX: number;
  outY: number;
  outWidth: number;
  outHeight: number;
}

export interface LayeredFreeCrop {
  layers: FreeCropLayer[];
}

export type FreeCrop = LegacyFreeCrop | LayeredFreeCrop;

export const FREE_CROP_MAX_LAYERS = 4;
export const FREE_CROP_BOUNDARY_EPSILON = 1e-6;

export interface EvenPixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FreeCropLayerPlacement {
  source: EvenPixelRect;
  slot: EvenPixelRect;
  draw: EvenPixelRect;
}

function cleanZero(n: number): number {
  return n === 0 ? 0 : n;
}

function normalizeUnitRange(origin: unknown, extent: unknown): [number, number] | null {
  if (
    typeof origin !== 'number' || !Number.isFinite(origin) ||
    typeof extent !== 'number' || !Number.isFinite(extent)
  ) {
    return null;
  }
  if (!(origin >= 0 && origin < 1) || !(extent > 0 && extent <= 1)) {
    return null;
  }
  const sum = origin + extent;
  if (sum > 1 + FREE_CROP_BOUNDARY_EPSILON) {
    return null;
  }
  const clampedExtent = sum > 1 ? 1 - origin : extent;
  if (!(clampedExtent > 0 && clampedExtent <= 1)) {
    return null;
  }
  return [cleanZero(origin), cleanZero(clampedExtent)];
}

export function normalizeFreeCropLayer(value: unknown): FreeCropLayer | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const srcX = normalizeUnitRange(raw.x, raw.width);
  const srcY = normalizeUnitRange(raw.y, raw.height);
  const dstX = normalizeUnitRange(raw.outX, raw.outWidth);
  const dstY = normalizeUnitRange(raw.outY, raw.outHeight);
  if (!srcX || !srcY || !dstX || !dstY) return null;
  return {
    x: srcX[0],
    y: srcY[0],
    width: srcX[1],
    height: srcY[1],
    outX: dstX[0],
    outY: dstY[0],
    outWidth: dstX[1],
    outHeight: dstY[1],
  };
}

export function isLayeredFreeCrop(value: unknown): value is LayeredFreeCrop {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.layers)) return false;
  if (raw.layers.length < 1 || raw.layers.length > FREE_CROP_MAX_LAYERS) return false;
  return raw.layers.every((layer) => normalizeFreeCropLayer(layer) !== null);
}

export function isLegacyFreeCrop(value: unknown): value is LegacyFreeCrop {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  if ('layers' in raw && raw.layers !== undefined) return false;
  const { centerX, centerY, scale } = raw;
  return (
    typeof centerX === 'number' && Number.isFinite(centerX) && centerX >= 0 && centerX <= 1 &&
    typeof centerY === 'number' && Number.isFinite(centerY) && centerY >= 0 && centerY <= 1 &&
    typeof scale === 'number' && Number.isFinite(scale) && scale >= 1 && scale <= 8
  );
}

export function isLayeredFreeCropInput(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return 'layers' in raw && raw.layers !== undefined;
}

export function normalizeFreeCrop(value: unknown): FreeCrop | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if ('layers' in raw && raw.layers !== undefined) {
    if (!Array.isArray(raw.layers)) return null;
    if (raw.layers.length < 1 || raw.layers.length > FREE_CROP_MAX_LAYERS) return null;
    const layers: FreeCropLayer[] = [];
    for (const item of raw.layers) {
      const normalized = normalizeFreeCropLayer(item);
      if (!normalized) return null;
      layers.push(normalized);
    }
    return { layers };
  }
  const { centerX, centerY, scale } = raw as Partial<LegacyFreeCrop>;
  if (
    typeof centerX !== 'number' || !Number.isFinite(centerX) || !(centerX >= 0 && centerX <= 1) ||
    typeof centerY !== 'number' || !Number.isFinite(centerY) || !(centerY >= 0 && centerY <= 1) ||
    typeof scale !== 'number' || !Number.isFinite(scale) || !(scale >= 1 && scale <= 8)
  ) return null;
  return { centerX: cleanZero(centerX), centerY: cleanZero(centerY), scale: cleanZero(scale) };
}

export function roundEvenPx(t: number): number {
  return 2 * Math.floor(t / 2 + 0.5);
}

export function floorEvenPx(t: number): number {
  return 2 * Math.floor(t / 2);
}

export function normalizeEvenDimension(size: number): number {
  if (!Number.isFinite(size) || size < 2) return 2;
  return Math.max(2, floorEvenPx(size));
}

export function snapNormalizedAxisEven(origin: number, extent: number, totalEvenPx: number): [number, number] {
  const dim = normalizeEvenDimension(totalEvenPx);
  const a = Math.max(0, Math.min(dim - 2, roundEvenPx(origin * dim)));
  const b = Math.max(a + 2, Math.min(dim, roundEvenPx((origin + extent) * dim)));
  return [a, b - a];
}

export function computeFreeCropLayerPlacement(
  layer: FreeCropLayer,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
): FreeCropLayerPlacement {
  const srcW = normalizeEvenDimension(sourceWidth);
  const srcH = normalizeEvenDimension(sourceHeight);
  const dstW = normalizeEvenDimension(targetWidth);
  const dstH = normalizeEvenDimension(targetHeight);

  const [sx, sw] = snapNormalizedAxisEven(layer.x, layer.width, srcW);
  const [sy, sh] = snapNormalizedAxisEven(layer.y, layer.height, srcH);
  const [ax, slotW] = snapNormalizedAxisEven(layer.outX, layer.outWidth, dstW);
  const [ay, slotH] = snapNormalizedAxisEven(layer.outY, layer.outHeight, dstH);

  const k = Math.min(slotW / sw, slotH / sh);
  const drawW = Math.max(2, Math.min(slotW, roundEvenPx(sw * k)));
  const drawH = Math.max(2, Math.min(slotH, roundEvenPx(sh * k)));
  const dx = ax + floorEvenPx((slotW - drawW) / 2);
  const dy = ay + floorEvenPx((slotH - drawH) / 2);

  return {
    source: { x: sx, y: sy, width: sw, height: sh },
    slot: { x: ax, y: ay, width: slotW, height: slotH },
    draw: { x: dx, y: dy, width: drawW, height: drawH },
  };
}

/** Rasio output klip: 9:16 (default), 1:1, 16:9. */
export const ASPECT_RATIOS = ['9:16', '1:1', '16:9'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];
export const DEFAULT_ASPECT: AspectRatio = '9:16';

/** Antrean regenerasi caption sosial satu klip (dikonsumsi worker Python yang memegang kredensial LLM). */
export const CAPTION_QUEUE_NAME = 'captions';

/** Bahasa caption sosial: 'auto' = sama dengan bahasa transkrip (default), 'id' = Bahasa Indonesia, 'en' = English. */
export const CAPTION_LANGUAGES = ['auto', 'id', 'en'] as const;
export type CaptionLanguage = (typeof CAPTION_LANGUAGES)[number];
export const DEFAULT_CAPTION_LANGUAGE: CaptionLanguage = 'auto';

export const CLIP_GOALS = ['reach', 'debate_comment', 'share_save', 'follow_series'] as const;
export type ClipGoal = (typeof CLIP_GOALS)[number];

export interface ClipCandidateScores {
  hookStrength: number;
  debatePotential: number;
  shareSavePotential: number;
  followWorthiness: number;
}

export interface HookVariant {
  archetype: 'hot_take' | 'breakdown' | 'relate' | 'series';
  text: string;
}

export interface ClipCandidateEngagement {
  /** Each score ranges from 0 to 100. */
  scores?: ClipCandidateScores;
  primaryGoalFit?: ClipGoal;
  selectionReason?: string;
  /** Generated candidates offer three variants. */
  hookVariants?: HookVariant[];
}

export const SHARE_SAVE_ACTIONS = ['share', 'save'] as const;
export type ShareSaveAction = (typeof SHARE_SAVE_ACTIONS)[number];
export const PINNED_COMMENT_MAX = 160;
export const CTA_LINE_MAX = 160;
export const GENERATED_YOUTUBE_TITLE_MAX = 65;

export const WORKSPACE_CAPTION_TEXT_LIMITS = {
  niche: 100,
  channelHandle: 100,
  brandVoice: 300,
  captionCreditTemplate: 200,
} as const;

export interface WorkspaceCaptionContext {
  niche?: string;
  channelHandle?: string;
  brandVoice?: string;
  defaultClipGoal?: ClipGoal;
  captionCreditTemplate?: string;
}

export function isClipGoal(value: unknown): value is ClipGoal {
  return CLIP_GOALS.some((goal) => goal === value);
}

export function normalizeWorkspaceCaptionContext(raw: unknown): WorkspaceCaptionContext {
  if (!raw || typeof raw !== 'object') return {};
  const fields = raw as Record<string, unknown>;
  const context: WorkspaceCaptionContext = {};
  for (const key of Object.keys(WORKSPACE_CAPTION_TEXT_LIMITS) as (keyof typeof WORKSPACE_CAPTION_TEXT_LIMITS)[]) {
    const value = fields[key];
    if (typeof value !== 'string') continue;
    const clean = value.replace(/[\p{White_Space}\u0000-\u001f\u007f-\u009f\uFEFF]+/gu, ' ').trim();
    if (clean) context[key] = [...clean].slice(0, WORKSPACE_CAPTION_TEXT_LIMITS[key]).join('').trimEnd();
  }
  if (isClipGoal(fields.defaultClipGoal)) context.defaultClipGoal = fields.defaultClipGoal;
  return context;
}

export const TRANSCRIPT_SOURCES = ['youtube', 'auto', 'live_chat_stt'] as const;
export type TranscriptSource = (typeof TRANSCRIPT_SOURCES)[number];
export const DEFAULT_TRANSCRIPT_SOURCE: TranscriptSource = 'youtube';

/** Batas jumlah dan panjang hashtag kustom per job. */
export const CUSTOM_HASHTAGS_MAX = 15;
export const CUSTOM_HASHTAG_MAX_LENGTH = 50;

/**
 * Normalisasi daftar/teks hashtag kustom: pecah per spasi/koma/'#', buang
 * karakter selain huruf/angka Unicode dan underscore, potong 50 karakter,
 * deduplikasi case-insensitive (simpan penulisan pertama), maksimal 15 item.
 */
export function normalizeCustomHashtags(raw: unknown): string[] {
  const items =
    typeof raw === 'string'
      ? [raw]
      : Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === 'string')
        : [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    for (const part of item.split(/[\s,#]+/)) {
      const tag = part.replace(/[^\p{L}\p{N}_]/gu, '').slice(0, CUSTOM_HASHTAG_MAX_LENGTH);
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(tag);
      if (result.length >= CUSTOM_HASHTAGS_MAX) return result;
    }
  }
  return result;
}

/** Batas panjang cuplikan transkrip per klip yang disimpan. */
export const CLIP_TRANSCRIPT_MAX = 2000;

/** Batas pemindaian sumber (detik): null/absent = durasi penuh (default). */
export const MIN_SOURCE_SEC = 60;
export const MAX_SOURCE_SEC = 36000;


export const CAPTION_FONTS = [
  'Anton',
  'Bebas Neue',
  'Montserrat',
  'Plus Jakarta Sans',
  'Oswald',
  'Bangers',
] as const;
export type CaptionFont = (typeof CAPTION_FONTS)[number];

export const CAPTION_EFFECTS = ['outline', 'shadow', 'box', 'none'] as const;
export type CaptionEffect = (typeof CAPTION_EFFECTS)[number];

export const CAPTION_POSITIONS = ['bottom', 'center', 'top'] as const;
export type CaptionPosition = (typeof CAPTION_POSITIONS)[number];

export const CAPTION_PRESETS = [
  'hook',
  'beast',
  'boxed',
  'neon',
  'cinema',
  'comic',
  'hyper',
  'volt',
  'coral',
  'arcade',
  'cyber',
  'boss',
  'hud',
  'paper',
  'slate',
  'warm_mic',
  'clean_talk',
  'breaking',
  'chronicle',
  'noir',
  'headline',
  'sunset',
  'mint_cream',
  'royal_gold',
  'whisper',
  'custom',
] as const;
export type CaptionPreset = (typeof CAPTION_PRESETS)[number];

export const CAPTION_FONT_SIZE_MIN = 44;
export const CAPTION_FONT_SIZE_MAX = 120;
export const DEFAULT_CAPTION_FONT_SIZE = 80;
export const CAPTION_POSITION_Y_MIN = 0.05;
export const CAPTION_POSITION_Y_MAX = 0.95;

export interface CaptionStyle {
  preset: CaptionPreset;
  fontFamily: CaptionFont;
  /** Ukuran font pada referensi tinggi 1920px (44..120, default 80). */
  fontSize: number;
  /** Warna teks utama (#RRGGBB, mis. '#FFFFFF'). */
  primaryColor: string;
  /** Warna highlight kata aktif (#RRGGBB, mis. '#FFFF00'). */
  highlightColor: string;
  /** Warna outline / latar kotak (#RRGGBB, mis. '#000000'). */
  outlineColor: string;
  effect: CaptionEffect;
  uppercase: boolean;
  position: CaptionPosition;
  /** Posisi vertikal kustom (0.05..0.95 dari tinggi frame, dari atas); absen/null = ikuti preset position. */
  positionY?: number | null;
  italic: boolean;
  animate: boolean;
}

export const CAPTION_PRESET_STYLES: Record<Exclude<CaptionPreset, 'custom'>, CaptionStyle> = {
  hook: { preset: 'hook', fontFamily: 'Anton', fontSize: 80, primaryColor: '#FFFFFF', highlightColor: '#FFFF00', outlineColor: '#000000', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: true },
  beast: { preset: 'beast', fontFamily: 'Montserrat', fontSize: 84, primaryColor: '#FFFFFF', highlightColor: '#22C55E', outlineColor: '#000000', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: true },
  boxed: { preset: 'boxed', fontFamily: 'Plus Jakarta Sans', fontSize: 68, primaryColor: '#FFFFFF', highlightColor: '#FACC15', outlineColor: '#000000', effect: 'box', uppercase: false, position: 'bottom', italic: false, animate: false },
  neon: { preset: 'neon', fontFamily: 'Bebas Neue', fontSize: 92, primaryColor: '#FFFFFF', highlightColor: '#5CE1C4', outlineColor: '#09090B', effect: 'shadow', uppercase: true, position: 'bottom', italic: false, animate: false },
  cinema: { preset: 'cinema', fontFamily: 'Oswald', fontSize: 68, primaryColor: '#FEF08A', highlightColor: '#FFFFFF', outlineColor: '#000000', effect: 'shadow', uppercase: false, position: 'bottom', italic: false, animate: false },
  comic: { preset: 'comic', fontFamily: 'Bangers', fontSize: 96, primaryColor: '#FFFFFF', highlightColor: '#FACC15', outlineColor: '#000000', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: true },
  hyper: { preset: 'hyper', fontFamily: 'Anton', fontSize: 88, primaryColor: '#FFFFFF', highlightColor: '#FF3B30', outlineColor: '#000000', effect: 'outline', uppercase: true, position: 'center', italic: true, animate: true },
  volt: { preset: 'volt', fontFamily: 'Montserrat', fontSize: 82, primaryColor: '#F8FAFC', highlightColor: '#A3E635', outlineColor: '#14532D', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: true },
  coral: { preset: 'coral', fontFamily: 'Montserrat', fontSize: 80, primaryColor: '#FFF7ED', highlightColor: '#FB7185', outlineColor: '#18181B', effect: 'outline', uppercase: false, position: 'bottom', italic: false, animate: true },
  arcade: { preset: 'arcade', fontFamily: 'Bangers', fontSize: 92, primaryColor: '#FEF08A', highlightColor: '#38BDF8', outlineColor: '#0F172A', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: true },
  cyber: { preset: 'cyber', fontFamily: 'Bebas Neue', fontSize: 94, primaryColor: '#E0F2FE', highlightColor: '#E879F9', outlineColor: '#1E1B4B', effect: 'shadow', uppercase: true, position: 'bottom', italic: true, animate: true },
  boss: { preset: 'boss', fontFamily: 'Anton', fontSize: 84, primaryColor: '#FDE68A', highlightColor: '#F97316', outlineColor: '#1C1917', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: true },
  hud: { preset: 'hud', fontFamily: 'Oswald', fontSize: 66, primaryColor: '#E2E8F0', highlightColor: '#34D399', outlineColor: '#0F172A', effect: 'box', uppercase: true, position: 'bottom', italic: false, animate: true },
  paper: { preset: 'paper', fontFamily: 'Plus Jakarta Sans', fontSize: 64, primaryColor: '#111827', highlightColor: '#DC2626', outlineColor: '#FFFFFF', effect: 'box', uppercase: false, position: 'bottom', italic: false, animate: false },
  slate: { preset: 'slate', fontFamily: 'Plus Jakarta Sans', fontSize: 66, primaryColor: '#F1F5F9', highlightColor: '#38BDF8', outlineColor: '#1E293B', effect: 'box', uppercase: false, position: 'bottom', italic: false, animate: false },
  warm_mic: { preset: 'warm_mic', fontFamily: 'Montserrat', fontSize: 68, primaryColor: '#FEF3C7', highlightColor: '#F59E0B', outlineColor: '#292524', effect: 'box', uppercase: false, position: 'bottom', italic: false, animate: true },
  clean_talk: { preset: 'clean_talk', fontFamily: 'Plus Jakarta Sans', fontSize: 66, primaryColor: '#FFFFFF', highlightColor: '#FDE047', outlineColor: '#000000', effect: 'shadow', uppercase: false, position: 'bottom', italic: false, animate: false },
  breaking: { preset: 'breaking', fontFamily: 'Oswald', fontSize: 74, primaryColor: '#FFFFFF', highlightColor: '#FEF08A', outlineColor: '#991B1B', effect: 'box', uppercase: true, position: 'bottom', italic: false, animate: false },
  chronicle: { preset: 'chronicle', fontFamily: 'Oswald', fontSize: 70, primaryColor: '#E7E5E4', highlightColor: '#F59E0B', outlineColor: '#0C0A09', effect: 'shadow', uppercase: false, position: 'bottom', italic: true, animate: false },
  noir: { preset: 'noir', fontFamily: 'Plus Jakarta Sans', fontSize: 62, primaryColor: '#D4D4D8', highlightColor: '#FFFFFF', outlineColor: '#000000', effect: 'none', uppercase: false, position: 'bottom', italic: false, animate: false },
  headline: { preset: 'headline', fontFamily: 'Bebas Neue', fontSize: 90, primaryColor: '#F4F4F5', highlightColor: '#F97316', outlineColor: '#18181B', effect: 'outline', uppercase: true, position: 'bottom', italic: false, animate: false },
  sunset: { preset: 'sunset', fontFamily: 'Montserrat', fontSize: 76, primaryColor: '#FFEDD5', highlightColor: '#FB923C', outlineColor: '#431407', effect: 'shadow', uppercase: false, position: 'center', italic: true, animate: true },
  mint_cream: { preset: 'mint_cream', fontFamily: 'Plus Jakarta Sans', fontSize: 64, primaryColor: '#0F172A', highlightColor: '#047857', outlineColor: '#ECFDF5', effect: 'box', uppercase: false, position: 'bottom', italic: false, animate: true },
  royal_gold: { preset: 'royal_gold', fontFamily: 'Bebas Neue', fontSize: 86, primaryColor: '#FEF9C3', highlightColor: '#FACC15', outlineColor: '#1E1B4B', effect: 'box', uppercase: true, position: 'bottom', italic: false, animate: false },
  whisper: { preset: 'whisper', fontFamily: 'Montserrat', fontSize: 64, primaryColor: '#E4E4E7', highlightColor: '#67E8F9', outlineColor: '#09090B', effect: 'none', uppercase: false, position: 'center', italic: true, animate: false },
};
export const DEFAULT_CAPTION_STYLE: CaptionStyle = CAPTION_PRESET_STYLES.hook;

export function normalizeCaptionStyle(raw: unknown): CaptionStyle | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const named = typeof value.preset === 'string' &&
    CAPTION_PRESETS.slice(0, -1).includes(value.preset as CaptionPreset)
    ? value.preset as Exclude<CaptionPreset, 'custom'> : undefined;
  const result: CaptionStyle = { ...(named ? CAPTION_PRESET_STYLES[named] : DEFAULT_CAPTION_STYLE) };
  if (typeof value.fontFamily === 'string' && (CAPTION_FONTS as readonly string[]).includes(value.fontFamily)) result.fontFamily = value.fontFamily as CaptionFont;
  if (typeof value.fontSize === 'number' && Number.isFinite(value.fontSize)) result.fontSize = Math.max(CAPTION_FONT_SIZE_MIN, Math.min(CAPTION_FONT_SIZE_MAX, Math.round(value.fontSize)));
  for (const key of ['primaryColor', 'highlightColor', 'outlineColor'] as const) {
    const color = value[key];
    if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) result[key] = color.toUpperCase();
  }
  if (typeof value.effect === 'string' && (CAPTION_EFFECTS as readonly string[]).includes(value.effect)) result.effect = value.effect as CaptionEffect;
  if (typeof value.uppercase === 'boolean') result.uppercase = value.uppercase;
  if (typeof value.position === 'string' && (CAPTION_POSITIONS as readonly string[]).includes(value.position)) result.position = value.position as CaptionPosition;
  if (typeof value.positionY === 'number' && Number.isFinite(value.positionY)) {
    const clamped = Math.max(CAPTION_POSITION_Y_MIN, Math.min(CAPTION_POSITION_Y_MAX, value.positionY));
    result.positionY = Math.round(clamped * 10000) / 10000;
  }
  if (typeof value.italic === 'boolean') result.italic = value.italic;
  if (typeof value.animate === 'boolean') result.animate = value.animate;
  const fields: (keyof Omit<CaptionStyle, 'preset'>)[] = ['fontFamily', 'fontSize', 'primaryColor', 'highlightColor', 'outlineColor', 'effect', 'uppercase', 'position', 'italic', 'animate'];
  result.preset = (Object.keys(CAPTION_PRESET_STYLES) as Exclude<CaptionPreset, 'custom'>[]).find((preset) => result.positionY === undefined && fields.every((field) => result[field] === CAPTION_PRESET_STYLES[preset][field])) ?? 'custom';
  return result;
}

export const HOOK_TEMPLATES = [
  'editorial',
  'bold_box',
  'paper_cut',
  'neon_pulse',
  'breaking',
  'comic_pop',
  'gold_luxe',
  'tape_slam',
  'signal_glitch',
  'marker_swipe',
  'note_card',
  'stagger_block',
  'poster_stamp',
  'sticky_pad',
  'reply_bubble',
  'retro_popup',
  'receipt_ticket',
  'hazard_tag',
  'headline_press',
  'price_tag',
  'social_post',
  'ticket_stub',
  'dossier_tab',
  'search_bar',
  'dm_stack',
  'parcel_label',
  'redacted_doc',
  'cassette_label',
  'drop_sticker',
] as const;
export type HookTemplate = (typeof HOOK_TEMPLATES)[number];
export const DEFAULT_HOOK_TEMPLATE: HookTemplate = 'editorial';

export const HOOK_DISPLAY_MODES = ['live_overlay', 'intro_card'] as const;
export type HookDisplayMode = (typeof HOOK_DISPLAY_MODES)[number];
export const DEFAULT_HOOK_DISPLAY_MODE: HookDisplayMode = 'live_overlay';
export const LEGACY_HOOK_DISPLAY_MODE: HookDisplayMode = 'intro_card';

export const HOOK_OVERLAY_DURATION_PRESETS = [2.5, 3.2, 4.0] as const;
export type HookOverlayDuration = number | 'full_clip';
export const DEFAULT_HOOK_OVERLAY_DURATION = 3.2;

export const MICRO_PROMPT_PRESET_IDS = ['debate', 'rating', 'sides', 'follow'] as const;
export type MicroPromptPresetId = (typeof MICRO_PROMPT_PRESET_IDS)[number];

export interface MicroPromptConfig {
  presetId: MicroPromptPresetId;
  text?: string;
  enabled?: boolean;
}

export const MICRO_PROMPT_DEFAULT_TEXTS = {
  debate: { id: 'Skill atau Luck? Komen ↓', en: 'Skill or luck? Comment ↓' },
  rating: { id: 'Rate momen ini 1–10 ↓', en: 'Rate this play 1–10 ↓' },
  sides: { id: 'Setuju atau nggak? ↓', en: 'Agree or disagree? ↓' },
  follow: {
    id: 'Klip {{niche}} harian → Follow {{handle}}',
    en: 'Daily {{niche}} clips → Follow {{handle}}',
  },
} as const satisfies Record<MicroPromptPresetId, Record<'id' | 'en', string>>;

export function resolveMicroPromptText(
  config: MicroPromptConfig,
  language: 'id' | 'en',
  context?: Pick<WorkspaceCaptionContext, 'niche' | 'channelHandle'>,
): string {
  return (config.text?.trim() || MICRO_PROMPT_DEFAULT_TEXTS[config.presetId][language])
    .replace(/\s*{{(niche|handle)}}/g, (_, key: string) => {
      const value = (key === 'niche' ? context?.niche : context?.channelHandle)?.trim();
      return value ? ` ${value}` : '';
    })
    .trim();
}

export const HOOK_OVERLAY_POSITIONS = ['top', 'middle', 'bottom'] as const;
export type HookOverlayPosition = (typeof HOOK_OVERLAY_POSITIONS)[number];

export function isHookOverlayPosition(value: unknown): value is HookOverlayPosition {
  return HOOK_OVERLAY_POSITIONS.some((position) => position === value);
}

export const LIVE_HOOK_HEIGHT_FRACTION = 0.13;

// Keep this clearance calculation in sync with hook_thumbnail::live_hook_center.
export function liveHookCenter(
  position: HookOverlayPosition | null | undefined,
  captionStyle?: CaptionStyle,
  twoSpeakers = false,
  badge = false,
  seam?: number,
): { center?: number; overlapsCaptions: boolean } {
  const halfBanner = LIVE_HOOK_HEIGHT_FRACTION / 2;
  let captionBand: [start: number, end: number] | undefined;
  let badgeCaptionBand: [start: number, end: number] | undefined;
  if (captionStyle) {
    // Reserve two caption lines plus effects. Captions that shift for the badge only inform the hint.
    const height = 2.6 * captionStyle.fontSize / 1920 + 0.015;
    const y = captionStyle.positionY ??
      (captionStyle.position === 'center' ||
        (twoSpeakers && captionStyle.preset !== 'custom' && captionStyle.position === 'bottom') ? 0.5 : undefined);
    if (y !== undefined) captionBand = [y - height / 2, y + height / 2];
    else if (captionStyle.position === 'top') captionBand = [0.12, 0.12 + height];
    else captionBand = [0.82 - height, 0.82];
    if (badge && (y === undefined ? captionStyle.position === 'bottom' : y >= 0.55 && y <= 0.83)) {
      badgeCaptionBand = [0.5 - height / 2, 0.5 + height / 2];
    }
  }

  let center = position === 'middle' ? 0.5 : undefined;
  if (position === 'bottom') {
    const blocked: [start: number, end: number][] = [];
    if (badge) blocked.push([0.66, 0.86]);
    if (seam !== undefined) blocked.push([seam - 0.01, seam + 0.01]);
    if (captionBand) blocked.push(captionBand);
    const clearance = halfBanner + 0.01;
    center = 0.75;
    blocked.sort(([a], [b]) => b - a);
    for (const [start, end] of blocked) {
      if (center + clearance > start && center - clearance < end) center = start - clearance;
    }
    center = Math.max(clearance, center);
  }
  const headlineY = center ?? 0.15 + halfBanner;
  const overlaps = (band: [number, number] | undefined) =>
    Boolean(band && headlineY + halfBanner > band[0] && headlineY - halfBanner < band[1]);
  return { center, overlapsCaptions: overlaps(captionBand) || overlaps(badgeCaptionBand) };
}

export interface HookPresentationSettings {
  /** Absent on legacy records, which use intro_card. */
  hookDisplayMode?: HookDisplayMode;
  hookOverlayDuration?: HookOverlayDuration;
  hookOverlayPosition?: HookOverlayPosition | null;
  microPrompt?: MicroPromptConfig;
}

export interface WorkspaceEngagementSettings extends HookPresentationSettings {
  youtubeCategoryId?: string;
}

export interface ClipSelectionInput extends WorkspaceEngagementSettings {
  workspaceId?: string | null;
  clipGoal?: ClipGoal;
  niche?: string;
  brandVoice?: string;
  channelHandle?: string;
}

export const YOUTUBE_CATEGORY_ID_PATTERN = /^\d*$/;

export function normalizeYoutubeCategoryId(value: unknown): string | undefined {
  const id = typeof value === 'string' ? value.trim() : '';
  return id && YOUTUBE_CATEGORY_ID_PATTERN.test(id) ? id : undefined;
}

export function normalizeHookTemplate(raw: unknown): HookTemplate {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if ((HOOK_TEMPLATES as readonly string[]).includes(normalized)) {
      return normalized as HookTemplate;
    }
  }
  return DEFAULT_HOOK_TEMPLATE;
}

export const HOOK_MOTION_PRESETS = ['none', 'fade', 'zoom', 'slide'] as const;
export type HookMotionPreset = (typeof HOOK_MOTION_PRESETS)[number];
export interface HookMotionPair {
  entrance: HookMotionPreset;
  exit: HookMotionPreset;
}
export const DEFAULT_HOOK_MOTION: HookMotionPair = { entrance: 'none', exit: 'none' };

function normalizeHookMotionPreset(raw: unknown): HookMotionPreset {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if ((HOOK_MOTION_PRESETS as readonly string[]).includes(normalized)) {
      return normalized as HookMotionPreset;
    }
  }
  return 'none';
}

export function normalizeHookMotion(raw: unknown): HookMotionPair {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    return {
      entrance: normalizeHookMotionPreset(value.entrance),
      exit: normalizeHookMotionPreset(value.exit),
    };
  }
  return { ...DEFAULT_HOOK_MOTION };
}

export function isNoHookMotion(pair: HookMotionPair): boolean {
  return pair.entrance === 'none' && pair.exit === 'none';
}

export const HOOK_INTRO_DURATION_MS = 900;
export const HOOK_ENTRANCE_MS = 450;
export const HOOK_EXIT_MS = 260;
export const HOOK_SETTLE_BUFFER_MS = 50;
export const FRAME_END_BUFFER_MS = 100;

export function defaultHookCoverTimestampMs({
  hookBanner, hookText, hookMotion, hookDisplayMode, hookOverlayDuration, durationSec,
}: {
  hookBanner?: boolean | null;
  hookText?: string | null;
  hookMotion?: HookMotionPair | null;
  hookDisplayMode?: HookDisplayMode | null;
  hookOverlayDuration?: HookOverlayDuration | null;
  durationSec?: number | null;
}): number | null {
  if (hookBanner !== true || !hookText?.trim()) return null;

  const clipDurMs = durationSec && durationSec > 0 ? Math.floor(durationSec * 1000) : null;
  const maxCoverMs = clipDurMs === null ? Infinity : Math.max(0, clipDurMs - FRAME_END_BUFFER_MS);
  if ((hookMotion?.entrance ?? 'none') === 'none') return 0;
  if (hookDisplayMode === 'intro_card') {
    return Math.min(maxCoverMs, 550, HOOK_ENTRANCE_MS + HOOK_SETTLE_BUFFER_MS);
  }

  const endMs = hookOverlayDuration === 'full_clip'
    ? clipDurMs ?? 4000
    : Math.min(
      Math.max(500, Math.round((typeof hookOverlayDuration === 'number' ? hookOverlayDuration : DEFAULT_HOOK_OVERLAY_DURATION) * 1000)),
      clipDurMs ?? Infinity,
    );
  const hasExit = clipDurMs !== null ? endMs < clipDurMs : hookOverlayDuration !== 'full_clip';
  const exitLenMs = hasExit ? Math.min(HOOK_EXIT_MS, Math.floor(endMs / 2)) : 0;
  const exitStartMs = endMs - exitLenMs;
  const entranceMs = Math.min(HOOK_ENTRANCE_MS, exitStartMs);
  const plateauCap = hasExit ? Math.max(entranceMs, exitStartMs - HOOK_SETTLE_BUFFER_MS) : endMs;
  return Math.min(maxCoverMs, entranceMs + HOOK_SETTLE_BUFFER_MS, plateauCap);
}

export const SOURCE_WATERMARK_STYLES = ['pill_dark', 'pill_light', 'text_shadow'] as const;
export type SourceWatermarkStyle = (typeof SOURCE_WATERMARK_STYLES)[number];
export const DEFAULT_SOURCE_WATERMARK_STYLE: SourceWatermarkStyle = 'pill_dark';

export const SOURCE_WATERMARK_FORMATS = ['channel_name', 'channel_url', 'custom'] as const;
export type SourceWatermarkFormat = (typeof SOURCE_WATERMARK_FORMATS)[number];
export const DEFAULT_SOURCE_WATERMARK_FORMAT: SourceWatermarkFormat = 'channel_name';

export const SOURCE_WATERMARK_PLATFORMS = [
  'youtube',
  'tiktok',
  'instagram',
  'twitch',
  'kick',
  'x',
  'facebook',
] as const;
export type SourceWatermarkPlatform = (typeof SOURCE_WATERMARK_PLATFORMS)[number];

export const SOURCE_WATERMARK_ICONS = ['auto', 'none', ...SOURCE_WATERMARK_PLATFORMS] as const;
export type SourceWatermarkIcon = (typeof SOURCE_WATERMARK_ICONS)[number];
export const DEFAULT_SOURCE_WATERMARK_ICON: SourceWatermarkIcon = 'auto';

export const SOURCE_WATERMARK_PREFIX_MAX = 24;
export const SOURCE_WATERMARK_TEXT_MAX = 120;
export const SOURCE_WATERMARK_FONT_SIZE_MIN = 18;
export const SOURCE_WATERMARK_FONT_SIZE_MAX = 56;
export const DEFAULT_SOURCE_WATERMARK_FONT_SIZE = 28;
export const SOURCE_WATERMARK_OPACITY_MIN = 0.2;
export const SOURCE_WATERMARK_OPACITY_MAX = 1;
export const DEFAULT_SOURCE_WATERMARK_OPACITY = 0.85;
export const DEFAULT_SOURCE_WATERMARK_PREFIX = '';

export interface SourceWatermarkConfig {
  /** Label awalan opsional sebelum informasi sumber, mis. 'Source:', 'SC:', 'Credit:', atau '' (default). */
  prefix: string;
  /** Jenis informasi yang ditampilkan: 'channel_name' (default), 'channel_url', atau 'custom'. */
  format: SourceWatermarkFormat;
  /** Ikon platform di depan nama sumber: 'auto' (deteksi dari URL), 'none', atau platform spesifik. */
  icon?: SourceWatermarkIcon;
  /** Teks kustom saat format === 'custom'. */
  text?: string | null;
  /** Snapshot nilai sumber yang berhasil dideteksi dari URL job (tanpa prefix). */
  resolvedText?: string | null;
  /** Snapshot platform yang berhasil dideteksi dari URL job (dipakai saat icon === 'auto'). */
  resolvedPlatform?: SourceWatermarkPlatform | null;
  /** Titik tengah horizontal (0..1 dari lebar frame output). */
  x: number;
  /** Titik tengah vertikal (0..1 dari tinggi frame output). */
  y: number;
  /** Ukuran font pada referensi sisi pendek 1080px (18..56, default 28). */
  fontSize: number;
  /** Opasitas overlay (0.2..1.0, default 0.85). */
  opacity: number;
  /** Gaya tampilan badge/teks sumber. */
  style: SourceWatermarkStyle;
}

export const DEFAULT_SOURCE_WATERMARK: SourceWatermarkConfig = {
  prefix: DEFAULT_SOURCE_WATERMARK_PREFIX,
  format: DEFAULT_SOURCE_WATERMARK_FORMAT,
  icon: DEFAULT_SOURCE_WATERMARK_ICON,
  text: null,
  x: 0.5,
  y: 0.16,
  fontSize: DEFAULT_SOURCE_WATERMARK_FONT_SIZE,
  opacity: DEFAULT_SOURCE_WATERMARK_OPACITY,
  style: DEFAULT_SOURCE_WATERMARK_STYLE,
};

export interface LiveSourceInfo {
  liveStatus?: 'not_live' | 'is_live' | 'is_upcoming' | 'post_live' | 'was_live' | null;
  dvrWindow?: { id: string; startSec: number; endSec: number } | null;
  liveError?: string | null;
}

export interface SourceChannelInfo extends LiveSourceInfo {
  channelName: string | null;
  channelUrl: string | null;
  displayUrl: string | null;
  platform: string | null;
  title: string | null;
}

export function normalizeSourceWatermarkPlatform(raw: unknown): SourceWatermarkPlatform | null {
  if (typeof raw !== 'string') return null;
  const lowered = raw.trim().toLowerCase();
  return (SOURCE_WATERMARK_PLATFORMS as readonly string[]).includes(lowered)
    ? (lowered as SourceWatermarkPlatform)
    : null;
}

function cleanSourceWatermarkText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen).trim();
}

export function normalizeSourceWatermark(
  raw: unknown,
  options?: { stripResolved?: boolean },
): SourceWatermarkConfig | null {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const value = raw as Record<string, unknown>;
  const format: SourceWatermarkFormat =
    typeof value.format === 'string' && (SOURCE_WATERMARK_FORMATS as readonly string[]).includes(value.format)
      ? (value.format as SourceWatermarkFormat)
      : DEFAULT_SOURCE_WATERMARK_FORMAT;
  const icon: SourceWatermarkIcon =
    typeof value.icon === 'string' && (SOURCE_WATERMARK_ICONS as readonly string[]).includes(value.icon)
      ? (value.icon as SourceWatermarkIcon)
      : DEFAULT_SOURCE_WATERMARK_ICON;
  const style: SourceWatermarkStyle =
    typeof value.style === 'string' && (SOURCE_WATERMARK_STYLES as readonly string[]).includes(value.style)
      ? (value.style as SourceWatermarkStyle)
      : DEFAULT_SOURCE_WATERMARK_STYLE;
  const prefix =
    typeof value.prefix === 'string'
      ? cleanSourceWatermarkText(value.prefix, SOURCE_WATERMARK_PREFIX_MAX)
      : DEFAULT_SOURCE_WATERMARK_PREFIX;
  const text = cleanSourceWatermarkText(value.text, SOURCE_WATERMARK_TEXT_MAX) || null;
  const resolvedText = options?.stripResolved
    ? null
    : cleanSourceWatermarkText(value.resolvedText, SOURCE_WATERMARK_TEXT_MAX) || null;
  const resolvedPlatform = options?.stripResolved
    ? null
    : normalizeSourceWatermarkPlatform(value.resolvedPlatform);
  const clampNum = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  const round4 = (n: number) => Math.round(n * 10000) / 10000;
  const x = round4(clampNum(value.x, 0, 1, DEFAULT_SOURCE_WATERMARK.x));
  const y = round4(clampNum(value.y, 0, 1, DEFAULT_SOURCE_WATERMARK.y));
  const fontSize = Math.round(
    clampNum(
      value.fontSize,
      SOURCE_WATERMARK_FONT_SIZE_MIN,
      SOURCE_WATERMARK_FONT_SIZE_MAX,
      DEFAULT_SOURCE_WATERMARK_FONT_SIZE,
    ),
  );
  const opacity =
    Math.round(
      clampNum(
        value.opacity,
        SOURCE_WATERMARK_OPACITY_MIN,
        SOURCE_WATERMARK_OPACITY_MAX,
        DEFAULT_SOURCE_WATERMARK_OPACITY,
      ) * 100,
    ) / 100;

  return {
    prefix,
    format,
    icon,
    text: format === 'custom' ? text : null,
    ...(resolvedText ? { resolvedText } : {}),
    ...(resolvedPlatform ? { resolvedPlatform } : {}),
    x,
    y,
    fontSize,
    opacity,
    style,
  };
}

export function formatSourceWatermarkText(
  config: Pick<SourceWatermarkConfig, 'prefix' | 'format' | 'text' | 'resolvedText'>,
  fallbackValue?: string | null,
): string {
  const prefix = cleanSourceWatermarkText(config.prefix, SOURCE_WATERMARK_PREFIX_MAX);
  const body =
    config.format === 'custom'
      ? cleanSourceWatermarkText(config.text, SOURCE_WATERMARK_TEXT_MAX)
      : cleanSourceWatermarkText(config.resolvedText || fallbackValue, SOURCE_WATERMARK_TEXT_MAX);
  if (!body) return '';
  if (!prefix) return body;
  if (body.toLowerCase().startsWith(prefix.toLowerCase())) return body;
  return `${prefix} ${body}`;
}

export const MEDIA_SOURCE_KINDS = ['url', 'upload', 'clip'] as const;
export type MediaSourceKind = (typeof MEDIA_SOURCE_KINDS)[number];

export const MEDIA_TYPES = ['video', 'image'] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

export const MEDIA_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
export const MEDIA_IMAGE_MAX_BYTES = 15 * 1024 * 1024;
export const MEDIA_UPLOAD_MAX_DURATION_SEC = 60 * 60;
export const MEDIA_MAX_PER_USER = 50;

export interface MediaAssetResponse {
  id: string;
  name: string;
  mimeType: string;
  mediaType?: MediaType;
  durationSec: number;
  width: number;
  height: number;
  sizeBytes: number;
  createdAt: string;
}

export interface PrimaryMediaSource {
  kind: MediaSourceKind;
  url?: string;
  mediaId?: string;
  clipId?: string;
  /** Path relatif terhadap CLIPS_DIR (diisi API sebelum masuk worker). */
  filePath?: string;
  label?: string;
  durationSec?: number | null;
}

export const SPLIT_SCREEN_RATIOS = ['50:50', '40:60', '60:40'] as const;
export type SplitScreenRatio = (typeof SPLIT_SCREEN_RATIOS)[number];
export const DEFAULT_SPLIT_SCREEN_RATIO: SplitScreenRatio = '50:50';

export const SPLIT_TWO_PANEL_MIN_PCT = 20;
export const SPLIT_TWO_PANEL_MAX_PCT = 80;
export const SPLIT_THREE_PANEL_MIN_SIDE_PCT = 10;
export const SPLIT_THREE_PANEL_MAX_SIDE_PCT = 60;
export const SPLIT_THREE_PANEL_MIN_CENTER_PCT = 20;
export const DEFAULT_THREE_PANEL_TOP_PCT = 25;
export const DEFAULT_THREE_PANEL_BOTTOM_PCT = 25;

export const SPLIT_PANEL_FITS = ['cover', 'contain_blur'] as const;
export const SPLIT_PANEL_ZOOM_MIN = 1;
export const SPLIT_PANEL_ZOOM_MAX = 3;
export const SPLIT_PANEL_PAN_LIMIT = 100;
export type SplitPanelFit = (typeof SPLIT_PANEL_FITS)[number];

export const SPLIT_MATCH_MODES = ['auto', 'sequential'] as const;
export type SplitMatchMode = (typeof SPLIT_MATCH_MODES)[number];
export const DEFAULT_SPLIT_MATCH_MODE: SplitMatchMode = 'auto';

export const SPLIT_SCREEN_MAX_CLIPS = 10;
export const SPLIT_SYNC_OFFSET_MIN = -300;
export const SPLIT_SYNC_OFFSET_MAX = 300;

export function normalizeSplitSyncOffset(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) ||
      value < SPLIT_SYNC_OFFSET_MIN || value > SPLIT_SYNC_OFFSET_MAX) return undefined;
  return Math.round(value * 1000) / 1000 || undefined;
}

export interface SplitScreenClipSource {
  id: string;
  kind: MediaSourceKind;
  /** 'video' (default) atau 'image' untuk gambar di panel split screen. */
  mediaType?: MediaType;
  url?: string;
  mediaId?: string;
  clipId?: string;
  filePath?: string;
  label: string;
  description?: string | null;
  /** Prompt opsional untuk memilih momen spesifik dari video B-roll lewat AI. */
  momentPrompt?: string | null;
  startSec?: number | null;
  endSec?: number | null;
  durationSec?: number | null;
}

export const IMAGE_GEN_MODEL_MAX_LENGTH = 120;

export interface ImageGenSettings {
  imageGenModel: string | null;
}

export interface ImageGenSettingsPatch {
  imageGenModel: string;
}

export interface GenerateImageJobData {
  prompt: string;
  aspectRatio?: '1:1' | '16:9' | '4:3';
  imageModel?: string;
  outPath: string;
}

export interface GenerateImageJobResult {
  file: string;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export type WebImageProvider = 'searxng' | 'serper' | 'wikimedia';
export type WebImageOrientation = 'landscape' | 'portrait' | 'any';
export type WebImageSearchSource = 'auto' | 'web' | 'wikimedia';

export interface WebImageResult {
  id: string;
  title: string;
  imageUrl: string;
  thumbnailUrl: string;
  sourceUrl?: string;
  sourceDomain?: string;
  width?: number;
  height?: number;
  provider: WebImageProvider;
}

export interface WebImageSearchResponse {
  query: string;
  provider: WebImageProvider;
  providersUsed: WebImageProvider[];
  results: WebImageResult[];
}

export interface FindMomentJobData {
  /** AES-GCM cookies.txt for yt-dlp; the worker bridge decrypts it per task. */
  ytdlpCookiesEnc?: string;
  kind: MediaSourceKind;
  url?: string;
  filePath?: string;
  prompt: string;
  targetDurationSec?: number;
}

export interface FindMomentJobResult extends ClipCandidateEngagement {
  startSec: number;
  endSec: number;
  reason?: string;
  durationSec?: number;
  viralScore?: number;
}

export interface CaptureFrameJobData {
  /** AES-GCM cookies.txt for yt-dlp; the worker bridge decrypts it per task. */
  ytdlpCookiesEnc?: string;
  kind: MediaSourceKind;
  url?: string;
  filePath?: string;
  atSec: number;
  outPath: string;
}

export interface CaptureFrameJobResult {
  file: string;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
}

/** Maps an absolute primary-source range onto its local time range inside a stitched preview proxy. */
export interface EditorSourceSegmentMap {
  sourceStartSec: number;
  sourceEndSec: number;
  proxyStartSec: number;
  proxyEndSec: number;
}

export interface EditorSourceJobData {
  /** AES-GCM cookies.txt for yt-dlp; the worker bridge decrypts it per task. */
  ytdlpCookiesEnc?: string;
  editorSourceCacheScope?: string;
  url: string;
  startSec: number;
  endSec: number;
  segments?: MediaCutSegment[];
  outPath: string;
}

export interface EditorSourceJobResult {
  file: string;
  durationSec: number;
  width: number;
  height: number;
  sourceDisplayWidth?: number;
  sourceDisplayHeight?: number;
  sourceDisplayPreEncode?: boolean;
  reachedEof?: boolean;
  proxySegments?: EditorSourceSegmentMap[];
}

export type ClipEditorSourcePrepStatus = 'ready' | 'preparing' | 'failed' | 'unavailable';

export type ClipEditorSourceErrorCode =
  | 'timeout'
  | 'truncated'
  | 'live_unsupported'
  | 'invalid_range'
  | 'download_failed';

export interface ClipEditorSourcePrep {
  status: ClipEditorSourcePrepStatus;
  /** Trim window or multi-segment key this preparation (or cache) belongs to. */
  rangeKey: string;
  /** Bounds of the ready file in original source seconds. */
  coveredStartSec?: number;
  coveredEndSec?: number;
  /** Explicit segment-to-proxy mapping when `sourceUrl` is a stitched multi-part preview proxy. */
  coveredSegments?: EditorSourceSegmentMap[];
  reachedEof?: boolean;
  errorCode?: ClipEditorSourceErrorCode;
  error?: string;
}

/** Kept range in absolute seconds on the original primary source. */
export interface MediaCutSegment {
  startSec: number;
  endSec: number;
}

export const MOTION_PRESETS = ['zoom_in', 'zoom_out', 'punch_in', 'pan_left', 'pan_right'] as const;
export type MotionPreset = (typeof MOTION_PRESETS)[number];

export const MOTION_EASINGS = ['linear', 'ease_in_out'] as const;
export type MotionEasing = (typeof MOTION_EASINGS)[number];

export interface MotionSegment {
  id: string;
  /** Output seconds, inclusive. */
  startSec: number;
  /** Output seconds, exclusive. */
  endSec: number;
  preset: MotionPreset;
  intensity: number;
  easing: MotionEasing;
}

export interface EditorCaptionWord {
  /** Absolute primary-source seconds. */
  startSec: number;
  endSec: number;
  text: string;
}

export interface EditorSourceCaptionCue {
  id: string;
  /** Absolute primary-source seconds. */
  startSec: number;
  endSec: number;
  text: string;
  words?: EditorCaptionWord[];
}

export interface EditorCaptionSource {
  version: 1;
  /** Sorted disjoint absolute coverage. */
  coveredRanges: MediaCutSegment[];
  cues: EditorSourceCaptionCue[];
}

export interface CaptionCueEdit {
  cueId: string;
  /** Absolute primary-source seconds. */
  startSec?: number;
  endSec?: number;
  text?: string;
  hidden?: boolean;
}

export const EDITOR_CAPTION_SOURCE_STATUSES = ['ready', 'preparing', 'failed', 'unavailable'] as const;
export type EditorCaptionSourceStatus = (typeof EDITOR_CAPTION_SOURCE_STATUSES)[number];

export const EDITOR_FILMSTRIP_TIERS = [1, 2, 4] as const;
export type EditorFilmstripTier = (typeof EDITOR_FILMSTRIP_TIERS)[number];

export interface EditorFilmstripSource {
  /** 64 lowercase hex. */
  sourceKey: string;
  originSec: number;
  durationSec: number;
  /** /api/clips/:id/editor/filmstrip/:sourceKey */
  url: string;
  /** Present when the filmstrip source file is a stitched multi-part preview proxy. */
  segmentMap?: EditorSourceSegmentMap[];
}

export interface EditorFilmstripSources {
  primary?: EditorFilmstripSource;
  /** Keyed by split clip id. */
  secondary?: Record<string, EditorFilmstripSource>;
}

export type EditorCompositionPreview =
  | { status: 'preparing'; key: string }
  | { status: 'ready'; key: string; url: string; frameCount: number }
  | { status: 'failed' | 'unavailable'; key?: string; code: string };

export const EDITOR_TIMELINE_FPS = 30;
export const EDITOR_AUDIO_SAMPLES_PER_FRAME = 1470;
export const EDITOR_MIN_SEGMENT_FRAMES = 6;
export const EDITOR_MIN_SEGMENT_SEC = 0.2;
export const EDITOR_MAX_SEGMENTS = 30;
export const EDITOR_MAX_MOTION_SEGMENTS = 30;
export const EDITOR_MAX_PREP_RANGES = 30;
export const EDITOR_MAX_PREP_SPAN_SEC = 1800;
export const EDITOR_FILMSTRIP_CELLS_PER_PAGE = 24;
export const EDITOR_FILMSTRIP_SHEET_WIDTH = 768;
export const EDITOR_FILMSTRIP_SHEET_HEIGHT = 162;
export const EDITOR_FILMSTRIP_MAX_PAGE_BYTES = 512 * 1024;
export const EDITOR_MOTION_MIN_INTENSITY = 0.05;
export const EDITOR_MOTION_MAX_INTENSITY = 0.35;
export const EDITOR_FRAME_GRID_EPSILON = 1e-6;
export const EDITOR_CAPTION_EDIT_MAX = 500;
export const EDITOR_CAPTION_TEXT_MAX_SCALARS = 240;
export const EDITOR_CAPTION_WORD_MAX_SCALARS = 120;
export const EDITOR_CAPTION_SOURCE_MAX_RANGES = 256;
export const EDITOR_CAPTION_SOURCE_MAX_CUES = 3000;
export const EDITOR_CAPTION_SOURCE_MAX_WORDS = 16000;
export const EDITOR_CAPTION_SOURCE_MAX_BYTES = 1024 * 1024;
export const EDITOR_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
export const EDITOR_FILMSTRIP_KEY_REGEX = /^[0-9a-f]{64}$/;
export const EDITOR_FILMSTRIP_SOURCE_KEY_REGEX = EDITOR_FILMSTRIP_KEY_REGEX;
export const EDITOR_SOURCE_CLUSTER_GAP_SEC = 15;
export const EDITOR_SOURCE_SINGLE_WINDOW_MAX_SEC = 900;

function roundEditorMs(sec: number): number {
  const rounded = Math.round(sec * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clusterEditorSourceSegments(
  cuts: readonly MediaCutSegment[],
  maxGapSec = EDITOR_SOURCE_CLUSTER_GAP_SEC,
  maxWindowSec = EDITOR_SOURCE_SINGLE_WINDOW_MAX_SEC,
): MediaCutSegment[] {
  const valid = cuts
    .filter(
      (cut) =>
        Number.isFinite(cut.startSec) &&
        Number.isFinite(cut.endSec) &&
        cut.startSec >= 0 &&
        cut.endSec > cut.startSec,
    )
    .map((cut) => ({
      startSec: roundEditorMs(cut.startSec),
      endSec: roundEditorMs(cut.endSec),
    }))
    .sort((a, b) => a.startSec - b.startSec);
  if (!valid.length) return [];
  const clusters: MediaCutSegment[] = [{ ...valid[0] }];
  for (let i = 1; i < valid.length; i += 1) {
    const next = valid[i];
    const last = clusters[clusters.length - 1];
    const mergedEnd = Math.max(last.endSec, next.endSec);
    if (next.startSec - last.endSec <= maxGapSec && mergedEnd - last.startSec <= maxWindowSec) {
      last.endSec = mergedEnd;
    } else {
      clusters.push({ ...next });
    }
  }
  return clusters;
}

export function editorSegmentsTotalDurationSec(segments: readonly MediaCutSegment[]): number {
  return segments.reduce((sum, seg) => sum + Math.max(0, seg.endSec - seg.startSec), 0);
}

export function formatEditorSegmentsRangeKey(segments: readonly MediaCutSegment[]): string {
  return segments
    .map((seg) => `${roundEditorMs(seg.startSec)}:${roundEditorMs(seg.endSec)}`)
    .join(',');
}

export function normalizeEditorSourceSegments(
  segments: readonly MediaCutSegment[],
  maxTotalSec = EDITOR_MAX_PREP_SPAN_SEC,
): MediaCutSegment[] | null {
  if (!Array.isArray(segments) || segments.length < 1 || segments.length > EDITOR_MAX_SEGMENTS) {
    return null;
  }
  const out: MediaCutSegment[] = [];
  let totalSec = 0;
  for (let i = 0; i < segments.length; i += 1) {
    const raw = segments[i];
    if (!raw || !Number.isFinite(raw.startSec) || !Number.isFinite(raw.endSec) || raw.startSec < 0) {
      return null;
    }
    if (i > 0 && raw.startSec < out[i - 1].endSec - 0.001) {
      return null;
    }
    const startSec = roundEditorMs(i === 0 ? raw.startSec : Math.max(raw.startSec, out[i - 1].endSec));
    const endSec = roundEditorMs(raw.endSec);
    if (
      endSec - startSec < EDITOR_MIN_SEGMENT_SEC - 1e-9 ||
      editorSegmentFrames(startSec, endSec) < EDITOR_MIN_SEGMENT_FRAMES
    ) {
      return null;
    }
    totalSec += endSec - startSec;
    out.push({ startSec, endSec });
  }
  if (totalSec <= 0 || totalSec > maxTotalSec + 1e-6) {
    return null;
  }
  return out;
}

export function parseEditorSegmentsQuery(
  raw: string,
  maxTotalSec = EDITOR_MAX_PREP_SPAN_SEC,
): MediaCutSegment[] | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(',');
  if (parts.length < 2 || parts.length > EDITOR_MAX_SEGMENTS) return null;
  const parsed: MediaCutSegment[] = [];
  for (const part of parts) {
    const token = part.trim();
    if (!/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(token)) return null;
    const [startRaw, endRaw] = token.split(':');
    parsed.push({ startSec: Number(startRaw), endSec: Number(endRaw) });
  }
  return normalizeEditorSourceSegments(parsed, maxTotalSec);
}

export function buildEditorProxySegmentMap(
  segments: readonly MediaCutSegment[],
): EditorSourceSegmentMap[] {
  const out: EditorSourceSegmentMap[] = [];
  let cursorFrames = 0;
  for (const seg of segments) {
    const frames = editorSegmentFrames(seg.startSec, seg.endSec);
    const proxyStartSec = Math.round((cursorFrames / EDITOR_TIMELINE_FPS) * 1_000_000) / 1_000_000;
    cursorFrames += frames;
    const proxyEndSec = Math.round((cursorFrames / EDITOR_TIMELINE_FPS) * 1_000_000) / 1_000_000;
    out.push({
      sourceStartSec: roundEditorMs(seg.startSec),
      sourceEndSec: roundEditorMs(seg.endSec),
      proxyStartSec,
      proxyEndSec,
    });
  }
  return out;
}

export function isValidEditorProxySegmentMap(
  segmentMap: readonly EditorSourceSegmentMap[] | null | undefined,
): segmentMap is readonly EditorSourceSegmentMap[] {
  if (!Array.isArray(segmentMap) || segmentMap.length < 1 || segmentMap.length > EDITOR_MAX_SEGMENTS) {
    return false;
  }
  for (let i = 0; i < segmentMap.length; i += 1) {
    const seg = segmentMap[i];
    if (
      !seg ||
      !Number.isFinite(seg.sourceStartSec) ||
      !Number.isFinite(seg.sourceEndSec) ||
      !Number.isFinite(seg.proxyStartSec) ||
      !Number.isFinite(seg.proxyEndSec) ||
      seg.sourceStartSec < 0 ||
      seg.sourceEndSec <= seg.sourceStartSec ||
      seg.proxyStartSec < 0 ||
      seg.proxyEndSec <= seg.proxyStartSec
    ) {
      return false;
    }
    if (i > 0) {
      const prev = segmentMap[i - 1];
      if (seg.sourceStartSec < prev.sourceEndSec - 0.001 || seg.proxyStartSec < prev.proxyEndSec - 0.001) {
        return false;
      }
    }
  }
  return true;
}

export function areSegmentsCoveredByProxyMap(
  requested: readonly MediaCutSegment[],
  covered: readonly EditorSourceSegmentMap[] | null | undefined,
  epsSec = 0.05,
): boolean {
  if (!requested.length || !isValidEditorProxySegmentMap(covered)) return false;
  return requested.every((req) =>
    covered.some(
      (cov) =>
        cov.sourceStartSec <= req.startSec + epsSec && cov.sourceEndSec >= req.endSec - epsSec,
    ),
  );
}

export function mapSourceSecToProxySec(
  segmentMap: readonly EditorSourceSegmentMap[] | null | undefined,
  fallbackOffsetSec: number,
  sourceSec: number,
): number {
  if (!segmentMap || segmentMap.length === 0) {
    return Math.max(0, sourceSec - fallbackOffsetSec);
  }
  const first = segmentMap[0];
  if (sourceSec <= first.sourceStartSec) {
    return Math.max(0, first.proxyStartSec);
  }
  for (let i = 0; i < segmentMap.length; i += 1) {
    const seg = segmentMap[i];
    const isLast = i === segmentMap.length - 1;
    if (sourceSec < seg.sourceStartSec) {
      return Math.max(0, seg.proxyStartSec);
    }
    if (isLast ? sourceSec <= seg.sourceEndSec : sourceSec < seg.sourceEndSec) {
      const proxySpan = Math.max(0, seg.proxyEndSec - seg.proxyStartSec);
      const local = Math.max(0, Math.min(proxySpan, sourceSec - seg.sourceStartSec));
      return seg.proxyStartSec + local;
    }
  }
  const last = segmentMap[segmentMap.length - 1];
  return Math.max(0, last.proxyEndSec);
}

export function mapProxySecToSourceSec(
  segmentMap: readonly EditorSourceSegmentMap[] | null | undefined,
  fallbackOffsetSec: number,
  proxySec: number,
): number {
  if (!segmentMap || segmentMap.length === 0) {
    return fallbackOffsetSec + Math.max(0, proxySec);
  }
  const t = Math.max(0, proxySec);
  const first = segmentMap[0];
  if (t <= first.proxyStartSec) {
    return first.sourceStartSec;
  }
  for (let i = 0; i < segmentMap.length; i += 1) {
    const seg = segmentMap[i];
    const isLast = i === segmentMap.length - 1;
    if (t < seg.proxyStartSec) {
      return seg.sourceStartSec;
    }
    if (isLast ? t <= seg.proxyEndSec : t < seg.proxyEndSec) {
      const sourceSpan = Math.max(0, seg.sourceEndSec - seg.sourceStartSec);
      const local = Math.max(0, Math.min(sourceSpan, t - seg.proxyStartSec));
      return seg.sourceStartSec + local;
    }
  }
  const last = segmentMap[segmentMap.length - 1];
  return last.sourceEndSec;
}

export function editorSegmentFrames(startSec: number, endSec: number): number {
  return Math.max(1, Math.floor((endSec - startSec) * EDITOR_TIMELINE_FPS + 0.5));
}

export function editorEffectiveCuts(
  start: number,
  end: number,
  primarySegments?: readonly MediaCutSegment[] | null,
): MediaCutSegment[] {
  return primarySegments && primarySegments.length > 0
    ? primarySegments.map(({ startSec, endSec }) => ({ startSec, endSec }))
    : [{ startSec: start, endSec: end }];
}

export function editorTotalFrames(
  start: number,
  end: number,
  primarySegments?: readonly MediaCutSegment[] | null,
): number {
  return editorEffectiveCuts(start, end, primarySegments)
    .reduce((sum, cut) => sum + editorSegmentFrames(cut.startSec, cut.endSec), 0);
}

export function normalizeEditorCaptionText(raw: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(raw)) return null;
  const clean = raw.replace(/\p{White_Space}+/gu, ' ').trim();
  const len = Array.from(clean).length;
  return len >= 1 && len <= EDITOR_CAPTION_TEXT_MAX_SCALARS ? clean : null;
}

export function reflowMotionSegments(
  segments: readonly MotionSegment[],
  oldCuts: readonly MediaCutSegment[],
  newCuts: readonly MediaCutSegment[],
): MotionSegment[] {
  if (!segments.length || !oldCuts.length || !newCuts.length) return [];
  const oldBounds: { outStart: number; outEnd: number; srcStartSec: number }[] = [];
  let oldCursor = 0;
  for (const cut of oldCuts) {
    const frames = editorSegmentFrames(cut.startSec, cut.endSec);
    oldBounds.push({ outStart: oldCursor, outEnd: oldCursor + frames, srcStartSec: cut.startSec });
    oldCursor += frames;
  }
  const newBounds: { outStart: number; frames: number; srcStartSec: number; srcEndSec: number }[] = [];
  let newCursor = 0;
  for (const cut of newCuts) {
    const frames = editorSegmentFrames(cut.startSec, cut.endSec);
    newBounds.push({
      outStart: newCursor,
      frames,
      srcStartSec: cut.startSec,
      srcEndSec: cut.startSec + frames / EDITOR_TIMELINE_FPS,
    });
    newCursor += frames;
  }
  const result: MotionSegment[] = [];
  for (const seg of segments) {
    const a = Math.round(seg.startSec * EDITOR_TIMELINE_FPS);
    const b = Math.round(seg.endSec * EDITOR_TIMELINE_FPS);
    const slices: [number, number][] = [];
    for (const oldCut of oldBounds) {
      const ia = Math.max(a, oldCut.outStart);
      const ib = Math.min(b, oldCut.outEnd);
      if (ib <= ia) continue;
      const srcASec = oldCut.srcStartSec + (ia - oldCut.outStart) / EDITOR_TIMELINE_FPS;
      const srcBSec = oldCut.srcStartSec + (ib - oldCut.outStart) / EDITOR_TIMELINE_FPS;
      for (const newCut of newBounds) {
        const saSec = Math.max(srcASec, newCut.srcStartSec);
        const sbSec = Math.min(srcBSec, newCut.srcEndSec);
        if (sbSec <= saSec + 1e-6) continue;
        const localA = Math.max(0, Math.min(newCut.frames, Math.round((saSec - newCut.srcStartSec) * EDITOR_TIMELINE_FPS)));
        const localB = Math.max(localA, Math.min(newCut.frames, Math.round((sbSec - newCut.srcStartSec) * EDITOR_TIMELINE_FPS)));
        if (localB <= localA) continue;
        const outA = newCut.outStart + localA;
        const outB = newCut.outStart + localB;
        const prev = slices.at(-1);
        if (prev && prev[1] === outA) prev[1] = outB;
        else slices.push([outA, outB]);
      }
    }
    let partIdx = 0;
    for (const [outA, outB] of slices) {
      if (outB - outA < EDITOR_MIN_SEGMENT_FRAMES) continue;
      partIdx++;
      const suffix = slices.length > 1 ? `_${partIdx}` : '';
      const id = `${seg.id.slice(0, 64 - suffix.length)}${suffix}`;
      result.push({
        ...seg,
        id,
        startSec: outA / EDITOR_TIMELINE_FPS,
        endSec: outB / EDITOR_TIMELINE_FPS,
      });
      if (result.length >= EDITOR_MAX_SEGMENTS) return result;
    }
  }
  return result;
}

export interface SplitScreenSegment {
  atStart: number;
  atEnd: number;
  clipId: string;
  sourceStartSec?: number;
  /** Playback cap relative to the start of the trimmed secondary source. */
  sourceEndSec?: number;
  reason?: string;
}

export interface SplitScreenConfig {
  layout?: 'three_panel';
  enabled: boolean;
  ratio: SplitScreenRatio;
  /** Porsi tinggi panel atas (%). Dua panel: 20..80, tiga panel: 10..60. */
  topPct?: number;
  /** Porsi tinggi panel bawah (%) khusus tiga panel (10..60, topPct + bottomPct <= 80). */
  bottomPct?: number;
  swap: boolean;
  primaryFit: SplitPanelFit;
  secondaryFit: SplitPanelFit;
  /** Mode isi panel atas khusus tiga panel (default 'cover'). */
  topFit?: SplitPanelFit;
  /** Mode isi panel bawah khusus tiga panel (default 'cover'). */
  bottomFit?: SplitPanelFit;
  /** Zoom 1..3 (default 1) and pan -100..100 (default 0) per banner, three-panel only. */
  topZoom?: number;
  topPanX?: number;
  topPanY?: number;
  bottomZoom?: number;
  bottomPanX?: number;
  bottomPanY?: number;
  /** 0..1 (0 = mute default) */
  secondaryVolume: number;
  /** Positive values delay the secondary video. Negative values advance it. */
  syncOffsetSec?: number;
  /** Repeat the secondary B-roll cycle across the full primary duration (two-panel video only). */
  loopSecondary?: boolean;
  matchMode: SplitMatchMode;
  clips: SplitScreenClipSource[];
}

export function splitScreenRatioTopFraction(ratio: SplitScreenRatio): number {
  switch (ratio) {
    case '50:50': return 0.5;
    case '40:60': return 0.4;
    case '60:40': return 0.6;
  }
}

export function resolveTwoPanelPcts(
  config: Pick<SplitScreenConfig, 'ratio' | 'topPct'>,
): { topPct: number; bottomPct: number } {
  const raw =
    typeof config.topPct === 'number' && Number.isFinite(config.topPct)
      ? Math.round(config.topPct)
      : Math.round(splitScreenRatioTopFraction(config.ratio) * 100);
  const topPct = Math.min(SPLIT_TWO_PANEL_MAX_PCT, Math.max(SPLIT_TWO_PANEL_MIN_PCT, raw));
  return { topPct, bottomPct: 100 - topPct };
}

export function resolveThreePanelPcts(
  config: Pick<SplitScreenConfig, 'topPct' | 'bottomPct'>,
): { topPct: number; middlePct: number; bottomPct: number } {
  const maxSum = 100 - SPLIT_THREE_PANEL_MIN_CENTER_PCT;
  let topPct = Math.min(
    SPLIT_THREE_PANEL_MAX_SIDE_PCT,
    Math.max(
      SPLIT_THREE_PANEL_MIN_SIDE_PCT,
      typeof config.topPct === 'number' && Number.isFinite(config.topPct)
        ? Math.round(config.topPct)
        : DEFAULT_THREE_PANEL_TOP_PCT,
    ),
  );
  let bottomPct = Math.min(
    SPLIT_THREE_PANEL_MAX_SIDE_PCT,
    Math.max(
      SPLIT_THREE_PANEL_MIN_SIDE_PCT,
      typeof config.bottomPct === 'number' && Number.isFinite(config.bottomPct)
        ? Math.round(config.bottomPct)
        : DEFAULT_THREE_PANEL_BOTTOM_PCT,
    ),
  );
  if (topPct + bottomPct > maxSum) {
    bottomPct = Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, maxSum - topPct);
    topPct = Math.min(topPct, maxSum - bottomPct);
  }
  return { topPct, middlePct: 100 - topPct - bottomPct, bottomPct };
}

export interface ThreePanelFrame {
  zoom: number;
  panX: number;
  panY: number;
}

const clampNum = (value: number | undefined, min: number, max: number, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

export function resolveThreePanelFrames(
  config: Pick<SplitScreenConfig, 'topZoom' | 'topPanX' | 'topPanY' | 'bottomZoom' | 'bottomPanX' | 'bottomPanY'>,
): { top: ThreePanelFrame; bottom: ThreePanelFrame } {
  const frame = (zoom?: number, panX?: number, panY?: number): ThreePanelFrame => ({
    zoom: clampNum(zoom, SPLIT_PANEL_ZOOM_MIN, SPLIT_PANEL_ZOOM_MAX, 1),
    panX: clampNum(panX, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 0),
    panY: clampNum(panY, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 0),
  });
  return {
    top: frame(config.topZoom, config.topPanX, config.topPanY),
    bottom: frame(config.bottomZoom, config.bottomPanX, config.bottomPanY),
  };
}

export function resolveThreePanelFits(
  config: Pick<SplitScreenConfig, 'primaryFit' | 'topFit' | 'bottomFit'>,
): { topFit: SplitPanelFit; centerFit: SplitPanelFit; bottomFit: SplitPanelFit } {
  return {
    topFit: config.topFit ?? 'cover',
    centerFit: config.primaryFit ?? 'cover',
    bottomFit: config.bottomFit ?? 'cover',
  };
}

export function formatSplitProportions(
  config: Pick<SplitScreenConfig, 'layout' | 'ratio' | 'topPct' | 'bottomPct'>,
): string {
  if (config.layout === 'three_panel') {
    const { topPct, middlePct, bottomPct } = resolveThreePanelPcts(config);
    return `${topPct}/${middlePct}/${bottomPct}`;
  }
  const { topPct, bottomPct } = resolveTwoPanelPcts(config);
  return `${topPct}:${bottomPct}`;
}

export interface ThreePanelImageSource {
  kind: 'upload';
  mediaType: 'image';
  mediaId: string;
  /** Path relatif terhadap CLIPS_DIR (diisi API sebelum masuk worker). */
  filePath?: string;
  label?: string;
}

export interface ThreePanelImages {
  top?: ThreePanelImageSource;
  bottom?: ThreePanelImageSource;
}

export type PublicThreePanelImageSource = Omit<ThreePanelImageSource, 'filePath'>;

export interface PublicThreePanelImages {
  top?: PublicThreePanelImageSource;
  bottom?: PublicThreePanelImageSource;
}

export type SplitPart = { primaryCutIndices: number[] } & (
  | {
      kind: 'broll';
      splitTimeline: SplitScreenSegment[];
      syncOffsetSec?: number;
      loopSecondary?: boolean;
    }
  | { kind: 'empty' }
  | { kind: 'banners'; panelImages?: ThreePanelImages }
);

export interface ManualRange extends ClipCandidateEngagement {
  /** detik */
  start: number;
  /** detik */
  end: number;
  primarySegments?: MediaCutSegment[];
  /** judul momen hasil tinjauan LLM; opsional */
  title?: string;
  /** alasan momen hasil tinjauan LLM; opsional */
  reason?: string;
  hookText?: string;
  viralScore?: number;
  microPrompt?: MicroPromptConfig;
  splitTimeline?: SplitScreenSegment[];
  resolvedSplitTimeline?: SplitScreenSegment[];
  /** Override gambar panel atas/bawah per momen untuk layout three_panel. */
  panelImages?: ThreePanelImages;
  /** Optional range-local split program partitioned by primary cut indices. */
  splitParts?: SplitPart[] | null;
  captionCueEdits?: CaptionCueEdit[];
  motionSegments?: MotionSegment[];
}

export interface NormalizedCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface FacecamLayout {
  facecam: NormalizedCropRect;
  content: NormalizedCropRect;
  /** Fraction of the output height occupied by the top panel. */
  ratio: number;
  swap: boolean;
}

export type ClipEditorSplitScreen = Omit<SplitScreenConfig, 'clips'> & {
  clips: Omit<SplitScreenClipSource, 'filePath'>[];
};

export interface ClipEditorSettings extends HookPresentationSettings {
  /** Absolute seconds relative to the original primary source, not the rendered clip. */
  start: number;
  end: number;
  primarySegments?: MediaCutSegment[] | null;
  splitTimeline?: SplitScreenSegment[] | null;
  resolvedSplitTimeline?: SplitScreenSegment[] | null;
  splitParts?: SplitPart[] | null;
  captionCueEdits?: CaptionCueEdit[] | null;
  motionSegments?: MotionSegment[] | null;
  reframe: ReframeMode;
  freeCrop?: FreeCrop | null;
  captions: boolean;
  hookBanner: boolean;
  hookTemplate: HookTemplate;
  hookMotion: HookMotionPair;
  hookText: string | null;
  normalizeAudio: boolean;
  twoSpeakers: boolean;
  facecam: boolean;
  facecamLayout: FacecamLayout | null;
  aspectRatio: AspectRatio;
  captionLanguage: CaptionLanguage;
  transcriptSource: TranscriptSource;
  customHashtags: string[];
  captionStyle: CaptionStyle | null;
  watermark: WorkspaceTemplateWatermark | WorkspaceTemplateWatermark[] | null;
  sourceWatermark: SourceWatermarkConfig | null;
  outro: { outroId: string } | null;
  splitScreen: ClipEditorSplitScreen | null;
}

export interface ClipEditorResponse {
  clip: {
    id: string;
    jobId: string;
    title: string;
    startSec: number;
    endSec: number;
    editorRevision: number;
    url: string;
    primarySource: Omit<PrimaryMediaSource, 'filePath'> | null;
  };
  settings: ClipEditorSettings;
  /** Authenticated same-origin URL for an available MP4, M4V, or WebM source. Null when no supported source file is available. */
  sourceUrl: string | null;
  /**
   * Seconds on the original source timeline that map to `currentTime = 0` on `sourceUrl`.
   * Set when `sourceUrl` is a trimmed section download; omit for full upload/clip files (offset 0) or when `sourceSegmentMap` is present.
   */
  sourceTimelineOffset?: number;
  /** Explicit segment-to-proxy mapping when `sourceUrl` is a stitched multi-part preview proxy. */
  sourceSegmentMap?: EditorSourceSegmentMap[];
  /** Canonical square-pixel display dimensions of the original source (before any preview proxy downscaling). */
  sourceDisplayWidth?: number;
  sourceDisplayHeight?: number;
  /** Async original-source preparation for remote URL jobs; null when a direct `sourceUrl` is already served. */
  sourcePrep?: ClipEditorSourcePrep | null;
  secondarySources?: Record<string, { url: string | null; timelineOffset?: number; prep?: ClipEditorSourcePrep | null }>;
  splitTimeline?: SplitScreenSegment[];
  resolvedSplitTimeline?: SplitScreenSegment[];
  panelImages?: PublicThreePanelImages | null;
  captionCues?: EditorCaptionSource;
  captionSourceStatus?: EditorCaptionSourceStatus;
  filmstrip?: EditorFilmstripSources;
  activeRender: ClipEditorActiveRender | null;
  lastRender?: ClipEditorLastRender | null;
}

export interface WorkspacePreviewSourceClipInput {
  id: string;
  kind: 'url' | 'upload' | 'clip';
  mediaType?: 'video' | 'image';
  url?: string;
  mediaId?: string;
  clipId?: string;
  startSec?: number | null;
  endSec?: number | null;
  durationSec?: number | null;
}

export interface WorkspacePreviewSourceRequest {
  primarySource?: {
    kind: 'url' | 'upload' | 'clip';
    url?: string;
    mediaId?: string;
    clipId?: string;
    durationSec?: number | null;
  };
  start?: number;
  end?: number;
  primarySegments?: MediaCutSegment[];
  secondaryClips?: WorkspacePreviewSourceClipInput[];
  syncOffsetSec?: number;
  splitTimeline?: SplitScreenSegment[];
  resolvedSplitTimeline?: SplitScreenSegment[];
  splitParts?: SplitPart[];
  secondaryRange?: { clipId: string; start: number; end: number };
  retry?: boolean;
  retrySecondaryClipId?: string;
}

export interface WorkspacePreviewSourceResponse {
  sourceUrl: string | null;
  sourceTimelineOffset?: number;
  sourceSegmentMap?: EditorSourceSegmentMap[];
  sourceDisplayWidth?: number;
  sourceDisplayHeight?: number;
  sourcePrep?: ClipEditorSourcePrep | null;
  secondarySources?: ClipEditorResponse['secondarySources'];
}

export type ClipEditorRenderMode = 'overwrite' | 'new';

export interface SaveClipEditorRequest {
  settings: Partial<ClipEditorSettings> & Pick<ClipEditorSettings, 'start' | 'end'>;
  mode: ClipEditorRenderMode;
  compositionPreviewKey?: string;
}

/** Returned (HTTP 202) once the render is queued; the result is delivered through the status endpoint. */
export interface SaveClipEditorResponse {
  renderId: string;
  status: 'rendering';
}

export interface ClipEditorRenderProgress {
  stage: string;
  /** 0-100 */
  percent: number;
  message?: string;
  /** Seconds since this render started. */
  elapsedSec?: number;
}

export interface ClipActiveRenderSummary {
  renderId: string;
  clipId: string;
  jobId: string;
  workspaceId?: string | null;
  title: string;
  mode: ClipEditorRenderMode;
  status: 'rendering';
  progress?: ClipEditorRenderProgress;
}

export interface ClipEditorActiveRender {
  renderId: string;
  mode: ClipEditorRenderMode;
  status: 'rendering';
  progress?: ClipEditorRenderProgress;
  pendingSettings?: ClipEditorSettings;
}

export interface ClipEditorLastRender {
  renderId: string;
  mode: ClipEditorRenderMode;
  status: 'failed';
  error: string;
  pendingSettings?: ClipEditorSettings;
}

export interface ClipEditorRenderStatus {
  status: 'rendering' | 'done' | 'failed';
  mode?: ClipEditorRenderMode;
  progress?: ClipEditorRenderProgress;
  clipId?: string;
  error?: string;
  pendingSettings?: ClipEditorSettings;
}

export interface ClipEditorActiveRendersResponse {
  clipIds: string[];
  active: ClipActiveRenderSummary[];
  finished: Array<{
    renderId: string;
    clipId: string;
    sourceClipId: string;
    jobId: string;
    mode: ClipEditorRenderMode;
    status: 'done' | 'failed';
    error?: string;
  }>;
}

/** 409 body when saving a clip that is already rendering; renderId is present once the render is registered. */
export interface ClipEditorConflictResponse {
  statusCode: 409;
  message: string;
  renderId?: string;
}

export interface JobParams {
  clipCount: number;
  targetDurationSec: number;
}

export interface EditorCaptionPrepJob {
  ranges: MediaCutSegment[];
}

export interface EditorCompositionAnalysis {
  facecamBox?: [number, number, number, number] | null;
  twoSpeakerCenters?: [number, number] | null;
  speakerSegments?: [number, number, number][];
  splitTimeline?: SplitScreenSegment[];
}

export interface EditorCompositionPrepJob {
  outPath: string;
  maxWidth?: number;
  maxHeight?: number;
  primaryTimelineOffset?: number;
  primarySegmentMap?: EditorSourceSegmentMap[];
}

export interface EditorCompositionJobResult {
  file: string;
  frameCount: number;
  analysis?: EditorCompositionAnalysis;
}

export interface JobData extends WorkspaceEngagementSettings {
  /** AES-GCM cookies.txt for yt-dlp; the worker bridge decrypts it per task. */
  ytdlpCookiesEnc?: string;
  jobId: string;
  editorSourceCacheScope?: string;
  editorTimelineVersion?: 1;
  editorCaptionSource?: EditorCaptionSource | null;
  editorCaptionPrep?: EditorCaptionPrepJob;
  editorCompositionPrep?: EditorCompositionPrepJob;
  editorCompositionAnalysis?: EditorCompositionAnalysis;
  url: string;
  liveStreamId?: string | null;
  primarySource?: PrimaryMediaSource | null;
  splitScreen?: SplitScreenConfig | null;
  mode: JobMode;
  reframe: ReframeMode;
  freeCrop?: FreeCrop | null;
  /** apakah subtitle dibakar ke clip; default true */
  captions: boolean;
  hookBanner: boolean;
  hookTemplate?: HookTemplate;
  /** Entrance/exit presets for the hook text. Defaults to none/none. */
  hookMotion?: HookMotionPair;
  /** Single-range editor override; empty text explicitly suppresses a hook. */
  hookText?: string;
  normalizeAudio: boolean;
  /** tata letak dua pembicara (panel atas/bawah 1080x960 vstack); default false; hanya berlaku untuk 9:16 */
  twoSpeakers: boolean;
  /** tata letak streamer (facecam di atas, gameplay di bawah); default false; hanya 9:16 dan eksklusif dengan twoSpeakers */
  facecam: boolean;
  /** Optional explicit crops; absent/null keeps worker facecam auto-detection. */
  facecamLayout?: FacecamLayout | null;
  /** rasio output klip; default 9:16; Free crop also supports 16:9 */
  aspectRatio: AspectRatio;
  /** bahasa caption sosial; default 'auto' (worker memakai 'auto' bila absent) */
  captionLanguage: CaptionLanguage;
  transcriptSource?: TranscriptSource;
  clipGoal?: ClipGoal;
  shareSaveAction?: ShareSaveAction;
  workspaceContext?: WorkspaceCaptionContext;
  /** hashtag kustom per job; bila diisi, worker tidak membuat hashtag otomatis */
  customHashtags?: string[];
  captionStyle?: CaptionStyle | null;
  sourceWatermark?: SourceWatermarkConfig | null;
  /** preferensi konten dari pengguna untuk pemilihan momen; null bila kosong */
  description?: string | null;
  /**
   * Batas pemindaian sumber dalam detik (60–36000); null/absent = durasi penuh.
   * Berlaku untuk mode auto & preview: hanya bagian 0–limit yang dipindai/diunduh.
   * Mode manual mengabaikan nilai ini (rentang sudah eksplisit).
   */
  maxSourceSec?: number | null;
  params: JobParams;
  /**
   * Optional absolute deadline (Unix epoch ms); legacy editor payloads only.
   * Prefer `renderBudgetMs`, which the worker turns into a deadline at job pickup.
   */
  renderDeadlineMs?: number;
  /** Editor render work budget (ms); clock starts when the worker picks the job up. */
  renderBudgetMs?: number;
  /** hanya dipakai mode manual */
  ranges: ManualRange[];
  /** Awalan nama file klip untuk run ulang job yang sama (mis. "r2-"); kosong pada run pertama. */
  clipFilePrefix?: string;
}

export interface JobProgress {
  stage: JobStage;
  /** 0-100 */
  percent: number;
  message?: string;
  /**
   * Satu klip yang baru selesai dirender, dikirim tepat setelah file-nya
   * ditulis ke CLIPS_DIR/<jobId>/<file>. Dipakai API untuk menyimpan baris clip
   * selagi job masih berjalan, jadi UI bisa menampilkannya lebih awal.
   * Boleh tanpa caption/hashtags.
   */
  clip?: ClipResult;
}

export interface ClipResult extends ClipCandidateEngagement {
  title: string;
  start: number;
  end: number;
  /** path relatif di dalam CLIPS_DIR/<job_id>/ */
  file: string;
  /** Dihasilkan LLM worker; tidak ada bila LLM tidak tersedia. */
  caption?: string;
  /** Dihasilkan LLM worker; tidak ada bila LLM tidak tersedia. */
  hashtags?: string[];
  platformCaptions?: PlatformCaptions | null;
  /** Cuplikan transkrip klip (≤ 2000 karakter); tidak ada bila kosong. */
  transcript?: string;
  /** 0–100 when available. */
  viralScore?: number | null;
  hookText?: string | null;
  microPrompt?: MicroPromptConfig;
  manualRangeIndex?: number;
  editorCaptionSource?: EditorCaptionSource;
  resolvedSplitTimeline?: SplitScreenSegment[];
}

/** Payload job BullMQ antrean `captions` (regenerasi caption satu klip). */
export interface CaptionJobData {
  clipId: string;
  title: string;
  /** transkrip klip; null untuk klip lama */
  transcript: string | null;
  currentCaption: string | null;
  description: string | null;
  language: CaptionLanguage;
  clipGoal?: ClipGoal;
  shareSaveAction?: ShareSaveAction;
  workspaceContext?: WorkspaceCaptionContext;
  /** hashtag kustom job; bila diisi, worker tidak membuat hashtag otomatis */
  customHashtags?: string[];
}

/** Hasil job antrean `captions`; juga body respons POST /api/clips/:id/caption. */
export interface CaptionJobResult {
  caption: string;
  hashtags: string[];
  platformCaptions?: PlatformCaptions | null;
}

/** Payload job `brief` pada antrean `captions` (enhance brief). */
export interface BriefJobData {
  brief: string;
}

/** Hasil job `brief` dan body respons POST /api/briefs/expand. */
export interface BriefJobResult {
  brief: string;
}

/** Body POST /api/clips/:id/caption. */
export interface RegenerateCaptionRequest {
  language: CaptionLanguage;
  clipGoal?: ClipGoal;
  shareSaveAction?: ShareSaveAction;
  workspaceId?: string;
}

export interface JobResult {
  clips: ClipResult[];
  editorCaptionSource?: EditorCaptionSource;
  editorComposition?: EditorCompositionJobResult;
}

export interface PreviewCandidate extends ClipCandidateEngagement {
  start: number;
  end: number;
  title: string;
  reason: string;
  viralScore?: number;
  splitTimeline?: SplitScreenSegment[];
}

export interface PreviewCue {
  start: number;
  end: number;
  text: string;
}

export type PreviewStatus = 'queued' | 'running' | 'done' | 'failed';

export interface PreviewJobData extends WorkspaceEngagementSettings {
  /** AES-GCM cookies.txt for yt-dlp; the worker bridge decrypts it per task. */
  ytdlpCookiesEnc?: string;
  url: string;
  primarySource?: PrimaryMediaSource | null;
  splitScreen?: SplitScreenConfig | null;
  transcriptSource?: TranscriptSource;
  clipGoal?: ClipGoal;
  workspaceContext?: WorkspaceCaptionContext;
  userId: string;
  description?: string | null;
  clipCount: number;
  targetDurationSec: number;
  /** Batas pemindaian sumber (detik, 60–36000); null/absent = durasi penuh. */
  maxSourceSec?: number | null;
}

export interface PreviewJobResult {
  candidates: PreviewCandidate[];
  cues: PreviewCue[];
  brollSummaries?: Record<string, string>;
}

export interface FrameJobData {
  /** AES-GCM cookies.txt for yt-dlp; the worker bridge decrypts it per task. */
  ytdlpCookiesEnc?: string;
  url: string;
  primarySource?: PrimaryMediaSource | null;
  splitScreen?: SplitScreenConfig | null;
  atSec: number;
  aspectRatio: AspectRatio;
  reframe: ReframeMode;
  freeCrop?: FreeCrop | null;
  sourcePreview?: boolean;
  liveStreamId?: string | null;
  twoSpeakers: boolean;
  facecam: boolean;
  captions: boolean;
  hookBanner?: boolean;
  captionSample: string;
  captionStyle?: CaptionStyle | null;
  outPath: string;
  userId: string;
}

export type FrameStatus = 'queued' | 'running' | 'done' | 'failed';


export interface PreviewResponse {
  id: string;
  url: string;
  primarySource?: PrimaryMediaSource | null;
  splitScreen?: SplitScreenConfig | null;
  transcriptSource?: TranscriptSource;
  status: PreviewStatus;
  error: string | null;
  candidates: PreviewCandidate[] | null;
  cues: PreviewCue[] | null;
  brollSummaries?: Record<string, string> | null;
}

export const SOCIAL_PLATFORMS = ['youtube', 'instagram', 'tiktok'] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];

export interface PlatformCaptionVariant {
  title?: string;
  caption: string;
  hashtags: string[];
  ctaLine?: string;
  pinnedComment?: string;
  ctaGoal?: ClipGoal;
  tags?: string[];
}

export type PlatformCaptions = Partial<Record<SocialPlatform, PlatformCaptionVariant>>;

export interface SocialProviderResponse {
  platform: SocialPlatform;
  configured: boolean;
  available: boolean;
}

export interface SocialAccountResponse {
  id: string;
  workspaceId: string | null;
  platform: SocialPlatform;
  displayName: string;
  avatarUrl: string | null;
  connectedAt: string;
  expiresAt: string | null;
  needsReconnect: boolean;
}

/** Antrean publikasi klip ke platform sosial (diproses oleh API, bukan worker Python). */
export const PUBLISH_QUEUE_NAME = 'publish';

export const PUBLICATION_STATUSES = [
  'scheduled',
  'queued',
  'uploading',
  'processing',
  'published',
  'failed',
  'cancelled',
] as const;
export type PublicationStatus = (typeof PUBLICATION_STATUSES)[number];

export const PUBLICATION_PRIVACIES = ['public', 'unlisted', 'private'] as const;
export type PublicationPrivacy = (typeof PUBLICATION_PRIVACIES)[number];

/** Batas metadata unggahan YouTube. */
export const PUBLISH_TITLE_MAX = 100;
export const PUBLISH_CAPTION_MAX = 5000;
export const PUBLISH_TARGETS_MAX = 5;

/** Batas caption TikTok (UTF-16 code unit). */
export const PUBLISH_TIKTOK_CAPTION_MAX = 2200;

/** Batas caption Instagram (UTF-16 code unit) dan jumlah hashtag per Reel. */
export const PUBLISH_INSTAGRAM_CAPTION_MAX = 2200;
export const PUBLISH_INSTAGRAM_MAX_HASHTAGS = 30;
/** Batas durasi Reels (detik). */
export const PUBLISH_INSTAGRAM_MAX_DURATION_SEC = 15 * 60;

/** Mode publikasi: 'direct' = Direct Post (video.publish), 'inbox' = draf di inbox TikTok (video.upload). */
export const PUBLISH_MODES = ['direct', 'inbox'] as const;
export type PublishMode = (typeof PUBLISH_MODES)[number];

export interface TiktokPublishOptions {
  /** salah satu privacyLevelOptions dari creator_info (mis. SELF_ONLY) */
  privacyLevel: string;
  disableComment: boolean;
  disableDuet: boolean;
  disableStitch: boolean;
  brandContent: boolean;
  brandOrganic: boolean;
}

export interface PublishTarget {
  accountId: string;
  /** YouTube: 1..100 karakter, tanpa '<' atau '>'. TikTok/Instagram: opsional (diabaikan). */
  title: string;
  /**
   * YouTube: 0..5000 karakter (deskripsi). TikTok/Instagram: 0..2200 karakter
   * (caption; untuk TikTok tidak dipakai pada mode inbox).
   */
  caption: string;
  /** Wajib untuk YouTube; diabaikan untuk TikTok dan Instagram. */
  privacy?: PublicationPrivacy;
  madeForKids?: boolean;
  youtubeCategoryId?: string;
  /** Hanya TikTok; default 'direct'. */
  mode?: PublishMode;
  /** Hanya TikTok mode direct (wajib di sana); diabaikan pada inbox. */
  tiktok?: TiktokPublishOptions;
  scheduledAt?: string | null;
}

/** Respons GET /api/social/accounts/:id/tiktok/creator-info. */
export interface TiktokCreatorInfoResponse {
  nickname: string;
  username: string;
  avatarUrl: string | null;
  privacyLevelOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoPostDurationSec: number;
}

/** Body POST /api/clips/:id/publish (1..5 target). */
export interface PublishRequest {
  targets: PublishTarget[];
  workspaceId?: string | null;
  youtubeCategoryId?: string;
  scheduledAt?: string | null;
  /** Posisi frame cover bersama dalam milidetik (opsional; dipakai IG thumb_offset, TikTok Direct video_cover_timestamp_ms, dan YouTube bila coverId dikirim). */
  coverTimestampMs?: number | null;
  /** ID gambar cover hasil POST /api/clips/:id/cover (dipakai YouTube Shorts thumbnails.set). */
  coverId?: string | null;
}

export const CLIP_IMPORT_CHUNK_BYTES = 8 * 1024 * 1024;
export const CLIP_IMPORT_MAX_BYTES = 250 * 1024 * 1024;
export const CLIP_IMPORT_SINGLE_MAX_BYTES = 95 * 1024 * 1024;
export const CLIP_MERGE_MIN = 2;
export const CLIP_MERGE_MAX = 10;
export const CLIP_MERGE_TITLE_MAX = 120;
export const CLIP_MERGE_HOOK_TEXT_MAX = 120;
export const MERGE_INTRO_HOOK_MODES = ['strip_all', 'keep_first'] as const;
export type MergeIntroHookMode = (typeof MERGE_INTRO_HOOK_MODES)[number];
export const DEFAULT_MERGE_INTRO_HOOK_MODE: MergeIntroHookMode = 'strip_all';

export interface Clip {
  id: string;
  workspaceId: string | null;
  title: string;
  startSec: number;
  endSec: number;
  createdAt: string;
  downloadedAt: string | null;
  deletedAt: string | null;
  hookBanner: boolean;
  hookText: string | null;
  hookDisplayMode: HookDisplayMode;
  hookTemplate: HookTemplate;
  hookMotion: HookMotionPair;
  hookOverlayDuration: HookOverlayDuration;
  job: { id: string; url: string; workspaceId: string | null; aspectRatio: AspectRatio };
}

export interface MergeClipsRequest {
  clipIds: string[];
  title?: string;
  workspaceId?: string | null;
  introHookMode?: MergeIntroHookMode;
  hookText?: string | null;
  hookTemplate?: HookTemplate;
  hookMotion?: HookMotionPair;
}

export type MergeClipsStatus = 'merging' | 'done' | 'failed';

export interface MergeClipsStartResponse {
  mergeId: string;
  status: 'merging';
}

export interface MergeClipsStatusResponse {
  mergeId: string;
  status: MergeClipsStatus;
  clipId?: string;
  jobId?: string;
  clip?: Clip;
  error?: string;
}
export const CLIP_BULK_MAX = 100;

export interface BulkMoveClipsWorkspaceResponse {
  updatedCount: number;
  clipIds: string[];
  workspaceId: string | null;
}

export interface BulkDeleteClipsResponse {
  deletedCount: number;
  clipIds: string[];
}

export const JOB_BULK_MAX = 100;

/** Only terminal jobs (done, failed, cancelled) are deleted; skipped IDs are omitted from `jobIds`. */
export interface BulkDeleteJobsResponse {
  deletedCount: number;
  jobIds: string[];
}

/** First visible clip of a job in `GET /api/jobs`, enough to build a stream or thumbnail URL. */
export interface JobListPreviewClip {
  id: string;
  editorRevision: number;
}

export interface ClipImportInitResponse {
  uploadId: string;
  chunkSize: number;
}

export interface ClipImportChunkResponse {
  uploadId: string;
  index: number;
  receivedBytes: number;
}

export interface ClipImportResponse {
  clipId: string;
  jobId: string;
  durationSec: number;
}

export interface ClipRemoteLink {
  remoteClipId: string | null;
  remoteApiBaseUrl: string | null;
}

/** Respons POST /api/clips/:id/cover. */
export interface ClipCoverUploadResponse {
  coverId: string;
}

/** Body POST /api/jobs/:id/schedule-publish. */
export interface BatchSchedulePublishRequest {
  clipIds?: string[];
  accountIds: string[];
  workspaceId?: string | null;
  startAt?: string;
  intervalHours: number;
  privacy?: PublicationPrivacy;
  madeForKids?: boolean;
  youtubeCategoryId?: string;
  tiktokMode?: PublishMode;
  tiktok?: TiktokPublishOptions;
}

export interface BatchSchedulePublishResponse {
  scheduled: PublicationResponse[];
  skipped: { clipId: string; accountId: string; reason: string }[];
}

export interface PublicationResponse {
  id: string;
  clipId: string;
  platform: SocialPlatform;
  accountId: string | null;
  accountName: string;
  title: string;
  caption: string;
  /** YouTube: public|unlisted|private. TikTok: privacy_level (direct) atau 'inbox'. Instagram: selalu 'public'. */
  privacy: string;
  mode: PublishMode;
  status: PublicationStatus;
  /** 0-100, persentase unggah */
  progress: number;
  externalId: string | null;
  externalUrl: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  scheduledAt?: string | null;
  viewCount: number | null;
  likeCount: number | null;
  commentCount: number | null;
  shareCount: number | null;
  saveCount: number | null;
  reachCount: number | null;
  metricsUpdatedAt: string | null;
  metricsError: string | null;
  coverTimestampMs?: number | null;
  coverError?: string | null;
}

/** Ringkasan publikasi untuk badge kartu klip (terbaru per akun). */
export interface ClipPublicationSummary {
  id?: string;
  platform: SocialPlatform;
  status: PublicationStatus;
  externalUrl: string | null;
  scheduledAt?: string | null;
  mode?: PublishMode;
  viewCount?: number | null;
  likeCount?: number | null;
  commentCount?: number | null;
  shareCount?: number | null;
  saveCount?: number | null;
  reachCount?: number | null;
  metricsUpdatedAt?: string | null;
  metricsError?: string | null;
}

export const CLIP_SORT_OPTIONS = ["newest", "views", "comment-rate", "share-save-rate"] as const;
export type ClipSort = (typeof CLIP_SORT_OPTIONS)[number];

export function parseClipSort(value: unknown): ClipSort {
  return CLIP_SORT_OPTIONS.find((option) => option === value) ?? "newest";
}

type PublicationCounts = Pick<ClipPublicationSummary, "viewCount" | "likeCount" | "commentCount" | "shareCount" | "saveCount">;
type CountKey = keyof PublicationCounts;

export function isObservedCount(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function summarizeClipEngagement(publications?: readonly ClipPublicationSummary[]) {
  const published = publications?.filter(({ status }) => status === "published") ?? [];
  const totalViews = published.reduce<number | null>((total, { viewCount }) =>
    isObservedCount(viewCount) ? (total ?? 0) + viewCount : total, null);

  const rate = (fields: readonly CountKey[]) => {
    let views = 0;
    let interactions = 0;
    for (const publication of published) {
      const { viewCount } = publication;
      if (!isObservedCount(viewCount) || viewCount === 0) continue;
      const counts = fields.map((field) => publication[field]).filter(isObservedCount);
      if (counts.length !== fields.length) continue;
      views += viewCount;
      interactions += counts.reduce((sum, count) => sum + count, 0);
    }
    return views === 0 ? null : (1000 * interactions) / views;
  };

  return {
    published,
    totalViews,
    commentRate: rate(["commentCount"]),
    shareSaveRate: rate(["shareCount", "saveCount"]),
    engagementRate: rate(["likeCount", "commentCount", "shareCount", "saveCount"]),
  };
}

export function rankClips<T>(
  newestFirst: readonly T[],
  sort: ClipSort,
  publicationsFor: (clip: T) => readonly ClipPublicationSummary[] | undefined,
): readonly T[] {
  if (sort === "newest") return newestFirst;
  const key = sort === "views" ? "totalViews" : sort === "comment-rate" ? "commentRate" : "shareSaveRate";
  return newestFirst
    .map((clip) => ({ clip, value: summarizeClipEngagement(publicationsFor(clip))[key] }))
    .sort((a, b) => a.value === b.value ? 0 : a.value === null ? 1 : b.value === null ? -1 : b.value - a.value)
    .map(({ clip }) => clip);
}

export interface RefreshMetricsResponse {
  publications: PublicationResponse[];
  refreshed: number;
  skipped: number;
  nextAllowedAt: string | null;
}

export interface BulkRefreshMetricsResponse {
  refreshed: number;
  skipped: number;
  nextAllowedAt: string | null;
}

/** Payload job BullMQ antrean `publish`. */
export type PublishJobData =
  | { publicationId: string; kind: 'upload' | 'check'; checks?: number }
  | { kind: 'sync-metrics' };

export const USER_ROLES = ['admin', 'member', 'demo'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const DEMO_CONTENT_TYPES = [
  'gaming',
  'podcast',
  'sport',
  'comedy',
  'education',
  'other',
] as const;
export type DemoContentType = (typeof DEMO_CONTENT_TYPES)[number];

export const USER_EVENT_TYPES = [
  'registered',
  'preview_created',
  'job_created',
  'clip_downloaded',
  'locked_feature_clicked',
  'desktop_cta_clicked',
  'feedback_submitted',
] as const;
export type UserEventType = (typeof USER_EVENT_TYPES)[number];

export const FEEDBACK_CATEGORIES = [
  'general',
  'clip_quality',
  'speed',
  'feature_request',
  'bug',
] as const;
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

export const FEEDBACK_SOURCES = [
  'menu',
  'post_generate',
  'job_details',
] as const;
export type FeedbackSource = (typeof FEEDBACK_SOURCES)[number];

export const FEEDBACK_RATING_MIN = 1;
export const FEEDBACK_RATING_MAX = 5;
export const FEEDBACK_COMMENT_MAX = 1000;
export const FEEDBACK_DAILY_LIMIT = 10;

export interface CreateFeedbackRequest {
  rating: number;
  category?: FeedbackCategory;
  comment?: string;
  jobId?: string;
  source?: FeedbackSource;
  pagePath?: string;
}

export interface FeedbackItemResponse {
  id: string;
  rating: number;
  category: FeedbackCategory;
  comment: string | null;
  jobId: string | null;
  source: FeedbackSource;
  pagePath: string | null;
  createdAt: string;
}

export interface MyFeedbackResponse {
  items: FeedbackItemResponse[];
}

export interface AdminFeedbackRow extends FeedbackItemResponse {
  user: {
    id: string;
    email: string;
    name: string | null;
    role: UserRole;
    avatarUrl: string | null;
  };
}

export interface AdminFeedbackResponse {
  items: AdminFeedbackRow[];
  total: number;
  page: number;
  limit: number;
  summary: {
    total: number;
    averageRating: number | null;
    distribution: Record<1 | 2 | 3 | 4 | 5, number>;
  };
}

export const LOCKED_DEMO_FEATURES = [
  'publish',
  'social',
  'live_chat_stt',
  'batch_schedule',
] as const;
export type LockedDemoFeature = (typeof LOCKED_DEMO_FEATURES)[number];

/** Batasan terpusat untuk akun demo di platform web. */
export const DEMO_LIMITS = {
  maxClipsTotal: 1,
  maxJobsTotal: 2,
  maxActiveJobs: 1,
  maxClipsPerJob: 3,
  maxTargetDurationSec: 60,
  /** Toleransi durasi satu rentang manual pada mode demo (detik). */
  maxRangeDurationSec: 75,
  /** Maksimal durasi video sumber yang dipindai pada mode demo (120 menit). */
  maxSourceSec: 7200,
  maxPreviewsTotal: 3,
  maxWatermarks: 2,
  maxOutros: 1,
  allowedTranscriptSources: ['youtube'] as readonly TranscriptSource[],
  lockedFeatures: ['publish', 'social', 'live_chat_stt'] as readonly ('publish' | 'social' | 'live_chat_stt')[],
} as const;

export interface DemoQuotaSummary {
  clipsUsed: number;
  clipsLimit: number;
  jobsUsed: number;
  jobsLimit: number;
  activeJobs: number;
  maxActiveJobs: number;
  previewsUsed: number;
  previewsLimit: number;
  maxSourceSec: number;
  maxTargetDurationSec: number;
  maxWatermarks: number;
  maxOutros: number;
  allowedTranscriptSources: readonly TranscriptSource[];
  lockedFeatures: readonly ('publish' | 'social' | 'live_chat_stt')[];
}

export interface AuthConfigResponse {
  registrationOpen: boolean;
  googleAuthEnabled: boolean;
  defaultRole: Exclude<UserRole, 'admin'>;
}

export interface AdminOverviewResponse {
  kpis: {
    totalUsers: number;
    demoUsers: number;
    memberUsers: number;
    adminUsers: number;
    signupsToday: number;
    signupsLast7d: number;
    googleSignups: number;
    emailSignups: number;
    activeDemoUsers7d: number;
    totalPreviews: number;
    totalJobs: number;
    totalClips: number;
    totalDownloads: number;
    totalFeedback: number;
    averageRating: number | null;
  };
  dailyDemoCap: {
    used: number;
    limit: number;
  };
  funnel: {
    registered: number;
    previewed: number;
    generatedJob: number;
    downloadedClip: number;
    clickedLockedFeature: number;
  };
  sources: { source: string; count: number }[];
  contentTypes: { contentType: string; count: number }[];
  lockedFeatures: { feature: string; count: number }[];
}

export interface AdminUserRow {
  id: string;
  email: string;
  name: string | null;
  role: UserRole;
  authProvider: string;
  avatarUrl: string | null;
  signupSource: string | null;
  utmSource: string | null;
  utmCampaign: string | null;
  contentType: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  usage: {
    jobs: number;
    clips: number;
    previews: number;
    downloads: number;
    lockedClicks: number;
  };
}

export interface AdminUsersResponse {
  items: AdminUserRow[];
  total: number;
  page: number;
  limit: number;
}

export const WORKSPACE_TEMPLATE_NAME_MAX = 60;
export const WORKSPACE_TEMPLATE_MAX_PER_USER = 30;
export const WATERMARK_TEXT_FONTS = ['Anton', 'Bangers', 'BebasNeue', 'Montserrat-Bold', 'Oswald-Bold', 'PlusJakartaSans-Bold'] as const;

export interface WorkspaceTemplateWatermarkChromaKey {
  enabled: boolean;
  color: string;
  similarity: number;
  blend: number;
}

export interface WorkspaceTemplateWatermark {
  watermarkId: string;
  x: number;
  y: number;
  scale: number;
  opacity: number;
  chromaKey?: WorkspaceTemplateWatermarkChromaKey | null;
  text?: {
    content: string;
    font: (typeof WATERMARK_TEXT_FONTS)[number];
    size: number;
    color: string | null;
    bg: string | null;
    stroke: string | null;
    strokeWidth: number;
    align: 'left' | 'center' | 'right';
  };
}

export interface WorkspaceTemplateSettings extends WorkspaceEngagementSettings {
  mode: JobMode;
  reviewFirst: boolean;
  clipCount: number;
  targetDurationSec: number;
  maxSourceSec: number | null;
  aspectRatio: AspectRatio;
  reframe: ReframeMode;
  freeCrop?: FreeCrop | null;
  twoSpeakers: boolean;
  facecam: boolean;
  splitScreen: SplitScreenConfig | null;
  captions: boolean;
  captionStyle: CaptionStyle | null;
  captionLanguage: CaptionLanguage;
  transcriptSource: TranscriptSource;
  hookBanner: boolean;
  hookTemplate: HookTemplate;
  hookMotion: HookMotionPair;
  normalizeAudio: boolean;
  watermarks: WorkspaceTemplateWatermark[];
  sourceWatermark?: SourceWatermarkConfig | null;
  outroId: string | null;
  customHashtags: string[];
  description: string;
}

export interface WorkspaceTemplateResponse {
  id: string;
  name: string;
  isDefault: boolean;
  settings: WorkspaceTemplateSettings;
  createdAt: string;
  updatedAt: string;
}

export const WORKSPACE_NAME_MAX = 40;
export const WORKSPACE_MAX_PER_USER = 30;
export const WORKSPACE_UNCATEGORIZED = 'uncategorized' as const;
export const WORKSPACE_COLORS = ['slate', 'red', 'orange', 'amber', 'emerald', 'teal', 'sky', 'indigo', 'violet', 'rose'] as const;
export type WorkspaceColor = (typeof WORKSPACE_COLORS)[number];
export const WORKSPACE_ICONS = ['folder', 'gamepad', 'mic', 'graduation', 'trophy', 'laugh', 'film', 'music', 'code', 'tv'] as const;
export type WorkspaceIcon = (typeof WORKSPACE_ICONS)[number];

export type WorkspacePreset = WorkspaceTemplateSettings & WorkspaceCaptionContext;

export interface CreateWorkspacePayload extends Omit<WorkspaceEngagementSettings, 'youtubeCategoryId'> {
  name: string;
  color?: WorkspaceColor | null;
  icon?: WorkspaceIcon | null;
  preset?: WorkspacePreset | (WorkspaceCaptionContext & WorkspaceEngagementSettings) | null;
  youtubeCategoryId?: string | null;
  socialAccountIds?: string[];
}

export type UpdateWorkspacePayload = Partial<CreateWorkspacePayload>;

export interface WorkspaceResponse extends WorkspaceEngagementSettings {
  id: string;
  name: string;
  color: WorkspaceColor | null;
  icon: WorkspaceIcon | null;
  preset: WorkspacePreset | null;
  captionContext?: WorkspaceCaptionContext;
  socialAccountIds?: string[];
  jobsCount: number;
  createdAt: string;
  updatedAt: string;
}

/** Token API per user (`dc_…`) untuk klien non-browser seperti server MCP / bot. */
export const API_TOKEN_MAX_ACTIVE = 20;
export const API_TOKEN_NAME_MAX = 60;
export const API_TOKEN_EXPIRES_DAYS_MAX = 3650;
/** Pilihan masa berlaku di UI; `null` = tanpa batas. */
export const API_TOKEN_EXPIRY_PRESETS = [30, 90, 365, null] as const;
export type ApiTokenExpiryPreset = (typeof API_TOKEN_EXPIRY_PRESETS)[number];

/** Baris GET /api/api-tokens; hash token tidak pernah dikirim. */
export interface ApiTokenResponse {
  id: string;
  name: string;
  /** 8 karakter pertama token mentah, mis. `dc_AbCdE`. */
  prefix: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

/** Respons POST /api/api-tokens; `token` mentah hanya dikirim sekali di sini. */
export interface CreatedApiTokenResponse extends ApiTokenResponse {
  token: string;
}
