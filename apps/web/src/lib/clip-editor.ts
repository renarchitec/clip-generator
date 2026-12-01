import type { Clip, JobSnapshot } from "./api"
export type Crop = { x: number; y: number; w: number; h: number }
export type Layout = {
  facecam: Crop
  content: Crop
  ratio: number
  swap: boolean
}
export type Settings = Pick<
  JobSnapshot,
  | "hookTemplate"
  | "hookBanner"
  | "captions"
  | "captionStyle"
  | "watermark"
  | "sourceWatermark"
  | "outro"
  | "facecam"
> & {
  start: number
  end: number
  hookText: string | null
  facecamLayout: Layout | null
}
export type ActiveRender = { renderId: string; status: "rendering" }
export type EditorData = {
  clip: Clip
  settings: Settings
  sourceUrl?: string
  activeRender?: ActiveRender | null
}
export const defaultLayout: Layout = {
  facecam: { x: 0, y: 0, w: 0.5, h: 0.5 },
  content: { x: 0, y: 0, w: 1, h: 1 },
  ratio: 0.35,
  swap: false,
}

export type CropPresetId =
  | "topLeft"
  | "topRight"
  | "bottomLeft"
  | "bottomRight"
  | "full"

export const CROP_PRESETS: Record<CropPresetId, Layout> = {
  topLeft: {
    facecam: { x: 0, y: 0, w: 0.38, h: 0.42 },
    content: { x: 0, y: 0, w: 1, h: 1 },
    ratio: 0.35,
    swap: false,
  },
  topRight: {
    facecam: { x: 0.62, y: 0, w: 0.38, h: 0.42 },
    content: { x: 0, y: 0, w: 1, h: 1 },
    ratio: 0.35,
    swap: false,
  },
  bottomLeft: {
    facecam: { x: 0, y: 0.58, w: 0.38, h: 0.42 },
    content: { x: 0, y: 0, w: 1, h: 1 },
    ratio: 0.35,
    swap: false,
  },
  bottomRight: {
    facecam: { x: 0.62, y: 0.58, w: 0.38, h: 0.42 },
    content: { x: 0, y: 0, w: 1, h: 1 },
    ratio: 0.35,
    swap: false,
  },
  full: defaultLayout,
}

const MIN_CROP_SIZE = 0.05
const round2 = (n: number) => Math.round(n * 100) / 100
const clamp01 = (n: number, min = 0, max = 1) =>
  Math.min(max, Math.max(min, n))

export function cropMax(rect: Crop, key: keyof Crop) {
  return 1 - rect[({ x: "w", y: "h", w: "x", h: "y" } as const)[key]]
}

export function clampCrop(rect: Crop): Crop {
  const w = round2(clamp01(rect.w, MIN_CROP_SIZE, 1))
  const h = round2(clamp01(rect.h, MIN_CROP_SIZE, 1))
  const x = round2(clamp01(rect.x, 0, Math.max(0, 1 - w)))
  const y = round2(clamp01(rect.y, 0, Math.max(0, 1 - h)))
  return { x, y, w, h }
}

export function moveCrop(rect: Crop, dx: number, dy: number): Crop {
  return {
    ...rect,
    x: round2(clamp01(rect.x + dx, 0, Math.max(0, 1 - rect.w))),
    y: round2(clamp01(rect.y + dy, 0, Math.max(0, 1 - rect.h))),
  }
}

export type CropCorner = "nw" | "ne" | "sw" | "se"

export function resizeCrop(
  rect: Crop,
  corner: CropCorner,
  dx: number,
  dy: number,
): Crop {
  let left = rect.x
  let top = rect.y
  let right = rect.x + rect.w
  let bottom = rect.y + rect.h

  if (corner === "nw" || corner === "sw") {
    left = clamp01(left + dx, 0, right - MIN_CROP_SIZE)
  } else {
    right = clamp01(right + dx, left + MIN_CROP_SIZE, 1)
  }

  if (corner === "nw" || corner === "ne") {
    top = clamp01(top + dy, 0, bottom - MIN_CROP_SIZE)
  } else {
    bottom = clamp01(bottom + dy, top + MIN_CROP_SIZE, 1)
  }

  return clampCrop({
    x: left,
    y: top,
    w: right - left,
    h: bottom - top,
  })
}

export function validTrim(start: number, end: number) {
  return (
    Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start
  )
}

/** Format seconds into broadcast timecode `MM:SS.d` (or `HH:MM:SS.d` when >= 1 hour). */
export function formatEditorTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0
  const totalTenths = Math.round(safe * 10)
  const tenths = totalTenths % 10
  const totalSecs = Math.floor(totalTenths / 10)
  const hrs = Math.floor(totalSecs / 3600)
  const mins = Math.floor((totalSecs % 3600) / 60)
  const secs = totalSecs % 60
  const mm = String(mins).padStart(2, "0")
  const ss = String(secs).padStart(2, "0")
  return hrs > 0
    ? `${String(hrs).padStart(2, "0")}:${mm}:${ss}.${tenths}`
    : `${mm}:${ss}.${tenths}`
}

export function timelinePercent(time: number, min: number, max: number): number {
  const span = max - min
  if (!Number.isFinite(span) || span <= 0) return 0
  return clamp01((time - min) / span, 0, 1) * 100
}

export function timeFromPercent(
  percent: number,
  min: number,
  max: number,
): number {
  const span = max - min
  if (!Number.isFinite(span) || span <= 0) return min
  return Math.round((min + clamp01(percent / 100, 0, 1) * span) * 10) / 10
}

export function settingsDiffer(initial: Settings, current: Settings): boolean {
  return JSON.stringify(initial) !== JSON.stringify(current)
}

export type RenderStatus = {
  status: "rendering" | "done" | "failed"
  clipId?: string
  error?: string
}
export const RENDER_POLL_MS = 2000
export const renderStatusPath = (clipId: string, renderId: string) =>
  `/clips/${encodeURIComponent(clipId)}/editor/renders/${encodeURIComponent(renderId)}`
/** Poll while the render runs; stop on a terminal status or when the server no longer knows the render (404). */
export function renderPollInterval(
  status: RenderStatus | undefined,
  errorStatus?: number,
) {
  if (errorStatus === 404) return false
  return status && status.status !== "rendering" ? false : RENDER_POLL_MS
}
/** The render a rejected save should attach to: a 409 whose body carries `renderId`. */
export function conflictRenderId(error: unknown): string | undefined {
  const { status, body } = (error ?? {}) as { status?: unknown; body?: unknown }
  const id = (body as { renderId?: unknown } | null | undefined)?.renderId
  return status === 409 && typeof id === "string" && id ? id : undefined
}

/** Source clips the signed-in user is re-rendering in the editor (GET /clips/editor/renders/active). */
export type ActiveEditorRenders = { clipIds: string[] }
export const ACTIVE_RENDERS_PATH = "/clips/editor/renders/active"
export const ACTIVE_RENDERS_BUSY_MS = 3000
export const ACTIVE_RENDERS_IDLE_MS = 15000
/** Poll fast only while something renders; otherwise stay cheap (the query also refetches on window focus). */
export function activeRendersInterval(data: ActiveEditorRenders | undefined) {
  return data?.clipIds.length ? ACTIVE_RENDERS_BUSY_MS : ACTIVE_RENDERS_IDLE_MS
}
/** Clips that were rendering in the previous answer and are gone from the next one (finished or failed). */
export function finishedRenderIds(
  previous: ActiveEditorRenders | undefined,
  next: ActiveEditorRenders,
) {
  const now = new Set(next.clipIds)
  return (previous?.clipIds ?? []).filter((id) => !now.has(id))
}
