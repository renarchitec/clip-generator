import type { MediaCutSegment } from "./split-screen.ts"

// TODO(integrate): replace with @clipper/shared imports once Lane 2A merges into packages/shared/src/index.ts.

export const TIMELINE_FPS = 30
export const TIMELINE_MIN_FRAMES = 6
export const TIMELINE_MAX_SEGMENTS = 30

export const MOTION_PRESETS = [
  "zoom_in",
  "zoom_out",
  "punch_in",
  "pan_left",
  "pan_right",
] as const
export type MotionPreset = (typeof MOTION_PRESETS)[number]

export const MOTION_EASINGS = ["linear", "ease_in_out"] as const
export type MotionEasing = (typeof MOTION_EASINGS)[number]

export const MOTION_MAX_SEGMENTS = 30
export const MOTION_MIN_FRAMES = 6
export const MOTION_INTENSITY_MIN = 0.05
export const MOTION_INTENSITY_MAX = 0.35
export const MOTION_DEFAULT_INTENSITY = 0.15
export const MOTION_DEFAULT_EASING: MotionEasing = "ease_in_out"

export const CAPTION_EDIT_MAX_COUNT = 500
export const CAPTION_EDIT_MAX_CHARS = 240
export const NLE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/

export const FILMSTRIP_TIERS = [1, 2, 4] as const
export type FilmstripTier = (typeof FILMSTRIP_TIERS)[number]
export const FILMSTRIP_CELLS_PER_PAGE = 24
export const FILMSTRIP_COLS = 8
export const FILMSTRIP_ROWS = 3
export const FILMSTRIP_CELL_WIDTH = 96
export const FILMSTRIP_CELL_HEIGHT = 54

export type MotionSegment = {
  id: string
  startSec: number
  endSec: number
  preset: MotionPreset
  intensity: number
  easing: MotionEasing
}

export type EditorCaptionWord = {
  startSec: number
  endSec: number
  text: string
}

export type EditorSourceCaptionCue = {
  id: string
  startSec: number
  endSec: number
  text: string
  words?: EditorCaptionWord[]
}

export type EditorCaptionSource = {
  version: 1
  coveredRanges: MediaCutSegment[]
  cues: EditorSourceCaptionCue[]
}

export type CaptionCueEdit = {
  cueId: string
  startSec?: number
  endSec?: number
  text?: string
  hidden?: boolean
}

export type EditorCaptionSourceStatus =
  | "ready"
  | "preparing"
  | "failed"
  | "unavailable"

export type EditorFilmstripSource = {
  sourceKey: string
  originSec: number
  durationSec: number
  url: string
}

export type EditorFilmstripSources = {
  primary?: EditorFilmstripSource
  secondary?: Record<string, EditorFilmstripSource>
}

export type EditorCompositionPreview =
  | { status: "preparing"; key: string }
  | { status: "ready"; key: string; url: string; frameCount: number }
  | { status: "failed" | "unavailable"; key?: string; code: string }
