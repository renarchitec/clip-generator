import {
  EDITOR_CAPTION_EDIT_MAX,
  EDITOR_CAPTION_SOURCE_STATUSES,
  EDITOR_CAPTION_TEXT_MAX_SCALARS,
  EDITOR_FILMSTRIP_CELLS_PER_PAGE,
  EDITOR_FILMSTRIP_TIERS,
  EDITOR_ID_REGEX,
  EDITOR_MAX_MOTION_SEGMENTS,
  EDITOR_MAX_SEGMENTS,
  EDITOR_MIN_SEGMENT_FRAMES,
  EDITOR_MOTION_MAX_INTENSITY,
  EDITOR_MOTION_MIN_INTENSITY,
  EDITOR_TIMELINE_FPS,
  MOTION_EASINGS,
  MOTION_PRESETS,
  type CaptionCueEdit,
  type EditorCaptionSource,
  type EditorCaptionSourceStatus,
  type EditorCaptionWord,
  type EditorCompositionPreview,
  type EditorFilmstripSource,
  type EditorFilmstripSources,
  type EditorFilmstripTier,
  type EditorSourceCaptionCue,
  type MotionEasing,
  type MotionPreset,
  type MotionSegment,
} from "@clipper/shared"

export {
  EDITOR_CAPTION_SOURCE_STATUSES,
  MOTION_EASINGS,
  MOTION_PRESETS,
  type CaptionCueEdit,
  type EditorCaptionSource,
  type EditorCaptionSourceStatus,
  type EditorCaptionWord,
  type EditorCompositionPreview,
  type EditorFilmstripSource,
  type EditorFilmstripSources,
  type EditorFilmstripTier,
  type EditorSourceCaptionCue,
  type MotionEasing,
  type MotionPreset,
  type MotionSegment,
}

export type FilmstripTier = EditorFilmstripTier

export const TIMELINE_FPS = EDITOR_TIMELINE_FPS
export const TIMELINE_MIN_FRAMES = EDITOR_MIN_SEGMENT_FRAMES
export const TIMELINE_MAX_SEGMENTS = EDITOR_MAX_SEGMENTS

export const MOTION_MAX_SEGMENTS = EDITOR_MAX_MOTION_SEGMENTS
export const MOTION_MIN_FRAMES = EDITOR_MIN_SEGMENT_FRAMES
export const MOTION_INTENSITY_MIN = EDITOR_MOTION_MIN_INTENSITY
export const MOTION_INTENSITY_MAX = EDITOR_MOTION_MAX_INTENSITY
export const MOTION_DEFAULT_INTENSITY = 0.15
export const MOTION_DEFAULT_EASING: MotionEasing = "ease_in_out"

export const CAPTION_EDIT_MAX_COUNT = EDITOR_CAPTION_EDIT_MAX
export const CAPTION_EDIT_MAX_CHARS = EDITOR_CAPTION_TEXT_MAX_SCALARS
export const NLE_ID_REGEX = EDITOR_ID_REGEX

export const FILMSTRIP_TIERS = EDITOR_FILMSTRIP_TIERS
export const FILMSTRIP_CELLS_PER_PAGE = EDITOR_FILMSTRIP_CELLS_PER_PAGE
export const FILMSTRIP_COLS = 8
export const FILMSTRIP_ROWS = 3
export const FILMSTRIP_CELL_WIDTH = 96
export const FILMSTRIP_CELL_HEIGHT = 54
