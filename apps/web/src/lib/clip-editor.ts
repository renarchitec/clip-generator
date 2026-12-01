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
export function cropMax(rect: Crop, key: keyof Crop) {
  return 1 - rect[({ x: "w", y: "h", w: "x", h: "y" } as const)[key]]
}
export function validTrim(start: number, end: number) {
  return (
    Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start
  )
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
