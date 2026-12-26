import type { QueryClient } from "@tanstack/react-query"
import type { AspectRatio, Clip, JobSnapshot } from "./api"
import {
  areSegmentsCoveredByProxyMap,
  buildEditorProxySegmentMap,
  clusterEditorSourceSegments,
  editorTotalFrames,
  formatEditorSegmentsRangeKey,
  isValidEditorProxySegmentMap,
  mapProxySecToSourceSec,
  mapSourceSecToProxySec,
  normalizeEditorSourceSegments,
  type CaptionCueEdit,
  type ClipActiveRenderSummary,
  type ClipEditorActiveRender,
  type ClipEditorActiveRendersResponse,
  type ClipEditorLastRender,
  type ClipEditorRenderMode,
  type ClipEditorRenderProgress,
  type ClipEditorRenderStatus,
  type ClipEditorSourceErrorCode,
  type ClipEditorSourcePrep,
  type EditorCaptionSource,
  type EditorCaptionSourceStatus,
  type EditorFilmstripSources,
  type EditorSourceSegmentMap,
  type MotionSegment,
  type PublicThreePanelImages,
  type SplitPart,
} from "@clipper/shared"
export {
  areSegmentsCoveredByProxyMap,
  buildEditorProxySegmentMap,
  clusterEditorSourceSegments,
  formatEditorSegmentsRangeKey,
  isValidEditorProxySegmentMap,
  mapProxySecToSourceSec,
  mapSourceSecToProxySec,
  normalizeEditorSourceSegments,
}
export type {
  ClipActiveRenderSummary,
  ClipEditorRenderMode,
  ClipEditorSourceErrorCode,
  EditorSourceSegmentMap,
  WorkspacePreviewSourceClipInput,
  WorkspacePreviewSourceRequest,
  WorkspacePreviewSourceResponse,
} from "@clipper/shared"
import {
  MAX_SEGMENTS,
  MIN_SEGMENT_SEC,
  hasSecondarySourceEnd,
  resolvePrimarySegments,
} from "./split-cuts.ts"
import { sanitizeCaptionCueEdits, sanitizeMotionSegments } from "./editor-nle.ts"
import { normalizeFreeCrop } from "./free-crop.ts"
import type { SourceWatermarkConfig } from "./source-watermark"
import {
  clampSplitSyncOffset,
  type MediaCutSegment,
  type SplitScreenSegment,
  type SplitScreenClipSource,
  type SplitScreenConfig,
} from "./split-screen.ts"
import {
  WATERMARK_MAX_PER_JOB,
  type JobWatermarkValue,
  type WatermarkChromaKey,
  type WatermarkDefaultValue,
  type WatermarkSettings,
} from "./watermark.ts"

export type Crop = { x: number; y: number; w: number; h: number }
export type Layout = {
  facecam: Crop
  content: Crop
  ratio: number
  swap: boolean
}
export type EditorOutroSetting = {
  outroId: string
  durationSec?: number
  filePath?: string | null
}
export type Settings = Pick<
  JobSnapshot,
  | "hookTemplate"
  | "hookBanner"
  | "hookMotion"
  | "hookDisplayMode"
  | "hookOverlayDuration"
  | "hookOverlayPosition"
  | "microPrompt"
  | "captions"
  | "captionStyle"
  | "sourceWatermark"
  | "facecam"
  | "freeCrop"
> & {
  start: number
  end: number
  hookText: string | null
  facecamLayout: Layout | null
  watermark?: JobWatermarkValue | WatermarkDefaultValue
  outro: EditorOutroSetting | null
  aspectRatio?: AspectRatio
  twoSpeakers?: boolean
  reframe?: JobSnapshot["reframe"]
  splitScreen?: SplitScreenConfig | null
  primarySegments?: MediaCutSegment[] | null
  splitTimeline?: SplitScreenSegment[] | null
  resolvedSplitTimeline?: SplitScreenSegment[] | null
  splitParts?: SplitPart[] | null
  captionCueEdits?: CaptionCueEdit[] | null
  motionSegments?: MotionSegment[] | null
}
export type EditorClip = Clip & {
  jobId?: string
  url?: string
  primarySource?: JobSnapshot["primarySource"]
}
export type ActiveRender = Omit<ClipEditorActiveRender, "pendingSettings"> & {
  pendingSettings?: Settings
}
export type LastRender = Omit<ClipEditorLastRender, "pendingSettings"> & {
  pendingSettings?: Settings
}
export type EditorSourcePrep = ClipEditorSourcePrep
export type EditorSourceErrorMessages = Record<ClipEditorSourceErrorCode, string>

const LEGACY_GENERIC_PREP_ERRORS = new Set([
  "Video sumber asli tidak dapat disiapkan. Coba lagi.",
])

export function resolveEditorSourcePrepError(
  prep: Pick<EditorSourcePrep, "errorCode" | "error"> | null | undefined,
  messages: EditorSourceErrorMessages,
  fallback?: string,
): string | undefined {
  if (!prep) return fallback
  if (prep.errorCode && Object.hasOwn(messages, prep.errorCode)) {
    return messages[prep.errorCode]
  }
  const raw = prep.error?.trim()
  if (raw && LEGACY_GENERIC_PREP_ERRORS.has(raw)) {
    return messages.download_failed
  }
  return raw || fallback
}

export const WORKSPACE_PREVIEW_SOURCE_PATH = "/editor/preview-source"
export const WORKSPACE_PREVIEW_MAX_SPAN_WEB_SEC = 900
export const WORKSPACE_PREVIEW_MAX_SPAN_DESKTOP_SEC = 900

export function workspacePreviewSpanCapSec(isDesktop: boolean): number {
  return isDesktop ? WORKSPACE_PREVIEW_MAX_SPAN_DESKTOP_SEC : WORKSPACE_PREVIEW_MAX_SPAN_WEB_SEC
}

export function isWorkspacePreviewSpanExceeded(input: {
  sourceKind: "url" | "upload" | "clip"
  startSec: number
  endSec: number
  isDesktop: boolean
}): boolean {
  if (input.sourceKind !== "url") return false
  if (!Number.isFinite(input.startSec) || !Number.isFinite(input.endSec)) return false
  return input.endSec - input.startSec > workspacePreviewSpanCapSec(input.isDesktop) + 1e-6
}

export function canApplyWorkspaceSplitCut(input: {
  sourceKind: "url" | "upload" | "clip"
  start: number
  end: number
  primarySegments?: MediaCutSegment[] | null
  sourceUrl?: string | null
  sourcePrep?: EditorSourcePrep | null
  sourceSegmentMap?: readonly EditorSourceSegmentMap[] | null
  offset: number
  duration: number
  sourceDurationSec?: number | null
  isDesktop: boolean
}): { ok: boolean; reason?: "invalid_trim" | "span_exceeded" | "source_incomplete" } {
  const resolved = resolvePrimarySegments(input.start, input.end, input.primarySegments)
  const outStart = resolved[0]?.startSec ?? input.start
  const outEnd = resolved[resolved.length - 1]?.endSec ?? input.end
  if (!validTrim(outStart, outEnd)) {
    return { ok: false, reason: "invalid_trim" }
  }
  if (input.sourceKind !== "url") {
    return { ok: true }
  }
  const hasSparseProxyMap = Boolean(
    isValidEditorProxySegmentMap(input.sourceSegmentMap) ||
      (Array.isArray(input.sourcePrep?.coveredSegments) && input.sourcePrep.coveredSegments.length > 0),
  )
  const spanCap = workspacePreviewSpanCapSec(input.isDesktop)
  const spanExceeded = hasSparseProxyMap
    ? resolved.some((seg) => seg.endSec - seg.startSec > spanCap + 1e-6)
    : isWorkspacePreviewSpanExceeded({
        sourceKind: input.sourceKind,
        startSec: outStart,
        endSec: outEnd,
        isDesktop: input.isDesktop,
      })
  if (spanExceeded) {
    return { ok: false, reason: "span_exceeded" }
  }
  const covered = isRangeCoveredBySource({
    sourceUrl: input.sourceUrl,
    sourcePrep: input.sourcePrep,
    sourceSegmentMap: input.sourceSegmentMap,
    offset: input.offset,
    duration: input.duration,
    trimStart: outStart,
    trimEnd: outEnd,
    segments: resolved,
    sourceDurationSec: input.sourceDurationSec,
  })
  if (!covered) {
    return { ok: false, reason: "source_incomplete" }
  }
  return { ok: true }
}

export function resolveWorkspaceSplitResetState(input: {
  initialStart: number
  initialEnd: number
  initialPrimarySegments?: MediaCutSegment[] | null
  initialSplitTimeline?: SplitScreenSegment[] | null
}): {
  start: number
  end: number
  primarySegments: MediaCutSegment[] | undefined
  splitTimeline: SplitScreenSegment[] | undefined
} {
  const cleanPrimary =
    input.initialPrimarySegments && input.initialPrimarySegments.length > 0
      ? sanitizeEditorPrimarySegments(input.initialPrimarySegments, input.initialStart, input.initialEnd)
      : undefined
  const cleanTimeline =
    input.initialSplitTimeline && input.initialSplitTimeline.length > 0
      ? sanitizeEditorSplitTimeline(input.initialSplitTimeline)
      : undefined
  const start =
    Array.isArray(cleanPrimary) && cleanPrimary.length > 0
      ? cleanPrimary[0].startSec
      : input.initialStart
  const end =
    Array.isArray(cleanPrimary) && cleanPrimary.length > 0
      ? cleanPrimary[cleanPrimary.length - 1].endSec
      : input.initialEnd
  return {
    start,
    end,
    primarySegments: cleanPrimary && cleanPrimary.length > 1 ? cleanPrimary.map((s) => ({ ...s })) : undefined,
    splitTimeline: cleanTimeline && cleanTimeline.length > 0 ? cleanTimeline.map((s) => ({ ...s })) : undefined,
  }
}

export type SecondarySourceRangeParam = {
  clipId: string
  start: number
  end: number
}

export type SecondarySourcePreview = {
  url: string | null
  timelineOffset?: number
  prep?: EditorSourcePrep | null
}

export type EditorData = {
  clip: EditorClip
  settings: Settings
  sourceUrl?: string | null
  sourceTimelineOffset?: number
  sourceSegmentMap?: EditorSourceSegmentMap[]
  sourceDisplayWidth?: number
  sourceDisplayHeight?: number
  sourcePrep?: EditorSourcePrep | null
  secondarySources?: Record<string, SecondarySourcePreview>
  splitTimeline?: SplitScreenSegment[]
  resolvedSplitTimeline?: SplitScreenSegment[]
  /** Read-only saved range banners for 3-panel Split Screen preview. */
  panelImages?: PublicThreePanelImages | null
  activeRender?: ActiveRender | null
  lastRender?: LastRender | null
  captionCues?: EditorCaptionSource
  captionSourceStatus?: EditorCaptionSourceStatus
  filmstrip?: EditorFilmstripSources
}

export type EditorSourceRequestPlan =
  | { kind: "window"; start: number; end: number; rangeKey: string }
  | { kind: "segments"; segments: MediaCutSegment[]; start: number; end: number; rangeKey: string }

export function resolveEditorSourceRequestPlan(
  start: number,
  end: number,
  primarySegments?: readonly MediaCutSegment[] | null,
): EditorSourceRequestPlan {
  const cuts = resolvePrimarySegments(start, end, primarySegments ? [...primarySegments] : undefined)
  const clusters = clusterEditorSourceSegments(cuts)
  if (clusters.length >= 2) {
    const normalized = normalizeEditorSourceSegments(clusters)
    if (normalized && normalized.length >= 2) {
      return {
        kind: "segments",
        segments: normalized,
        start: normalized[0].startSec,
        end: normalized[normalized.length - 1].endSec,
        rangeKey: formatEditorSegmentsRangeKey(normalized),
      }
    }
  }
  const winStart = cuts[0]?.startSec ?? start
  let winEnd = cuts[cuts.length - 1]?.endSec ?? end
  if (Number.isFinite(winStart) && Number.isFinite(winEnd) && winEnd - winStart > 1800) {
    winEnd = winStart + 1800
  }
  return {
    kind: "window",
    start: winStart,
    end: winEnd,
    rangeKey: editorRangeKey(winStart, winEnd),
  }
}

export function editorSourceRetryBody(
  plan: EditorSourceRequestPlan,
): { start: number; end: number } | { segments: MediaCutSegment[] } {
  return plan.kind === "segments"
    ? { segments: plan.segments }
    : { start: plan.start, end: plan.end }
}

export function resolveActiveSourceSegmentMap(
  fields?: Pick<EditorData, "sourceSegmentMap" | "sourcePrep"> | null,
): EditorSourceSegmentMap[] | null {
  const candidate = fields?.sourceSegmentMap ?? fields?.sourcePrep?.coveredSegments
  return isValidEditorProxySegmentMap(candidate) ? [...candidate] : null
}

export function editorRangeKey(start: number, end: number) {
  const a = Math.round(start * 1000) / 1000
  const b = Math.round(end * 1000) / 1000
  return `${a}:${b}`
}

export function secondarySourceRangeKey(range?: SecondarySourceRangeParam | null) {
  return range ? `${range.clipId}:${editorRangeKey(range.start, range.end)}` : ""
}

export function needsOriginalSourceClip(clip: EditorClip) {
  return (clip.primarySource?.kind ?? "url") === "url"
}

export function editorSourceQueryPath(
  clipId: string,
  start: number,
  end: number,
  secondary?: SecondarySourceRangeParam | null,
) {
  const params = new URLSearchParams({
    sourceStart: String(start),
    sourceEnd: String(end),
  })
  if (
    secondary &&
    secondary.clipId.trim() &&
    validTrim(secondary.start, secondary.end)
  ) {
    params.set("secondaryClipId", secondary.clipId)
    params.set("secondaryStart", String(secondary.start))
    params.set("secondaryEnd", String(secondary.end))
  }
  return `/clips/${encodeURIComponent(clipId)}/editor?${params}`
}

export function editorSourcePlanQueryPath(
  clipId: string,
  plan: EditorSourceRequestPlan,
  secondary?: SecondarySourceRangeParam | null,
) {
  if (plan.kind === "window") {
    return editorSourceQueryPath(clipId, plan.start, plan.end, secondary)
  }
  const params = new URLSearchParams({
    sourceSegments: plan.rangeKey,
  })
  if (
    secondary &&
    secondary.clipId.trim() &&
    validTrim(secondary.start, secondary.end)
  ) {
    params.set("secondaryClipId", secondary.clipId)
    params.set("secondaryStart", String(secondary.start))
    params.set("secondaryEnd", String(secondary.end))
  }
  return `/clips/${encodeURIComponent(clipId)}/editor?${params}`
}

const COVERAGE_EPSILON_SEC = 0.05

function hasCoveredBounds(prep?: EditorSourcePrep | null): prep is EditorSourcePrep & {
  coveredStartSec: number
  coveredEndSec: number
} {
  return prep?.status === "ready" && Number.isFinite(prep.coveredStartSec) &&
    Number.isFinite(prep.coveredEndSec)
}

function hasCoveredSegments(prep?: EditorSourcePrep | null): prep is EditorSourcePrep & {
  coveredSegments: EditorSourceSegmentMap[]
} {
  return prep?.status === "ready" && isValidEditorProxySegmentMap(prep.coveredSegments)
}

export function sourcePrepMatchesTrim(
  sourcePrep: EditorSourcePrep | null | undefined,
  trimStart: number,
  trimEnd: number,
  sourceDurationSec?: number | null,
  segments?: readonly MediaCutSegment[] | null,
) {
  if (!sourcePrep) return true
  const requested =
    segments && segments.length > 0
      ? segments
      : [{ startSec: trimStart, endSec: trimEnd }]
  if (hasCoveredSegments(sourcePrep)) {
    return areSegmentsCoveredByProxyMap(
      requested,
      sourcePrep.coveredSegments,
      COVERAGE_EPSILON_SEC,
    )
  }
  if (hasCoveredBounds(sourcePrep)) {
    const knownDur =
      typeof sourceDurationSec === "number" &&
      Number.isFinite(sourceDurationSec) &&
      sourceDurationSec > 0
        ? sourceDurationSec
        : null
    const effectiveEof =
      Boolean(sourcePrep.reachedEof) &&
      (knownDur === null || sourcePrep.coveredEndSec + 1.5 >= knownDur)
    return (
      trimStart >= sourcePrep.coveredStartSec - COVERAGE_EPSILON_SEC &&
      (trimEnd <= sourcePrep.coveredEndSec + COVERAGE_EPSILON_SEC || effectiveEof)
    )
  }
  if (segments && segments.length >= 2) {
    return (
      sourcePrep.rangeKey === formatEditorSegmentsRangeKey(segments) ||
      sourcePrep.rangeKey === editorRangeKey(trimStart, trimEnd)
    )
  }
  return sourcePrep.rangeKey === editorRangeKey(trimStart, trimEnd)
}

export function isRangeCoveredBySource(input: {
  sourceUrl?: string | null
  sourcePrep?: EditorSourcePrep | null
  sourceSegmentMap?: readonly EditorSourceSegmentMap[] | null
  offset: number
  duration: number
  trimStart: number
  trimEnd: number
  segments?: readonly MediaCutSegment[] | null
  sourceDurationSec?: number | null
}): boolean {
  if (!input.sourceUrl) return false
  if (!validTrim(input.trimStart, input.trimEnd)) return false
  if (
    input.sourcePrep?.status === "failed" ||
    input.sourcePrep?.status === "unavailable"
  ) {
    return false
  }
  const coveredMap = isValidEditorProxySegmentMap(input.sourceSegmentMap)
    ? input.sourceSegmentMap
    : hasCoveredSegments(input.sourcePrep)
      ? input.sourcePrep.coveredSegments
      : null
  if (coveredMap) {
    const requested =
      input.segments && input.segments.length > 0
        ? input.segments
        : [{ startSec: input.trimStart, endSec: input.trimEnd }]
    return areSegmentsCoveredByProxyMap(requested, coveredMap, COVERAGE_EPSILON_SEC)
  }
  if (input.offset === 0 && input.sourcePrep == null) return true
  if (hasCoveredBounds(input.sourcePrep)) {
    return sourcePrepMatchesTrim(
      input.sourcePrep,
      input.trimStart,
      input.trimEnd,
      input.sourceDurationSec,
      input.segments,
    )
  }
  if (
    input.sourcePrep?.status === "ready" &&
    sourcePrepMatchesTrim(
      input.sourcePrep,
      input.trimStart,
      input.trimEnd,
      input.sourceDurationSec,
      input.segments,
    )
  ) {
    return true
  }
  if (
    Number.isFinite(input.offset) &&
    Number.isFinite(input.duration) &&
    input.duration > 0
  ) {
    return (
      input.trimStart >= input.offset - COVERAGE_EPSILON_SEC &&
      input.trimEnd <= input.offset + input.duration + COVERAGE_EPSILON_SEC
    )
  }
  return false
}

export function originalPreviewReady(input: {
  sourceUrl?: string | null
  sourcePrep?: EditorSourcePrep | null
  sourceSegmentMap?: readonly EditorSourceSegmentMap[] | null
  trimStart: number
  trimEnd: number
  segments?: readonly MediaCutSegment[] | null
  offset?: number
  duration?: number
  sourceDurationSec?: number | null
}) {
  if (!input.sourceUrl) return false
  if (
    input.sourcePrep?.status === "failed" ||
    input.sourcePrep?.status === "unavailable"
  ) {
    return false
  }
  const coveredMap = isValidEditorProxySegmentMap(input.sourceSegmentMap)
    ? input.sourceSegmentMap
    : hasCoveredSegments(input.sourcePrep)
      ? input.sourcePrep.coveredSegments
      : null
  if (coveredMap) {
    const requested =
      input.segments && input.segments.length > 0
        ? input.segments
        : [{ startSec: input.trimStart, endSec: input.trimEnd }]
    return areSegmentsCoveredByProxyMap(requested, coveredMap, COVERAGE_EPSILON_SEC)
  }
  if (
    sourcePrepMatchesTrim(
      input.sourcePrep,
      input.trimStart,
      input.trimEnd,
      input.sourceDurationSec,
      input.segments,
    )
  ) {
    return true
  }
  if (hasCoveredBounds(input.sourcePrep)) return false
  if (
    typeof input.offset === "number" &&
    typeof input.duration === "number" &&
    Number.isFinite(input.offset) &&
    Number.isFinite(input.duration) &&
    input.duration > 0
  ) {
    return (
      input.trimStart >= input.offset - COVERAGE_EPSILON_SEC &&
      input.trimEnd <= input.offset + input.duration + COVERAGE_EPSILON_SEC
    )
  }
  return false
}

export type EditorSourceFields = Pick<
  EditorData,
  | "sourceUrl"
  | "sourceTimelineOffset"
  | "sourceSegmentMap"
  | "sourceDisplayWidth"
  | "sourceDisplayHeight"
  | "sourcePrep"
  | "secondarySources"
>

export function retainEditorSourcePreviews(
  previous: EditorSourceFields,
  next: EditorSourceFields,
  requestedSecondaryId?: string,
): EditorSourceFields {
  const primary = next.sourceUrl || !previous.sourceUrl ? next : previous
  const secondarySources = { ...previous.secondarySources }
  for (const [id, entry] of Object.entries(next.secondarySources ?? {})) {
    if (!secondarySources[id]?.url || (entry.url && (!requestedSecondaryId || id === requestedSecondaryId))) {
      secondarySources[id] = entry
    }
  }
  return {
    sourceUrl: primary.sourceUrl,
    sourceTimelineOffset: primary.sourceTimelineOffset,
    ...(primary.sourceSegmentMap ? { sourceSegmentMap: primary.sourceSegmentMap } : {}),
    ...(primary.sourceDisplayWidth ? { sourceDisplayWidth: primary.sourceDisplayWidth } : {}),
    ...(primary.sourceDisplayHeight ? { sourceDisplayHeight: primary.sourceDisplayHeight } : {}),
    sourcePrep: primary.sourcePrep,
    secondarySources,
  }
}

export function secondaryRangeCovered(
  range: SecondarySourceRangeParam,
  source?: SecondarySourcePreview,
) {
  return isRangeCoveredBySource({
    sourceUrl: source?.url,
    sourcePrep: source?.prep,
    offset: source?.timelineOffset ?? 0,
    duration: 0,
    trimStart: range.start,
    trimEnd: range.end,
  })
}

export function uncoveredSecondarySourceRanges(
  segments: SplitScreenSegment[],
  clips: SplitScreenClipSource[],
  outputDuration: number,
  sources: Record<string, SecondarySourcePreview>,
  options?: { syncOffsetSec?: number | null; loopSecondary?: boolean | null },
): SecondarySourceRangeParam[] {
  const sync = clampSplitSyncOffset(options?.syncOffsetSec)
  const loopActive = Boolean(options?.loopSecondary && clips.some((clip) => clip.mediaType !== "image"))
  const byClip = new Map<string, SecondarySourceRangeParam>()
  for (const [index, segment] of segments.entries()) {
    const clip = clips.find((clip) => clip.id === segment.clipId)
    if (clip?.kind !== "url" || clip.mediaType === "image") continue
    const origin = Math.max(0, clip.startSec ?? 0)
    const renderStart = index === 0 ? 0 : segment.atStart
    const nominalEnd =
      segments[index + 1]?.atStart ??
      (segment.sourceEndSec == null
        ? Math.max(outputDuration - Math.min(0, sync), segment.atEnd)
        : segment.atEnd)
    let start = origin + Math.max(0, segment.sourceStartSec ?? 0)
    let requestedEnd =
      segment.sourceEndSec == null
        ? start + Math.max(0, nominalEnd - renderStart)
        : origin + segment.sourceEndSec
    if (!loopActive) {
      const spanStart = renderStart + sync
      const spanEnd = Math.min(outputDuration, nominalEnd + sync)
      const visStart = Math.max(0, spanStart)
      if (spanEnd <= visStart + 1e-6) {
        if (!(index === 0 && sync > 0 && outputDuration > 0)) continue
        requestedEnd = Math.min(requestedEnd, start + 1)
      } else {
        const skipped = Math.max(0, -spanStart)
        start += skipped
        if (segment.sourceEndSec == null) {
          requestedEnd = start + (spanEnd - visStart)
        }
      }
    }
    const end = Math.min(clip.endSec ?? Infinity, requestedEnd)
    if (!validTrim(start, end)) continue
    const previous = byClip.get(clip.id)
    byClip.set(clip.id, {
      clipId: clip.id,
      start: Math.min(previous?.start ?? start, start),
      end: Math.max(previous?.end ?? end, end),
    })
  }
  return Array.from(byClip.values()).filter((range) => !secondaryRangeCovered(range, sources[range.clipId]))
}

export function cropSourceReadyForSave(input: {
  layout: Layout | null
  sourceUrl?: string | null
  sourcePrep?: EditorSourcePrep | null
  sourceSegmentMap?: readonly EditorSourceSegmentMap[] | null
  trimStart: number
  trimEnd: number
  segments?: readonly MediaCutSegment[] | null
}) {
  if (!input.layout) return true
  return originalPreviewReady(input)
}

export function sourcePreviewBlocked(input: {
  layout: Layout | null
  sourceUrl?: string | null
  sourcePrep?: EditorSourcePrep | null
  sourceSegmentMap?: readonly EditorSourceSegmentMap[] | null
  trimStart: number
  trimEnd: number
  segments?: readonly MediaCutSegment[] | null
}) {
  return Boolean(input.layout) && !originalPreviewReady(input)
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

const WM_SCALE_MIN = 0.03
const WM_SCALE_MAX = 1
const WM_OPACITY_MIN = 0.1
const WM_OPACITY_MAX = 1
const WM_SIM_MIN = 0.01
const WM_SIM_MAX = 0.5
const WM_BLEND_MIN = 0
const WM_BLEND_MAX = 0.5
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/
const round4 = (n: number) => Math.round(n * 10000) / 10000
const round3 = (n: number) => Math.round(n * 1000) / 1000

function sanitizeChromaKey(raw: unknown): WatermarkChromaKey | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const ck = raw as Partial<WatermarkChromaKey>
  if (!ck.enabled) return undefined
  const color =
    typeof ck.color === "string" && HEX_COLOR_RE.test(ck.color.trim())
      ? ck.color.trim().toUpperCase()
      : "#00FF00"
  const similarity = round3(
    clamp01(
      typeof ck.similarity === "number" && Number.isFinite(ck.similarity)
        ? ck.similarity
        : 0.18,
      WM_SIM_MIN,
      WM_SIM_MAX,
    ),
  )
  const blend = round3(
    clamp01(
      typeof ck.blend === "number" && Number.isFinite(ck.blend)
        ? ck.blend
        : 0.08,
      WM_BLEND_MIN,
      WM_BLEND_MAX,
    ),
  )
  return { enabled: true, color, similarity, blend }
}

/** Strips transient fields (filePath, mimeType, layerId) and clamps coordinates for API save contracts. */
export function sanitizeEditorWatermarks(
  raw: Settings["watermark"],
): WatermarkDefaultValue {
  if (!raw) return null
  const list = Array.isArray(raw) ? raw : [raw]
  const clean: WatermarkSettings[] = []
  for (const item of list) {
    if (clean.length >= WATERMARK_MAX_PER_JOB) break
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const id = typeof item.watermarkId === "string" ? item.watermarkId.trim() : ""
    if (!id) continue
    const x = round4(
      clamp01(typeof item.x === "number" && Number.isFinite(item.x) ? item.x : 0.85, 0, 1),
    )
    const y = round4(
      clamp01(typeof item.y === "number" && Number.isFinite(item.y) ? item.y : 0.12, 0, 1),
    )
    const scale = round4(
      clamp01(
        typeof item.scale === "number" && Number.isFinite(item.scale) ? item.scale : 0.2,
        WM_SCALE_MIN,
        WM_SCALE_MAX,
      ),
    )
    const opacity = round3(
      clamp01(
        typeof item.opacity === "number" && Number.isFinite(item.opacity) ? item.opacity : 1,
        WM_OPACITY_MIN,
        WM_OPACITY_MAX,
      ),
    )
    const chromaKey = sanitizeChromaKey(item.chromaKey)
    clean.push({
      watermarkId: id,
      ...(item.text ? { text: item.text } : {}),
      x,
      y,
      scale,
      opacity,
      ...(chromaKey ? { chromaKey } : {}),
    })
  }
  if (clean.length === 0) return null
  return clean.length === 1 ? clean[0] : clean
}

/** Keeps only `{ outroId }` for both cloud API (.strict()) and desktop local API (no filePath). */
export function sanitizeEditorOutro(
  outro: Settings["outro"],
): { outroId: string } | null {
  const id = typeof outro?.outroId === "string" ? outro.outroId.trim() : ""
  return id ? { outroId: id } : null
}

/** Strips transient clip filePath and omits zero/false or three-panel syncOffsetSec and loopSecondary. */
export function sanitizeEditorSplitScreen(
  split: Settings["splitScreen"],
): SplitScreenConfig | null | undefined {
  if (split === undefined) return undefined
  if (split === null) return null
  const { syncOffsetSec: rawSync, loopSecondary: rawLoop, clips, ...rest } = split
  const sync = split.layout === "three_panel" ? 0 : clampSplitSyncOffset(rawSync)
  const loop = split.layout !== "three_panel" && rawLoop === true
  const cleanClips = (clips ?? []).map(({ filePath: _filePath, ...clip }) => clip)
  return {
    ...rest,
    ...(sync !== 0 ? { syncOffsetSec: sync } : {}),
    ...(loop ? { loopSecondary: true } : {}),
    clips: cleanClips,
  }
}

export type SecondaryPreviewTime = {
  elementTime: number
  state: "waiting" | "playing" | "ended"
  waitRemainingSec: number
  cycleIndex?: number
}

export function firstSplitPreviewVideo(
  clips: SplitScreenClipSource[],
  timeline: SplitScreenSegment[] = [],
): { clip: SplitScreenClipSource; sourceStartSec: number } | null {
  const videos = clips.filter((clip) => clip.mediaType !== "image")
  for (const segment of [...timeline].sort((a, b) => a.atStart - b.atStart)) {
    const clip = videos.find((video) => video.id === segment.clipId)
    if (clip) return { clip, sourceStartSec: segment.sourceStartSec ?? 0 }
  }
  return videos[0] ? { clip: videos[0], sourceStartSec: 0 } : null
}

/** Maps primary timeline position onto secondary <video> playback state using t_sec = baseStart - syncOffsetSec + t_clip. */
export function computeSecondaryPreviewTime(input: {
  primaryTimeSec: number
  trimStartSec: number
  trimEndSec?: number
  secondaryKind?: SplitScreenClipSource["kind"]
  secondaryStartSec?: number | null
  secondarySegmentStartSec?: number
  secondaryEndSec?: number | null
  secondaryTimelineOffset?: number | null
  syncOffsetSec?: number | null
  loopSecondary?: boolean | null
  secondaryDurationSec?: number | null
}): SecondaryPreviewTime {
  const tClip = Math.max(0, input.primaryTimeSec - input.trimStartSec)
  const baseStart =
    typeof input.secondaryStartSec === "number" && Number.isFinite(input.secondaryStartSec)
      ? Math.max(0, input.secondaryStartSec)
      : 0
  // Upload and clip routes serve the full file even when the clip has a trim start.
  const timelineOffset =
    input.secondaryKind !== "upload" && input.secondaryKind !== "clip" &&
    typeof input.secondaryTimelineOffset === "number" &&
    Number.isFinite(input.secondaryTimelineOffset)
      ? Math.max(0, input.secondaryTimelineOffset)
      : 0
  const segmentStart = Math.max(0, input.secondarySegmentStartSec ?? 0)
  const baseElementTime = Math.max(0, baseStart + segmentStart - timelineOffset)
  const sync = clampSplitSyncOffset(input.syncOffsetSec)
  const clipTime = tClip - sync

  const duration =
    typeof input.secondaryDurationSec === "number" &&
    Number.isFinite(input.secondaryDurationSec) &&
    input.secondaryDurationSec > 0
      ? input.secondaryDurationSec
      : Infinity
  const configuredEnd =
    typeof input.secondaryEndSec === "number" && input.secondaryEndSec > baseStart
      ? input.secondaryEndSec - timelineOffset
      : Infinity
  const end = Math.min(duration, configuredEnd)
  const available = end - baseElementTime
  const trimDuration = (input.trimEndSec ?? input.trimStartSec) - input.trimStartSec

  if (input.loopSecondary) {
    const roundFrames = (sec: number) => {
      if (!Number.isFinite(sec) || sec === 0) return 0
      return (sec < 0 ? -1 : 1) * Math.floor(Math.abs(sec) * 30 + 0.5)
    }
    const effectiveDur = Number.isFinite(available) && available > 0
      ? (trimDuration > 0 ? Math.min(trimDuration, available) : available)
      : trimDuration
    const cycleFrames = Math.max(0, roundFrames(effectiveDur))
    const offsetFrames = roundFrames(sync)
    if (cycleFrames > 0) {
      const primaryFrames = Math.max(1, roundFrames(trimDuration > 0 ? trimDuration : effectiveDur))
      const outputEnded = trimDuration > 0 && tClip >= trimDuration
      const framePos = tClip * 30
      const n = outputEnded
        ? primaryFrames - 1
        : Math.min(primaryFrames - 1, Math.max(0, Math.floor(framePos + 1e-7)))
      const subFrame = outputEnded ? 0 : Math.max(0, Math.min(1 - 1e-6, framePos - n))
      if (n < offsetFrames) {
        return {
          elementTime: round3(baseElementTime),
          state: outputEnded ? "ended" : "waiting",
          waitRemainingSec: outputEnded ? 0 : round3(Math.max(0, offsetFrames / 30 - tClip)),
          cycleIndex: -1,
        }
      }
      const rel = n - offsetFrames
      const p = ((rel % cycleFrames) + cycleFrames) % cycleFrames
      return {
        elementTime: round3(baseElementTime + (p + subFrame) / 30),
        state: outputEnded ? "ended" : "playing",
        waitRemainingSec: 0,
        cycleIndex: Math.floor(rel / cycleFrames),
      }
    }
  }

  if (clipTime < 0) {
    return {
      elementTime: round3(baseElementTime),
      state: "waiting",
      waitRemainingSec: round3(-clipTime),
    }
  }
  if (sync === 0 && segmentStart === 0 && available > 0 && trimDuration > available + 1e-6 && clipTime >= available) {
    return {
      elementTime: round3(baseElementTime + (clipTime % available)),
      state: "playing",
      waitRemainingSec: 0,
    }
  }
  if (clipTime >= available) {
    return { elementTime: round3(end), state: "ended", waitRemainingSec: 0 }
  }

  return {
    elementTime: round3(baseElementTime + clipTime),
    state: "playing",
    waitRemainingSec: 0,
  }
}

/** Normalizes primary cut segments; a single segment matching [start, end] collapses to null. */
export function sanitizeEditorPrimarySegments(
  raw: Settings["primarySegments"],
  start: number,
  end: number,
): MediaCutSegment[] | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const valid = raw
    .filter(
      (seg) =>
        seg &&
        typeof seg.startSec === "number" &&
        typeof seg.endSec === "number" &&
        Number.isFinite(seg.startSec) &&
        Number.isFinite(seg.endSec) &&
        seg.startSec >= 0 &&
        seg.endSec - seg.startSec >= MIN_SEGMENT_SEC - 1e-9,
    )
    .map((seg) => ({
      startSec: round3(Math.max(0, seg.startSec)),
      endSec: round3(seg.endSec),
    }))
    .sort((a, b) => a.startSec - b.startSec)

  const clean: MediaCutSegment[] = []
  for (const seg of valid) {
    if (clean.length >= MAX_SEGMENTS) break
    const prevEnd = clean.length > 0 ? clean[clean.length - 1].endSec : 0
    const startSec = round3(Math.max(prevEnd, seg.startSec))
    if (seg.endSec - startSec < MIN_SEGMENT_SEC - 1e-9) continue
    clean.push({ startSec, endSec: seg.endSec })
  }
  if (clean.length === 0) return null
  if (
    clean.length === 1 &&
    Math.abs(clean[0].startSec - round3(start)) <= 0.001 &&
    Math.abs(clean[0].endSec - round3(end)) <= 0.001
  ) {
    return null
  }
  return clean
}

/** Sanitizes manual splitTimeline segments; preserves null when cleared and omits when undefined. */
export function sanitizeEditorSplitTimeline(
  raw: Settings["splitTimeline"],
): SplitScreenSegment[] | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  const sorted = raw
    .filter(
      (seg) =>
        seg &&
        typeof seg.clipId === "string" &&
        seg.clipId.trim().length > 0 &&
        typeof seg.atStart === "number" &&
        typeof seg.atEnd === "number" &&
        Number.isFinite(seg.atStart) &&
        Number.isFinite(seg.atEnd) &&
        seg.atStart >= 0 &&
        seg.atEnd - seg.atStart >= MIN_SEGMENT_SEC - 1e-9,
    )
    .sort((a, b) => a.atStart - b.atStart)

  const clean: SplitScreenSegment[] = []
  for (const seg of sorted) {
    if (clean.length >= MAX_SEGMENTS) break
    const prevEnd = clean.length > 0 ? clean[clean.length - 1].atEnd : 0
    const atStart = round3(Math.max(prevEnd, Math.max(0, seg.atStart)))
    const atEnd = round3(seg.atEnd)
    if (atEnd - atStart < MIN_SEGMENT_SEC - 1e-9) continue
    const sourceStartSec =
      typeof seg.sourceStartSec === "number" && Number.isFinite(seg.sourceStartSec)
        ? Math.max(0, seg.sourceStartSec)
        : undefined
    const sourceEndSec = hasSecondarySourceEnd(sourceStartSec ?? 0, seg.sourceEndSec) ? seg.sourceEndSec : undefined
    const reason =
      typeof seg.reason === "string" && seg.reason.trim().length > 0
        ? seg.reason.trim()
        : undefined
    clean.push({
      atStart,
      atEnd,
      clipId: seg.clipId.trim(),
      ...(sourceStartSec !== undefined ? { sourceStartSec } : {}),
      ...(sourceEndSec !== undefined ? { sourceEndSec } : {}),
      ...(reason !== undefined ? { reason } : {}),
    })
  }
  return clean.length > 0 ? clean : null
}

/** Sanitizes authoritative splitParts; preserves null when explicitly cleared and omits when undefined. */
export function sanitizeEditorSplitParts(
  raw: Settings["splitParts"],
  splitScreen: SplitScreenConfig | null | undefined,
): SplitPart[] | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (!Array.isArray(raw) || raw.length === 0) return null
  const isThreePanel = splitScreen?.enabled && splitScreen.layout === "three_panel"
  const clips = splitScreen?.enabled && !isThreePanel ? splitScreen.clips : []
  const clipIds = new Set(clips.map((clip) => clip.id))
  const clean: SplitPart[] = []
  for (const entry of raw) {
    if (!entry || !Array.isArray(entry.primaryCutIndices) || entry.primaryCutIndices.length === 0) {
      continue
    }
    const indices = Array.from(
      new Set(
        entry.primaryCutIndices.filter((idx) => Number.isInteger(idx) && idx >= 0),
      ),
    ).sort((a, b) => a - b)
    if (indices.length === 0) continue
    if (entry.kind === "empty") {
      if (isThreePanel) continue
      clean.push({ primaryCutIndices: indices, kind: "empty" })
    } else if (entry.kind === "banners") {
      if (splitScreen?.enabled && !isThreePanel) continue
      const top = entry.panelImages?.top?.mediaId
        ? {
            kind: "upload" as const,
            mediaType: "image" as const,
            mediaId: entry.panelImages.top.mediaId,
            ...(entry.panelImages.top.label ? { label: entry.panelImages.top.label } : {}),
          }
        : undefined
      const bottom = entry.panelImages?.bottom?.mediaId
        ? {
            kind: "upload" as const,
            mediaType: "image" as const,
            mediaId: entry.panelImages.bottom.mediaId,
            ...(entry.panelImages.bottom.label ? { label: entry.panelImages.bottom.label } : {}),
          }
        : undefined
      clean.push({
        primaryCutIndices: indices,
        kind: "banners",
        ...(top || bottom ? { panelImages: { ...(top ? { top } : {}), ...(bottom ? { bottom } : {}) } } : {}),
      })
    } else if (entry.kind === "broll") {
      if (isThreePanel) continue
      const sanitizedTimeline = sanitizeEditorSplitTimeline(entry.splitTimeline)
      const filtered =
        sanitizedTimeline && splitScreen !== undefined
          ? sanitizedTimeline.filter((cut) => clipIds.has(cut.clipId))
          : sanitizedTimeline
      if (!filtered || filtered.length === 0) {
        clean.push({ primaryCutIndices: indices, kind: "empty" })
        continue
      }
      const syncOffsetSec = clampSplitSyncOffset(entry.syncOffsetSec)
      const loopSecondary = Boolean(entry.loopSecondary)
      clean.push({
        primaryCutIndices: indices,
        kind: "broll",
        splitTimeline: filtered,
        ...(syncOffsetSec !== 0 ? { syncOffsetSec } : {}),
        ...(loopSecondary ? { loopSecondary: true } : {}),
      })
    }
  }
  if (clean.length === 0) return null
  clean.sort((a, b) => a.primaryCutIndices[0] - b.primaryCutIndices[0])
  return clean
}

/** Builds the strict payload expected by POST /api/clips/:id/editor on both cloud and desktop APIs. */
export function prepareEditorSaveSettings(
  settings: Settings,
  sourceWatermarkOverride?: SourceWatermarkConfig | null,
): Record<string, unknown> {
  const sourceWatermark =
    sourceWatermarkOverride !== undefined
      ? sourceWatermarkOverride
      : settings.sourceWatermark ?? null
  const splitScreen = sanitizeEditorSplitScreen(settings.splitScreen)
  const primarySegments = sanitizeEditorPrimarySegments(
    settings.primarySegments,
    settings.start,
    settings.end,
  )
  const splitParts = sanitizeEditorSplitParts(settings.splitParts, splitScreen)
  let splitTimeline =
    Array.isArray(splitParts) && splitParts.length > 0
      ? undefined
      : sanitizeEditorSplitTimeline(settings.splitTimeline)
  if (splitTimeline && splitScreen !== undefined) {
    const clips = splitScreen?.enabled && splitScreen.layout !== "three_panel" ? splitScreen.clips : []
    splitTimeline = splitTimeline.filter((cut) => clips.some((clip) => clip.id === cut.clipId))
    if (!splitTimeline.length) splitTimeline = null
  }
  const {
    primarySegments: _rawPrimarySegments,
    splitTimeline: _rawSplitTimeline,
    resolvedSplitTimeline: _rawResolvedSplitTimeline,
    splitParts: _rawSplitParts,
    captionCueEdits: _rawCaptionCueEdits,
    motionSegments: _rawMotionSegments,
    ...restSettings
  } = settings
  let resolvedSplitTimeline: SplitScreenSegment[] | null | undefined
  if (
    !(Array.isArray(splitParts) && splitParts.length > 0) &&
    !(Array.isArray(splitTimeline) && splitTimeline.length > 0) &&
    settings.resolvedSplitTimeline !== undefined
  ) {
    const sanitized = sanitizeEditorSplitTimeline(settings.resolvedSplitTimeline)
    if (sanitized && splitScreen !== undefined) {
      const clips =
        splitScreen?.enabled && splitScreen.layout !== "three_panel" ? splitScreen.clips : []
      const filtered = sanitized.filter((cut) => clips.some((clip) => clip.id === cut.clipId))
      resolvedSplitTimeline = filtered.length > 0 ? filtered : null
    } else {
      resolvedSplitTimeline = sanitized
    }
  }
  const start =
    Array.isArray(primarySegments) && primarySegments.length > 0
      ? primarySegments[0].startSec
      : restSettings.start
  const end =
    Array.isArray(primarySegments) && primarySegments.length > 0
      ? primarySegments[primarySegments.length - 1].endSec
      : restSettings.end
  const totalFrames = validTrim(start, end)
    ? editorTotalFrames(start, end, primarySegments)
    : undefined
  const captionCueEdits = sanitizeCaptionCueEdits(settings.captionCueEdits)
  const motionSegments = sanitizeMotionSegments(settings.motionSegments, totalFrames)
  return {
    ...restSettings,
    start,
    end,
    ...(splitScreen !== undefined ? { splitScreen } : {}),
    ...(primarySegments !== undefined ? { primarySegments } : {}),
    ...(splitTimeline !== undefined ? { splitTimeline } : {}),
    ...(resolvedSplitTimeline !== undefined ? { resolvedSplitTimeline } : {}),
    ...(splitParts !== undefined ? { splitParts } : {}),
    ...(captionCueEdits !== undefined ? { captionCueEdits } : {}),
    ...(motionSegments !== undefined ? { motionSegments } : {}),
    ...(settings.freeCrop !== undefined ? { freeCrop: normalizeFreeCrop(settings.freeCrop) } : {}),
    watermark: sanitizeEditorWatermarks(settings.watermark),
    sourceWatermark,
    outro: sanitizeEditorOutro(settings.outro),
  }
}

export function settingsDiffer(initial: Settings, current: Settings): boolean {
  const a = prepareEditorSaveSettings(initial)
  const b = prepareEditorSaveSettings(current)
  // Treat omitted and null optional timeline arrays as identical with canonical key order.
  const norm = (obj: Record<string, unknown>) => {
    const {
      primarySegments,
      splitParts,
      resolvedSplitTimeline,
      captionCueEdits,
      motionSegments,
      ...rest
    } = obj
    return {
      ...rest,
      primarySegments: primarySegments ?? null,
      splitParts: splitParts ?? null,
      resolvedSplitTimeline: resolvedSplitTimeline ?? null,
      captionCueEdits: captionCueEdits ?? null,
      motionSegments: motionSegments ?? null,
    }
  }
  return JSON.stringify(norm(a)) !== JSON.stringify(norm(b))
}

/** Stable identity fingerprint for a B-roll source so replacing URL under the same clip.id invalidates caches. */
export function secondaryClipSourceIdentity(clip: SplitScreenClipSource): string {
  const loc =
    clip.kind === "url"
      ? (clip.url?.trim() ?? "")
      : clip.kind === "upload"
        ? (clip.mediaId?.trim() ?? "")
        : (clip.clipId?.trim() ?? "")
  return `${clip.kind}:${clip.mediaType ?? "video"}:${loc}:${clip.startSec ?? ""}:${clip.endSec ?? ""}`
}

function resetTrimsForClipId(
  segments: ReadonlyArray<SplitScreenSegment>,
  targetClipId: string,
): SplitScreenSegment[] {
  return segments.map((seg) => {
    if (seg.clipId !== targetClipId) return { ...seg }
    const { sourceEndSec: _oldEnd, ...rest } = seg
    return { ...rest, sourceStartSec: 0 }
  })
}

/** Replaces a B-roll clip in-place (preserving clip.id and placements, resetting incompatible source trims). */
export function replaceEditorBrollClip(input: {
  splitScreen: SplitScreenConfig
  splitTimeline?: SplitScreenSegment[] | null
  splitParts?: SplitPart[] | null
  resolvedSplitTimeline?: SplitScreenSegment[] | null
  targetClipId: string
  replacementClip: SplitScreenClipSource
}): {
  splitScreen: SplitScreenConfig
  splitTimeline: SplitScreenSegment[] | null | undefined
  splitParts: SplitPart[] | null | undefined
  resolvedSplitTimeline: null
} {
  const keptClip: SplitScreenClipSource = {
    ...input.replacementClip,
    id: input.targetClipId,
  }
  const nextClips = input.splitScreen.clips.map((c) =>
    c.id === input.targetClipId ? keptClip : c,
  )
  const nextSplitScreen: SplitScreenConfig = {
    ...input.splitScreen,
    clips: nextClips,
  }
  if (Array.isArray(input.splitParts) && input.splitParts.length > 0) {
    const nextParts: SplitPart[] = input.splitParts.map((part) =>
      part.kind === "broll"
        ? { ...part, splitTimeline: resetTrimsForClipId(part.splitTimeline, input.targetClipId) }
        : part,
    )
    return {
      splitScreen: nextSplitScreen,
      splitTimeline: undefined,
      splitParts: nextParts,
      resolvedSplitTimeline: null,
    }
  }
  const baseTimeline =
    Array.isArray(input.splitTimeline) && input.splitTimeline.length > 0
      ? input.splitTimeline
      : Array.isArray(input.resolvedSplitTimeline) && input.resolvedSplitTimeline.length > 0
        ? input.resolvedSplitTimeline
        : null
  const nextTimeline = baseTimeline
    ? resetTrimsForClipId(baseTimeline, input.targetClipId)
    : input.splitTimeline
  return {
    splitScreen: nextSplitScreen,
    splitTimeline: nextTimeline,
    splitParts: input.splitParts,
    resolvedSplitTimeline: null,
  }
}

/** Appends a new B-roll source and binds it to the active secondary segment (or empty part) so it previews immediately. */
export function addEditorBrollClip(input: {
  splitScreen: SplitScreenConfig
  splitTimeline?: SplitScreenSegment[] | null
  resolvedSplitTimeline?: SplitScreenSegment[] | null
  splitParts?: SplitPart[] | null
  resolvedSecondary: ReadonlyArray<SplitScreenSegment>
  newClip: SplitScreenClipSource
  activePartIndex?: number | null
  activePartDurationSec?: number
  activeSegmentIndex: number
  totalOutDurationSec: number
}): {
  splitScreen: SplitScreenConfig
  splitTimeline: SplitScreenSegment[] | null | undefined
  splitParts: SplitPart[] | null | undefined
  resolvedSplitTimeline: null
  selectedSegmentIndex: number
} {
  const nextSplitScreen: SplitScreenConfig = {
    ...input.splitScreen,
    clips: [...input.splitScreen.clips, input.newClip],
  }
  const safeDur = Math.max(0.2, Math.round(input.totalOutDurationSec * 1000) / 1000)

  if (Array.isArray(input.splitParts) && input.splitParts.length > 0) {
    const pIdx =
      input.activePartIndex != null &&
      input.activePartIndex >= 0 &&
      input.activePartIndex < input.splitParts.length
        ? input.activePartIndex
        : 0
    let nextSelectedIdx = 0
    const nextParts: SplitPart[] = input.splitParts.map((part, idx) => {
      if (idx !== pIdx) return part
      if (part.kind === "empty") {
        const partDur = Math.max(
          0.2,
          Math.round((input.activePartDurationSec ?? safeDur) * 1000) / 1000,
        )
        return {
          primaryCutIndices: [...part.primaryCutIndices],
          kind: "broll",
          splitTimeline: [
            { atStart: 0, atEnd: partDur, clipId: input.newClip.id, sourceStartSec: 0 },
          ],
        }
      }
      if (part.kind === "broll") {
        const base =
          input.resolvedSecondary.length > 0 ? [...input.resolvedSecondary] : [...part.splitTimeline]
        if (base.length === 0) {
          const partDur = Math.max(
            0.2,
            Math.round((input.activePartDurationSec ?? safeDur) * 1000) / 1000,
          )
          return {
            ...part,
            splitTimeline: [
              { atStart: 0, atEnd: partDur, clipId: input.newClip.id, sourceStartSec: 0 },
            ],
          }
        }
        const segIdx =
          input.activeSegmentIndex >= 0 && input.activeSegmentIndex < base.length
            ? input.activeSegmentIndex
            : 0
        nextSelectedIdx = segIdx
        const updated = base.map((seg, sIdx) => {
          if (sIdx !== segIdx) return { ...seg }
          const { sourceEndSec: _oldEnd, ...rest } = seg
          return { ...rest, clipId: input.newClip.id, sourceStartSec: 0 }
        })
        return { ...part, splitTimeline: updated }
      }
      return part
    })
    return {
      splitScreen: nextSplitScreen,
      splitTimeline: undefined,
      splitParts: nextParts,
      resolvedSplitTimeline: null,
      selectedSegmentIndex: nextSelectedIdx,
    }
  }

  const base =
    input.resolvedSecondary.length > 0
      ? [...input.resolvedSecondary]
      : Array.isArray(input.splitTimeline) && input.splitTimeline.length > 0
        ? [...input.splitTimeline]
        : []
  if (base.length === 0) {
    return {
      splitScreen: nextSplitScreen,
      splitTimeline: [
        { atStart: 0, atEnd: safeDur, clipId: input.newClip.id, sourceStartSec: 0 },
      ],
      splitParts: input.splitParts,
      resolvedSplitTimeline: null,
      selectedSegmentIndex: 0,
    }
  }
  const segIdx =
    input.activeSegmentIndex >= 0 && input.activeSegmentIndex < base.length
      ? input.activeSegmentIndex
      : 0
  const nextTimeline = base.map((seg, idx) => {
    if (idx !== segIdx) return { ...seg }
    const { sourceEndSec: _oldEnd, ...rest } = seg
    return { ...rest, clipId: input.newClip.id, sourceStartSec: 0 }
  })
  return {
    splitScreen: nextSplitScreen,
    splitTimeline: nextTimeline,
    splitParts: input.splitParts,
    resolvedSplitTimeline: null,
    selectedSegmentIndex: segIdx,
  }
}

export type RenderProgress = ClipEditorRenderProgress
export type RenderStatus = Omit<ClipEditorRenderStatus, "pendingSettings"> & {
  pendingSettings?: Settings
}

const CANCELLED_RENDER_ERRORS = new Set([
  "Render cancelled.",
  "Render dibatalkan.",
])

export function isCancelledRenderError(error?: string | null): boolean {
  return Boolean(error && CANCELLED_RENDER_ERRORS.has(error.trim()))
}

/** Returns a pending render that owns the source clip's editable draft (`overwrite` only, never `new`). */
export function resolveOverwritePendingRender(
  data: Pick<EditorData, "activeRender" | "lastRender">,
): (ActiveRender | LastRender) | null {
  if (data.activeRender?.mode === "overwrite" && data.activeRender.pendingSettings) {
    return data.activeRender
  }
  if (!data.activeRender && data.lastRender?.mode === "overwrite" && data.lastRender.pendingSettings) {
    return data.lastRender
  }
  return null
}

/** Hydrates source clip draft settings from persisted settings or an `overwrite` render, isolating `new` copies. */
export function resolveHydratedEditorSettings(
  data: Pick<EditorData, "settings" | "activeRender" | "lastRender">,
): { settings: Settings; hydratedRenderId: string | null } {
  const pending = resolveOverwritePendingRender(data)
  if (pending?.pendingSettings) {
    return { settings: pending.pendingSettings, hydratedRenderId: pending.renderId }
  }
  return { settings: data.settings, hydratedRenderId: null }
}

export type FailedEditorRenderState = {
  renderId?: string
  mode: ClipEditorRenderMode
  error?: string
  fromLastRender: boolean
  copySettings?: Settings
}

/** Resolves failed render banner state while keeping failed `new` copy payloads separate from Clip A's form. */
export function resolveFailedEditorRender(input: {
  activeRenderId: string | null
  statusData?: RenderStatus | null
  lastRender?: LastRender | null
  lastAttemptMode: ClipEditorRenderMode
  lastSubmittedCopySettings?: Settings | null
}): FailedEditorRenderState | null {
  if (input.activeRenderId && input.statusData?.status === "failed") {
    const mode = input.statusData.mode ?? input.lastAttemptMode
    const copySettings =
      mode === "new"
        ? (input.statusData.pendingSettings ?? input.lastSubmittedCopySettings ?? undefined)
        : undefined
    return {
      renderId: input.activeRenderId,
      mode,
      error: input.statusData.error,
      fromLastRender: false,
      ...(copySettings ? { copySettings } : {}),
    }
  }
  if (!input.activeRenderId && input.lastRender) {
    const mode = input.lastRender.mode
    const copySettings = mode === "new" ? input.lastRender.pendingSettings : undefined
    return {
      renderId: input.lastRender.renderId,
      mode,
      error: input.lastRender.error,
      fromLastRender: true,
      ...(copySettings ? { copySettings } : {}),
    }
  }
  return null
}

export type FinishedRenderNavigation =
  | { kind: "edit-copy"; clipId: string }
  | { kind: "clips-list" }
  | null

/** Auto-navigates on render completion only when the save was initiated during the current editor visit. */
export function shouldAutoNavigateFinishedRender(input: {
  renderId: string
  initiatedRenderId: string | null
  outputClipId?: string | null
  sourceClipId: string
}): FinishedRenderNavigation {
  if (!input.initiatedRenderId || input.initiatedRenderId !== input.renderId) {
    return null
  }
  if (input.outputClipId && input.outputClipId !== input.sourceClipId) {
    return { kind: "edit-copy", clipId: input.outputClipId }
  }
  return { kind: "clips-list" }
}

export const RENDER_POLL_MS = 2000
export const cancelRenderPath = (clipId: string, renderId: string) =>
  `${renderStatusPath(clipId, renderId)}/cancel`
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

export function isCompositionStaleError(error: unknown): boolean {
  const { status, body } = (error ?? {}) as { status?: unknown; body?: unknown }
  const code = (body as { code?: unknown } | null | undefined)?.code
  return status === 409 && code === "composition_stale"
}

export function isCaptionSourceIncompleteError(error: unknown): boolean {
  const { status, body } = (error ?? {}) as { status?: unknown; body?: unknown }
  const code = (body as { code?: unknown } | null | undefined)?.code
  return status === 422 && code === "caption_source_incomplete"
}

/** Source clips the signed-in user is re-rendering in the editor (GET /clips/editor/renders/active). */
export type FinishedEditorRender = ClipEditorActiveRendersResponse["finished"][number]
export type ActiveEditorRender = ClipActiveRenderSummary
export type ActiveEditorRenders = ClipEditorActiveRendersResponse
export const ACTIVE_RENDERS_PATH = "/clips/editor/renders/active"
export const ACTIVE_RENDERS_BUSY_MS = 3000
export const ACTIVE_RENDERS_IDLE_MS = 15000

// Keep the poller outside the clips prefix so its own invalidation cannot cancel it.
export const editorRendersQueryKey = (userId: string | undefined) => ["editor-renders", userId] as const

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

function scrubCachedEditorRenderData(
  prev: EditorData | undefined,
  input: {
    renderId?: string
    outcome: "done" | "failed" | "cancelled" | "lost"
    mode?: ClipEditorRenderMode
    error?: string
    pendingSettings?: Settings
  },
): EditorData | undefined {
  if (!prev) return prev
  const clearActive =
    !input.renderId || !prev.activeRender || prev.activeRender.renderId === input.renderId
  const nextActive = clearActive ? null : prev.activeRender
  let nextLast = prev.lastRender ?? null
  if (input.outcome === "done" || input.outcome === "cancelled") {
    nextLast = null
  } else if (input.outcome === "lost") {
    if (!input.renderId || nextLast?.renderId === input.renderId) {
      nextLast = null
    }
  } else if (input.outcome === "failed" && input.renderId && input.mode) {
    nextLast = {
      renderId: input.renderId,
      mode: input.mode,
      status: "failed",
      error: input.error ?? "",
      ...(input.pendingSettings ? { pendingSettings: input.pendingSettings } : {}),
    }
  }
  if (nextActive === prev.activeRender && nextLast === prev.lastRender) {
    return prev
  }
  return {
    ...prev,
    activeRender: nextActive,
    lastRender: nextLast,
  }
}

/** Synchronously cleans source-clip active/last render cache entries on terminal render transitions. */
export function settleEditorRenderCache(
  client: QueryClient,
  input: {
    clipId: string
    renderId?: string
    outcome: "done" | "failed" | "cancelled" | "lost"
    mode?: ClipEditorRenderMode
    error?: string
    pendingSettings?: Settings
    userId?: string
    removeStatusQuery?: boolean
  },
) {
  client.setQueriesData<EditorData>(
    { queryKey: ["clip-editor", input.clipId], exact: true },
    (prev) => scrubCachedEditorRenderData(prev, input),
  )
  client.setQueriesData<EditorData>(
    { queryKey: ["clip-editor-source", input.clipId] },
    (prev) => scrubCachedEditorRenderData(prev, input),
  )
  if (input.removeStatusQuery && input.renderId) {
    client.removeQueries({
      queryKey: ["clip-editor", input.clipId, "render", input.renderId],
      exact: true,
    })
  }
  if (input.userId !== undefined) {
    const rendersKey = editorRendersQueryKey(input.userId)
    client.setQueryData<ActiveEditorRenders>(rendersKey, (prev) => {
      if (!prev) return prev
      const active = (prev.active ?? []).filter((entry) =>
        input.renderId
          ? entry.renderId !== input.renderId
          : entry.clipId !== input.clipId,
      )
      const activeClipSet = new Set(active.map((entry) => entry.clipId))
      const clipIds = (prev.clipIds ?? []).filter(
        (id) => id !== input.clipId || activeClipSet.has(id),
      )
      return { ...prev, clipIds, active }
    })
  }
}

export function invalidateEditorRenderResults(client: QueryClient, finished: string[]) {
  void client.invalidateQueries({ queryKey: ["jobs"] })
  void client.invalidateQueries({ queryKey: ["clips"] })
  for (const id of finished) {
    client.setQueriesData<EditorData>(
      { queryKey: ["clip-editor", id], exact: true },
      (prev) => (prev?.activeRender ? { ...prev, activeRender: null } : prev),
    )
    client.setQueriesData<EditorData>(
      { queryKey: ["clip-editor-source", id] },
      (prev) => (prev?.activeRender ? { ...prev, activeRender: null } : prev),
    )
    void client.invalidateQueries({ queryKey: ["clip-editor", id] })
    void client.invalidateQueries({ queryKey: ["clip-editor-source", id] })
  }
  void client.invalidateQueries({
    queryKey: ["clip-poster"],
    predicate: ({ queryKey }) => finished.some((id) => String(queryKey[2]).includes(`/clips/${encodeURIComponent(id)}/`)),
  })
}
