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
export type EditorData = { clip: Clip; settings: Settings; sourceUrl?: string }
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
