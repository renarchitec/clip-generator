import { isClipGoal, type ClipGoal } from "@clipper/shared"
import {
  isHookDisplayMode,
  normalizeHookOverlayDuration,
  normalizeMicroPrompt,
  type HookDisplayMode,
  type HookOverlayDuration,
  type MicroPromptConfig,
} from "./engagement.ts"
import { normalizeFreeCrop, type FreeCrop } from "./free-crop.ts"
import type { AspectRatio, CaptionLanguage, MaxSourceSec, Reframe, TranscriptSource } from "@/lib/api"
import type { CaptionStyle } from "@/lib/caption-style"

import { parseHookTemplate } from "./hook-template.ts"
import { parseHookMotion } from "./hook-motion.ts"
import { normalizeSourceWatermark, type SourceWatermarkConfig } from "./source-watermark.ts"
import { clampWatermark, WATERMARK_MAX_PER_JOB, type WatermarkSettings } from "./watermark.ts"
export type ReviewDraftPart = {
  id?: string
  start: string
  end: string
}

export type ReviewDraftRange = {
  id?: string
  start: string
  end: string
  parts?: ReviewDraftPart[]
  secondStart?: string
  secondEnd?: string
  title?: string
  reason?: string
  hookText?: string
  primarySegments?: import("./split-screen").MediaCutSegment[]
  splitTimeline?: import("./split-screen").SplitScreenSegment[]
  panelImages?: import("./split-screen").ThreePanelImages
}

export type ReviewDraft = import("./api").SourceSettings & {
  url: string
  liveStreamId?: string
  mode: "auto" | "manual"
  reframe: Reframe
  freeCrop?: FreeCrop | null
  captions: boolean
  hookBanner?: boolean
  hookMotion?: import("./hook-motion").HookMotionPair
  hookDisplayMode?: HookDisplayMode
  hookOverlayDuration?: HookOverlayDuration
  microPrompt?: MicroPromptConfig
  clipGoal?: ClipGoal
  normalizeAudio?: boolean
  twoSpeakers?: boolean
  facecam?: boolean
  aspectRatio?: AspectRatio
  maxSourceSec?: MaxSourceSec
  clipCount: number
  duration: number
  description: string
  captionLanguage?: CaptionLanguage
  transcriptSource?: TranscriptSource
  captionStyle?: CaptionStyle
  watermarks?: WatermarkSettings[]
  sourceWatermark?: SourceWatermarkConfig | null
  outroId?: string | null
  activeTemplateId?: string | null
  customHashtags?: string
  ranges: ReviewDraftRange[]
  reviewFirst: boolean
  previewId: string | null
  reviewJobId?: string | null
  selectedCandidates: number[]
  cueRanges: { start: number; end: number; hookText?: string }[]
  selectedCueStart: number | null
  selectedCueEnd: number | null
}

const KEY = "clipper-review-draft"

function parseDraftWatermarks(raw: unknown): WatermarkSettings[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw
    .filter(
      (item): item is WatermarkSettings =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof item.watermarkId === "string" &&
            item.watermarkId.trim().length > 0 &&
            Number.isFinite(item.x) &&
            Number.isFinite(item.y) &&
            Number.isFinite(item.scale) &&
            Number.isFinite(item.opacity),
        ),
    )
    .slice(0, WATERMARK_MAX_PER_JOB)
    .map((item) => clampWatermark({ ...item, watermarkId: item.watermarkId.trim() }))
}

function parseDraftNullableId(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  return undefined
}

// ponytail: loose shape check instead of a schema; a corrupt entry is dropped wholesale.
export function loadReviewDraft(): ReviewDraft | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.sessionStorage.getItem(KEY)
    if (!raw) return null
    const {
      liveStreamId,
      watermarks: rawWatermarks,
      outroId: rawOutroId,
      activeTemplateId: rawActiveTemplateId,
      ...d
    } = JSON.parse(raw) as ReviewDraft
    if (typeof d.url !== "string" || (d.mode !== "auto" && d.mode !== "manual")) return null
    if (!Array.isArray(d.cueRanges) || d.cueRanges.some((r) => typeof r?.start !== "number" || typeof r?.end !== "number")) return null
    if (d.cueRanges.length > 10) return null
    if (
      !Array.isArray(d.ranges) ||
      d.ranges.some((r) => {
        if (!r || typeof r !== "object") return true
        if (r.id !== undefined && typeof r.id !== "string") return true
        if (r.parts !== undefined) {
          if (
            !Array.isArray(r.parts) ||
            r.parts.length === 0 ||
            r.parts.some(
              (p) =>
                !p ||
                typeof p.start !== "string" ||
                typeof p.end !== "string" ||
                (p.id !== undefined && typeof p.id !== "string"),
            )
          ) {
            return true
          }
          if (r.start !== undefined && typeof r.start !== "string") return true
          if (r.end !== undefined && typeof r.end !== "string") return true
          return false
        }
        return (
          typeof r.start !== "string" ||
          typeof r.end !== "string" ||
          (r.secondStart !== undefined && typeof r.secondStart !== "string") ||
          (r.secondEnd !== undefined && typeof r.secondEnd !== "string")
        )
      })
    ) return null
    if (d.freeCrop != null) d.freeCrop = normalizeFreeCrop(d.freeCrop)
    if (!["center_crop", "face_tracking", "blurred_fill", "black_bars", "free_crop"].includes(d.reframe)) return null
    const reviewFirst = typeof d.reviewFirst === "boolean" ? d.reviewFirst : true
    const watermarks = parseDraftWatermarks(rawWatermarks)
    const outroId = parseDraftNullableId(rawOutroId)
    const activeTemplateId = parseDraftNullableId(rawActiveTemplateId)
    return {
      ...d,
      description: typeof d.description === "string" ? d.description.slice(0, 500) : "",
      ...(typeof liveStreamId === "string" && /^[\w-]{11}\.\d{1,12}$/.test(liveStreamId) ? { liveStreamId } : {}),
      ...(d.hookTemplate ? {hookTemplate:parseHookTemplate(d.hookTemplate)} : {}),
      ...(typeof d.hookBanner === "boolean" ? { hookBanner: d.hookBanner } : {}),
      hookMotion: parseHookMotion(d.hookMotion),
      ...(isHookDisplayMode(d.hookDisplayMode) ? { hookDisplayMode: d.hookDisplayMode } : {}),
      ...(d.hookOverlayDuration !== undefined ? { hookOverlayDuration: normalizeHookOverlayDuration(d.hookOverlayDuration) } : {}),
      ...(normalizeMicroPrompt(d.microPrompt) ? { microPrompt: normalizeMicroPrompt(d.microPrompt) } : {}),
      ...(isClipGoal(d.clipGoal) ? { clipGoal: d.clipGoal } : {}),
      ...(typeof d.normalizeAudio === "boolean" ? { normalizeAudio: d.normalizeAudio } : {}),
      twoSpeakers: typeof d.twoSpeakers === "boolean" ? d.twoSpeakers : false,
      facecam: typeof d.facecam === "boolean" ? d.facecam : false,
      aspectRatio: ["9:16", "1:1", "16:9"].includes(d.aspectRatio ?? "") ? d.aspectRatio as AspectRatio : "9:16",
      maxSourceSec: d.maxSourceSec === null || d.maxSourceSec === undefined ? null : Number.isInteger(d.maxSourceSec) && d.maxSourceSec >= 60 && d.maxSourceSec <= 36000 ? d.maxSourceSec : null,
      captionLanguage: d.captionLanguage === "id" || d.captionLanguage === "en" ? d.captionLanguage : "auto",
      transcriptSource: d.transcriptSource === "youtube" || d.transcriptSource === "auto" || d.transcriptSource === "live_chat_stt" ? d.transcriptSource : "youtube",
      ...(watermarks !== undefined ? { watermarks } : {}),
      ...(d.sourceWatermark ? { sourceWatermark: normalizeSourceWatermark(d.sourceWatermark, { stripResolved: true }) } : {}),
      ...(outroId !== undefined ? { outroId } : {}),
      ...(activeTemplateId !== undefined ? { activeTemplateId } : {}),
      customHashtags: typeof d.customHashtags === "string" ? d.customHashtags.slice(0, 500) : "",
      reviewFirst,
      previewId: reviewFirst && typeof d.previewId === "string" && d.previewId.trim() ? d.previewId : null,
      reviewJobId: reviewFirst && typeof d.reviewJobId === "string" && d.reviewJobId.trim() ? d.reviewJobId : null,
      selectedCandidates: reviewFirst && Array.isArray(d.selectedCandidates) ? d.selectedCandidates.filter((i) => Number.isInteger(i)) : [],
      cueRanges: reviewFirst ? d.cueRanges : [],
      selectedCueStart: reviewFirst && typeof d.selectedCueStart === "number" && Number.isFinite(d.selectedCueStart) ? d.selectedCueStart : null,
      selectedCueEnd: reviewFirst && typeof d.selectedCueEnd === "number" && Number.isFinite(d.selectedCueEnd) ? d.selectedCueEnd : null,
    }
  } catch {
    return null
  }
}

export function saveReviewDraft(draft: ReviewDraft) {
  try {
    const normalized: ReviewDraft = {
      ...draft,
      ...(draft.watermarks !== undefined
        ? { watermarks: draft.watermarks.slice(0, WATERMARK_MAX_PER_JOB).map(clampWatermark) }
        : {}),
      ...(draft.reviewFirst
        ? {}
        : {
            previewId: null,
            reviewJobId: null,
            selectedCandidates: [],
            cueRanges: [],
            selectedCueStart: null,
            selectedCueEnd: null,
          }),
    }
    window.sessionStorage.setItem(KEY, JSON.stringify(normalized))
  } catch {}
}

export function clearReviewDraft() {
  try {
    window.sessionStorage.removeItem(KEY)
  } catch {}
}
