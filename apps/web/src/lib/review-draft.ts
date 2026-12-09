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

import {parseHookTemplate} from "./hook-template.ts"
import {parseHookMotion} from "./hook-motion.ts"
import {normalizeSourceWatermark, type SourceWatermarkConfig} from "./source-watermark.ts"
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
  sourceWatermark?: SourceWatermarkConfig | null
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

// ponytail: loose shape check instead of a schema; a corrupt entry is dropped wholesale.
export function loadReviewDraft(): ReviewDraft | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.sessionStorage.getItem(KEY)
    if (!raw) return null
    const { liveStreamId, ...d } = JSON.parse(raw) as ReviewDraft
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
    return {
      ...d,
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
      ...(d.sourceWatermark ? { sourceWatermark: normalizeSourceWatermark(d.sourceWatermark, { stripResolved: true }) } : {}),
      customHashtags: typeof d.customHashtags === "string" ? d.customHashtags.slice(0, 500) : "",
      reviewJobId: typeof d.reviewJobId === "string" && d.reviewJobId.trim() ? d.reviewJobId : null,
      selectedCandidates: Array.isArray(d.selectedCandidates) ? d.selectedCandidates.filter((i) => Number.isInteger(i)) : [],
    }
  } catch {
    return null
  }
}

export function saveReviewDraft(draft: ReviewDraft) {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(draft))
  } catch {}
}

export function clearReviewDraft() {
  try {
    window.sessionStorage.removeItem(KEY)
  } catch {}
}
