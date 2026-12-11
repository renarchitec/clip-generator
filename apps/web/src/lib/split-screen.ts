export const MEDIA_SOURCE_KINDS = ["url", "upload", "clip"] as const
export type MediaSourceKind = (typeof MEDIA_SOURCE_KINDS)[number]

export const MEDIA_UPLOAD_MAX_BYTES = 100 * 1024 * 1024
export const MEDIA_UPLOAD_MAX_DURATION_SEC = 60 * 60
export const MEDIA_MAX_PER_USER = 50

export interface MediaAssetResponse {
  id: string
  name: string
  mimeType: string
  mediaType?: "image" | "video"
  durationSec: number
  width: number
  height: number
  sizeBytes: number
  createdAt: string
}

export type WebImageProvider = "searxng" | "serper" | "wikimedia"
export type WebImageOrientation = "landscape" | "portrait" | "any"
export type WebImageSearchSource = "auto" | "web" | "wikimedia"

export interface WebImageResult {
  id: string
  title: string
  imageUrl: string
  thumbnailUrl: string
  sourceUrl?: string
  sourceDomain?: string
  width?: number
  height?: number
  provider: WebImageProvider
}

export interface WebImageSearchResponse {
  query: string
  provider: WebImageProvider
  providersUsed: WebImageProvider[]
  results: WebImageResult[]
}

export interface PrimaryMediaSource {
  mediaType?: "image" | "video"
  kind: MediaSourceKind
  url?: string
  mediaId?: string
  clipId?: string
  /** Path relatif terhadap CLIPS_DIR (diisi API sebelum masuk worker). */
  filePath?: string
  label?: string
  durationSec?: number | null
}

export const SPLIT_SCREEN_RATIOS = ["50:50", "40:60", "60:40"] as const
export type SplitScreenRatio = (typeof SPLIT_SCREEN_RATIOS)[number]
export const DEFAULT_SPLIT_SCREEN_RATIO: SplitScreenRatio = "50:50"

export const SPLIT_TWO_PANEL_MIN_PCT = 20
export const SPLIT_TWO_PANEL_MAX_PCT = 80
export const SPLIT_THREE_PANEL_MIN_SIDE_PCT = 10
export const SPLIT_THREE_PANEL_MAX_SIDE_PCT = 60
export const SPLIT_THREE_PANEL_MIN_CENTER_PCT = 20
export const DEFAULT_THREE_PANEL_TOP_PCT = 25
export const DEFAULT_THREE_PANEL_BOTTOM_PCT = 25

export const SPLIT_PANEL_FITS = ["cover", "contain_blur"] as const
export const SPLIT_PANEL_ZOOM_MIN = 1
export const SPLIT_PANEL_ZOOM_MAX = 3
export const SPLIT_PANEL_PAN_LIMIT = 100
export type SplitPanelFit = (typeof SPLIT_PANEL_FITS)[number]

export const SPLIT_MATCH_MODES = ["auto", "sequential"] as const
export type SplitMatchMode = (typeof SPLIT_MATCH_MODES)[number]
export const DEFAULT_SPLIT_MATCH_MODE: SplitMatchMode = "auto"

export const SPLIT_SCREEN_MAX_CLIPS = 10
export const SPLIT_SYNC_OFFSET_MIN = -300
export const SPLIT_SYNC_OFFSET_MAX = 300

export interface SplitScreenClipSource {
  id: string
  mediaType?: "image" | "video"
  kind: MediaSourceKind
  url?: string
  mediaId?: string
  clipId?: string
  filePath?: string
  label: string
  description?: string | null
  startSec?: number | null
  endSec?: number | null
  durationSec?: number | null
}

export type { MediaCutSegment, SplitScreenSegment } from "@clipper/shared"

export interface ThreePanelImageSource {
  kind: "upload"
  mediaType: "image"
  mediaId: string
  filePath?: string
  label?: string
}

export interface ThreePanelImages {
  top?: ThreePanelImageSource
  bottom?: ThreePanelImageSource
}

export interface SplitScreenConfig {
  layout?: "three_panel"
  enabled: boolean
  ratio: SplitScreenRatio
  topPct?: number
  bottomPct?: number
  swap: boolean
  primaryFit: SplitPanelFit
  secondaryFit: SplitPanelFit
  topFit?: SplitPanelFit
  bottomFit?: SplitPanelFit
  /** Zoom 1..3 and pan -100..100 per banner (three-panel only). */
  topZoom?: number
  topPanX?: number
  topPanY?: number
  bottomZoom?: number
  bottomPanX?: number
  bottomPanY?: number
  /** 0..1 (0 = mute default) */
  secondaryVolume: number
  /** Secondary shift in seconds (-300..300; positive starts later, negative earlier). */
  syncOffsetSec?: number
  /** Repeat the secondary B-roll cycle across the full primary duration (two-panel video only). */
  loopSecondary?: boolean
  matchMode: SplitMatchMode
  clips: SplitScreenClipSource[]
}

export function clampSplitSyncOffset(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0
  const clamped = Math.min(SPLIT_SYNC_OFFSET_MAX, Math.max(SPLIT_SYNC_OFFSET_MIN, value))
  const rounded = Math.round(clamped * 1000) / 1000
  return Object.is(rounded, -0) ? 0 : rounded
}

export function resolveSplitSyncOffset(
  config?: Pick<SplitScreenConfig, "layout" | "syncOffsetSec"> | null,
): number {
  if (!config || config.layout === "three_panel") return 0
  return clampSplitSyncOffset(config.syncOffsetSec)
}

export function resolveSplitLoopSecondary(
  config?: Pick<SplitScreenConfig, "layout" | "loopSecondary"> | null,
): boolean {
  if (!config || config.layout === "three_panel") return false
  return config.loopSecondary === true
}

export function isSplitLoopSecondaryEffective(
  config?: Pick<SplitScreenConfig, "layout" | "loopSecondary" | "clips"> | null,
): boolean {
  return (
    resolveSplitLoopSecondary(config) &&
    Boolean(config?.clips?.some((clip) => clip.mediaType !== "image"))
  )
}

export function splitScreenRatioTopFraction(ratio: SplitScreenRatio): number {
  switch (ratio) {
    case "50:50":
      return 0.5
    case "40:60":
      return 0.4
    case "60:40":
      return 0.6
  }
}

export function resolveTwoPanelPcts(
  config: Pick<SplitScreenConfig, "ratio" | "topPct">,
): { topPct: number; bottomPct: number } {
  const raw =
    typeof config.topPct === "number" && Number.isFinite(config.topPct)
      ? Math.round(config.topPct)
      : Math.round(splitScreenRatioTopFraction(config.ratio) * 100)
  const topPct = Math.min(SPLIT_TWO_PANEL_MAX_PCT, Math.max(SPLIT_TWO_PANEL_MIN_PCT, raw))
  return { topPct, bottomPct: 100 - topPct }
}

export function resolveThreePanelPcts(
  config: Pick<SplitScreenConfig, "topPct" | "bottomPct">,
): { topPct: number; middlePct: number; bottomPct: number } {
  const maxSum = 100 - SPLIT_THREE_PANEL_MIN_CENTER_PCT
  let topPct = Math.min(
    SPLIT_THREE_PANEL_MAX_SIDE_PCT,
    Math.max(
      SPLIT_THREE_PANEL_MIN_SIDE_PCT,
      typeof config.topPct === "number" && Number.isFinite(config.topPct)
        ? Math.round(config.topPct)
        : DEFAULT_THREE_PANEL_TOP_PCT,
    ),
  )
  let bottomPct = Math.min(
    SPLIT_THREE_PANEL_MAX_SIDE_PCT,
    Math.max(
      SPLIT_THREE_PANEL_MIN_SIDE_PCT,
      typeof config.bottomPct === "number" && Number.isFinite(config.bottomPct)
        ? Math.round(config.bottomPct)
        : DEFAULT_THREE_PANEL_BOTTOM_PCT,
    ),
  )
  if (topPct + bottomPct > maxSum) {
    bottomPct = Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, maxSum - topPct)
    topPct = Math.min(topPct, maxSum - bottomPct)
  }
  return { topPct, middlePct: 100 - topPct - bottomPct, bottomPct }
}

export interface ThreePanelFrame {
  zoom: number
  panX: number
  panY: number
}

const clampNum = (value: number | undefined, min: number, max: number, fallback: number) =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback

export function resolveThreePanelFrames(
  config: Pick<SplitScreenConfig, "topZoom" | "topPanX" | "topPanY" | "bottomZoom" | "bottomPanX" | "bottomPanY">,
): { top: ThreePanelFrame; bottom: ThreePanelFrame } {
  const frame = (zoom?: number, panX?: number, panY?: number): ThreePanelFrame => ({
    zoom: clampNum(zoom, SPLIT_PANEL_ZOOM_MIN, SPLIT_PANEL_ZOOM_MAX, 1),
    panX: clampNum(panX, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 0),
    panY: clampNum(panY, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 0),
  })
  return {
    top: frame(config.topZoom, config.topPanX, config.topPanY),
    bottom: frame(config.bottomZoom, config.bottomPanX, config.bottomPanY),
  }
}

export function isDefaultThreePanelFrame(frame: ThreePanelFrame): boolean {
  return frame.zoom === 1 && frame.panX === 0 && frame.panY === 0
}

/** Default values are written as `undefined` so untouched configs keep their old shape. */
export function applyThreePanelFrame(
  config: SplitScreenConfig,
  side: "top" | "bottom",
  patch: Partial<ThreePanelFrame>,
): SplitScreenConfig {
  const next = { ...resolveThreePanelFrames(config)[side], ...patch }
  const zoom = Math.round(clampNum(next.zoom, SPLIT_PANEL_ZOOM_MIN, SPLIT_PANEL_ZOOM_MAX, 1) * 100) / 100
  const panX = Math.round(clampNum(next.panX, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 0))
  const panY = Math.round(clampNum(next.panY, -SPLIT_PANEL_PAN_LIMIT, SPLIT_PANEL_PAN_LIMIT, 0))
  return {
    ...config,
    [`${side}Zoom`]: zoom === 1 ? undefined : zoom,
    [`${side}PanX`]: panX === 0 ? undefined : panX,
    [`${side}PanY`]: panY === 0 ? undefined : panY,
  }
}

const roundEven = (px: number) => Math.round(px / 2) * 2

/** Pixel size of a three-panel banner in the 1080x1920 render. */
export function threePanelBannerSize(pct: number): { width: number; height: number } {
  return { width: 1080, height: roundEven((1920 * pct) / 100) }
}

/**
 * Image box in percent of the banner, computed in render pixels exactly like
 * the worker's ffmpeg graph: scale to the even-rounded zoomed box with
 * force_original_aspect_ratio (increase for fill, decrease for fit), then
 * offset by pan/100 times half the gap, truncated to whole pixels.
 */
export function bannerImageRect(
  imageWidth: number,
  imageHeight: number,
  banner: { width: number; height: number },
  fit: SplitPanelFit,
  frame: ThreePanelFrame,
): { left: number; top: number; width: number; height: number } {
  const { width: bw, height: bh } = banner
  const sw = roundEven(bw * frame.zoom)
  const sh = roundEven(bh * frame.zoom)
  const pick = fit === "cover" ? Math.max : Math.min
  const w = pick(sw, Math.round((sh * imageWidth) / imageHeight))
  const h = pick(sh, Math.round((sw * imageHeight) / imageWidth))
  const offset = (box: number, size: number, pan: number) =>
    fit === "cover"
      ? 0 - Math.trunc((size - box) * ((100 - pan) / 200))
      : Math.trunc((box - size) / 2 + (pan / 200) * Math.abs(box - size))
  return {
    left: (offset(bw, w, frame.panX) / bw) * 100,
    top: (offset(bh, h, frame.panY) / bh) * 100,
    width: (w / bw) * 100,
    height: (h / bh) * 100,
  }
}

export function resolveThreePanelFits(
  config: Pick<SplitScreenConfig, "primaryFit" | "topFit" | "bottomFit">,
): { topFit: SplitPanelFit; centerFit: SplitPanelFit; bottomFit: SplitPanelFit } {
  return {
    topFit: config.topFit ?? "cover",
    centerFit: config.primaryFit ?? "cover",
    bottomFit: config.bottomFit ?? "cover",
  }
}

export function formatSplitProportions(
  config: Pick<SplitScreenConfig, "layout" | "ratio" | "topPct" | "bottomPct">,
): string {
  if (config.layout === "three_panel") {
    const { topPct, middlePct, bottomPct } = resolveThreePanelPcts(config)
    return `${topPct}/${middlePct}/${bottomPct}`
  }
  const { topPct, bottomPct } = resolveTwoPanelPcts(config)
  return `${topPct}:${bottomPct}`
}

export function panelImageAspectRatio(panelPct: number): "16:9" | "4:3" | "1:1" {
  if (panelPct <= 33) return "16:9"
  if (panelPct <= 48) return "4:3"
  return "1:1"
}

export function applyTwoPanelTopPct(
  config: SplitScreenConfig,
  nextTop: number,
): SplitScreenConfig {
  const clamped = Math.min(
    SPLIT_TWO_PANEL_MAX_PCT,
    Math.max(SPLIT_TWO_PANEL_MIN_PCT, Math.round(nextTop)),
  )
  const ratio: SplitScreenRatio =
    clamped === 50 ? "50:50" : clamped === 40 ? "40:60" : clamped === 60 ? "60:40" : config.ratio
  const isPresetRatio = clamped === 50 || clamped === 40 || clamped === 60
  return { ...config, ratio, topPct: isPresetRatio ? undefined : clamped }
}

export function applyThreePanelPcts(
  config: SplitScreenConfig,
  nextTop: number,
  nextBottom: number,
  changed: "top" | "bottom" | "both" = "both",
): SplitScreenConfig {
  const maxSum = 100 - SPLIT_THREE_PANEL_MIN_CENTER_PCT
  let topPct = Math.min(
    SPLIT_THREE_PANEL_MAX_SIDE_PCT,
    Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, Math.round(nextTop)),
  )
  let bottomPct = Math.min(
    SPLIT_THREE_PANEL_MAX_SIDE_PCT,
    Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, Math.round(nextBottom)),
  )
  if (topPct + bottomPct > maxSum) {
    if (changed === "top") {
      bottomPct = Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, maxSum - topPct)
    } else {
      topPct = Math.max(SPLIT_THREE_PANEL_MIN_SIDE_PCT, maxSum - bottomPct)
    }
  }
  return { ...config, topPct, bottomPct }
}

import { apiUrl } from "./desktop.ts"

export const defaultSplit: SplitScreenConfig = {
  enabled: false,
  ratio: "50:50",
  swap: false,
  primaryFit: "cover",
  secondaryFit: "contain_blur",
  secondaryVolume: 0,
  matchMode: "auto",
  clips: [],
}
export function sourceVideo(s?: PrimaryMediaSource | null) {
  return s?.kind === "upload" && s.mediaId
    ? apiUrl(`/media/${encodeURIComponent(s.mediaId)}/file`)
    : s?.kind === "clip" && s.clipId
      ? apiUrl(`/clips/${encodeURIComponent(s.clipId)}/stream`)
      : undefined
}
export function clipColor(id: string) {
  let hash = 0
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) | 0
  return `hsl(${(Math.abs(hash) * 137) % 360} 55% 44%)`
}
