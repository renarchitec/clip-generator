import {
  isHookDisplayMode,
  normalizeHookOverlayDuration,
  normalizeMicroPrompt,
  normalizeYoutubeCategoryId,
  type HookDisplayMode,
  type HookOverlayDuration,
  type MicroPromptConfig,
} from "./engagement.ts"
import { isLayeredFreeCropActive, normalizeFreeCrop, type FreeCrop } from "./free-crop.ts"
import type { AspectRatio, CaptionLanguage, MaxSourceSec, Reframe, TranscriptSource } from "./api.ts"
import { DEFAULT_CAPTION_STYLE, normalizeCaptionStyle, type CaptionStyle } from "./caption-style.ts"
import { parseHookTemplate, type HookTemplate } from "./hook-template.ts"
import { parseHookMotion, type HookMotionPair } from "./hook-motion.ts"
import { normalizeSourceWatermark, type SourceWatermarkConfig } from "./source-watermark.ts"
import {
  defaultSplit,
  formatSplitProportions,
  resolveSplitLoopSecondary,
  resolveSplitSyncOffset,
  resolveThreePanelFrames,
  type SplitScreenConfig,
} from "./split-screen.ts"
import { clampWatermark, type WatermarkSettings } from "./watermark.ts"

export const WORKSPACE_TEMPLATE_NAME_MAX = 60
export const WORKSPACE_TEMPLATE_MAX_PER_USER = 30
export const SOURCE_PRESET_SECS = [600, 1200, 1800, 3600, 5400, 7200] as const

export const workspaceTemplatesKey = ["workspace-templates"] as const

export interface WorkspaceTemplateSettings {
  mode: "auto" | "manual"
  reviewFirst: boolean
  clipCount: number
  targetDurationSec: number
  maxSourceSec: MaxSourceSec
  aspectRatio: AspectRatio
  reframe: Reframe
  freeCrop?: FreeCrop | null
  twoSpeakers: boolean
  facecam: boolean
  splitScreen: SplitScreenConfig | null
  captions: boolean
  captionStyle: CaptionStyle | null
  captionLanguage: CaptionLanguage
  transcriptSource: TranscriptSource
  hookBanner: boolean
  hookTemplate: HookTemplate
  hookMotion: HookMotionPair
  hookDisplayMode?: HookDisplayMode
  hookOverlayDuration?: HookOverlayDuration
  microPrompt?: MicroPromptConfig
  youtubeCategoryId?: string
  normalizeAudio: boolean
  watermarks: WatermarkSettings[]
  sourceWatermark?: SourceWatermarkConfig | null
  outroId: string | null
  customHashtags: string[]
  description: string
}

export interface WorkspaceTemplate {
  id: string
  name: string
  isDefault: boolean
  settings: WorkspaceTemplateSettings
  createdAt: string
  updatedAt: string
}

function threePanelFrameFields(split: SplitScreenConfig): Partial<SplitScreenConfig> {
  const { top, bottom } = resolveThreePanelFrames(split)
  const fields: Partial<SplitScreenConfig> = {}
  if (top.zoom !== 1) fields.topZoom = Math.round(top.zoom * 100) / 100
  if (top.panX !== 0) fields.topPanX = Math.round(top.panX)
  if (top.panY !== 0) fields.topPanY = Math.round(top.panY)
  if (bottom.zoom !== 1) fields.bottomZoom = Math.round(bottom.zoom * 100) / 100
  if (bottom.panX !== 0) fields.bottomPanX = Math.round(bottom.panX)
  if (bottom.panY !== 0) fields.bottomPanY = Math.round(bottom.panY)
  return fields
}

function stableNormalizeSplit(split: SplitScreenConfig | null | undefined): SplitScreenConfig | null {
  if (!split) return null
  if (!split.enabled && (!split.clips || split.clips.length === 0)) return null
  const syncOffsetSec = resolveSplitSyncOffset(split)
  const loopSecondary = resolveSplitLoopSecondary(split)
  return {
    ...(split.layout === "three_panel" ? { layout: "three_panel" as const } : {}),
    enabled: Boolean(split.enabled),
    ratio: split.ratio,
    ...(typeof split.topPct === "number" ? { topPct: Math.round(split.topPct) } : {}),
    ...(typeof split.bottomPct === "number" ? { bottomPct: Math.round(split.bottomPct) } : {}),
    swap: Boolean(split.swap),
    primaryFit: split.primaryFit,
    secondaryFit: split.secondaryFit,
    ...(split.layout === "three_panel" && split.topFit ? { topFit: split.topFit } : {}),
    ...(split.layout === "three_panel" && split.bottomFit ? { bottomFit: split.bottomFit } : {}),
    ...(split.layout === "three_panel" ? threePanelFrameFields(split) : {}),
    secondaryVolume: Math.round((split.secondaryVolume ?? 0) * 100) / 100,
    ...(syncOffsetSec !== 0 ? { syncOffsetSec } : {}),
    ...(loopSecondary ? { loopSecondary: true } : {}),
    matchMode: split.matchMode,
    clips: (split.clips ?? []).map((clip) => ({
      id: clip.id,
      kind: clip.kind,
      ...(clip.mediaType ? { mediaType: clip.mediaType } : {}),
      ...(clip.url ? { url: clip.url } : {}),
      ...(clip.mediaId ? { mediaId: clip.mediaId } : {}),
      ...(clip.clipId ? { clipId: clip.clipId } : {}),
      label: clip.label,
      ...(clip.description ? { description: clip.description } : {}),
      ...(typeof clip.startSec === "number" ? { startSec: clip.startSec } : {}),
      ...(typeof clip.endSec === "number" ? { endSec: clip.endSec } : {}),
      ...(typeof clip.durationSec === "number" ? { durationSec: clip.durationSec } : {}),
    })),
  }
}

export function canonicalizeTemplateSettings(settings: WorkspaceTemplateSettings): WorkspaceTemplateSettings {
  const aspectRatio: AspectRatio = settings.aspectRatio ?? "9:16"
  const splitScreen = aspectRatio === "9:16" ? stableNormalizeSplit(settings.splitScreen) : null
  const splitActive = Boolean(splitScreen?.enabled)
  const twoSpeakers = aspectRatio === "9:16" && !splitActive && Boolean(settings.twoSpeakers)
  const facecam = aspectRatio === "9:16" && !splitActive && !twoSpeakers && Boolean(settings.facecam)

  return {
    mode: settings.mode === "manual" ? "manual" : "auto",
    reviewFirst: Boolean(settings.reviewFirst),
    clipCount: Number.isFinite(settings.clipCount) ? Math.min(10, Math.max(1, Math.round(settings.clipCount))) : 3,
    targetDurationSec: Number.isFinite(settings.targetDurationSec)
      ? Math.min(180, Math.max(15, Math.round(settings.targetDurationSec)))
      : 45,
    maxSourceSec:
      typeof settings.maxSourceSec === "number" && Number.isFinite(settings.maxSourceSec)
        ? Math.min(36000, Math.max(60, Math.round(settings.maxSourceSec)))
        : null,
    aspectRatio,
    reframe: settings.reframe ?? "center_crop",
    ...(settings.reframe === "free_crop" ? { freeCrop: normalizeFreeCrop(settings.freeCrop) } : {}),
    twoSpeakers,
    facecam,
    splitScreen,
    captions: Boolean(settings.captions),
    captionStyle: settings.captions
      ? normalizeCaptionStyle(settings.captionStyle ?? DEFAULT_CAPTION_STYLE)
      : null,
    captionLanguage: settings.captionLanguage ?? "auto",
    transcriptSource: settings.transcriptSource ?? "youtube",
    hookBanner: Boolean(settings.hookBanner),
    hookTemplate: parseHookTemplate(settings.hookTemplate),
    hookMotion: parseHookMotion(settings.hookMotion),
    ...(isHookDisplayMode(settings.hookDisplayMode) ? { hookDisplayMode: settings.hookDisplayMode } : {}),
    ...(settings.hookOverlayDuration !== undefined
      ? { hookOverlayDuration: normalizeHookOverlayDuration(settings.hookOverlayDuration) }
      : {}),
    ...(normalizeMicroPrompt(settings.microPrompt) ? { microPrompt: normalizeMicroPrompt(settings.microPrompt) } : {}),
    ...(normalizeYoutubeCategoryId(settings.youtubeCategoryId)
      ? { youtubeCategoryId: normalizeYoutubeCategoryId(settings.youtubeCategoryId) }
      : {}),
    normalizeAudio: Boolean(settings.normalizeAudio),
    watermarks: (settings.watermarks ?? []).map((wm) => clampWatermark(wm)),
    sourceWatermark: normalizeSourceWatermark(settings.sourceWatermark, { stripResolved: true }),
    outroId: settings.outroId || null,
    customHashtags: [...(settings.customHashtags ?? [])],
    description: (settings.description ?? "").trim().slice(0, 500),
  }
}

export function areTemplateSettingsEqual(
  a: WorkspaceTemplateSettings,
  b: WorkspaceTemplateSettings,
): boolean {
  return JSON.stringify(canonicalizeTemplateSettings(a)) === JSON.stringify(canonicalizeTemplateSettings(b))
}

export interface ResolveTemplateOptions {
  isDemo: boolean
  maxTargetDurationSec: number
  maxCustomMinutes: number
  watermarkIds?: ReadonlySet<string>
  outroIds?: ReadonlySet<string>
}

export interface ResolvedTemplateApplication {
  settings: WorkspaceTemplateSettings
  splitScreen: SplitScreenConfig
  maxSourceChoice: string
  customMinutes: string
  skippedWatermarks: number
  skippedOutro: boolean
}

export function resolveTemplateForWorkspace(
  raw: WorkspaceTemplateSettings,
  options: ResolveTemplateOptions,
): ResolvedTemplateApplication {
  const base = canonicalizeTemplateSettings(raw)
  const clipCount = options.isDemo ? Math.min(3, base.clipCount) : base.clipCount
  const targetDurationSec = Math.min(options.maxTargetDurationSec, Math.max(15, base.targetDurationSec))
  const reviewFirst = options.isDemo ? true : base.reviewFirst
  const transcriptSource: TranscriptSource = options.isDemo ? "youtube" : base.transcriptSource

  let maxSourceSec = base.maxSourceSec
  if (options.isDemo) {
    maxSourceSec = maxSourceSec === null || maxSourceSec > 7200 ? 7200 : maxSourceSec
  }

  let maxSourceChoice: string
  let customMinutes = "10"
  if (maxSourceSec === null) {
    maxSourceChoice = options.isDemo ? "7200" : "full"
  } else if ((SOURCE_PRESET_SECS as readonly number[]).includes(maxSourceSec)) {
    maxSourceChoice = String(maxSourceSec)
  } else {
    maxSourceChoice = "custom"
    customMinutes = String(Math.min(options.maxCustomMinutes, Math.max(1, Math.round(maxSourceSec / 60))))
  }

  let watermarks = base.watermarks
  let skippedWatermarks = 0
  if (options.watermarkIds) {
    watermarks = base.watermarks.filter((wm) => wm.text || options.watermarkIds!.has(wm.watermarkId))
    skippedWatermarks = base.watermarks.length - watermarks.length
  }

  let outroId = base.outroId
  let skippedOutro = false
  if (outroId && options.outroIds && !options.outroIds.has(outroId)) {
    outroId = null
    skippedOutro = true
  }

  const splitScreen: SplitScreenConfig = base.splitScreen
    ? { ...defaultSplit, ...base.splitScreen, clips: base.splitScreen.clips.map((c) => ({ ...c })) }
    : { ...defaultSplit, clips: [] }

  const settings: WorkspaceTemplateSettings = {
    ...base,
    clipCount,
    targetDurationSec,
    reviewFirst,
    transcriptSource,
    maxSourceSec,
    watermarks,
    outroId,
  }

  return {
    settings,
    splitScreen,
    maxSourceChoice,
    customMinutes,
    skippedWatermarks,
    skippedOutro,
  }
}

export interface TemplateSummaryLabels {
  auto: string
  manual: string
  facecam: string
  twoSpeakers: string
  splitScreen: string
  captions: string
  hook: string
  watermark: string
  sourceWatermark?: string
  outro: string
  brief: string
  hashtags: string
  reframe: Record<Exclude<Reframe, "free_crop">, string> & Partial<Record<"free_crop", string>>
}

export function buildTemplateSummaryChips(
  settings: WorkspaceTemplateSettings,
  labels: TemplateSummaryLabels,
): string[] {
  const chips: string[] = [settings.aspectRatio]

  if (settings.aspectRatio === "9:16") {
    if (settings.splitScreen?.enabled) {
      chips.push(`${labels.splitScreen} ${formatSplitProportions(settings.splitScreen)}`)
      if (isLayeredFreeCropActive(settings.reframe, settings.freeCrop)) {
        chips.push(labels.reframe.free_crop ?? "free_crop")
      }
    } else if (settings.facecam) {
      chips.push(labels.facecam)
    } else if (settings.twoSpeakers) {
      chips.push(labels.twoSpeakers)
    } else {
      chips.push(labels.reframe[settings.reframe] ?? settings.reframe)
    }
  } else if (settings.aspectRatio === "1:1" || settings.reframe === "free_crop") {
    chips.push(labels.reframe[settings.reframe] ?? settings.reframe)
  }

  chips.push(
    settings.mode === "auto"
      ? `${labels.auto} · ${settings.targetDurationSec}s`
      : `${labels.manual} · ${settings.targetDurationSec}s`,
  )

  if (settings.captions) chips.push(labels.captions)
  if (settings.hookBanner) chips.push(labels.hook)
  if (settings.watermarks.length > 0) {
    chips.push(
      settings.watermarks.length > 1
        ? `${settings.watermarks.length} ${labels.watermark}`
        : labels.watermark,
    )
  }
  if (settings.sourceWatermark && labels.sourceWatermark) {
    chips.push(labels.sourceWatermark)
  }
  if (settings.outroId) chips.push(labels.outro)
  if (settings.customHashtags.length > 0) chips.push(`#${settings.customHashtags.length}`)
  if (settings.description.trim()) chips.push(labels.brief)

  return chips
}
