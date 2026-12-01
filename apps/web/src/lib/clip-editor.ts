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
