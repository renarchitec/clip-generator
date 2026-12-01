export const MEDIA_SOURCE_KINDS = ["url", "upload", "clip"] as const
export type MediaSourceKind = (typeof MEDIA_SOURCE_KINDS)[number]

export const MEDIA_UPLOAD_MAX_BYTES = 100 * 1024 * 1024
export const MEDIA_UPLOAD_MAX_DURATION_SEC = 60 * 60
export const MEDIA_MAX_PER_USER = 50

export interface MediaAssetResponse {
  id: string
  name: string
  mimeType: string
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
export type SplitPanelFit = (typeof SPLIT_PANEL_FITS)[number]

export const SPLIT_MATCH_MODES = ["auto", "sequential"] as const
export type SplitMatchMode = (typeof SPLIT_MATCH_MODES)[number]
export const DEFAULT_SPLIT_MATCH_MODE: SplitMatchMode = "auto"

export const SPLIT_SCREEN_MAX_CLIPS = 10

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

export interface SplitScreenSegment {
  atStart: number
  atEnd: number
  clipId: string
  sourceStartSec?: number
  reason?: string
}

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
  /** 0..1 (0 = mute default) */
  secondaryVolume: number
  matchMode: SplitMatchMode
  clips: SplitScreenClipSource[]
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
