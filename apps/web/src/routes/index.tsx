import { useLayerAssets, useLayerTools } from "@/components/layer-tools"
import { CLIP_GOALS, DEMO_LIMITS, isClipGoal, LEGACY_HOOK_DISPLAY_MODE, liveHookCenter, resolveMicroPromptText, type ClipGoal, type ClipSelectionInput, type HookOverlayPosition } from "@clipper/shared"
import { HookMotionControls, HookOverlayPositionControl, useHookMotion } from "@/components/hook-motion"
import {
  DEFAULT_HOOK_DISPLAY_MODE,
  extractWorkspaceEngagement,
  HOOK_DISPLAY_MODES,
  HOOK_OVERLAY_DURATION_PRESETS,
  normalizeHookDisplayMode,
  normalizeHookOverlayDuration,
  normalizeMicroPrompt,
  type HookDisplayMode,
  type HookOverlayDuration,
  type MicroPromptConfig,
} from "@/lib/engagement"
import { useRuntime } from "@/lib/use-runtime"
import { isDesktopBuild } from "@/lib/desktop"
import {hasCompleteThreePanelImages, setPanelImage} from "@/lib/panel-images"
import {
  appendClipToTimeline,
  attachReviewImage,
  createSplitClipId,
  isValidClipSource,
  pruneSplitTimeline,
  removeClipFromTimeline,
  removeReviewClip,
  upsertReviewClip,
} from "@/lib/review-image"
import {
  MANUAL_MAX_STITCHED_SEC,
  MAX_SEGMENTS,
  MIN_SEGMENT_SEC,
  combineManualRangeRows,
  createManualRangeId,
  formatManualPartTime,
  hydrateManualRangeParts,
  parseManualDvrTime,
  pruneSplitPartsClips,
  remapSplitPartsAfterPrimaryEdit,
  resolveSecondarySegments,
  serializeManualRangeParts,
  unmergeManualRangeRow,
  validateManualRangeParts,
  type ManualMergeHistoryEntry,
  type ManualRangePart,
  type ManualRangeValidation,
} from "@/lib/split-cuts"
import { parseHookTemplate } from "@/lib/hook-template"
import { isNoHookMotion, parseHookMotion, type HookMotionPair } from "@/lib/hook-motion"
import { HookTemplatePicker } from "@/components/hook-template-picker"
import { HookTemplatePreview } from "@/components/hook-template-preview"
import {
  SPLIT_SCREEN_MAX_CLIPS,
  clipColor,
  defaultSplit,
  resolveThreePanelPcts,
  resolveTwoPanelPcts,
  sourceVideo,
  type PrimaryMediaSource,
  type SplitScreenClipSource,
  type SplitScreenSegment,
  type ThreePanelImages,
} from '@/lib/split-screen'
import {SplitScreenPanel} from '@/components/split-screen-panel'
import {SplitTimelineEditor} from '@/components/split-timeline-editor'
import {ReviewClipDialog} from '@/components/review-clip-dialog'
import {MediaSourcePicker,useSplitText} from '@/components/media-source-picker'
import { FreeCropSource } from "@/components/free-crop-monitor"
import {
  createAddedFreeCropLayer,
  DEFAULT_FREE_CROP,
  isLayeredFreeCropActive,
  normalizeFreeCrop,
  resolveFreeCropTargetSize,
  seedInitialFreeCropLayer,
} from "@/lib/free-crop"
import {OutputLayoutMenu,WorkspaceLayoutPreview,useWorkspaceLayoutLabel,type WorkspaceLayoutChoice} from "@/components/workspace-layout-preview"
import {resolveWorkspaceLayout} from "@/lib/workspace-layout"
import { ClientOnly, createFileRoute, Link, redirect, useNavigate, useSearch } from "@tanstack/react-router"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useForm } from "@tanstack/react-form"
import { ArrowDown, ArrowUp, ArrowUpRight, AudioLines, BookmarkCheck, CalendarClock, Captions, CheckCircle2, ChevronDown, CircleAlert, Image as ImageIcon, Inbox, Layers, LayoutPanelTop, ListChecks, LoaderCircle, Lock, PanelTop, Pencil, Play, Plus, Radio, RefreshCw, Scan, Scissors, Sparkles, Square, Subtitles, Ungroup, Users, Video, X } from "lucide-react"
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { toast } from "sonner"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { api, CAPTION_LANGUAGES, CUSTOM_HASHTAGS_MAX, DEFAULT_TRANSCRIPT_SOURCE, fetchSourceInfo, formatCustomHashtagsInput, isCaptionLanguage, isTranscriptSource, mediaFileUrl, parseCustomHashtags, trackUserEvent, TRANSCRIPT_SOURCES, updateWorkspace, workspacesKey, type ApiError, type CaptionLanguage, type Job, type JobInput, type JobPreview, type JobRangePayload, type JobSnapshot, type MeResponse, type TranscriptSource, type User } from "@/lib/api"
import { DEFAULT_CAPTION_STYLE, normalizeCaptionStyle, type CaptionStyle } from "@/lib/caption-style"
import { CaptionStyleEditor } from "@/components/caption-style-editor"
import { WorkspaceShell } from "@/components/chrome"
import { PostGenerateFeedback } from "@/components/feedback"
import { useLanguage, useT } from "@/lib/i18n"
import { getCurrentUser } from "@/lib/auth"
import {
  clearReviewDraft,
  loadReviewDraft,
  saveReviewDraft,
  type ReviewDraftRange,
  type ReviewPanelDraftState,
} from "@/lib/review-draft"
import {
  isWorkspacePreviewSpanExceeded,
  workspacePreviewSpanCapSec,
} from "@/lib/clip-editor"
import { DesktopToolsBanner } from "@/components/desktop-tools-banner"
import { LlmStatus } from "@/components/llm-status"
import { sourceLabel } from "@/lib/format"
import { getVideoEmbed, getYouTubeVideoId } from "@/lib/embed"
import { clipCardFromJob, JobAssembly } from "@/components/job-assembly"
import { ClipCard } from "@/components/clip-card"
import { ClipCardCarousel } from "@/components/clip-card-carousel"
import { BatchScheduleDialog } from "@/components/batch-schedule-dialog"
import { useSaveWatermarkDefault, useWatermarkDefault, WatermarkManager, watermarkKey } from "@/components/watermark-manager"
import { WatermarkMedia } from "@/components/watermark-media"
import { ReviewPanel } from "@/components/review-panel"
import { ReviewPreviewButton, ReviewPreviewDialog } from "@/components/review-preview-dialog"
import {
  WorkspaceSplitCutDialog,
  countWorkspaceSplitEdits,
} from "@/components/workspace-split-cut-dialog"
import {
  activeRunMomentKeys,
  effectiveDemoClipsRemaining,
  enqueueMoment,
  failedRunMomentKeys,
  removeQueuedMoment,
  resolveMomentState,
  reviewRangeKey,
  type MomentTimingInput,
  type QueuedMoment,
} from "@/lib/review-moments"
import { WatermarkOverlay } from "@/components/watermark-overlay"
import { BriefHistoryMenu, briefHistoryKey } from "@/components/brief-history-menu"
import { WorkspaceTemplatesMenu, useWorkspaceTemplates } from "@/components/workspace-templates"
import { WorkspaceBadge } from "@/components/workspace-switcher"
import { areTemplateSettingsEqual, canonicalizeTemplateSettings, resolveTemplateForWorkspace, type WorkspaceTemplate, type WorkspaceTemplateSettings } from "@/lib/workspace-templates"
import { matchesWorkspaceFilter, useWorkspaces, WORKSPACE_UNCATEGORIZED, workspaceColorDotClass, workspaceIconComponent, type WorkspacePreset } from "@/lib/workspaces"
import { OutroPreview, useOutroDefault, useOutroLibrary } from "@/components/outro-manager"
import { formatOutroDuration } from "@/lib/outro"
import {
  clamp,
  clampChromaKey,
  clampWatermark,
  DEFAULT_CHROMA_KEY,
  defaultWatermarkSettings,
  isVideoWatermark,
  normalizeJobWatermarks,
  serializeWatermarkList,
  stripLayerId,
  toWatermarkLayer,
  WATERMARK_CHROMA_BLEND_MAX,
  WATERMARK_CHROMA_BLEND_MIN,
  WATERMARK_CHROMA_SIMILARITY_MAX,
  WATERMARK_CHROMA_SIMILARITY_MIN,
  WATERMARK_MAX_PER_JOB,
  WATERMARK_SCALE_MAX,
  WATERMARK_SCALE_MIN,
  type Watermark,
  type WatermarkChromaKey,
  type WatermarkDefaultValue,
  type WatermarkLayer,
  type WatermarkSettings,
} from "@/lib/watermark"
import { formatFrameTime, FRAME_DEFAULT_SEC, useFramePreview, type FrameErrorKind } from "@/lib/frame-preview"
import { formatTimeInput, parseTimeInput } from "@/lib/time-input"
import {
  DEFAULT_SOURCE_WATERMARK,
  DEFAULT_SOURCE_WATERMARK_ICON,
  normalizeSourceWatermark,
  prepareSourceWatermarkPayload,
  resolveSourceWatermarkPreviewText,
  SOURCE_WATERMARK_FONT_SIZE_MAX,
  SOURCE_WATERMARK_FONT_SIZE_MIN,
  SOURCE_WATERMARK_FORMATS,
  SOURCE_WATERMARK_ICONS,
  SOURCE_WATERMARK_OPACITY_MAX,
  SOURCE_WATERMARK_OPACITY_MIN,
  SOURCE_WATERMARK_PREFIX_MAX,
  SOURCE_WATERMARK_STYLES,
  SOURCE_WATERMARK_TEXT_MAX,
  parseSourceUrlFallback,
  type SourceWatermarkConfig,
  type SourceWatermarkFormat,
  type SourceWatermarkIcon,
  type SourceWatermarkPlatform,
  type SourceWatermarkStyle,
} from "@/lib/source-watermark"
import { SourcePlatformIcon } from "@/components/source-platform-icon"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"

export const Route = createFileRoute("/")({
  beforeLoad: async ({ location }) => {
    const user = await getCurrentUser()
    if (!user) throw redirect({ to: "/login", search: { redirect: location.href } })
    return { user }
  },
  validateSearch: (search: Record<string, unknown>): { from?: string; edit?: string; job?: string } => ({ ...(typeof search.from === "string" ? { from: search.from } : {}), ...(typeof search.edit === "string" ? { edit: search.edit } : {}), ...(typeof search.job === "string" ? { job: search.job } : {}) }),
  component: Dashboard,
})

type ClipRange = Omit<JobRangePayload, "start" | "end"> & {
  id: string
  start: string
  end: string
  parts: ManualRangePart[]
}
type RangePayload = JobRangePayload
type ManualPartField = "start" | "end"

function createEmptyClipRange(start = "", end = ""): ClipRange {
  return {
    id: createManualRangeId("range"),
    start,
    end,
    parts: [{ id: createManualRangeId("part"), start, end }],
  }
}

function hydrateClipRange(
  row: ReviewDraftRange | JobRangePayload,
  isLive = false,
  seenRowIds?: Set<string>,
): ClipRange {
  const parts = hydrateManualRangeParts(row, { isLive })
  const {
    secondStart: _s,
    secondEnd: _e,
    parts: _p,
    id,
    start: _st,
    end: _en,
    ...rest
  } = row as ReviewDraftRange & { start: string | number; end: string | number }
  const rawId = typeof id === "string" ? id.trim() : ""
  let nextId = rawId && !seenRowIds?.has(rawId) ? rawId : createManualRangeId("range")
  while (seenRowIds?.has(nextId)) {
    nextId = createManualRangeId("range")
  }
  seenRowIds?.add(nextId)
  return {
    ...rest,
    id: nextId,
    start: parts[0]?.start ?? "",
    end: parts[parts.length - 1]?.end ?? "",
    parts,
  }
}

function hydrateClipRanges(
  rows: ReadonlyArray<ReviewDraftRange | JobRangePayload>,
  isLive = false,
): ClipRange[] {
  const seenRowIds = new Set<string>()
  return rows.map((row) => hydrateClipRange(row, isLive, seenRowIds))
}

function clampSplitTimelineToDuration(
  timeline: SplitScreenSegment[] | undefined,
  maxDuration: number,
): SplitScreenSegment[] | undefined {
  if (!timeline?.length || !Number.isFinite(maxDuration) || maxDuration < MIN_SEGMENT_SEC) {
    return undefined
  }
  const next: SplitScreenSegment[] = []
  for (const seg of timeline) {
    if (seg.atStart >= maxDuration - MIN_SEGMENT_SEC) continue
    const atEnd = Math.min(seg.atEnd, maxDuration)
    if (atEnd - seg.atStart < MIN_SEGMENT_SEC - 1e-6) continue
    next.push(atEnd === seg.atEnd ? seg : { ...seg, atEnd: Math.round(atEnd * 1000) / 1000 })
  }
  return next.length ? next : undefined
}

const REVIEW_MAX_SELECTABLE = 10
const SOURCE_PRESET_SECS = [600, 1200, 1800, 3600, 5400, 7200]

function formatClipTimecode(seconds: number) {
  const safe = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(safe / 60)).padStart(2, "0")}:${String(safe % 60).padStart(2, "0")}`
}

const transcriptSourceIcons: Record<TranscriptSource, typeof Subtitles> = {
  youtube: Subtitles,
  auto: Sparkles,
  live_chat_stt: Radio,
}

import { FirstClipGuide } from '@/components/first-clip-guide'

function Dashboard() {
  const { user } = Route.useRouteContext() as { user: User }
  const t = useT()
  return <WorkspaceShell user={user} viewport="panels">
    <ClientOnly fallback={<Skeleton role="status" aria-label={t.loading} className="h-full min-h-96 w-full rounded-xl" />}>
      <WorkspaceComposer user={user} />
    </ClientOnly>
  </WorkspaceShell>
}

function WorkspaceComposer({ user }: { user: User }) {
  const isDemo = user.role === "demo"
  const maxTargetDurationSec = isDemo ? 60 : 180
  const maxCustomMinutes = isDemo ? 120 : 600
  const t = useT()
  const { language } = useLanguage()
  const { publishEnabled, isDesktop } = useRuntime()
  const client = useQueryClient()
  const navigate = useNavigate()
  const demoMe = useQuery({
    queryKey: ["auth", "me"],
    queryFn: () => api<MeResponse>("/auth/me"),
    staleTime: 30_000,
    enabled: isDemo,
  })
  const demoQuota = demoMe.data?.demoQuota ?? null
  const demoRemainingClips = isDemo ? Math.max(0, (demoQuota?.clipsLimit ?? 3) - (demoQuota?.clipsUsed ?? 0)) : null
  const [draft] = useState(loadReviewDraft)
  const [mode, setMode] = useState<"auto" | "manual">(draft?.mode ?? "auto")
  const [reframe, setReframe] = useState<Job["reframe"]>(draft?.reframe ?? "center_crop")
  const [captions, setCaptions] = useState(draft?.captions ?? true)
  const [hookTemplate,setHookTemplate] = useState(parseHookTemplate(draft?.hookTemplate))
  const [hookBanner, setHookBanner] = useState(draft?.hookBanner ?? true)
  const [hookMotionPair, setHookMotionPair] = useState<HookMotionPair>(() => parseHookMotion(draft?.hookMotion))
  const hookMotionRef = useRef(hookMotionPair)
  hookMotionRef.current = hookMotionPair
  const [hookDisplayMode, setHookDisplayMode] = useState<HookDisplayMode>(() =>
    normalizeHookDisplayMode(draft?.hookDisplayMode, DEFAULT_HOOK_DISPLAY_MODE),
  )
  const [hookOverlayDuration, setHookOverlayDuration] = useState<HookOverlayDuration>(() =>
    normalizeHookOverlayDuration(draft?.hookOverlayDuration),
  )
  const [hookOverlayPosition, setHookOverlayPosition] = useState<HookOverlayPosition>(draft?.hookOverlayPosition ?? "top")
  const [microPrompt, setMicroPrompt] = useState<MicroPromptConfig | undefined>(() =>
    normalizeMicroPrompt(draft?.microPrompt),
  )
  const [clipGoal, setClipGoal] = useState<ClipGoal>(() => (isClipGoal(draft?.clipGoal) ? draft.clipGoal : "reach"))
  const clipGoalTouchedRef = useRef(Boolean(draft?.clipGoal))
  const [normalizeAudio, setNormalizeAudio] = useState(draft?.normalizeAudio ?? true)
  const st=useSplitText()
  const [primarySource,setPrimary]=useState<PrimaryMediaSource>(draft?.primarySource??{kind:'url',url:draft?.url??''})
  const [splitScreen,setSplit]=useState(draft?.splitScreen??defaultSplit)
  const threePanel = splitScreen.enabled && splitScreen.layout === 'three_panel'
  const missingGlobalPanel = threePanel && !hasCompleteThreePanelImages(splitScreen)
  const sourceSettings = { hookTemplate,
    primarySource: primarySource.kind === "url" ? null : primarySource,
    splitScreen: splitScreen.enabled ? splitScreen : null,
  }
  function sourceError(url: string, opts?: { requireGlobalPanels?: boolean; ranges?: ReadonlyArray<{ panelImages?: ThreePanelImages }> }) {
    if (opts?.requireGlobalPanels && missingGlobalPanel) return st.needPanelImages
    if (opts?.ranges && threePanel && !hasCompleteThreePanelImages(splitScreen, opts.ranges)) return st.needPanelImages
    if (splitScreen.enabled && !threePanel && splitScreen.clips.some((clip) => !isValidClipSource(clip))) return st.invalidBroll
    if (primarySource.kind === "upload") return primarySource.mediaId ? undefined : st.select
    if (primarySource.kind === "clip") return primarySource.clipId ? undefined : st.select
    if (!url.trim()) return t.urlRequired
    if (!/^https?:\/\//i.test(url.trim())) return t.urlInvalid
  }
  const videoSrc=sourceVideo(primarySource)
  const seam = (() => {
    if (threePanel) {
      const { topPct, middlePct } = resolveThreePanelPcts(splitScreen)
      return (topPct + middlePct / 2) / 100
    }
    return resolveTwoPanelPcts(splitScreen).topPct / 100
  })()
  const [twoSpeakers, setTwoSpeakers] = useState(draft?.twoSpeakers ?? false)
  const [facecam, setFacecam] = useState(draft?.facecam ?? false)
  const [aspectRatio, setAspectRatio] = useState<Job["aspectRatio"]>(draft?.aspectRatio ?? "9:16")
  const [maxSourceChoice, setMaxSourceChoice] = useState(() => {
    const raw = draft?.maxSourceSec
    if (isDemo) {
      if (raw === null || raw === undefined || raw > 7200) return "7200"
      return SOURCE_PRESET_SECS.includes(raw) ? String(raw) : "custom"
    }
    return raw === null || raw === undefined ? "full" : SOURCE_PRESET_SECS.includes(raw) ? String(raw) : "custom"
  })
  const [reviewFirstState, setReviewFirst] = useState(draft?.reviewFirst ?? true)
  const reviewFirst = isDemo ? true : reviewFirstState
  const [previewId, setPreviewId] = useState<string | null>(draft?.previewId ?? null)
  const [reviewJobId, setReviewJobId] = useState<string | null>(draft?.reviewJobId ?? null)
  const [queuedMoments, setQueuedMoments] = useState<QueuedMoment<RangePayload>[]>([])
  const [submittingMomentKeys, setSubmittingMomentKeys] = useState<string[]>([])
  const autoDispatchingRef = useRef(false)
  const resultsJobRef = useRef<HTMLDivElement>(null)
  const [previewExpired, setPreviewExpired] = useState(false)
  const [selectedCandidates, setSelectedCandidates] = useState<number[]>(draft?.selectedCandidates ?? [])
  const [selectedCueStart, setSelectedCueStart] = useState<number | null>(draft?.selectedCueStart ?? null)
  const [selectedCueEnd, setSelectedCueEnd] = useState<number | null>(draft?.selectedCueEnd ?? null)
  const [cueRanges, setCueRanges] = useState<{ start: number; end: number; hookText?: string }[]>(draft?.cueRanges ?? [])
  const [reviewState, setReviewState] = useState<ReviewPanelDraftState | null>(draft?.reviewState ?? null)
  const [activeManualIndex, setActiveManualIndex] = useState<number | null>(null)
  const [manualSplitCutIndex, setManualSplitCutIndex] = useState<number | null>(null)
  const [manualTouched, setManualTouched] = useState<Record<string, boolean>>({})
  const [manualSubmitted, setManualSubmitted] = useState(false)
  const [activeManualTimeKey, setActiveManualTimeKey] = useState<string | null>(null)
  const [combineRangesError, setCombineRangesError] = useState("")
  const pendingManualFocusIdRef = useRef<string | null>(null)
  const manualSourceDurationSec =
    primarySource.kind !== "url" &&
    typeof primarySource.durationSec === "number" &&
    Number.isFinite(primarySource.durationSec) &&
    primarySource.durationSec > 0
      ? primarySource.durationSec
      : null
  const [manualClipDialog, setManualClipDialog] = useState<{
    index: number
    title: string
    fallbackLabel: string
    durationSec: number
    initialClip: SplitScreenClipSource
    isEditing: boolean
  } | null>(null)
  const [reviewHookPreview, setReviewHookPreview] = useState<string | null>(null)
  const [description, setDescription] = useState(draft?.description ?? "")
  const [previousBrief, setPreviousBrief] = useState<string | null>(null)
  const [enhanceError, setEnhanceError] = useState("")
  const [captionLanguage, setCaptionLanguage] = useState<CaptionLanguage>(draft?.captionLanguage ?? "auto")
  const [transcriptSourceState, setTranscriptSource] = useState<TranscriptSource>(isDemo ? "youtube" : (draft?.transcriptSource ?? DEFAULT_TRANSCRIPT_SOURCE))
  const transcriptSource: TranscriptSource = isDemo ? "youtube" : transcriptSourceState
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(() => normalizeCaptionStyle(draft?.captionStyle))
  const [customHashtagsInput, setCustomHashtagsInput] = useState(() => draft?.customHashtags ?? "")
  const parsedCustomHashtags = parseCustomHashtags(customHashtagsInput)
  const [initialWatermarkLayers] = useState<WatermarkLayer[]>(() =>
    draft?.watermarks ? draft.watermarks.map((wm) => toWatermarkLayer(wm)) : [],
  )
  const [watermarkLayers, setWatermarkLayers] = useState<WatermarkLayer[]>(initialWatermarkLayers)
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(
    initialWatermarkLayers[0]?.layerId ?? null,
  )
  const [watermarkError, setWatermarkError] = useState("")
  const [sourceWatermark, setSourceWatermark] = useState<SourceWatermarkConfig | null>(() => normalizeSourceWatermark(draft?.sourceWatermark, { stripResolved: true }))
  const [outroId, setOutroId] = useState<string | null>(draft?.outroId ?? null)
  const [activeTemplateId, setActiveTemplateId] = useState<string | null>(draft?.activeTemplateId ?? null)
  const [stageView, setStageView] = useState<"layout" | "source" | "frame">("layout")
  const [showSafeZone, setShowSafeZone] = useState(false)
  const [showHookPreview, setShowHookPreview] = useState(false)
  const hookMotion = useHookMotion(hookMotionPair, showHookPreview && hookBanner, setHookMotionPair, undefined, {
    displayMode: hookDisplayMode,
    overlayDuration: hookOverlayDuration,
  })
  const [hookPreviewText, setHookPreviewText] = useState("")
  const [error, setError] = useState("")
  const [knownLiveSource, setKnownLiveSource] = useState<{ url: string; id: string } | null>(
    draft?.liveStreamId ? { url: draft.url.trim(), id: draft.liveStreamId } : null,
  )
  /** True while a new job must not be started (see `blockingJob` below). Read inside submit handlers. */
  const generationLocked = useRef(false)
  const initialDuration = isDemo ? Math.min(60, Math.max(15, draft?.duration ?? 45)) : (draft?.duration ?? 45)
  const initialCustomMinutes = draft?.maxSourceSec && !SOURCE_PRESET_SECS.includes(draft.maxSourceSec)
    ? String(Math.min(maxCustomMinutes, Math.max(1, Math.round(draft.maxSourceSec / 60))))
    : "10"
  // Keep range and part IDs stable across renders so untouched useForm defaultValues do not loop.
  const [initialRanges] = useState<ClipRange[]>(() =>
    draft?.ranges?.length
      ? hydrateClipRanges(draft.ranges, Boolean(draft.liveStreamId))
      : [createEmptyClipRange()],
  )
  const [manualMergeHistory, setManualMergeHistory] = useState<
    Record<string, ManualMergeHistoryEntry<ClipRange>>
  >(() =>
    draft?.manualMergeHistory
      ? (draft.manualMergeHistory as Record<string, ManualMergeHistoryEntry<ClipRange>>)
      : {},
  )
  const form = useForm({
    defaultValues: { freeCrop: normalizeFreeCrop(draft?.freeCrop), url: draft?.url ?? "", clipCount: isDemo ? Math.min(3, draft?.clipCount ?? 3) : (draft?.clipCount ?? 3), duration: initialDuration, customMinutes: initialCustomMinutes, ranges: initialRanges },
    validators: { onSubmit: ({ value }): string | undefined => {
      if (missingText) return t.textLayer.missing
      if (liveSourceBlock) return liveSourceBlock
      if (isLive && mode !== "manual") return t.liveManualOnly
      const invalidSource = sourceError(value.url, mode === "auto" ? { requireGlobalPanels: !reviewFirst } : { ranges: value.ranges })
      if (invalidSource) return invalidSource
      if (mode === "auto" && !reviewFirst && (!Number.isInteger(value.clipCount) || value.clipCount < 1 || value.clipCount > 10)) return t.clipCountInvalid
      if (!Number.isInteger(value.duration) || value.duration < 15 || value.duration > maxTargetDurationSec) return isDemo ? t.demoDurationHint : t.durationInvalid
      if (mode === "auto" && maxSourceChoice === "custom" && (!/^\d+$/.test(value.customMinutes) || Number(value.customMinutes) < 1 || Number(value.customMinutes) > maxCustomMinutes)) return isDemo ? t.demoScanHint : t.customMinutesInvalid
      if (sourceWatermark && sourceWatermark.format === "custom" && !sourceWatermark.text?.trim()) return t.sourceWatermarkCustomRequired
      if (mode === "manual") {
        const manualLimit = isDemo ? (demoRemainingClips ?? 3) : 10
        if (isDemo && manualLimit <= 0) return t.demoClipsExhausted
        if (!value.ranges.length || value.ranges.length > manualLimit) {
          return dvrWindow ? t.liveRangeInvalid : t.rangesInvalid
        }
        const validationOpts = {
          dvrWindow,
          isDemo,
          demoMaxDurationSec: DEMO_LIMITS.maxRangeDurationSec,
          demoMaxSourceSec: DEMO_LIMITS.maxSourceSec,
          sourceDurationSec: manualSourceDurationSec,
          maxParts: MAX_SEGMENTS,
          maxStitchedSec: MANUAL_MAX_STITCHED_SEC,
        }
        for (const row of value.ranges) {
          const validation = validateManualRangeParts(row.parts, validationOpts)
          if (!validation.valid) {
            return formatManualIssue(validation) || (dvrWindow ? t.liveRangeInvalid : t.rangesInvalid)
          }
        }
      }
      return undefined
    } },
    onSubmit: ({ value }): void => {
      if (generationLocked.current) return
      setError("")
      const resolvedMaxSource = maxSourceChoice === "full"
        ? (isDemo ? 7200 : null)
        : maxSourceChoice === "custom"
          ? Math.min(maxCustomMinutes, Number(value.customMinutes)) * 60
          : Number(maxSourceChoice)
      if (mode === "auto" && reviewFirst) {
        createPreview.mutate({ ...sourceSettings, ...selectionInput(), splitScreen: threePanel ? null : (splitScreen.enabled && splitScreen.clips.length ? splitScreen : null), url: value.url.trim(), clipCount: isDemo ? 3 : REVIEW_MAX_SELECTABLE, targetDurationSec: value.duration, maxSourceSec: resolvedMaxSource, transcriptSource, ...(description.trim() ? { description: description.trim() } : {}) })
        return
      }
      const validationOpts = {
        dvrWindow,
        isDemo,
        demoMaxDurationSec: DEMO_LIMITS.maxRangeDurationSec,
        demoMaxSourceSec: DEMO_LIMITS.maxSourceSec,
        sourceDurationSec: manualSourceDurationSec,
        maxParts: MAX_SEGMENTS,
        maxStitchedSec: MANUAL_MAX_STITCHED_SEC,
      }
      const manualRangesPayload: JobRangePayload[] = []
      if (mode === "manual") {
        for (const row of value.ranges) {
          const serialized = serializeManualRangeParts(row.parts, validationOpts)
          if (!serialized) {
            setManualSubmitted(true)
            setError(dvrWindow ? t.liveRangeInvalid : t.rangesInvalid)
            return
          }
          const {
            id: _id,
            start: _start,
            end: _end,
            parts: _parts,
            primarySegments: _primarySegments,
            title,
            reason,
            hookText,
            splitTimeline,
            splitParts,
            panelImages,
            ...engagement
          } = row
          const hasSplitParts = Array.isArray(splitParts) && splitParts.length > 0
          manualRangesPayload.push({
            ...engagement,
            start: serialized.start,
            end: serialized.end,
            ...(serialized.primarySegments ? { primarySegments: serialized.primarySegments } : {}),
            ...(title ? { title } : {}),
            ...(reason ? { reason } : {}),
            ...(hookText?.trim() ? { hookText: hookText.trim() } : {}),
            ...(hasSplitParts
              ? { splitParts }
              : splitTimeline?.length
                ? { splitTimeline }
                : {}),
            ...(!hasSplitParts && panelImages && (panelImages.top || panelImages.bottom)
              ? { panelImages }
              : {}),
          })
        }
      }
      const body: JobInput = { ...sourceSettings, ...selectionInput(), url: value.url.trim(), mode, reframe, freeCrop: reframe === "free_crop" ? value.freeCrop ?? DEFAULT_FREE_CROP : null, captions, hookBanner, hookMotion: hookMotionRef.current, normalizeAudio, twoSpeakers, facecam, aspectRatio, captionLanguage, transcriptSource, captionStyle: captions ? captionStyle : null, customHashtags: parsedCustomHashtags, targetDurationSec: value.duration, watermark: watermarkRef.current, sourceWatermark: sourceWatermarkRef.current, outro: outroRef.current, ...(mode === "auto" ? { maxSourceSec: selectedMaxSourceSec(), clipCount: value.clipCount, ...(description.trim() ? { description: description.trim() } : {}) } : { clipCount: manualRangesPayload.length, ranges: manualRangesPayload }) }
      submitJobPayload(dvrWindow ? { ...body, liveStreamId: dvrWindow.id } : body)
    },
  })
  const formValues = useSyncExternalStore((onChange) => { const subscription = form.store.subscribe(onChange); return () => subscription.unsubscribe() }, () => form.state.values, () => form.state.values)
  const [debouncedSourceUrl, setDebouncedSourceUrl] = useState("")
  const rawSourceUrl = primarySource.kind === "url" ? formValues.url.trim() : ""
  const isYoutubeSource = parseSourceUrlFallback(rawSourceUrl).platform === "youtube"
  useEffect(() => {
    if (!rawSourceUrl || !/^https?:\/\//i.test(rawSourceUrl)) {
      setDebouncedSourceUrl("")
      return
    }
    const timer = window.setTimeout(() => setDebouncedSourceUrl(rawSourceUrl), 350)
    return () => window.clearTimeout(timer)
  }, [rawSourceUrl])
  const sourceInfoQuery = useQuery({
    queryKey: ["composer-source-info", debouncedSourceUrl],
    queryFn: ({ signal }) => fetchSourceInfo(debouncedSourceUrl, true, signal),
    enabled: Boolean(debouncedSourceUrl && (isYoutubeSource || (sourceWatermark && sourceWatermark.format !== "custom"))),
    staleTime: 15_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  })
  const activeSourceInfo = debouncedSourceUrl && debouncedSourceUrl === rawSourceUrl ? sourceInfoQuery.data : undefined
  const isLive = activeSourceInfo?.liveStatus === "is_live"
  const dvrWindow = isLive ? activeSourceInfo?.dvrWindow : null
  const checkingLiveSource = isYoutubeSource && (rawSourceUrl !== debouncedSourceUrl || sourceInfoQuery.isFetching)
  const previousLiveId = knownLiveSource?.url === rawSourceUrl ? knownLiveSource?.id : undefined
  const liveStatus = activeSourceInfo?.liveStatus
  const liveSourceBlock = checkingLiveSource ? t.liveChecking
    : liveStatus === "is_upcoming" ? t.liveUpcoming
    : liveStatus === "post_live" || (previousLiveId && (liveStatus === "not_live" || liveStatus === "was_live" || (dvrWindow && previousLiveId !== dvrWindow.id))) ? t.liveEnded
    : isLive && !dvrWindow ? activeSourceInfo?.liveError || t.liveNoDvr
    : previousLiveId && (sourceInfoQuery.isError || !liveStatus) ? t.liveRefreshFailed
    : ""
  const momentDetectionUnavailable = isLive || Boolean(liveSourceBlock)
  useEffect(() => {
    if (isLive && mode !== "manual") setMode("manual")
    if (dvrWindow && knownLiveSource?.url !== rawSourceUrl) {
      setKnownLiveSource({ url: rawSourceUrl, id: dvrWindow.id })
      form.setFieldValue("ranges", [createEmptyClipRange()])
      setManualTouched({})
      setManualSubmitted(false)
      setActiveManualTimeKey(null)
    }
  }, [isLive, mode, rawSourceUrl, dvrWindow, knownLiveSource, form])
  const sourceWatermarkPreview = useMemo(() => {
    if (!sourceWatermark) return { text: "", isPlaceholder: true, platform: null as SourceWatermarkPlatform | null }
    return resolveSourceWatermarkPreviewText(sourceWatermark, activeSourceInfo, rawSourceUrl, {
      channelUrl: t.sourceWatermarkPlaceholderUrl,
      channelName: t.sourceWatermarkPlaceholderName,
      custom: t.sourceWatermarkPlaceholderCustom,
    })
  }, [
    sourceWatermark,
    activeSourceInfo,
    rawSourceUrl,
    t.sourceWatermarkPlaceholderUrl,
    t.sourceWatermarkPlaceholderName,
    t.sourceWatermarkPlaceholderCustom,
  ])
  const sourceWatermarkRef = useRef<SourceWatermarkConfig | null>(null)
  sourceWatermarkRef.current = prepareSourceWatermarkPayload(sourceWatermark, activeSourceInfo, rawSourceUrl)
  const baseMaxSelectable = mode === "auto" && reviewFirst
    ? REVIEW_MAX_SELECTABLE
    : Number.isInteger(formValues.clipCount)
      ? Math.max(1, Math.min(10, formValues.clipCount))
      : 3
  const reviewJob = useQuery({
    queryKey: ["jobs", reviewJobId],
    queryFn: () => api<JobSnapshot>(`/jobs/${reviewJobId}`),
    enabled: !!reviewJobId,
    refetchInterval: (query) => query.state.data && ["done", "failed", "cancelled"].includes(query.state.data.status) ? false : 3000,
    retry: (failureCount, err) => {
      if ((err as Error & { status?: number }).status === 404) return false
      return failureCount < 3
    },
  })
  const reviewJobData = reviewJob.data?.id === reviewJobId ? reviewJob.data : undefined
  const reviewJobActiveClips = useMemo(
    () => reviewJobData?.clips.filter((clip) => !clip.deletedAt) ?? [],
    [reviewJobData],
  )
  const demoClipsAvailable = effectiveDemoClipsRemaining(demoRemainingClips, reviewJobData, queuedMoments.length)
  const maxOutputClips = isDemo ? Math.min(baseMaxSelectable, demoClipsAvailable ?? 3) : baseMaxSelectable
  const maxSelectable = mode === "auto" && reviewFirst ? baseMaxSelectable : maxOutputClips
  const reviewRef = useRef<HTMLDivElement>(null)
  const preview = useQuery({
    queryKey: ["previews", previewId],
    queryFn: () => api<JobPreview>(`/previews/${previewId}`),
    enabled: !!previewId,
    refetchInterval: (query) => query.state.error || ["done", "failed"].includes(query.state.data?.status ?? "") ? false : 2000,
    retry: (failureCount, err) => {
      if ((err as Error & { status?: number }).status === 404) return false
      return failureCount < 3
    },
  })
  const firstReviewedStart = (preview.data?.candidates ?? []).reduce<number | null>((first, candidate) => first === null ? candidate.start : Math.min(first, candidate.start), null)
  const firstManualStart = formValues.ranges
    .map((row) => {
      const start = row.parts[0]?.start ?? row.start
      return dvrWindow ? parseManualDvrTime(start) : parseTimeInput(start)
    })
    .find((start): start is number => start !== null)
  const freeCropLiveId = reframe === "free_crop" || splitScreen.enabled ? dvrWindow?.id : undefined
  const suggestedFrameSec = freeCropLiveId && dvrWindow
    ? (firstManualStart !== undefined && firstManualStart >= dvrWindow.startSec && firstManualStart < dvrWindow.endSec
      ? firstManualStart : Math.max(dvrWindow.startSec, dvrWindow.endSec - 3))
    : firstReviewedStart ?? (mode === "manual" ? firstManualStart : null) ?? (reframe === "free_crop" ? 0 : FRAME_DEFAULT_SEC)
  const freeCrop = reframe === "free_crop" ? formValues.freeCrop ?? DEFAULT_FREE_CROP : null
  const framePreview = useFramePreview({ ...sourceSettings, splitScreen: splitScreen.enabled && !missingGlobalPanel ? splitScreen : null, url: formValues.url, aspectRatio, reframe, freeCrop, liveStreamId: freeCropLiveId, twoSpeakers, facecam }, suggestedFrameSec)
  const cropSourcePreview = useFramePreview({
    url: formValues.url, aspectRatio: "16:9", reframe: "free_crop", liveStreamId: freeCropLiveId, sourcePreview: true, twoSpeakers: false, facecam: false,
  }, framePreview.parsedSec ?? suggestedFrameSec)
  const initializedPreview = useRef<string | null>(draft?.previewId ?? null)
  const clearReviewSessionState = () => {
    setPreviewId(null)
    setReviewJobId(null)
    setSelectedCandidates([])
    setCueRanges([])
    setSelectedCueStart(null)
    setSelectedCueEnd(null)
    setReviewState(null)
    setQueuedMoments([])
    setSubmittingMomentKeys([])
    setPreviewExpired(false)
    initializedPreview.current = null
  }
  const changeReviewFirst = (checked: boolean) => {
    if (isDemo) return
    setReviewFirst(checked)
    if (!checked) clearReviewSessionState()
  }
  const { from, edit: editJobId, job: selectedJobId } = useSearch({ from: "/" })
  const prefillJobId = editJobId ?? from
  const prefillKey = prefillJobId ? `${editJobId ? "edit" : "from"}:${prefillJobId}` : null
  const prefilledKeyRef = useRef<string | null>(null)
  const source = useQuery({ queryKey: ["jobs", prefillJobId], queryFn: () => api<JobSnapshot>(`/jobs/${prefillJobId}`), enabled: !!prefillJobId })
  useEffect(() => {
    if (!prefillKey) {
      prefilledKeyRef.current = null
      userSwitchedWorkspaceRef.current = false
      return
    }
    const job = source.data
    if (!job || job.id !== prefillJobId || prefilledKeyRef.current === prefillKey) return
    prefilledKeyRef.current = prefillKey
    userSwitchedWorkspaceRef.current = false
    if (editJobId) {
      if (job.mode !== "manual" && !isDemo) {
        setReviewFirst(false)
      }
      if (typeof window !== "undefined") {
        window.scrollTo({ top: 0, behavior: "smooth" })
      }
    }
    setPrimary(job.primarySource??{kind:"url",url:job.url}); setSplit(job.splitScreen??defaultSplit); form.setFieldValue("url", job.url)
    setKnownLiveSource(job.liveStreamId ? { url: job.url.trim(), id: job.liveStreamId } : null)
    setMode(job.mode === "manual" ? "manual" : "auto")
    setReframe(job.reframe)
    if (job.reframe === "free_crop") setStageView("layout")
    form.setFieldValue("freeCrop", normalizeFreeCrop(job.freeCrop))
    setAspectRatio(job.aspectRatio ?? "9:16")
    const sourceLimit = job.maxSourceSec ?? null
    if (isDemo) {
      const clamped = sourceLimit === null || sourceLimit > 7200 ? 7200 : sourceLimit
      setMaxSourceChoice(SOURCE_PRESET_SECS.includes(clamped) ? String(clamped) : "custom")
      form.setFieldValue("customMinutes", !SOURCE_PRESET_SECS.includes(clamped) ? String(Math.min(120, Math.max(1, Math.round(clamped / 60)))) : "10")
    } else {
      setMaxSourceChoice(sourceLimit === null ? "full" : SOURCE_PRESET_SECS.includes(sourceLimit) ? String(sourceLimit) : "custom")
      form.setFieldValue("customMinutes", sourceLimit !== null && !SOURCE_PRESET_SECS.includes(sourceLimit) ? String(sourceLimit / 60) : "10")
    }
    setCaptions(job.captions)
    setHookTemplate(parseHookTemplate(job.hookTemplate))
    setHookBanner(Boolean(job.hookBanner))
    setHookMotionPair(parseHookMotion(job.hookMotion))
    setHookDisplayMode(normalizeHookDisplayMode(job.hookDisplayMode, editJobId ? LEGACY_HOOK_DISPLAY_MODE : DEFAULT_HOOK_DISPLAY_MODE))
    setHookOverlayDuration(normalizeHookOverlayDuration(job.hookOverlayDuration))
    setHookOverlayPosition(job.hookOverlayPosition ?? "top")
    setMicroPrompt(normalizeMicroPrompt(job.microPrompt))
    if (isClipGoal(job.clipGoal)) {
      clipGoalTouchedRef.current = true
      setClipGoal(job.clipGoal)
    }
    setNormalizeAudio(job.normalizeAudio ?? true)
    setTwoSpeakers(job.aspectRatio === "9:16" && (job.twoSpeakers ?? false))
    setFacecam(job.aspectRatio === "9:16" && (job.facecam ?? false))
    if (job.clipCount) form.setFieldValue("clipCount", isDemo ? Math.min(3, job.clipCount) : job.clipCount)
    if (job.targetDurationSec) form.setFieldValue("duration", isDemo ? Math.min(60, Math.max(15, job.targetDurationSec)) : job.targetDurationSec)
    else form.setFieldValue("duration", 45)
    setDescription(job.description ?? "")
    setPreviousBrief(null)
    setEnhanceError("")
    setCaptionLanguage(isCaptionLanguage(job.captionLanguage) ? job.captionLanguage : "auto")
    setTranscriptSource(isDemo ? "youtube" : (isTranscriptSource(job.transcriptSource) ? job.transcriptSource : DEFAULT_TRANSCRIPT_SOURCE))
    setCaptionStyle(job.captionStyle ? normalizeCaptionStyle(job.captionStyle) : { ...DEFAULT_CAPTION_STYLE })
    setCustomHashtagsInput(formatCustomHashtagsInput(job.customHashtags))
    watermarkPrefilled.current = true
    const restoredWatermarks = normalizeJobWatermarks(job.watermark).map((wm) =>
      toWatermarkLayer({
        watermarkId: wm.watermarkId,
        text: wm.text,
        x: wm.x,
        y: wm.y,
        scale: wm.scale,
        opacity: wm.opacity,
        ...(wm.chromaKey ? { chromaKey: wm.chromaKey } : {}),
      }),
    )
    setWatermarkLayers(restoredWatermarks)
    setSelectedLayerId(restoredWatermarks[0]?.layerId ?? null)
    setSourceWatermark(normalizeSourceWatermark(job.sourceWatermark, { stripResolved: true }))
    outroPrefilled.current = true
    setOutroId(job.outro?.outroId ?? null)
    setActiveTemplateId(null)
    if (job.ranges?.length) {
      form.setFieldValue(
        "ranges",
        hydrateClipRanges(job.ranges, Boolean(job.liveStreamId)),
      )
    }
    setManualTouched({})
    setManualSubmitted(false)
    setActiveManualTimeKey(null)
    setCombineRangesError("")
    setManualMergeHistory({})
  }, [prefillKey, prefillJobId, editJobId, isDemo, source.data, form])
  const outroDefaults = useOutroDefault()
  const outros = useOutroLibrary()
  const chosenOutro = outros.data?.find((item) => item.id === outroId)
  const outroRef = useRef<{ outroId: string } | null>(null)
  outroRef.current = chosenOutro ? { outroId: chosenOutro.id } : null
  const outroPrefilled = useRef(!prefillJobId && draft?.outroId !== undefined)
  const defaultsAppliedInRenderRef = useRef(false)
  const pendingInitialHydrationCommitRef = useRef(false)
  const skipNextDraftSaveRef = useRef(false)
  useEffect(() => {
    if (prefillJobId || outroPrefilled.current || !outroDefaults.isSuccess || !outros.isSuccess) return
    outroPrefilled.current = true
    const saved = outroDefaults.data.default
    if (!saved || !outros.data.some((item) => item.id === saved.outroId)) return
    defaultsAppliedInRenderRef.current = true
    if (outroId === null) pendingInitialHydrationCommitRef.current = true
    appliedBaselineRef.current = null
    setOutroId((current) => current ?? saved.outroId)
  }, [prefillJobId, outroId, outroDefaults.isSuccess, outroDefaults.data, outros.isSuccess, outros.data])
  useEffect(() => {
    if (outroId && outros.isSuccess && !outros.data.some((item) => item.id === outroId)) setOutroId(outros.data[0]?.id ?? null)
  }, [outroId, outros.isSuccess, outros.data])
  const watermarkDefaults = useWatermarkDefault()
  const watermarks = useQuery({ queryKey: watermarkKey, queryFn: () => api<Watermark[]>("/watermarks") })
  const { watermarkMap, missingText } = useLayerAssets(watermarkLayers, watermarks.data)
  const watermarkEnabled = watermarkLayers.length > 0
  const activeSelectedLayer = watermarkLayers.find((layer) => layer.layerId === selectedLayerId) ?? watermarkLayers[0] ?? null
  const activeSelectedLayerIndex = activeSelectedLayer ? watermarkLayers.findIndex((layer) => layer.layerId === activeSelectedLayer.layerId) : -1
  const selectedWatermark = activeSelectedLayer ? watermarkMap.get(activeSelectedLayer.watermarkId) : undefined
  const selectedWatermarkIsVideo = isVideoWatermark(selectedWatermark)
  const appliedWatermarkLayers = useMemo(
    () =>
      watermarkLayers.flatMap((layer) => {
        const watermark = watermarkMap.get(layer.watermarkId)
        if (!watermark) return []
        const normalized = isVideoWatermark(watermark)
          ? clampWatermark(layer)
          : clampWatermark({
              watermarkId: layer.watermarkId,
              text: layer.text,
              x: layer.x,
              y: layer.y,
              scale: layer.scale,
              opacity: layer.opacity,
            })
        return [{ layer: { ...normalized, layerId: layer.layerId }, watermark }]
      }),
    [watermarkLayers, watermarkMap],
  )
  const serializedWatermark = useMemo(
    () => serializeWatermarkList(appliedWatermarkLayers.map(({ layer }) => stripLayerId(layer))),
    [appliedWatermarkLayers],
  )
  const hasSavedWatermarkDefault = (watermarkDefaults.data?.defaults.length ?? 0) > 0
  const activeChromaKey: WatermarkChromaKey = activeSelectedLayer?.chromaKey ? clampChromaKey(activeSelectedLayer.chromaKey) : DEFAULT_CHROMA_KEY
  const updateWatermarkLayer = (layerId: string, updater: (layer: WatermarkLayer) => WatermarkSettings) => {
    watermarkPrefilled.current = true
    setWatermarkLayers((current) =>
      current.map((layer) => (layer.layerId === layerId ? { ...clampWatermark(updater(layer)), layerId: layer.layerId } : layer)),
    )
  }
  const updateChromaKey = (patch: Partial<WatermarkChromaKey>) => {
    if (!activeSelectedLayer) return
    updateWatermarkLayer(activeSelectedLayer.layerId, (layer) => {
      const base = layer.chromaKey ? clampChromaKey(layer.chromaKey) : DEFAULT_CHROMA_KEY
      return { ...stripLayerId(layer), chromaKey: clampChromaKey({ ...base, ...patch }) }
    })
  }
  const toggleWatermarkEnabled = (checked: boolean) => {
    watermarkPrefilled.current = true
    setWatermarkError("")
    if (!checked) {
      setWatermarkLayers([])
      setSelectedLayerId(null)
      return
    }
    const validDefaults = (watermarkDefaults.data?.defaults ?? []).filter((settings) => settings.text || watermarkMap.has(settings.watermarkId))
    if (validDefaults.length > 0) {
      const restored = validDefaults.map((settings) => toWatermarkLayer(settings))
      setWatermarkLayers(restored)
      setSelectedLayerId(restored[0]?.layerId ?? null)
      return
    }
    const initial = toWatermarkLayer(defaultWatermarkSettings(watermarks.data?.[0]?.id ?? "", 0))
    setWatermarkLayers([initial])
    setSelectedLayerId(initial.layerId)
  }
  const moveWatermarkLayer = (layerId: string, direction: -1 | 1) => {
    watermarkPrefilled.current = true
    setWatermarkLayers((current) => {
      const index = current.findIndex((layer) => layer.layerId === layerId)
      const target = index + direction
      if (index < 0 || target < 0 || target >= current.length) return current
      const next = [...current]
      const [moved] = next.splice(index, 1)
      next.splice(target, 0, moved)
      return next
    })
  }
  const removeWatermarkLayer = (layerId: string) => {
    watermarkPrefilled.current = true
    setWatermarkLayers((current) => {
      const index = current.findIndex((layer) => layer.layerId === layerId)
      if (index < 0) return current
      const next = current.filter((layer) => layer.layerId !== layerId)
      setSelectedLayerId((prev) => {
        if (prev && prev !== layerId && next.some((layer) => layer.layerId === prev)) return prev
        return next[Math.min(index, next.length - 1)]?.layerId ?? null
      })
      return next
    })
  }
  const handleWatermarkAssetDeleted = (deletedId: string) => {
    const fallbackAsset = watermarks.data?.find((item) => item.id !== deletedId)
    setWatermarkLayers((current) => {
      if (current.length === 1 && current[0].watermarkId === deletedId && fallbackAsset) {
        const only = current[0]
        const swapped: WatermarkLayer = {
          ...clampWatermark({
            ...stripLayerId(only),
            watermarkId: fallbackAsset.id,
            ...(isVideoWatermark(fallbackAsset) ? {} : { chromaKey: undefined }),
          }),
          layerId: only.layerId,
        }
        return [swapped]
      }
      const next = current.filter((layer) => layer.watermarkId !== deletedId)
      if (next.length !== current.length) {
        setSelectedLayerId((prev) => (prev && next.some((layer) => layer.layerId === prev) ? prev : (next[0]?.layerId ?? null)))
      }
      return next
    })
  }
  const layerTools = useLayerTools(watermarkLayers, activeSelectedLayer, (next, selected) => {
    watermarkPrefilled.current = true
    setWatermarkLayers(next)
    setSelectedLayerId(selected)
  }, handleWatermarkAssetDeleted, aspectRatio, missingText)
  const watermarkRef = useRef<WatermarkDefaultValue>(serializedWatermark)
  watermarkRef.current = serializedWatermark
  const watermarkPrefilled = useRef(!prefillJobId && draft?.watermarks !== undefined)
  useEffect(() => {
    if (prefillJobId || watermarkPrefilled.current || !watermarkDefaults.isSuccess || !watermarks.isSuccess) return
    watermarkPrefilled.current = true
    const validDefaults = watermarkDefaults.data.defaults.filter((settings) =>
      settings.text || watermarks.data.some((item) => item.id === settings.watermarkId),
    )
    if (validDefaults.length === 0) return
    defaultsAppliedInRenderRef.current = true
    if (watermarkLayers.length === 0) pendingInitialHydrationCommitRef.current = true
    appliedBaselineRef.current = null
    setWatermarkLayers((current) => {
      if (current.length > 0) return current
      const restored = validDefaults.map((settings) => toWatermarkLayer(settings))
      setSelectedLayerId(restored[0]?.layerId ?? null)
      return restored
    })
  }, [prefillJobId, watermarkLayers.length, watermarkDefaults.isSuccess, watermarkDefaults.data, watermarks.isSuccess, watermarks.data])
  useEffect(() => {
    if (!watermarks.isSuccess) return
    const library = watermarks.data
    const libraryIds = new Set(library.map((item) => item.id))
    const fallbackAsset = library[0]
    setWatermarkLayers((current) => {
      if (current.length === 0) return current
      // Bind empty placeholder layer once an asset is available in the library.
      if (current.length === 1 && current[0].watermarkId === "") {
        if (!fallbackAsset) return current
        return [{ ...current[0], watermarkId: fallbackAsset.id }]
      }
      const hasMissing = current.some((layer) => !layer.text && layer.watermarkId !== "" && !libraryIds.has(layer.watermarkId))
      if (!hasMissing) return current
      if (current.length === 1 && fallbackAsset) {
        const only = current[0]
        return [
          {
            ...clampWatermark({
              ...stripLayerId(only),
              watermarkId: fallbackAsset.id,
              ...(isVideoWatermark(fallbackAsset) ? {} : { chromaKey: undefined }),
            }),
            layerId: only.layerId,
          },
        ]
      }
      const next = current.filter((layer) => layer.text || layer.watermarkId === "" || libraryIds.has(layer.watermarkId))
      setSelectedLayerId((prev) => (prev && next.some((layer) => layer.layerId === prev) ? prev : (next[0]?.layerId ?? null)))
      return next
    })
  }, [watermarks.isSuccess, watermarks.data])
  const saveWatermarkDefault = useSaveWatermarkDefault()
  const persistWatermarkDefault = (payload: WatermarkDefaultValue) => {
    saveWatermarkDefault.mutate(payload, {
      onSuccess: () => setWatermarkError(""),
      onError: () => setWatermarkError(t.watermarkSaveFailed),
    })
  }
  const workspaceTemplates = useWorkspaceTemplates()
  const {
    workspacesById,
    activeWorkspaceId,
    activeWorkspace,
    activeWorkspaceUuidOrNull,
    isPending: workspacesPending,
    hydrated: workspacesHydrated,
    registerPresetGetter,
  } = useWorkspaces()
  const initialPresetResolvedRef = useRef(false)
  const appliedBaselineRef = useRef<WorkspaceTemplateSettings | null>(null)
  const lastWorkspaceIdRef = useRef<string | null>(null)
  const userSwitchedWorkspaceRef = useRef(false)
  const currentTemplateSettings = useMemo<WorkspaceTemplateSettings>(() => {
    const parsedMaxSource =
      maxSourceChoice === "full"
        ? null
        : maxSourceChoice === "custom"
          ? (/^\d+$/.test(formValues.customMinutes) ? Number(formValues.customMinutes) * 60 : null)
          : Number(maxSourceChoice)
    return {
      mode,
      reviewFirst,
      clipCount: Number.isFinite(formValues.clipCount) ? formValues.clipCount : 3,
      targetDurationSec: Number.isFinite(formValues.duration) ? formValues.duration : 45,
      maxSourceSec: parsedMaxSource,
      aspectRatio,
      reframe,
      freeCrop,
      twoSpeakers,
      facecam,
      splitScreen: aspectRatio === "9:16" && (splitScreen.enabled || splitScreen.clips.length > 0) ? splitScreen : null,
      captions,
      captionStyle: captions ? captionStyle : null,
      captionLanguage,
      transcriptSource,
      hookBanner,
      hookTemplate,
      hookMotion: hookMotionPair,
      hookDisplayMode,
      hookOverlayDuration,
      ...(microPrompt ? { microPrompt } : {}),
      normalizeAudio,
      watermarks: appliedWatermarkLayers.map(({ layer }) => stripLayerId(layer)),
      sourceWatermark: normalizeSourceWatermark(sourceWatermark, { stripResolved: true }),
      outroId: chosenOutro?.id ?? null,
      customHashtags: parsedCustomHashtags,
      description,
    }
  }, [
    mode,
    reviewFirst,
    formValues.clipCount,
    formValues.duration,
    formValues.customMinutes,
    maxSourceChoice,
    aspectRatio,
    reframe,
    freeCrop,
    twoSpeakers,
    facecam,
    splitScreen,
    captions,
    captionStyle,
    captionLanguage,
    transcriptSource,
    hookBanner,
    hookTemplate,
    hookMotionPair,
    hookDisplayMode,
    hookOverlayDuration,
    microPrompt,
    normalizeAudio,
    appliedWatermarkLayers,
    sourceWatermark,
    chosenOutro?.id,
    parsedCustomHashtags,
    description,
  ])
  const currentTemplateSettingsRef = useRef<WorkspaceTemplateSettings>(currentTemplateSettings)
  currentTemplateSettingsRef.current = currentTemplateSettings
  useEffect(
    () => registerPresetGetter(() => currentTemplateSettingsRef.current),
    [registerPresetGetter],
  )
  const resolveSubmitWorkspaceId = (): string | null | undefined => {
    if (editJobId) return undefined
    if (from && !userSwitchedWorkspaceRef.current && source.data) {
      return source.data.workspaceId ?? null
    }
    return activeWorkspaceUuidOrNull
  }
  const selectionInput = (): ClipSelectionInput => {
    const workspaceId = resolveSubmitWorkspaceId()
    const workspace = workspaceId ? workspacesById.get(workspaceId) : undefined
    const { niche, brandVoice, channelHandle } = workspace?.captionContext ?? workspace?.preset ?? {}
    return {
      workspaceId, clipGoal, niche, brandVoice, channelHandle,
      hookDisplayMode, hookOverlayDuration, hookOverlayPosition, microPrompt,
      youtubeCategoryId: extractWorkspaceEngagement(workspace).youtubeCategoryId,
    }
  }
  const applyPresetSettings = (
    settings: WorkspacePreset,
    opts?: {
      label?: string
      silent?: boolean
      source?: "template" | "workspace"
      templateId?: string | null
    },
  ) => {
    const watermarkIds = watermarks.isSuccess ? new Set(watermarks.data.map((item) => item.id)) : undefined
    const outroIds = outros.isSuccess ? new Set(outros.data.map((item) => item.id)) : undefined
    const resolved = resolveTemplateForWorkspace(settings, {
      isDemo,
      maxTargetDurationSec,
      maxCustomMinutes,
      watermarkIds,
      outroIds,
    })
    const next = resolved.settings
    if (next.mode !== mode) {
      setManualSubmitted(false)
      setActiveManualTimeKey(null)
    }
    setMode(next.mode)
    setReviewFirst(next.reviewFirst)
    if (!next.reviewFirst) {
      clearReviewSessionState()
    }
    form.setFieldValue("clipCount", next.clipCount)
    form.setFieldValue("duration", next.targetDurationSec)
    setMaxSourceChoice(resolved.maxSourceChoice)
    form.setFieldValue("customMinutes", resolved.customMinutes)
    setAspectRatio(next.aspectRatio)
    setReframe(next.reframe)
    if (next.reframe === "free_crop") setStageView("layout")
    form.setFieldValue("freeCrop", normalizeFreeCrop(next.freeCrop))
    setTwoSpeakers(next.twoSpeakers)
    setFacecam(next.facecam)
    setSplit(resolved.splitScreen)
    setCaptions(next.captions)
    setCaptionStyle(next.captionStyle ? normalizeCaptionStyle(next.captionStyle) : { ...DEFAULT_CAPTION_STYLE })
    setCaptionLanguage(next.captionLanguage)
    setTranscriptSource(next.transcriptSource)
    setHookBanner(next.hookBanner)
    setHookTemplate(next.hookTemplate)
    setHookMotionPair(parseHookMotion(next.hookMotion))
    if (next.hookDisplayMode) setHookDisplayMode(normalizeHookDisplayMode(next.hookDisplayMode, DEFAULT_HOOK_DISPLAY_MODE))
    if (next.hookOverlayDuration !== undefined) setHookOverlayDuration(normalizeHookOverlayDuration(next.hookOverlayDuration))
    setMicroPrompt(normalizeMicroPrompt(next.microPrompt))
    setNormalizeAudio(next.normalizeAudio)
    watermarkPrefilled.current = true
    const restoredLayers = next.watermarks.map((wm) => toWatermarkLayer(wm))
    setWatermarkLayers(restoredLayers)
    setSelectedLayerId(restoredLayers[0]?.layerId ?? null)
    setSourceWatermark(normalizeSourceWatermark(next.sourceWatermark, { stripResolved: true }))
    outroPrefilled.current = true
    setOutroId(next.outroId)
    setCustomHashtagsInput(formatCustomHashtagsInput(next.customHashtags))
    setDescription(next.description)
    setPreviousBrief(null)
    setEnhanceError("")
    setActiveTemplateId(opts?.source === "template" ? (opts.templateId ?? null) : null)
    appliedBaselineRef.current = canonicalizeTemplateSettings(next)
    if (!opts?.silent && opts?.label) {
      const skipped = resolved.skippedWatermarks + (resolved.skippedOutro ? 1 : 0)
      if (opts.source === "workspace") {
        if (skipped > 0) {
          toast.success(
            t.workspaces.presetAppliedSkippedToast
              .replace("{name}", opts.label)
              .replace("{skipped}", String(skipped)),
          )
        } else {
          toast.success(t.workspaces.presetAppliedToast.replace("{name}", opts.label))
        }
      } else if (skipped > 0) {
        toast.success(
          t.workspaceTemplateAppliedSkipped
            .replace("{name}", opts.label)
            .replace("{skipped}", String(skipped)),
        )
      } else {
        toast.success(t.workspaceTemplateApplied.replace("{name}", opts.label))
      }
    }
  }
  const applyWorkspaceTemplate = (template: WorkspaceTemplate, opts?: { silent?: boolean }) => {
    applyPresetSettings(template.settings, {
      label: template.name,
      silent: opts?.silent,
      source: "template",
      templateId: template.id,
    })
  }
  useEffect(() => {
    if (initialPresetResolvedRef.current) return
    if (!workspacesHydrated || workspacesPending) return
    if (workspaceTemplates.isPending || watermarks.isPending || outros.isPending) return
    if (watermarkDefaults.isPending || outroDefaults.isPending) return
    initialPresetResolvedRef.current = true
    lastWorkspaceIdRef.current = activeWorkspaceId
    if (from || editJobId || draft) return
    if (activeWorkspace?.preset) {
      pendingInitialHydrationCommitRef.current = true
      applyPresetSettings(activeWorkspace.preset, { silent: true, source: "workspace" })
      if (workspaceEngagement.hookDisplayMode) setHookDisplayMode(workspaceEngagement.hookDisplayMode)
      if (workspaceEngagement.hookOverlayDuration !== undefined) {
        setHookOverlayDuration(workspaceEngagement.hookOverlayDuration)
      }
      if (workspaceEngagement.microPrompt) setMicroPrompt(workspaceEngagement.microPrompt)
      return
    }
    if (workspaceEngagement.hookDisplayMode) setHookDisplayMode(workspaceEngagement.hookDisplayMode)
    if (workspaceEngagement.hookOverlayDuration !== undefined) {
      setHookOverlayDuration(workspaceEngagement.hookOverlayDuration)
    }
    if (workspaceEngagement.microPrompt) setMicroPrompt(workspaceEngagement.microPrompt)
    const defaultTpl = workspaceTemplates.data?.find((item) => item.isDefault)
    if (defaultTpl) {
      pendingInitialHydrationCommitRef.current = true
      applyWorkspaceTemplate(defaultTpl, { silent: true })
    }
  }, [
    workspacesHydrated,
    workspacesPending,
    workspaceTemplates.isPending,
    workspaceTemplates.data,
    watermarks.isPending,
    outros.isPending,
    watermarkDefaults.isPending,
    outroDefaults.isPending,
    activeWorkspaceId,
    activeWorkspace,
    from,
    editJobId,
    draft,
  ])
  // Capture baseline after initial user-default prefills commit when no preset applied it directly.
  useEffect(() => {
    if (defaultsAppliedInRenderRef.current) {
      defaultsAppliedInRenderRef.current = false
      return
    }
    if (!initialPresetResolvedRef.current || appliedBaselineRef.current) return
    appliedBaselineRef.current = canonicalizeTemplateSettings(currentTemplateSettings)
  }, [currentTemplateSettings, workspacesHydrated, workspacesPending, workspaceTemplates.isPending, watermarkDefaults.isPending, outroDefaults.isPending])
  const workspaceDefaultGoal: ClipGoal =
    activeWorkspace?.captionContext?.defaultClipGoal ??
    activeWorkspace?.preset?.defaultClipGoal ??
    "reach"
  const workspaceEngagement = useMemo(
    () => extractWorkspaceEngagement(activeWorkspace),
    [activeWorkspace],
  )
  const microPromptPreviewText = useMemo(() => {
    if (!microPrompt?.enabled) return null
    const ctx = activeWorkspace?.captionContext ?? activeWorkspace?.preset
    return resolveMicroPromptText(microPrompt, language === "id" ? "id" : "en", {
      niche: ctx?.niche,
      channelHandle: ctx?.channelHandle,
    })
  }, [microPrompt, activeWorkspace, language])
  useEffect(() => {
    if (!workspacesHydrated || workspacesPending) return
    if (from || editJobId || clipGoalTouchedRef.current) return
    setClipGoal(workspaceDefaultGoal)
  }, [workspacesHydrated, workspacesPending, workspaceDefaultGoal, from, editJobId])
  useEffect(() => {
    if (!initialPresetResolvedRef.current) return
    if (lastWorkspaceIdRef.current === activeWorkspaceId) return
    lastWorkspaceIdRef.current = activeWorkspaceId
    userSwitchedWorkspaceRef.current = true
    const target = workspacesById.get(activeWorkspaceId)
    const targetGoal =
      target?.captionContext?.defaultClipGoal ??
      target?.preset?.defaultClipGoal ??
      "reach"
    clipGoalTouchedRef.current = false
    setClipGoal(targetGoal)
    const targetEngagement = extractWorkspaceEngagement(target)
    setHookDisplayMode(targetEngagement.hookDisplayMode ?? DEFAULT_HOOK_DISPLAY_MODE)
    setHookOverlayDuration(normalizeHookOverlayDuration(targetEngagement.hookOverlayDuration))
    setMicroPrompt(targetEngagement.microPrompt)
    if (!target?.preset) return
    const modified = appliedBaselineRef.current
      ? !areTemplateSettingsEqual(currentTemplateSettingsRef.current, appliedBaselineRef.current)
      : false
    const protectedMode = Boolean(editJobId || from) || modified
    if (protectedMode) {
      const presetToApply = target.preset
      const targetName = target.name
      toast(t.workspaces.switchedKeptSettingsToast.replace("{name}", targetName), {
        action: {
          label: t.workspaces.applyPresetAction,
          onClick: () =>
            applyPresetSettings(presetToApply, {
              label: targetName,
              source: "workspace",
            }),
        },
      })
      return
    }
    applyPresetSettings(target.preset, { label: target.name, source: "workspace" })
  }, [activeWorkspaceId, workspacesById, editJobId, from, t.workspaces])
  const saveWorkspacePreset = useMutation({
    mutationFn: ({ id, preset }: { id: string; preset: WorkspacePreset }) =>
      updateWorkspace(id, { preset }),
    onSuccess: (updated) => {
      void client.invalidateQueries({ queryKey: workspacesKey })
      appliedBaselineRef.current = canonicalizeTemplateSettings(currentTemplateSettingsRef.current)
      toast.success(t.workspaces.presetSavedToast.replace("{name}", updated.name))
    },
    onError: () => {
      toast.error(t.workspaces.presetSaveError)
    },
  })
  const activeWorkspacePresetMatches = useMemo(
    () =>
      activeWorkspace?.preset
        ? areTemplateSettingsEqual(currentTemplateSettings, activeWorkspace.preset)
        : false,
    [activeWorkspace, currentTemplateSettings],
  )
  const jobs = useQuery({ queryKey: ["jobs"], queryFn: () => api<Job[]>("/jobs"), refetchInterval: 5000 })
  const selectedJob = useQuery({ queryKey: ["jobs", selectedJobId], queryFn: () => api<JobSnapshot>(`/jobs/${selectedJobId}`), enabled: !!selectedJobId, refetchInterval: (query) => query.state.data && ["done", "failed", "cancelled"].includes(query.state.data.status) ? false : 3000 })
  useEffect(() => {
    if (preview.error && (preview.error as Error & { status?: number }).status === 404) {
      setPreviewExpired(true)
      setPreviewId(null)
      setReviewJobId(null)
      setQueuedMoments([])
      setSubmittingMomentKeys([])
    }
  }, [preview.error])
  useEffect(() => {
    if (reviewJob.error && (reviewJob.error as Error & { status?: number }).status === 404) {
      setReviewJobId(null)
      setQueuedMoments([])
    }
  }, [reviewJob.error])
  useEffect(() => {
    if (reviewJobData?.status === "cancelled") {
      setQueuedMoments((current) => (current.length ? [] : current))
    }
    if (isDemo && reviewJobData?.status === "done") {
      void client.invalidateQueries({ queryKey: ["auth", "me"] })
    }
  }, [reviewJobData?.status, isDemo, client])
  const draftWatermarks = useMemo(
    () =>
      watermarks.isSuccess
        ? appliedWatermarkLayers.map(({ layer }) => stripLayerId(layer))
        : watermarkLayers
            .filter((layer) => layer.watermarkId !== "")
            .map((layer) => clampWatermark(stripLayerId(layer))),
    [watermarks.isSuccess, appliedWatermarkLayers, watermarkLayers],
  )
  const draftOutroId = outros.isSuccess ? (chosenOutro?.id ?? null) : outroId
  useEffect(() => {
    if (editJobId) return
    if (skipNextDraftSaveRef.current) {
      skipNextDraftSaveRef.current = false
      return
    }
    if (from && prefilledKeyRef.current !== prefillKey && source.isPending) return
    if (pendingInitialHydrationCommitRef.current) {
      pendingInitialHydrationCommitRef.current = false
      return
    }
    if (!draft && !from && !initialPresetResolvedRef.current) return
    const watermarkReady =
      watermarkPrefilled.current ||
      (!prefillJobId && initialPresetResolvedRef.current && !watermarks.isPending && !watermarkDefaults.isPending)
    const outroReady =
      outroPrefilled.current ||
      (!prefillJobId && initialPresetResolvedRef.current && !outros.isPending && !outroDefaults.isPending)
    saveReviewDraft({
      primarySource,
      splitScreen,
      url: formValues.url,
      liveStreamId: previousLiveId,
      mode,
      reframe,
      freeCrop,
      captions,
      hookBanner,
      hookTemplate,
      hookMotion: hookMotionPair,
      hookDisplayMode,
      hookOverlayDuration,
      hookOverlayPosition,
      ...(microPrompt ? { microPrompt } : {}),
      clipGoal,
      normalizeAudio,
      twoSpeakers,
      facecam,
      aspectRatio,
      maxSourceSec:
        maxSourceChoice === "full"
          ? null
          : maxSourceChoice === "custom"
            ? Number(formValues.customMinutes) * 60
            : Number(maxSourceChoice),
      clipCount: formValues.clipCount,
      duration: formValues.duration,
      description,
      captionLanguage,
      transcriptSource,
      captionStyle,
      ...(watermarkReady ? { watermarks: draftWatermarks } : {}),
      sourceWatermark,
      ...(outroReady ? { outroId: draftOutroId } : {}),
      activeTemplateId,
      customHashtags: customHashtagsInput,
      ranges: formValues.ranges,
      ...(Object.keys(manualMergeHistory).length > 0 ? { manualMergeHistory } : {}),
      reviewFirst,
      previewId: reviewFirst ? previewId : null,
      reviewJobId: reviewFirst ? reviewJobId : null,
      selectedCandidates: reviewFirst ? selectedCandidates : [],
      cueRanges: reviewFirst ? cueRanges : [],
      selectedCueStart: reviewFirst ? selectedCueStart : null,
      selectedCueEnd: reviewFirst ? selectedCueEnd : null,
      reviewState: reviewFirst ? reviewState : null,
    })
  }, [
    hookTemplate,
    hookMotionPair,
    hookDisplayMode,
    hookOverlayDuration,
    hookOverlayPosition,
    microPrompt,
    clipGoal,
    primarySource,
    splitScreen,
    formValues.url,
    formValues.customMinutes,
    formValues.clipCount,
    formValues.duration,
    formValues.ranges,
    manualMergeHistory,
    mode,
    reframe,
    freeCrop,
    captions,
    hookBanner,
    normalizeAudio,
    twoSpeakers,
    facecam,
    aspectRatio,
    maxSourceChoice,
    description,
    captionLanguage,
    transcriptSource,
    captionStyle,
    draftWatermarks,
    sourceWatermark,
    draftOutroId,
    activeTemplateId,
    customHashtagsInput,
    reviewFirst,
    previewId,
    reviewJobId,
    selectedCandidates,
    cueRanges,
    selectedCueStart,
    selectedCueEnd,
    reviewState,
    previousLiveId,
    editJobId,
    from,
    prefillJobId,
    prefillKey,
    source.isPending,
    draft,
    workspacesHydrated,
    workspacesPending,
    workspaceTemplates.isPending,
    watermarks.isPending,
    watermarkDefaults.isPending,
    outros.isPending,
    outroDefaults.isPending,
  ])
  const hasTerminalJob = jobs.data?.some((job) => ["done", "failed", "cancelled"].includes(job.status)) ?? false
  const activeJobs = jobs.data?.filter((job) => ["queued", "running"].includes(job.status)) ?? []
  const visibleActiveJobs = activeJobs.filter((job) => matchesWorkspaceFilter(job.workspaceId, activeWorkspaceId))
  useEffect(() => { if (hasTerminalJob) { void client.invalidateQueries({ queryKey: ["system", "llm-status"] }); void client.invalidateQueries({ queryKey: ["clips", "recent"] }) } }, [hasTerminalJob, client])
  const createPreview = useMutation({
    mutationFn: (body: import("@/lib/api").PreviewInput) => api<{ id: string }>("/previews", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: ({ id }) => {
      setPreviewExpired(false)
      setReviewJobId(null)
      setQueuedMoments([])
      setSubmittingMomentKeys([])
      setSelectedCandidates([])
      setCueRanges([])
      setSelectedCueStart(null)
      setSelectedCueEnd(null)
      setReviewState(null)
      initializedPreview.current = null
      setPreviewId(id)
      void client.invalidateQueries({ queryKey: ["auth", "me"] })
    },
    onError: (e: Error) => {
      const err = e as Partial<ApiError>
      setPreviewId(null)
      setError(err.serverMessage || t.apiError)
    },
  })
  const [pendingEditBody, setPendingEditBody] = useState<JobInput | null>(null)
  const isEditing = !!editJobId
  const editingJob = editJobId
    ? (source.data?.id === editJobId ? source.data : (selectedJob.data?.id === editJobId ? selectedJob.data : undefined))
    : undefined
  const editingActiveClipsCount = useMemo(
    () => editingJob?.clips.filter((clip) => !clip.deletedAt).length ?? 0,
    [editingJob],
  )
  const updateJob = useMutation({
    mutationFn: ({ id, body, existingClips }: { id: string; body: JobInput; existingClips: "replace" | "keep" }) =>
      api<JobSnapshot>(`/jobs/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ ...body, existingClips }),
      }),
    onSuccess: (updated) => {
      skipNextDraftSaveRef.current = true
      clearReviewDraft()
      setManualTouched({})
      setManualSubmitted(false)
      setActiveManualTimeKey(null)
      setPendingEditBody(null)
      client.setQueryData(["jobs", updated.id], updated)
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["jobs", updated.id] })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      void client.invalidateQueries({ queryKey: ["auth", "me"] })
      void client.invalidateQueries({ queryKey: briefHistoryKey })
      toast.success(t.jobUpdated)
      void navigate({ to: "/", search: { job: updated.id } })
    },
    onError: (e: Error) => {
      const err = e as Partial<ApiError>
      setPendingEditBody(null)
      setError(err.status === 401 ? t.error : (err.serverMessage || t.apiError))
    },
  })
  const submitJobPayload = (body: JobInput) => {
    if (editJobId) {
      if (editingActiveClipsCount > 0) {
        setPendingEditBody(body)
        return
      }
      updateJob.mutate({ id: editJobId, body, existingClips: "replace" })
      return
    }
    create.mutate(body)
  }
  const create = useMutation({
    mutationFn: (body: JobInput) => api<Job>("/jobs", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: (job) => {
      skipNextDraftSaveRef.current = true
      clearReviewDraft()
      setManualTouched({})
      setManualSubmitted(false)
      setActiveManualTimeKey(null)
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      void client.invalidateQueries({ queryKey: ["auth", "me"] })
      void client.invalidateQueries({ queryKey: briefHistoryKey })
      void navigate({ to: "/", search: (previous) => ({ ...previous, job: job.id }) })
    },
    onError: (e: Error) => {
      const err = e as Partial<ApiError>
      setError(err.status === 401 ? t.error : (err.serverMessage || t.apiError))
    },
  })
  const buildManualJobInput = (ranges: RangePayload[]): JobInput => {
    return {
    ...sourceSettings,
    ...selectionInput(),
    url: formValues.url.trim(),
    mode: "manual",
    ranges,
    clipCount: ranges.length,
    targetDurationSec: formValues.duration,
    reframe,
    freeCrop,
    captions,
    hookBanner,
    hookMotion: hookMotionPair,
    normalizeAudio,
    twoSpeakers,
    facecam,
    aspectRatio,
    captionLanguage,
    transcriptSource,
    captionStyle: captions ? captionStyle : null,
    customHashtags: parsedCustomHashtags,
    watermark: watermarkRef.current,
    sourceWatermark: sourceWatermarkRef.current,
    outro: outroRef.current,
    ...(description.trim() ? { description: description.trim() } : {}),
    }
  }
  const appendOrCreateReviewJob = useMutation({
    mutationFn: async ({
      ranges,
      targetJobId,
    }: {
      ranges: RangePayload[]
      keys: string[]
      targetJobId: string | null
    }) => {
      if (missingText) throw new Error(t.textLayer.missing)
      const body = buildManualJobInput(ranges)
      if (body.sourceWatermark?.format === "custom" && !body.sourceWatermark.text?.trim()) {
        throw new Error(t.sourceWatermarkCustomRequired)
      }
      if (targetJobId) {
        try {
          const updated = await api<JobSnapshot>(`/jobs/${targetJobId}`, {
            method: "PATCH",
            body: JSON.stringify({ ...body, existingClips: "keep" }),
          })
          return { job: updated, appended: true as const }
        } catch (e) {
          const err = e as Partial<ApiError>
          if (err.status !== 404) throw e
        }
      }
      const created = await api<Job>("/jobs", {
        method: "POST",
        body: JSON.stringify(body),
      })
      return { job: created, appended: false as const }
    },
    onMutate: ({ keys }) => {
      setSubmittingMomentKeys((current) => Array.from(new Set([...current, ...keys])))
    },
    onSuccess: ({ job, appended }) => {
      setReviewJobId(job.id)
      if (appended) {
        client.setQueryData(["jobs", job.id], job)
      }
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["jobs", job.id] })
      void client.invalidateQueries({ queryKey: workspacesKey })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      void client.invalidateQueries({ queryKey: ["auth", "me"] })
      void client.invalidateQueries({ queryKey: briefHistoryKey })
      if (appended) {
        toast.success(t.momentAppendedToast)
      }
      void navigate({
        to: "/",
        search: (previous) => ({ ...previous, job: job.id }),
        resetScroll: false,
      })
    },
    onError: (e: Error, variables) => {
      const err = e as Partial<ApiError>
      if (!variables.targetJobId) {
        setQueuedMoments([])
      }
      const message = err.status === 401 ? t.error : (err.serverMessage || t.apiError)
      setError(message)
      toast.error(message)
    },
    onSettled: (_data, _error, variables) => {
      autoDispatchingRef.current = false
      const keySet = new Set(variables.keys)
      setSubmittingMomentKeys((current) => current.filter((key) => !keySet.has(key)))
    },
  })
  const manualValidationOptions = {
    dvrWindow,
    isDemo,
    demoMaxDurationSec: DEMO_LIMITS.maxRangeDurationSec,
    demoMaxSourceSec: DEMO_LIMITS.maxSourceSec,
    sourceDurationSec: manualSourceDurationSec,
    maxParts: MAX_SEGMENTS,
    maxStitchedSec: MANUAL_MAX_STITCHED_SEC,
  }
  const [manualPreviewRowId, setManualPreviewRowId] = useState<string | null>(null)
  const manualPreviewTriggerRef = useRef<HTMLButtonElement>(null)
  const manualYoutubeVideoId = primarySource.kind === "url" && !dvrWindow ? getYouTubeVideoId(formValues.url) : null
  const manualRows = mode === "manual" ? formValues.ranges.map((rangeRow, index) => {
    const parts = rangeRow.parts.length ? rangeRow.parts : [{ id: `${rangeRow.id}-0`, start: rangeRow.start, end: rangeRow.end }]
    return {
      rangeRow,
      parts,
      rowTitle: `${t.clip} ${String(index + 1).padStart(2, "0")}`,
      rowValidation: validateManualRangeParts(parts, manualValidationOptions),
    }
  }) : []
  const previewRow = manualRows.find(({ rangeRow }) => rangeRow.id === manualPreviewRowId)
  const manualMoment = manualYoutubeVideoId && previewRow?.rowValidation.valid && previewRow.rowValidation.segments
    ? { videoId: manualYoutubeVideoId, name: previewRow.rowTitle, segments: previewRow.rowValidation.segments }
    : null
  useEffect(() => {
    if (manualPreviewRowId && !manualMoment) setManualPreviewRowId(null)
  }, [manualPreviewRowId, manualMoment])

  function formatManualIssue(validation: ManualRangeValidation): string {
    switch (validation.issue) {
      case "max_parts":
        return t.rangeMaxPartsError.replace("{max}", String(MAX_SEGMENTS))
      case "overlap": {
        const partIdx = validation.firstOverlapPartIndex ?? 1
        return t.rangeOverlapError
          .replace("{n}", String(partIdx + 1))
          .replace("{prev}", String(partIdx))
      }
      case "min_duration":
        return t.rangeMinDurationError
      case "dvr_bounds":
        return t.liveRangeInvalid
      case "format":
        return t.rangeTimeInvalid
      case "end_before_start":
        return t.rangeEndBeforeStart
      case "source_bounds":
        return t.rangeSourceBoundsError.replace(
          "{duration}",
          formatTimeInput(manualSourceDurationSec ?? 0, { preserveDecimals: true }),
        )
      case "demo_duration":
        return t.rangeDemoDurationError.replace("{max}", String(DEMO_LIMITS.maxRangeDurationSec))
      case "demo_source":
        return t.rangeDemoSourceError.replace(
          "{minutes}",
          String(Math.round(DEMO_LIMITS.maxSourceSec / 60)),
        )
      case "max_duration":
        return dvrWindow ? t.liveRangeInvalid : t.rangeMaxDurationError
      case "missing":
      case "empty":
        return t.rangeRequired
      default:
        return ""
    }
  }
  useEffect(() => {
    const focusId = pendingManualFocusIdRef.current
    if (!focusId || typeof document === "undefined") return
    pendingManualFocusIdRef.current = null
    const target = document.getElementById(focusId)
    if (target instanceof HTMLElement) {
      target.focus()
    }
  }, [formValues.ranges])
  const syncRangeSegments = (row: ClipRange, prevRow?: ClipRange): ClipRange => {
    const validation = validateManualRangeParts(row.parts, manualValidationOptions)
    const nextStart = row.parts[0]?.start ?? ""
    const nextEnd = row.parts[row.parts.length - 1]?.end ?? ""
    if (validation.valid && validation.segments && validation.stitchedDurationSec !== null) {
      let nextSplitParts = row.splitParts
      if (Array.isArray(row.splitParts) && row.splitParts.length > 0 && prevRow) {
        const prevVal = validateManualRangeParts(prevRow.parts, manualValidationOptions)
        if (prevVal.segments?.length) {
          const remapped = remapSplitPartsAfterPrimaryEdit({
            previousPrimarySegments: prevVal.segments,
            nextPrimarySegments: validation.segments,
            previousSplitParts: row.splitParts,
            clips: splitScreen.clips,
          })
          if (remapped.splitParts.length > 0 && remapped.ambiguousCutIndices.length === 0) {
            nextSplitParts = remapped.splitParts
          }
        }
      }
      return {
        ...row,
        start: nextStart,
        end: nextEnd,
        primarySegments: validation.segments.length >= 2 ? validation.segments : undefined,
        ...(nextSplitParts?.length
          ? { splitParts: nextSplitParts, splitTimeline: undefined }
          : row.splitTimeline?.length
            ? {
                splitTimeline: clampSplitTimelineToDuration(
                  row.splitTimeline,
                  validation.stitchedDurationSec,
                ),
              }
            : {}),
      }
    }
    return {
      ...row,
      start: nextStart,
      end: nextEnd,
      primarySegments: undefined,
    }
  }
  const updateRangeMeta = (index: number, field: "hookText" | "title" | "reason", value: string) => {
    setCombineRangesError("")
    form.setFieldValue(
      "ranges",
      form.state.values.ranges.map((item, i) => (i === index ? { ...item, [field]: value } : item)),
    )
  }
  const updateRangePartTime = (
    index: number,
    partId: string,
    field: ManualPartField,
    value: string,
  ) => {
    setCombineRangesError("")
    form.setFieldValue(
      "ranges",
      form.state.values.ranges.map((item, i) => {
        if (i !== index) return item
        const nextParts = item.parts.map((part) =>
          part.id === partId ? { ...part, [field]: value } : part,
        )
        return syncRangeSegments({ ...item, parts: nextParts }, item)
      }),
    )
  }
  const addPartToCard = (index: number) => {
    const target = form.state.values.ranges[index]
    if (!target || target.parts.length >= MAX_SEGMENTS) return
    setCombineRangesError("")
    const newPartId = createManualRangeId("part")
    pendingManualFocusIdRef.current = `range-part-start-${target.id}-${newPartId}`
    form.setFieldValue(
      "ranges",
      form.state.values.ranges.map((item, i) => {
        if (i !== index) return item
        const nextParts = [...item.parts, { id: newPartId, start: "", end: "" }]
        return {
          ...item,
          start: nextParts[0]?.start ?? "",
          end: nextParts[nextParts.length - 1]?.end ?? "",
          parts: nextParts,
          primarySegments: undefined,
        }
      }),
    )
  }
  const removePartFromCard = (index: number, partId: string) => {
    const target = form.state.values.ranges[index]
    if (!target || target.parts.length <= 1) return
    const partIndex = target.parts.findIndex((p) => p.id === partId)
    if (partIndex < 0) return
    const adjacentPart = target.parts[partIndex + 1] ?? target.parts[partIndex - 1]
    if (adjacentPart) {
      pendingManualFocusIdRef.current = `range-part-start-${target.id}-${adjacentPart.id}`
    }
    setCombineRangesError("")
    form.setFieldValue(
      "ranges",
      form.state.values.ranges.map((item, i) => {
        if (i !== index) return item
        const nextParts = item.parts.filter((part) => part.id !== partId)
        return syncRangeSegments({ ...item, parts: nextParts }, item)
      }),
    )
    const startKey = `${target.id}:${partId}:start`
    const endKey = `${target.id}:${partId}:end`
    setManualTouched((current) => {
      if (!(startKey in current) && !(endKey in current)) return current
      const next = { ...current }
      delete next[startKey]
      delete next[endKey]
      return next
    })
    setActiveManualTimeKey((current) =>
      current === startKey || current === endKey ? null : current,
    )
  }
  const combineRangeCards = () => {
    const ranges = form.state.values.ranges
    if (ranges.length < 2) return
    const res = combineManualRangeRows(ranges, {
      ...manualValidationOptions,
      splitScreen,
    })
    if (!res.ok) {
      if (res.reason === "incomplete" || res.reason === "missing" || res.reason === "empty") {
        setManualSubmitted(true)
        setCombineRangesError(t.combineMomentsIncomplete)
        return
      }
      if (res.reason === "overlap") {
        setCombineRangesError(t.combineMomentsOverlap)
        return
      }
      if (res.reason === "max_parts") {
        setCombineRangesError(t.rangeMaxPartsError.replace("{max}", String(MAX_SEGMENTS)))
        return
      }
      if (res.reason === "dvr_bounds") {
        setCombineRangesError(t.liveRangeInvalid)
        return
      }
      if (res.reason === "demo_duration") {
        setCombineRangesError(
          t.rangeDemoDurationError.replace("{max}", String(DEMO_LIMITS.maxRangeDurationSec)),
        )
        return
      }
      if (res.reason === "demo_source") {
        setCombineRangesError(
          t.rangeDemoSourceError.replace(
            "{minutes}",
            String(Math.round(DEMO_LIMITS.maxSourceSec / 60)),
          ),
        )
        return
      }
      if (res.reason === "source_bounds") {
        setCombineRangesError(
          t.rangeSourceBoundsError.replace(
            "{duration}",
            formatTimeInput(manualSourceDurationSec ?? 0, { preserveDecimals: true }),
          ),
        )
        return
      }
      if (res.reason === "max_duration") {
        setCombineRangesError(dvrWindow ? t.liveRangeInvalid : t.rangeMaxDurationError)
        return
      }
      setManualSubmitted(true)
      setCombineRangesError(t.combineMomentsIncomplete)
      return
    }
    setManualMergeHistory((prev) => ({
      ...prev,
      [res.row.id]: res.historyEntry,
    }))
    form.setFieldValue("ranges", [res.row])
    setManualTouched({})
    setManualSubmitted(false)
    setActiveManualTimeKey(null)
    setCombineRangesError("")
  }
  const unmergeRangeCard = (index: number) => {
    const ranges = form.state.values.ranges
    const target = ranges[index]
    if (!target) return
    const manualLimit = isDemo ? (demoRemainingClips ?? 3) : 10
    const res = unmergeManualRangeRow(target, {
      currentRangeCount: ranges.length,
      maxRanges: manualLimit,
      history: manualMergeHistory[target.id],
      splitScreen,
      validationOptions: manualValidationOptions,
    })
    if (!res.ok) {
      if (res.reason === "max_ranges") {
        setCombineRangesError(
          t.unmergeMomentsMaxRanges
            .replace("{needed}", String(res.needed ?? 0))
            .replace("{available}", String(res.available ?? 0)),
        )
      }
      return
    }
    const nextRanges = [
      ...ranges.slice(0, index),
      ...res.rows,
      ...ranges.slice(index + 1),
    ]
    form.setFieldValue("ranges", nextRanges)
    setManualMergeHistory((prev) => {
      if (!(target.id in prev)) return prev
      const next = { ...prev }
      delete next[target.id]
      return next
    })
    setManualTouched({})
    setManualSubmitted(false)
    setActiveManualTimeKey(null)
    setActiveManualIndex(null)
    setManualSplitCutIndex(null)
    setManualClipDialog(null)
    setCombineRangesError("")
  }
  const markManualTouched = (rowId: string, partId: string, field: ManualPartField) =>
    setManualTouched((current) => {
      const key = `${rowId}:${partId}:${field}`
      return current[key] ? current : { ...current, [key]: true }
    })
  const handleManualTimeBlur = (
    index: number,
    rowId: string,
    partId: string,
    field: ManualPartField,
    rawValue: string,
  ) => {
    markManualTouched(rowId, partId, field)
    if (dvrWindow || !rawValue.trim()) return
    const parsed = parseTimeInput(rawValue)
    if (parsed === null) return
    const formatted = formatTimeInput(parsed, { preserveDecimals: true })
    if (formatted !== rawValue) updateRangePartTime(index, partId, field, formatted)
  }
  const updateRangeTimeline = (index: number, nextSegments: SplitScreenSegment[]) =>
    form.setFieldValue(
      "ranges",
      form.state.values.ranges.map((item, i) =>
        i === index
          ? {
              ...item,
              splitParts: undefined,
              splitTimeline: nextSegments.length ? nextSegments : undefined,
            }
          : item,
      ),
    )
  const openManualAddClipDialog = (index: number, title: string, durationSec: number) => {
    if (!splitScreen.enabled || threePanel || splitScreen.clips.length >= SPLIT_SCREEN_MAX_CLIPS) return
    setManualClipDialog({
      index,
      title,
      fallbackLabel: title,
      durationSec,
      initialClip: {
        id: createSplitClipId(),
        kind: "upload",
        label: "",
      },
      isEditing: false,
    })
  }
  const openManualEditClipDialog = (
    index: number,
    title: string,
    durationSec: number,
    clip: SplitScreenClipSource,
  ) => {
    setManualClipDialog({
      index,
      title,
      fallbackLabel: clip.label || title,
      durationSec,
      initialClip: clip,
      isEditing: true,
    })
  }
  const handleSaveManualClip = (savedClip: SplitScreenClipSource) => {
    if (!manualClipDialog) return
    const { index, durationSec, isEditing } = manualClipDialog
    const existingValidClips = splitScreen.clips.filter(isValidClipSource)
    setSplit((current) => upsertReviewClip(current, savedClip))
    if (!isEditing) {
      const targetRow = form.state.values.ranges[index]
      const currentTimeline = pruneSplitTimeline(targetRow?.splitTimeline, existingValidClips)
      const baseTimeline =
        currentTimeline.length > 0
          ? currentTimeline
          : existingValidClips.length > 0
            ? resolveSecondarySegments(undefined, existingValidClips, durationSec)
            : []
      updateRangeTimeline(index, appendClipToTimeline(baseTimeline, savedClip.id, durationSec))
    }
  }
  const removeManualClipFromMoment = (index: number, clipId: string) => {
    const targetRow = form.state.values.ranges[index]
    const currentTimeline = pruneSplitTimeline(targetRow?.splitTimeline, splitScreen.clips)
    updateRangeTimeline(index, removeClipFromTimeline(currentTimeline, clipId))
  }
  useEffect(() => {
    const ranges = form.state.values.ranges
    let changed = false
    const nextRanges = ranges.map((row) => {
      if (row.splitParts?.length) {
        const pruned = pruneSplitPartsClips(row.splitParts, splitScreen.clips)
        if (!pruned.changed) return row
        changed = true
        return { ...row, splitParts: pruned.splitParts }
      }
      if (!row.splitTimeline?.length) return row
      const pruned = pruneSplitTimeline(row.splitTimeline, splitScreen.clips)
      if (pruned.length === row.splitTimeline.length) return row
      changed = true
      return { ...row, splitTimeline: pruned.length ? pruned : undefined }
    })
    if (changed) {
      form.setFieldValue("ranges", nextRanges)
    }
  }, [form, splitScreen.clips])
  const changeAspectRatio = (value: string) => {
    const next = value as Job["aspectRatio"]
    setAspectRatio(next)
    if (next !== "9:16") { setSplit(v=>({...v,enabled:false})); setTwoSpeakers(false); setFacecam(false) }
  }
  const selectedMaxSourceSec = () => maxSourceChoice === "full" ? (isDemo ? 7200 : null) : maxSourceChoice === "custom" ? Math.min(maxCustomMinutes, Number(formValues.customMinutes)) * 60 : Number(maxSourceChoice)
  const validCustomMinutes = maxSourceChoice !== "custom" || (/^\d+$/.test(formValues.customMinutes) && Number(formValues.customMinutes) >= 1 && Number(formValues.customMinutes) <= maxCustomMinutes)
  const renderSelected = (selectedRanges: RangePayload[]) => {
    if (generationLocked.current || momentDetectionUnavailable) return
    setError("")
    if (isDemo && maxOutputClips <= 0) {
      setError(t.demoClipsExhausted)
      return
    }
    if (!selectedRanges.length || selectedRanges.length > maxOutputClips || selectedRanges.some(({ start, end }) => !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start)) {
      setError(selectedRanges.length > maxOutputClips ? t.selectedMomentsOverLimit.replace("{max}", String(maxOutputClips)) : t.rangesInvalid)
      return
    }
    const invalidSource = sourceError(formValues.url, { ranges: selectedRanges }); if (invalidSource) { setError(invalidSource); return }
    if (!Number.isInteger(formValues.duration) || formValues.duration < 15 || formValues.duration > maxTargetDurationSec) { setError(isDemo ? t.demoDurationHint : t.durationInvalid); return }
    if (editJobId) {
      submitJobPayload(buildManualJobInput(selectedRanges))
      return
    }
    appendOrCreateReviewJob.mutate({
      ranges: selectedRanges,
      keys: selectedRanges.map((range) => reviewRangeKey(range)),
      targetJobId: reviewJobId,
    })
  }
  useEffect(() => {
    if (preview.data?.status === "done" && initializedPreview.current !== preview.data.id) {
      initializedPreview.current = preview.data.id
      reviewRef.current?.focus()
    }
  }, [preview.data])
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (generationLocked.current) return
    if (mode === "manual") setManualSubmitted(true)
    setError("")
    // Error validator level-form (mis. jumlah klip > 10) tidak punya field
    // sendiri, jadi tampilkan di alert supaya tombol tidak terlihat diam.
    void form.handleSubmit().then(() => {
      const formError = form.state.errors.find(Boolean)
      if (formError) setError(String(formError))
    })
  }

  // Blocking rule: no new job while another job is queued/running,
  // and never while a create/update/preview request is in flight. When editing a running job,
  // that job itself does not block saving (PATCH stops it and restarts under the same Job ID).
  const isActive = (job?: { status: Job["status"] } | null) => !!job && (job.status === "queued" || job.status === "running")
  const otherActiveJobs = activeJobs.filter((job) => job.id !== editJobId)
  const blockingJob = isActive(selectedJob.data) && selectedJob.data?.id !== editJobId ? selectedJob.data : otherActiveJobs[0]
  const reviewJobIsActive = isActive(reviewJobData) || (!!reviewJobId && activeJobs.some((job) => job.id === reviewJobId))
  const unrelatedActiveJob =
    activeJobs.find((job) => job.id !== reviewJobId) ??
    (isActive(selectedJob.data) && selectedJob.data?.id !== reviewJobId ? selectedJob.data : undefined)
  const editLoading = isEditing && !editingJob
  const submitting = create.isPending || updateJob.isPending || createPreview.isPending || appendOrCreateReviewJob.isPending
  const missingPanel = threePanel && (mode === "auto" ? !reviewFirst && missingGlobalPanel : !hasCompleteThreePanelImages(splitScreen, formValues.ranges))
  const hasInvalidBrollClip = splitScreen.enabled && !threePanel && splitScreen.clips.some((clip) => !isValidClipSource(clip))
  const needsBroll = missingPanel || (splitScreen.enabled && !threePanel && ((!splitScreen.clips.length && !(reviewFirst && mode === "auto")) || hasInvalidBrollClip))
  const locked = needsBroll || submitting || editLoading || !!blockingJob
  generationLocked.current = locked
  const activeJobMomentKeys = useMemo(() => activeRunMomentKeys(reviewJobData), [reviewJobData])
  const failedJobMomentKeys = useMemo(() => failedRunMomentKeys(reviewJobData), [reviewJobData])
  const submittingMomentKeySet = useMemo(() => new Set(submittingMomentKeys), [submittingMomentKeys])
  const queuedMomentKeys = useMemo(() => queuedMoments.map((item) => item.key), [queuedMoments])
  const getMomentState = (moment: MomentTimingInput) =>
    resolveMomentState({
      moment,
      clips: reviewJobActiveClips,
      activeJobKeys: activeJobMomentKeys,
      failedJobKeys: failedJobMomentKeys,
      submittingKeys: submittingMomentKeySet,
      queuedKeys: queuedMomentKeys,
    })
  const canGenerateSingle =
    !isEditing &&
    !momentDetectionUnavailable &&
    !createPreview.isPending &&
    !unrelatedActiveJob &&
    (!isDemo || (demoClipsAvailable ?? 0) > 0)
  const reportMomentError = (message: string) => {
    setError(message)
    toast.error(message)
  }
  const renderMoment = (range: RangePayload, customKey?: string) => {
    if (isEditing || createPreview.isPending || unrelatedActiveJob || momentDetectionUnavailable) return
    setError("")
    if (isDemo && (demoClipsAvailable ?? 0) <= 0) {
      reportMomentError(t.demoClipsExhausted)
      return
    }
    if (!Number.isFinite(range.start) || !Number.isFinite(range.end) || range.start < 0 || range.end <= range.start) {
      reportMomentError(t.rangesInvalid)
      return
    }
    const invalidSource = sourceError(formValues.url, { ranges: [range] })
    if (invalidSource) {
      reportMomentError(invalidSource)
      return
    }
    if (!Number.isInteger(formValues.duration) || formValues.duration < 15 || formValues.duration > maxTargetDurationSec) {
      reportMomentError(isDemo ? t.demoDurationHint : t.durationInvalid)
      return
    }
    const key = customKey ?? reviewRangeKey(range)
    if (submittingMomentKeySet.has(key) || activeJobMomentKeys.has(key)) return

    if (reviewJobIsActive || appendOrCreateReviewJob.isPending) {
      const existingIndex = queuedMoments.findIndex((item) => item.key === key)
      const position = existingIndex === -1 ? queuedMoments.length + 1 : existingIndex + 1
      setQueuedMoments((current) => enqueueMoment(current, { key, range }))
      toast.info(t.momentQueuedToast.replace("{position}", String(position)))
      return
    }

    appendOrCreateReviewJob.mutate({
      ranges: [range],
      keys: [key],
      targetJobId: reviewJobId,
    })
  }
  useEffect(() => {
    if (
      !reviewJobId ||
      !reviewJobData ||
      reviewJobData.status !== "done" ||
      queuedMoments.length === 0 ||
      appendOrCreateReviewJob.isPending ||
      autoDispatchingRef.current ||
      unrelatedActiveJob ||
      isEditing
    ) {
      return
    }
    const [next, ...rest] = queuedMoments
    if (!next) return
    autoDispatchingRef.current = true
    setQueuedMoments(rest)
    appendOrCreateReviewJob.mutate({
      ranges: [next.range],
      keys: [next.key],
      targetJobId: reviewJobId,
    })
  }, [reviewJobId, reviewJobData, queuedMoments, appendOrCreateReviewJob.isPending, appendOrCreateReviewJob.mutate, unrelatedActiveJob, isEditing])
  const handleViewResults = () => {
    if (reviewJobId && selectedJobId !== reviewJobId) {
      void navigate({
        to: "/",
        search: (previous) => ({ ...previous, job: reviewJobId }),
        resetScroll: false,
      })
    }
    resultsJobRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" })
  }
  const blockingProgress = Math.max(0, Math.min(100, Math.round(blockingJob?.progress ?? 0)))
  const blockingHint = blockingJob ? blockingJob.status === "queued" ? t.jobQueuedHint : t.jobRunningHint.replace("{stage}", blockingJob.stage ? t.stages[blockingJob.stage] : t.status.running).replace("{progress}", String(blockingProgress)) : ""
  const singleDisabledReason = !canGenerateSingle
    ? unrelatedActiveJob
      ? blockingHint || t.jobQueuedHint
      : isDemo && (demoClipsAvailable ?? 0) <= 0
        ? t.demoClipsExhausted
        : editJobId
          ? t.editingJobBanner.replace("{id}", editJobId.slice(0, 8))
          : undefined
    : undefined
  const frameErrorMessages: Record<FrameErrorKind, string> = {
    busy: t.frameBusy,
    invalid: t.frameInvalid,
    failed: framePreview.errorDetail || t.frameFailed,
    network: t.frameNetwork,
    expired: t.frameExpired,
  }
  const frameError = framePreview.errorKind ? frameErrorMessages[framePreview.errorKind] : ""
  const activeFrame = framePreview.frame
  const embed = getVideoEmbed(dvrWindow ? `https://www.youtube.com/watch?v=${dvrWindow.id.split(".")[0]}` : formValues.url)
  useEffect(() => {
    if (activeFrame) {
      setStageView("frame")
    } else {
      setStageView((current) => (current === "frame" ? "layout" : current))
    }
  }, [activeFrame?.id ?? null])
  useEffect(() => {
    if (!hookBanner) setShowHookPreview(false)
  }, [hookBanner])
  const derivedHookSample = useMemo(() => {
    if (mode === "manual") {
      const firstRange = formValues.ranges[0]
      const manualHook = firstRange?.hookText?.trim() || firstRange?.title?.trim()
      if (manualHook) return manualHook
    }
    if (previewId && preview.data?.candidates?.length) {
      const firstSelectedIndex = selectedCandidates[0]
      const selectedCandidate =
        firstSelectedIndex !== undefined ? preview.data.candidates[firstSelectedIndex] : undefined
      const candidateHook = selectedCandidate?.hookText?.trim() || selectedCandidate?.title?.trim()
      if (candidateHook) return candidateHook
    }
    return t.hookPreviewSample
  }, [mode, formValues.ranges, previewId, preview.data?.candidates, selectedCandidates, t.hookPreviewSample])
  const clipHookPreview = mode === "manual"
    ? (activeManualIndex === null ? null : (formValues.ranges[activeManualIndex]?.hookText ?? ""))
    : (reviewFirst ? reviewHookPreview : null)
  const effectiveHookPreviewText = clipHookPreview === null
    ? (hookPreviewText.trim() || derivedHookSample)
    : (clipHookPreview.trim() || hookPreviewText.trim() || t.hookPreviewSample)
  const retryJob = useMutation({ mutationFn: () => api<JobSnapshot>(`/jobs/${selectedJobId}/retry`, { method: "POST" }), onSuccess: (next) => { void client.invalidateQueries({ queryKey: ["jobs"] }); void navigate({ to: "/", search: (previous) => ({ ...previous, job: next.id }) }) } })
  const stopResultJob = useMutation({
    mutationFn: (id: string) => api<JobSnapshot>(`/jobs/${id}/cancel`, { method: "POST" }),
    onSuccess: (updated) => {
      if (updated.id === reviewJobId) {
        setQueuedMoments([])
      }
      client.setQueryData(["jobs", updated.id], updated)
      void client.invalidateQueries({ queryKey: ["jobs", updated.id] })
      void client.invalidateQueries({ queryKey: ["jobs"] })
      void client.invalidateQueries({ queryKey: ["clips", "recent"] })
      const savedCount = updated.clips.filter((clip) => !clip.deletedAt).length
      if (updated.status === "done") {
        toast.success(t.jobFinishedEarly.replace("{count}", String(savedCount)))
      } else {
        toast.success(t.jobCancelled)
      }
    },
    onError: () => toast.error(t.jobStopFailed),
  })
  const cancellingJobId = stopResultJob.isPending ? stopResultJob.variables : null
  const blockingActiveClipsCount = blockingJob
    ? "clips" in blockingJob
      ? blockingJob.clips.filter((clip) => !clip.deletedAt).length
      : blockingJob.clipsCount
    : 0
  const enhanceBrief = useMutation({
    mutationFn: (brief: string) => api<{ brief: string }>("/briefs/expand", { method: "POST", body: JSON.stringify({ brief }) }),
    onSuccess: (result) => { setPreviousBrief(description); setDescription(result.brief); setEnhanceError("") },
    onError: () => setEnhanceError(t.enhanceBriefError),
  })
  const resultJob = selectedJob.data
  const [batchScheduleOpen, setBatchScheduleOpen] = useState(false)
  const resultActiveClips = useMemo(() => resultJob?.clips.filter((clip) => !clip.deletedAt) ?? [], [resultJob])
  const resultBatchClips = useMemo(
    () => (resultJob ? resultActiveClips.map((clip) => clipCardFromJob(resultJob, clip)) : []),
    [resultJob, resultActiveClips],
  )
  const chromaPresets = [
    { key: "green" as const, hex: "#00FF00" },
    { key: "blue" as const, hex: "#0000FF" },
    { key: "black" as const, hex: "#000000" },
    { key: "white" as const, hex: "#FFFFFF" },
  ]
  const sourcePickerRef = useRef<HTMLDivElement>(null)
  const focusSourcePicker = () => {
    const el = sourcePickerRef.current
    if (!el) return
    el.scrollIntoView({ behavior: "smooth", block: "nearest" })
    const field = el.querySelector<HTMLInputElement>("input:not([type=radio])") ?? el.querySelector("button")
    field?.focus()
  }
  const [splitCanvasEditing, setSplitCanvasEditing] = useState(false)
  const selectReframe = (next: Job["reframe"], inSplit = splitScreen.enabled) => {
    setSplitCanvasEditing(inSplit && next === "free_crop")
    if (next === "free_crop") {
      if (reframe !== next) form.setFieldValue("freeCrop", null)
      setStageView("layout")
    }
    setReframe(next)
  }
  const selectWorkspaceLayout = (choice: WorkspaceLayoutChoice) => {
    switch (choice.kind) {
      case "aspect":
        changeAspectRatio(choice.aspectRatio)
        return
      case "reframe":
        setSplit((v) => (v.enabled ? { ...v, enabled: false } : v))
        setTwoSpeakers(false)
        setFacecam(false)
        selectReframe(choice.reframe, false)
        return
      case "two_speakers":
        setSplit((v) => (v.enabled ? { ...v, enabled: false } : v))
        setFacecam(false)
        setTwoSpeakers(true)
        return
      case "facecam":
        setSplit((v) => (v.enabled ? { ...v, enabled: false } : v))
        setTwoSpeakers(false)
        setFacecam(true)
        return
      case "two_panel":
        setTwoSpeakers(false)
        setFacecam(false)
        setSplit((v) =>
          v.layout === "three_panel"
            ? { ...defaultSplit, enabled: true }
            : { ...v, enabled: true, layout: undefined },
        )
        return
      case "three_panel":
        setTwoSpeakers(false)
        setFacecam(false)
        setSplit((v) =>
          v.layout === "three_panel"
            ? { ...v, enabled: true }
            : {
                ...defaultSplit,
                enabled: true,
                layout: "three_panel",
                primaryFit: "cover",
                secondaryFit: "cover",
                topFit: "cover",
                bottomFit: "cover",
              },
        )
        return
    }
  }
  const splitLayeredFreeCrop =
    aspectRatio === "9:16" && splitScreen.enabled && isLayeredFreeCropActive(reframe, freeCrop)
      ? freeCrop
      : null
  const freeCropTarget = useMemo(
    () => resolveFreeCropTargetSize(aspectRatio, splitScreen),
    [aspectRatio, splitScreen],
  )
  const toggleSplitPrimaryFreeCanvas = () => {
    if (!splitScreen.enabled) return
    if (splitLayeredFreeCrop) {
      form.setFieldValue("freeCrop", null)
      setReframe("center_crop")
      setSplitCanvasEditing(false)
      return
    }
    if (splitCanvasEditing) {
      setSplitCanvasEditing(false)
      return
    }
    setStageView("layout")
    setSplitCanvasEditing(true)
  }
  const seedSplitCanvas = (sourceRatio: number) => {
    if (!splitCanvasEditing || splitLayeredFreeCrop || !splitScreen.enabled) return
    const layer1 = seedInitialFreeCropLayer({
      primaryFit: splitScreen.primaryFit,
      sourceRatio,
      targetWidth: freeCropTarget.width,
      targetHeight: freeCropTarget.height,
    })
    const layer2 = createAddedFreeCropLayer([layer1], sourceRatio, freeCropTarget.width, freeCropTarget.height)
    setReframe("free_crop")
    form.setFieldValue("freeCrop", { layers: layer2 ? [layer1, layer2] : [layer1] })
  }
  const workspaceLayout = useMemo(
    () => resolveWorkspaceLayout({ aspectRatio, reframe, twoSpeakers, facecam, splitScreen }),
    [aspectRatio, reframe, twoSpeakers, facecam, splitScreen],
  )
  const workspaceLayoutLabel = useWorkspaceLayoutLabel(workspaceLayout)
  const frameUnavailable = momentDetectionUnavailable && (!freeCropLiveId || !!liveSourceBlock)
  const cropEditing =
    (workspaceLayout.kind === "free_crop" || (splitScreen.enabled && aspectRatio === "9:16" && splitCanvasEditing)) &&
    stageView === "layout"
  const requestedCropSource = useRef<string | null>(null)
  useEffect(() => {
    if (!cropEditing || videoSrc || frameUnavailable || framePreview.running || cropSourcePreview.running ||
      debouncedSourceUrl !== rawSourceUrl || !cropSourcePreview.hasUrl) return
    const key = JSON.stringify([rawSourceUrl, freeCropLiveId])
    if (requestedCropSource.current === key) return
    requestedCropSource.current = key
    if (!cropSourcePreview.video) cropSourcePreview.render()
  }, [cropEditing, videoSrc, frameUnavailable, framePreview.running, cropSourcePreview, debouncedSourceUrl, rawSourceUrl, freeCropLiveId])
  const reframeDisabled = twoSpeakers || facecam
  const freeCropOption = { value: "free_crop", label: t.freeCrop, hint: t.freeCropHint }
  const reframeOptions = aspectRatio === "16:9"
    ? [{ value: "center_crop", label: st.landscape, hint: "" }, freeCropOption]
    : [
        { value: "center_crop", label: splitScreen.enabled ? t.reframePanelFit : t.centerCrop, hint: splitScreen.enabled ? "" : t.centerCropHint },
        freeCropOption,
        { value: "blurred_fill", label: t.blurredFill, hint: t.blurredFillHint },
        { value: "black_bars", label: t.blackBars, hint: t.blackBarsHint },
        { value: "face_tracking", label: t.faceTracking, hint: t.faceTrackingHint },
      ]
  const hasSource =
    primarySource.kind === "url"
      ? Boolean(formValues.url.trim())
      : primarySource.kind === "upload"
        ? Boolean(primarySource.mediaId)
        : Boolean(primarySource.clipId)
  const startReviewScan = () => {
    if (generationLocked.current) return
    if (momentDetectionUnavailable) { setError(liveSourceBlock || t.liveManualOnly); return }
    setError("")
    const invalidSource = sourceError(formValues.url)
    if (invalidSource) { setError(invalidSource); return }
    if (!Number.isInteger(formValues.duration) || formValues.duration < 15 || formValues.duration > maxTargetDurationSec) { setError(isDemo ? t.demoDurationHint : t.durationInvalid); return }
    if (!validCustomMinutes) { setError(isDemo ? t.demoScanHint : t.customMinutesInvalid); return }
    createPreview.mutate({
      ...sourceSettings,
      ...selectionInput(),
      splitScreen: threePanel ? null : (splitScreen.enabled && splitScreen.clips.length ? splitScreen : null),
      url: formValues.url.trim(),
      clipCount: isDemo ? 3 : REVIEW_MAX_SELECTABLE,
      targetDurationSec: formValues.duration,
      maxSourceSec: selectedMaxSourceSec(),
      transcriptSource,
      ...(description.trim() ? { description: description.trim() } : {}),
    })
  }
  const outputWellHeightClass =
    aspectRatio === "9:16"
      ? "h-[380px] shrink-0 sm:h-[420px] lg:h-auto lg:min-h-0 lg:flex-1"
      : aspectRatio === "1:1"
        ? "h-[300px] shrink-0 sm:h-[340px] lg:h-auto lg:min-h-0 lg:flex-1"
        : "h-[240px] shrink-0 sm:h-[280px] lg:h-auto lg:min-h-0 lg:flex-1"
  const reviewSelectedTotal = (() => {
    const activeGroups =
      reviewState && reviewState.previewId === previewId ? reviewState.groups : []
    const groupedIds = new Set(activeGroups.flatMap((g) => g.memberIds))
    const ungroupedCands = selectedCandidates.filter((idx) => !groupedIds.has(`cand:${idx}`)).length
    const ungroupedCues = cueRanges.filter((r) => !groupedIds.has(`cue:${r.start}-${r.end}`)).length
    return activeGroups.length + ungroupedCands + ungroupedCues
  })()
  const dvrSpan = dvrWindow ? dvrWindow.endSec - dvrWindow.startSec : 0
  const liveOffset = (value: string) => {
    if (!dvrWindow || !value.trim()) return value
    const parsed = parseManualDvrTime(value)
    if (parsed === null) return ""
    return String(Math.round((dvrWindow.endSec - parsed) * 1000) / 1000)
  }
  const chooseLastSeconds = async (seconds: number) => {
    const { data, isError } = await sourceInfoQuery.refetch()
    if (form.state.values.url.trim() !== rawSourceUrl) return
    if (isError || !data?.liveStatus) { setError(t.liveRefreshFailed); return }
    if (data.liveStatus !== "is_live") return
    const window = data.dvrWindow
    if (!window || window.id !== dvrWindow?.id || window.endSec - window.startSec < seconds) return
    const nextStart = String(window.endSec - seconds)
    const nextEnd = String(window.endSec)
    const baseRow = form.state.values.ranges[0] ?? createEmptyClipRange()
    form.setFieldValue("ranges", [
      {
        ...baseRow,
        start: nextStart,
        end: nextEnd,
        parts: [
          {
            id: baseRow.parts[0]?.id ?? createManualRangeId("part"),
            start: nextStart,
            end: nextEnd,
          },
        ],
        primarySegments: undefined,
      },
    ])
    setManualTouched({})
    setManualSubmitted(false)
    setActiveManualTimeKey(null)
    setCombineRangesError("")
    setError("")
  }

  const hookCaptionStyle = splitScreen.enabled && !threePanel && captionStyle.positionY == null
    ? { ...captionStyle, positionY: seam } : captionStyle
  const autoFacecam = aspectRatio === "9:16" && facecam && !twoSpeakers && !splitScreen.enabled
  const { center: hookPositionCenter, overlapsCaptions } = liveHookCenter(
    hookOverlayPosition,
    captions ? hookCaptionStyle : undefined,
    aspectRatio === "9:16" && twoSpeakers && !splitScreen.enabled,
    Boolean(microPrompt?.enabled && hookOverlayDuration === "full_clip"),
    autoFacecam ? 840 / 1920 : undefined,
  )
  const renderOutputOverlay = (overCrop: boolean) => (
    <WatermarkOverlay
      embedded
      overCrop={overCrop}
      aspectRatio={aspectRatio}
      layers={appliedWatermarkLayers}
      onEditText={layerTools.edit}
      selectedLayerId={activeSelectedLayer?.layerId ?? null}
      onSelectLayer={setSelectedLayerId}
      onChangeLayer={(layerId, next) => updateWatermarkLayer(layerId, () => next)}
      captions={captions}
      captionStyle={splitScreen.enabled && captionStyle.positionY == null ? { ...captionStyle, positionY: seam } : captionStyle}
      twoSpeakers={twoSpeakers}
      onCaptionStyleChange={setCaptionStyle}
      showSafeZone={showSafeZone && aspectRatio === "9:16"}
      showHookPreview={showHookPreview && hookBanner}
      hookDisplayMode={hookDisplayMode}
      hookOverlayDuration={hookOverlayDuration}
      hookPositionCenter={hookPositionCenter}
      hookVisible={hookMotion.overlayVisible}
      microPromptText={microPromptPreviewText}
      hookTemplate={hookTemplate}
      hookMotion={hookMotion.style}
      hookPreviewText={effectiveHookPreviewText}
      sourceWatermark={sourceWatermark}
      sourceWatermarkText={sourceWatermarkPreview.text}
      sourceWatermarkPlatform={sourceWatermarkPreview.platform}
      sourceWatermarkPlaceholder={sourceWatermarkPreview.isPlaceholder}
      onSourceWatermarkChange={setSourceWatermark}
      background={
        <WorkspaceLayoutPreview
          sourceVideoUrl={videoSrc || cropSourcePreview.video?.url || undefined}
          sourceWidth={videoSrc ? undefined : cropSourcePreview.video?.sourceWidth}
          sourceHeight={videoSrc ? undefined : cropSourcePreview.video?.sourceHeight}
          layout={workspaceLayout}
          splitScreen={splitScreen}
          layeredFreeCrop={splitLayeredFreeCrop}
          targetDurationSec={formValues.duration}
          onChangeSplitScreen={(next) => {
            if (next.enabled) {
              setFacecam(false)
              setTwoSpeakers(false)
            }
            setSplit(next)
          }}
          onTogglePrimaryFreeCanvas={toggleSplitPrimaryFreeCanvas}
          onSelectPanelImage={(side, id, name) =>
            setSplit((current) => setPanelImage(current, side, id, name))
          }
          onSelectLayout={selectWorkspaceLayout}
          onFocusSource={focusSourcePicker}
        />
      }
      frame={
        stageView === "frame" && activeFrame
          ? {
              imageUrl: activeFrame.imageUrl,
              width: activeFrame.width,
              height: activeFrame.height,
              alt: t.frameImageAlt.replace("{time}", formatFrameTime(activeFrame.atSec)),
              caption: `${activeFrame.width}×${activeFrame.height} · ${formatFrameTime(activeFrame.atSec)}`,
              busy: framePreview.running,
              onImageError: () => framePreview.markImageBroken(activeFrame.id),
            }
          : undefined
      }
    />
  )
  const outputOverlay = renderOutputOverlay(cropEditing)
  const showNextStep = mode === "auto" && !isDemo && !isEditing && !isLive
  // Match the server's Review markup until the browser can display the tab's saved choice.
  const scanFirst = mode === "auto" && reviewFirst
  const scanInSourceBar = showNextStep && scanFirst
  const SubmitIcon = submitting || blockingJob ? LoaderCircle
    : showNextStep ? (scanFirst ? ListChecks : Scissors)
    : isEditing && !scanFirst ? Pencil : ArrowUpRight
  const submitLabel = updateJob.isPending ? t.savingJob
    : create.isPending || blockingJob ? t.generatingClips
    : scanFirst ? t.startReview
    : isEditing ? t.saveAndRerun
    : mode === "auto" ? t.generateClips
    : isLive && formValues.ranges.length === 1 ? t.liveCreateClip
    : t.generateManualClips.replace("{count}", String(formValues.ranges.length))
  const submitButton = (
    <Button
      data-guide-submit
      type="submit"
      className={`h-auto min-h-11 cursor-pointer rounded-md whitespace-normal focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-card ${
        scanInSourceBar ? "max-w-full px-2 py-1 text-xs min-[641px]:min-h-8 @max-[19rem]:max-w-16 @max-[19rem]:px-1 @max-[19rem]:[&_svg]:hidden" : "w-full px-4 py-2"
      }`}
      aria-busy={submitting}
      disabled={locked || Boolean(liveSourceBlock) || (isLive && mode === "auto")}
    >
      <SubmitIcon aria-hidden="true" className={submitting || blockingJob ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"} />
      {submitLabel}
    </Button>
  )
  const submitActions = (
    <>
      {error && <Alert variant="destructive"><AlertDescription className="wrap-anywhere">{error}</AlertDescription></Alert>}
      {blockingJob && (
        <div role="status" className="flex items-start gap-2 rounded-md border border-accent/30 bg-accent/10 px-3 py-2 text-xs leading-5 text-foreground">
          <LoaderCircle aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 animate-spin text-accent motion-reduce:animate-none" />
          <span className="min-w-0">
            {blockingHint}{" "}
            {blockingJob.id !== selectedJobId && (
              <Link to="/" search={(previous) => ({ ...previous, job: blockingJob.id })} className="font-medium text-accent underline-offset-2 hover:underline">
                {t.viewProgress}
              </Link>
            )}
          </span>
        </div>
      )}
      {needsBroll && (
        <p role="status" className="text-xs text-muted-foreground">
          {missingPanel ? st.needPanelImages : hasInvalidBrollClip ? st.invalidBroll : st.need}
        </p>
      )}
      {!scanInSourceBar && submitButton}
      {blockingJob && (
        <Button
          type="button"
          variant={blockingActiveClipsCount > 0 ? "secondary" : "outline"}
          data-testid="settings-footer-cancel"
          className="h-auto min-h-11 w-full gap-2 rounded-md px-4 py-2 whitespace-normal focus-visible:ring-ring data-[variant=outline]:border-destructive/35 data-[variant=outline]:text-destructive data-[variant=outline]:hover:bg-destructive/10"
          disabled={stopResultJob.isPending}
          onClick={() => stopResultJob.mutate(blockingJob.id)}
        >
          {cancellingJobId === blockingJob.id ? <LoaderCircle aria-hidden="true" className="size-4 animate-spin motion-reduce:animate-none" />
            : blockingActiveClipsCount > 0 ? <CheckCircle2 aria-hidden="true" className="size-4 shrink-0" />
            : <Square aria-hidden="true" className="size-4 shrink-0" />}
          {cancellingJobId === blockingJob.id ? t.cancelling
            : blockingActiveClipsCount > 0 ? t.finishJobWithCount.replace("{count}", String(blockingActiveClipsCount))
            : t.cancelGenerate}
        </Button>
      )}
    </>
  )

  return <>
    <div className="lg:flex lg:min-h-full lg:flex-col">
      <DesktopToolsBanner />
      <FirstClipGuide key={user.id} account={user.id} />
      <form noValidate onSubmit={submit} className="flex min-w-0 flex-col gap-3 lg:flex-[1_0_0px] xl:gap-3.5">
        {layerTools.dialog}
        <div data-guide-source ref={sourcePickerRef} className="@container flex min-w-0 shrink-0 flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 shadow-sm max-md:[&_[data-slot=input]]:min-h-11 max-md:[&_button:not([role=radio])]:min-h-11 max-md:[&_label]:min-h-11">
          <MediaSourcePicker
            inline
            value={primarySource.kind === "url" ? { kind: "url", url: formValues.url } : primarySource}
            onChange={(src) => {
              if (rawSourceUrl !== (src.url ?? "").trim()) {
                setKnownLiveSource(null)
                if (isLive || previousLiveId) {
                  form.setFieldValue("ranges", [createEmptyClipRange()])
                  setManualTouched({})
                  setManualSubmitted(false)
                  setActiveManualTimeKey(null)
                }
              }
              setPrimary(src)
              form.setFieldValue("url", src.kind === "url" ? src.url ?? "" : src.mediaId ? "media://" + src.mediaId : src.clipId ? "clip://" + src.clipId : "")
            }}
          />
          {showNextStep && (
            <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
              <RadioGroup
                aria-label={t.nextStep}
                value={scanFirst ? "review" : "direct"}
                onValueChange={(value) => changeReviewFirst(value === "review")}
                className="mr-auto w-fit min-w-0 grid-cols-[auto_auto] gap-1"
              >
                {(["direct", "review"] as const).map((value) => (
                  <Label
                    key={value}
                    htmlFor={`next-step-${value}`}
                    className="min-h-11 cursor-pointer gap-1.5 rounded-md px-1.5 py-1 text-xs leading-snug hover:bg-muted active:bg-muted/80 min-[641px]:min-h-8"
                  >
                    <RadioGroupItem
                      id={`next-step-${value}`}
                      value={value}
                      aria-label={value === "direct" ? t.createDirectly : t.reviewMomentsOptional}
                      className="cursor-pointer border-muted-foreground focus-visible:ring-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-card aria-checked:border-primary aria-checked:bg-primary dark:aria-checked:bg-primary"
                    />
                    {value === "direct" ? t.createDirectly : t.reviewMomentsPanel}
                  </Label>
                ))}
              </RadioGroup>
              {scanInSourceBar && submitButton}
            </div>
          )}
          {isYoutubeSource && (checkingLiveSource || isLive || liveSourceBlock) && (
            <div className="flex w-full flex-wrap items-center gap-2">
              {isLive && <Badge variant="secondary" className="gap-1"><Radio aria-hidden="true" className="size-3" />{t.liveNow}</Badge>}
              <span role="status" className="text-xs text-muted-foreground">{liveSourceBlock || t.liveManualOnly}</span>
              {!checkingLiveSource && (
                <Button type="button" size="sm" variant="ghost" className="min-h-11 min-[641px]:min-h-8"
                  onClick={() => void sourceInfoQuery.refetch()}>{t.liveRefresh}</Button>
              )}
            </div>
          )}
          {scanInSourceBar && <div className="w-full space-y-2 empty:hidden">{submitActions}</div>}
        </div>
    <div
      data-testid="workspace-three-panel"
      className="grid min-w-0 grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(250px,300px)_minmax(280px,1fr)_minmax(280px,330px)] lg:min-h-[420px] lg:flex-[1_0_0px] lg:grid-rows-1 xl:gap-3.5 xl:grid-cols-[minmax(280px,330px)_minmax(340px,1fr)_minmax(310px,360px)] 2xl:grid-cols-[minmax(310px,370px)_minmax(400px,1fr)_minmax(340px,390px)]"
    >
      <section
        data-testid="panel-review-moments"
        aria-labelledby="review-heading"
        className="order-2 relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm lg:order-none lg:col-start-1 lg:row-start-1 lg:h-full"
      >
        <div className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
          <h2 id="review-heading" className="truncate font-display text-base font-medium">
            {mode === "manual" ? t.manualMomentsPanel : t.reviewMomentsPanel}
          </h2>
          {mode === "manual" ? (
            <Badge variant="secondary" className="shrink-0 rounded-full font-mono text-[10px] font-normal tabular-nums">
              {formValues.ranges.length}/10
            </Badge>
          ) : reviewFirst && preview.data?.status === "done" ? (
            <Badge variant="secondary" className="shrink-0 rounded-full font-mono text-[10px] font-normal tabular-nums">
              {reviewSelectedTotal}/{maxOutputClips}
            </Badge>
          ) : null}
        </div>
        {scanFirst ? (
          <ReviewPanel
            primarySource={primarySource}
            sourceUrl={formValues.url.trim()}
            onChangeSyncOffset={(syncOffsetSec) =>
              setSplit((current) => ({ ...current, syncOffsetSec: syncOffsetSec || undefined }))
            }
            onChangeLoopSecondary={(loopSecondary) =>
              setSplit((current) => ({ ...current, loopSecondary: loopSecondary || undefined }))
            }
            attachImage={(id, mediaId, label) => setSplit((current) => attachReviewImage(current, id, mediaId, label))}
            onUpsertClip={(clip) => setSplit((current) => upsertReviewClip(current, clip))}
            onRemoveClip={(clipId) => setSplit((current) => removeReviewClip(current, clipId))}
            key={previewId}
            splitScreen={splitScreen}
            freeCrop={splitLayeredFreeCrop}
            splitFraming={{ reframe, freeCrop }}
            preview={preview.data}
            clipGoal={clipGoal}
            loading={createPreview.isPending || (!!previewId && preview.isPending) || preview.data?.status === "queued" || preview.data?.status === "running"}
            error={previewExpired ? t.previewExpired : createPreview.isError || preview.isError || preview.data?.status === "failed" ? preview.data?.error || t.previewFailed : ""}
            t={t}
            maxSelectable={maxSelectable}
            maxOutputClips={maxOutputClips}
            isDemo={isDemo}
            sourceDurationSec={manualSourceDurationSec}
            initialReviewState={reviewState}
            onReviewStateChange={setReviewState}
            selectedCandidates={selectedCandidates}
            setSelectedCandidates={setSelectedCandidates}
            selectedCueStart={selectedCueStart}
            setSelectedCueStart={setSelectedCueStart}
            selectedCueEnd={selectedCueEnd}
            setSelectedCueEnd={setSelectedCueEnd}
            cueRanges={cueRanges}
            setCueRanges={setCueRanges}
            onHookPreview={setReviewHookPreview}
            createPending={locked}
            renderSelected={renderSelected}
            renderMoment={renderMoment}
            getMomentState={getMomentState}
            onRemoveQueuedMoment={(key) => setQueuedMoments((current) => removeQueuedMoment(current, key))}
            onClearQueue={() => setQueuedMoments([])}
            canGenerateSingle={canGenerateSingle}
            singleDisabledReason={singleDisabledReason}
            queuedCount={queuedMoments.length}
            sessionClipsCount={reviewJobActiveClips.length}
            sessionJobId={reviewJobId}
            sessionJobActive={reviewJobIsActive || appendOrCreateReviewJob.isPending}
            onCancelSessionJob={reviewJobId ? () => stopResultJob.mutate(reviewJobId) : undefined}
            cancelSessionPending={!!reviewJobId && cancellingJobId === reviewJobId}
            onViewResults={handleViewResults}
            retry={startReviewScan}
            reviewRef={reviewRef}
            hasSource={hasSource}
            onStartReview={showNextStep ? undefined : startReviewScan}
            onFocusSource={focusSourcePicker}
            startReviewPending={createPreview.isPending}
            startReviewDisabled={locked || momentDetectionUnavailable}
          />
        ) : mode === "auto" ? (
          <p className="px-4 py-3 text-sm leading-relaxed text-muted-foreground">{t.autoDirectHint}</p>
        ) : (
          <>
            <div className="relative min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3.5">
              {dvrWindow ? (
                <div className="space-y-2">
                  <p className="text-xs leading-relaxed text-muted-foreground">{t.liveRangeHint}</p>
                  <p className="text-xs font-medium tabular-nums" role="status">{t.liveWindow.replace("{seconds}", dvrSpan.toLocaleString())}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {[30, 60, 90].map((seconds) => (
                      <Button key={seconds} type="button" size="sm" variant="outline" className="min-h-10"
                        disabled={dvrSpan < seconds || checkingLiveSource || locked}
                        onClick={() => void chooseLastSeconds(seconds)}>
                        {t.liveLast.replace("{seconds}", String(seconds))}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : <p className="text-xs leading-relaxed text-muted-foreground">{t.rangeHint}</p>}
              <div className="space-y-2.5">
                {manualRows.map(({ rangeRow, parts, rowValidation, rowTitle }, index) => {
                  const isTwoPanelSplit = splitScreen.enabled && !threePanel
                  const validBrollClips = splitScreen.clips.filter(isValidClipSource)
                  const showTwoPanelVideoCut =
                    isTwoPanelSplit &&
                    validBrollClips.some((clip) => clip.mediaType !== "image")
                  const isMultiPart = parts.length >= 2
                  const partsAtCap = parts.length >= MAX_SEGMENTS

                  const partStates = parts.map((part, partIdx) => {
                    const pVal = rowValidation.parts[partIdx]
                    const startKey = `${rangeRow.id}:${part.id}:start`
                    const endKey = `${rangeRow.id}:${part.id}:end`
                    const startTouched = Boolean(manualTouched[startKey])
                    const endTouched = Boolean(manualTouched[endKey])
                    const startFocused = activeManualTimeKey === startKey
                    const endFocused = activeManualTimeKey === endKey
                    const partFocused = startFocused || endFocused
                    const partSettled = manualSubmitted || ((startTouched || endTouched) && !partFocused)
                    return {
                      part,
                      partIdx,
                      pVal,
                      startKey,
                      endKey,
                      startTouched,
                      endTouched,
                      startFocused,
                      endFocused,
                      partFocused,
                      partSettled,
                    }
                  })
                  const rowFocused = partStates.some((s) => s.partFocused)
                  const rowTouched = partStates.some((s) => s.startTouched || s.endTouched)
                  const rowSettled = manualSubmitted || (rowTouched && !rowFocused)

                  let firstSettledOverlapIdx: number | null = null
                  for (const ps of partStates) {
                    if (ps.pVal?.overlapWithPrev && rowSettled) {
                      firstSettledOverlapIdx = ps.partIdx
                      break
                    }
                  }
                  const hasSettledMinDur = partStates.some((ps) => ps.pVal?.minDurationInvalid && ps.partSettled)
                  const hasSettledDvrField = partStates.some(
                    (ps) =>
                      (ps.pVal?.startDvrInvalid && (manualSubmitted || (ps.startTouched && !ps.startFocused))) ||
                      (ps.pVal?.endDvrInvalid && (manualSubmitted || (ps.endTouched && !ps.endFocused))),
                  )
                  const hasSettledFormat = partStates.some(
                    (ps) =>
                      (ps.pVal?.startFormatInvalid && (manualSubmitted || (ps.startTouched && !ps.startFocused))) ||
                      (ps.pVal?.endFormatInvalid && (manualSubmitted || (ps.endTouched && !ps.endFocused))),
                  )
                  const hasSettledOrder = partStates.some((ps) => ps.pVal?.endBeforeStart && ps.partSettled)
                  const hasSettledSourceBounds = partStates.some((ps) => ps.pVal?.sourceBoundsInvalid && ps.partSettled)
                  const hasSettledMissing = partStates.some(
                    (ps) => (ps.pVal?.startMissing || ps.pVal?.endMissing) && manualSubmitted,
                  )
                  const maxPartsErr = rowValidation.exceedsMaxParts
                  const maxDurationErr = rowValidation.exceedsMaxDuration && rowSettled
                  const demoDurationErr = rowValidation.exceedsDemoDuration && rowSettled
                  const demoSourceErr = rowValidation.exceedsDemoSource && rowSettled

                  const rowError = maxPartsErr
                    ? t.rangeMaxPartsError.replace("{max}", String(MAX_SEGMENTS))
                    : firstSettledOverlapIdx !== null
                      ? t.rangeOverlapError
                          .replace("{n}", String(firstSettledOverlapIdx + 1))
                          .replace("{prev}", String(firstSettledOverlapIdx))
                      : hasSettledMinDur
                        ? t.rangeMinDurationError
                        : dvrWindow
                          ? hasSettledDvrField || maxDurationErr || hasSettledOrder
                            ? t.liveRangeInvalid
                            : hasSettledMissing
                              ? t.rangeRequired
                              : ""
                          : hasSettledFormat
                            ? t.rangeTimeInvalid
                            : hasSettledOrder
                              ? t.rangeEndBeforeStart
                              : hasSettledSourceBounds
                                ? t.rangeSourceBoundsError.replace(
                                    "{duration}",
                                    formatTimeInput(manualSourceDurationSec ?? 0, { preserveDecimals: true }),
                                  )
                                : demoDurationErr
                                  ? t.rangeDemoDurationError.replace("{max}", String(DEMO_LIMITS.maxRangeDurationSec))
                                  : demoSourceErr
                                    ? t.rangeDemoSourceError.replace("{minutes}", String(Math.round(DEMO_LIMITS.maxSourceSec / 60)))
                                    : maxDurationErr
                                      ? t.rangeMaxDurationError
                                      : hasSettledMissing
                                        ? t.rangeRequired
                                        : ""

                  const effectiveRowDuration =
                    rowValidation.stitchedDurationSec !== null && rowValidation.stitchedDurationSec > 0
                      ? rowValidation.stitchedDurationSec
                      : Math.max(1, formValues.duration)
                  const rowTimeline = isTwoPanelSplit
                    ? rangeRow?.splitParts?.length
                      ? rangeRow.splitParts.flatMap((part) =>
                          part.kind === "broll"
                            ? pruneSplitTimeline(part.splitTimeline, splitScreen.clips)
                            : [],
                        )
                      : pruneSplitTimeline(rangeRow?.splitTimeline, splitScreen.clips)
                    : []
                  const rowClips: SplitScreenClipSource[] = []
                  if (rowTimeline.length) {
                    const seenIds = new Set<string>()
                    for (const seg of rowTimeline) {
                      if (seenIds.has(seg.clipId)) continue
                      const found = splitScreen.clips.find((c) => c.id === seg.clipId)
                      if (found) {
                        seenIds.add(seg.clipId)
                        rowClips.push(found)
                      }
                    }
                  }
                  const clipsFull = splitScreen.clips.length >= SPLIT_SCREEN_MAX_CLIPS
                  const primaryValid =
                    primarySource.kind === "upload"
                      ? Boolean(primarySource.mediaId)
                      : primarySource.kind === "clip"
                        ? Boolean(primarySource.clipId)
                        : /^https?:\/\//i.test(formValues.url.trim())
                  const rowEditCount = countWorkspaceSplitEdits(
                    rowValidation.segments && rowValidation.segments.length >= 2
                      ? rowValidation.segments
                      : rangeRow?.primarySegments,
                    rangeRow?.splitTimeline,
                    rangeRow?.splitParts,
                  )
                  const syncCutSpanExceeded =
                    rowValidation.valid &&
                    rowValidation.startSec !== null &&
                    rowValidation.endSec !== null &&
                    isWorkspacePreviewSpanExceeded({
                      sourceKind: primarySource.kind,
                      startSec: rowValidation.startSec,
                      endSec: rowValidation.endSec,
                      isDesktop,
                    })
                  const previewCapMinutes = String(Math.round(workspacePreviewSpanCapSec(isDesktop) / 60))
                  const syncCutSpanMessage = isMultiPart
                    ? t.workspaceSplitCutSpanExceeded
                        .replace("{n}", String(parts.length))
                        .replace("{minutes}", previewCapMinutes)
                    : t.workspaceSplitCutSpanExceededSingle.replace("{minutes}", previewCapMinutes)
                  const syncCutDisabledReason = !primaryValid
                    ? t.workspaceSplitCutNeedSource
                    : !rowValidation.valid
                      ? t.workspaceSplitCutNeedRange
                      : syncCutSpanExceeded
                        ? syncCutSpanMessage
                        : undefined
                  const maxPartsTooltip = t.rangeMaxPartsReached.replace("{max}", String(MAX_SEGMENTS))
                  return (
                  <div
                    key={rangeRow.id}
                    className="space-y-2.5 rounded-lg border border-border/70 bg-secondary/20 p-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-medium tabular-nums text-muted-foreground">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        {isMultiPart && (
                          <Badge variant="secondary" className="h-5 rounded-md px-1.5 text-[10px] font-medium">
                            {t.rangePartsCount.replace("{count}", String(parts.length))}
                          </Badge>
                        )}
                        {rowValidation.stitchedDurationSec !== null && (
                          <Badge
                            variant="outline"
                            className="h-5 rounded-md px-1.5 font-mono text-[10px] tabular-nums"
                          >
                            {formatTimeInput(rowValidation.stitchedDurationSec, { preserveDecimals: true })}
                          </Badge>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {manualYoutubeVideoId && (
                          <ReviewPreviewButton
                            name={rowTitle}
                            issue={rowValidation.valid ? undefined : formatManualIssue(rowValidation)}
                            onOpen={(trigger) => {
                              manualPreviewTriggerRef.current = trigger
                              setManualPreviewRowId(rangeRow.id)
                            }}
                          />
                        )}
                        {isMultiPart && (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                data-testid={`manual-unmerge-range-${index}`}
                                aria-label={t.unmergeMoment}
                                onClick={() => unmergeRangeCard(index)}
                                className="size-11 shrink-0 text-muted-foreground hover:text-foreground sm:size-7"
                              >
                                <Ungroup aria-hidden="true" className="size-4" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent side="left">{t.unmergeMoment}</TooltipContent>
                          </Tooltip>
                        )}
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex">
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`${t.removeRange} ${index + 1}`}
                                disabled={formValues.ranges.length === 1}
                                onClick={() => {
                                  setCombineRangesError("")
                                  const removedId = rangeRow.id
                                  form.setFieldValue("ranges", form.state.values.ranges.filter((_, i) => i !== index))
                                  setActiveManualTimeKey((current) =>
                                    current?.startsWith(`${removedId}:`) ? null : current,
                                  )
                                  setManualTouched((current) => {
                                    const next: Record<string, boolean> = {}
                                    for (const [key, touched] of Object.entries(current)) {
                                      if (key.startsWith(`${removedId}:`)) continue
                                      next[key] = touched
                                    }
                                    return next
                                  })
                                  setActiveManualIndex((current) => current === null ? null : current === index ? null : current > index ? current - 1 : current)
                                  setManualSplitCutIndex((current) => current === null ? null : current === index ? null : current > index ? current - 1 : current)
                                  setManualClipDialog((current) => current === null ? null : current.index === index ? null : current.index > index ? { ...current, index: current.index - 1 } : current)
                                }}
                                className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-7"
                              >
                                <X aria-hidden="true" className="size-4" />
                              </Button>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent side="left">{t.removeRange}</TooltipContent>
                        </Tooltip>
                      </div>
                    </div>

                    <div className="space-y-2">
                      {partStates.map((ps) => {
                        const { part, partIdx, pVal, startKey, endKey, startTouched, endTouched, startFocused, endFocused, partSettled } = ps
                        const partNum = String(partIdx + 1)
                        const partLabel = t.rangePartLabel.replace("{n}", partNum)
                        const removePartLabel = t.removeRangePart.replace("{n}", partNum)
                        const nextOverlapsThis = Boolean(partStates[partIdx + 1]?.pVal?.overlapWithPrev && rowSettled)
                        const thisOverlapsPrev = Boolean(pVal?.overlapWithPrev && rowSettled)
                        const startInvalid = Boolean(
                          maxPartsErr ||
                          (pVal?.startMissing && manualSubmitted) ||
                          (pVal?.startFormatInvalid && (manualSubmitted || (startTouched && !startFocused))) ||
                          (pVal?.startDvrInvalid && (manualSubmitted || (startTouched && !startFocused))) ||
                          (pVal?.endBeforeStart && partSettled) ||
                          (pVal?.minDurationInvalid && partSettled) ||
                          (pVal?.sourceBoundsInvalid && partSettled) ||
                          thisOverlapsPrev ||
                          maxDurationErr ||
                          demoDurationErr,
                        )
                        const endInvalid = Boolean(
                          maxPartsErr ||
                          (pVal?.endMissing && manualSubmitted) ||
                          (pVal?.endFormatInvalid && (manualSubmitted || (endTouched && !endFocused))) ||
                          (pVal?.endDvrInvalid && (manualSubmitted || (endTouched && !endFocused))) ||
                          (pVal?.endBeforeStart && partSettled) ||
                          (pVal?.minDurationInvalid && partSettled) ||
                          (pVal?.sourceBoundsInvalid && partSettled) ||
                          (pVal?.demoSourceInvalid && rowSettled) ||
                          nextOverlapsThis ||
                          maxDurationErr ||
                          demoDurationErr,
                        )
                        const startInputId = `range-part-start-${rangeRow.id}-${part.id}`
                        const endInputId = `range-part-end-${rangeRow.id}-${part.id}`
                        const startPlaceholder = dvrWindow ? (partIdx === 0 ? "30" : "15") : partIdx === 0 ? "00:00" : "05:00"
                        const endPlaceholder = dvrWindow ? "0" : partIdx === 0 ? "00:30" : "05:20"
                        return (
                          <div
                            key={part.id}
                            className={
                              isMultiPart
                                ? "space-y-1.5 rounded-md border border-border/70 bg-background/50 p-2"
                                : "space-y-1.5"
                            }
                          >
                            {isMultiPart && (
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-medium text-muted-foreground">
                                  {partLabel}
                                </span>
                                <Tooltip>
                                  <TooltipTrigger asChild>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="icon-sm"
                                      data-testid={`manual-remove-part-${index}-${partIdx}`}
                                      aria-label={`${removePartLabel} (${rowTitle})`}
                                      onClick={() => removePartFromCard(index, part.id)}
                                      className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-7"
                                    >
                                      <X aria-hidden="true" className="size-3.5" />
                                    </Button>
                                  </TooltipTrigger>
                                  <TooltipContent side="left">{removePartLabel}</TooltipContent>
                                </Tooltip>
                              </div>
                            )}
                            <div className="grid grid-cols-1 gap-2 min-[340px]:grid-cols-2">
                              <Field className="min-w-0">
                                <FieldLabel htmlFor={startInputId} className="text-xs">
                                  {dvrWindow ? t.liveStartBack : t.startSec}
                                </FieldLabel>
                                <Input
                                  id={startInputId}
                                  type={dvrWindow ? "number" : "text"}
                                  min={dvrWindow ? "0" : undefined}
                                  step={dvrWindow ? "any" : undefined}
                                  autoComplete={dvrWindow ? undefined : "off"}
                                  spellCheck={dvrWindow ? undefined : false}
                                  required
                                  aria-label={`${isMultiPart ? `${partLabel} ` : ""}${dvrWindow ? t.liveStartBack : t.startSec} ${index + 1}`}
                                  aria-invalid={startInvalid || undefined}
                                  aria-describedby={startInvalid && rowError ? `range-error-${rangeRow.id}` : undefined}
                                  max={dvrWindow ? dvrSpan : undefined}
                                  placeholder={startPlaceholder}
                                  value={dvrWindow ? liveOffset(part.start) : part.start}
                                  onFocus={() => setActiveManualTimeKey(startKey)}
                                  onChange={(e) =>
                                    updateRangePartTime(
                                      index,
                                      part.id,
                                      "start",
                                      dvrWindow ? liveOffset(e.target.value) : e.target.value,
                                    )
                                  }
                                  onBlur={(e) => {
                                    setActiveManualTimeKey((current) => (current === startKey ? null : current))
                                    handleManualTimeBlur(index, rangeRow.id, part.id, "start", e.currentTarget.value)
                                  }}
                                  className="min-h-11 rounded-md bg-background font-mono tabular-nums sm:h-9 sm:min-h-9"
                                />
                              </Field>
                              <Field className="min-w-0">
                                <FieldLabel htmlFor={endInputId} className="text-xs">
                                  {dvrWindow ? t.liveEndBack : t.endSec}
                                </FieldLabel>
                                <Input
                                  id={endInputId}
                                  type={dvrWindow ? "number" : "text"}
                                  min={dvrWindow ? "0" : undefined}
                                  step={dvrWindow ? "any" : undefined}
                                  autoComplete={dvrWindow ? undefined : "off"}
                                  spellCheck={dvrWindow ? undefined : false}
                                  required
                                  aria-label={`${isMultiPart ? `${partLabel} ` : ""}${dvrWindow ? t.liveEndBack : t.endSec} ${index + 1}`}
                                  aria-invalid={endInvalid || undefined}
                                  aria-describedby={endInvalid && rowError ? `range-error-${rangeRow.id}` : undefined}
                                  max={dvrWindow ? dvrSpan : undefined}
                                  placeholder={endPlaceholder}
                                  value={dvrWindow ? liveOffset(part.end) : part.end}
                                  onFocus={() => setActiveManualTimeKey(endKey)}
                                  onChange={(e) =>
                                    updateRangePartTime(
                                      index,
                                      part.id,
                                      "end",
                                      dvrWindow ? liveOffset(e.target.value) : e.target.value,
                                    )
                                  }
                                  onBlur={(e) => {
                                    setActiveManualTimeKey((current) => (current === endKey ? null : current))
                                    handleManualTimeBlur(index, rangeRow.id, part.id, "end", e.currentTarget.value)
                                  }}
                                  className="min-h-11 rounded-md bg-background font-mono tabular-nums sm:h-9 sm:min-h-9"
                                />
                              </Field>
                            </div>
                          </div>
                        )
                      })}

                      <div className="flex flex-wrap items-center gap-2">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <span className="inline-flex">
                              <Button
                                type="button"
                                variant="outline"
                                size="icon-sm"
                                data-testid={`manual-add-part-${index}`}
                                aria-label={partsAtCap ? maxPartsTooltip : `${t.addRangePart} (${rowTitle})`}
                                disabled={partsAtCap}
                                onClick={() => addPartToCard(index)}
                                className="size-11 shrink-0 rounded-md sm:size-7"
                              >
                                <Plus aria-hidden="true" className="size-3.5" />
                              </Button>
                            </span>
                          </TooltipTrigger>
                          <TooltipContent side="bottom">
                            {partsAtCap ? maxPartsTooltip : t.addRangePart}
                          </TooltipContent>
                        </Tooltip>
                        {isMultiPart && (
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {parts.length}/{MAX_SEGMENTS}
                          </span>
                        )}
                        {partsAtCap && (
                          <span className="text-[11px] text-muted-foreground">
                            {maxPartsTooltip}
                          </span>
                        )}
                      </div>
                    </div>

                    {rowError && (
                      <p
                        id={`range-error-${rangeRow.id}`}
                        role="alert"
                        className="text-xs leading-snug text-destructive"
                      >
                        {rowError}
                      </p>
                    )}
                    <Field>
                      <div className="flex items-center justify-between gap-2">
                        <FieldLabel htmlFor={`range-hook-${rangeRow.id}`} className="text-xs">
                          {t.clipHookLabel}
                        </FieldLabel>
                        <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                          {Array.from(formValues.ranges[index]?.hookText ?? "").length}/80
                        </span>
                      </div>
                      <Input
                        id={`range-hook-${rangeRow.id}`}
                        type="text"
                        maxLength={80}
                        data-testid={`range-hook-${index}`}
                        value={formValues.ranges[index]?.hookText ?? ""}
                        placeholder={t.clipHookPlaceholder}
                        onFocus={() => setActiveManualIndex(index)}
                        onChange={(event) => {
                          const value = Array.from(event.target.value).slice(0, 80).join("")
                          updateRangeMeta(index, "hookText", value)
                          setActiveManualIndex(index)
                        }}
                        className="h-9 min-h-10 rounded-md bg-background text-xs sm:min-h-9"
                      />
                    </Field>
                    {isTwoPanelSplit && (
                      <div className="space-y-1.5 pt-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {rowClips.length > 0 ? (
                            rowClips.map((clip) => (
                              <span
                                key={clip.id}
                                data-testid={`manual-moment-clip-chip-${index}-${clip.id}`}
                                className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-secondary/50 py-0.5 pl-1.5 pr-1 text-xs"
                              >
                                <button
                                  type="button"
                                  title={st.reviewEditClip}
                                  onClick={() =>
                                    openManualEditClipDialog(index, rowTitle, effectiveRowDuration, clip)
                                  }
                                  className="inline-flex min-h-11 min-w-0 items-center gap-1.5 text-left outline-none hover:text-foreground focus-visible:underline sm:min-h-0"
                                >
                                  <span
                                    aria-hidden="true"
                                    className="size-2 shrink-0 rounded-full"
                                    style={{ backgroundColor: clipColor(clip.id) }}
                                  />
                                  {clip.mediaType === "image" && clip.mediaId && (
                                    <img
                                      src={mediaFileUrl(clip.mediaId)}
                                      alt=""
                                      width={16}
                                      height={16}
                                      className="size-4 shrink-0 rounded-[2px] object-cover"
                                    />
                                  )}
                                  <span className="max-w-[140px] truncate font-medium">
                                    {clip.label || st.broll}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  aria-label={st.reviewRemoveClip}
                                  title={st.reviewRemoveClip}
                                  onClick={() => removeManualClipFromMoment(index, clip.id)}
                                  className="grid size-11 shrink-0 place-items-center rounded text-muted-foreground outline-none transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:ring-1 focus-visible:ring-accent sm:size-4"
                                >
                                  <X aria-hidden="true" className="size-3" />
                                </button>
                              </span>
                            ))
                          ) : validBrollClips.length > 0 ? (
                            <span
                              data-testid={`manual-moment-default-broll-${index}`}
                              title={st.allBrollDefaultHint}
                              className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-dashed border-border/80 bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground"
                            >
                              <span aria-hidden="true" className="inline-flex items-center gap-0.5">
                                {validBrollClips.slice(0, 4).map((clip) => (
                                  <span
                                    key={clip.id}
                                    className="size-1.5 rounded-full"
                                    style={{ backgroundColor: clipColor(clip.id) }}
                                  />
                                ))}
                              </span>
                              <span className="truncate">
                                {st.allBrollDefault} · {validBrollClips.length}
                              </span>
                            </span>
                          ) : null}
                          {showTwoPanelVideoCut && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <span className="inline-flex">
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="icon-sm"
                                    data-testid={`manual-range-sync-cut-${index}`}
                                    aria-label={
                                      syncCutDisabledReason
                                        ? `${t.workspaceSplitCutAction}: ${syncCutDisabledReason}`
                                        : t.workspaceSplitCutAction
                                    }
                                    disabled={Boolean(syncCutDisabledReason)}
                                    onClick={() => setManualSplitCutIndex(index)}
                                    className="relative size-11 shrink-0 rounded-md sm:size-8"
                                  >
                                    <Scissors aria-hidden="true" className="size-3.5" />
                                    {rowEditCount > 0 && (
                                      <span className="absolute -right-1 -top-1 inline-flex min-w-4 items-center justify-center rounded-full bg-secondary px-1 font-mono text-[10px] leading-4 tabular-nums text-foreground ring-1 ring-border">
                                        {rowEditCount}
                                      </span>
                                    )}
                                  </Button>
                                </span>
                              </TooltipTrigger>
                              <TooltipContent side="bottom">
                                {syncCutDisabledReason
                                  ? `${t.workspaceSplitCutAction}: ${syncCutDisabledReason}`
                                  : t.workspaceSplitCutAction}
                              </TooltipContent>
                            </Tooltip>
                          )}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            data-testid={`manual-add-clip-${index}`}
                            disabled={clipsFull}
                            onClick={() =>
                              openManualAddClipDialog(index, rowTitle, effectiveRowDuration)
                            }
                            className="min-h-11 gap-1 px-2.5 text-xs sm:min-h-8"
                          >
                            <Plus aria-hidden="true" className="size-3.5" />
                            <span>{st.reviewAddClip}</span>
                          </Button>
                          {clipsFull && (
                            <span className="text-[11px] text-muted-foreground">
                              {st.clipImageFull}
                            </span>
                          )}
                        </div>
                        {showTwoPanelVideoCut && syncCutSpanExceeded && (
                          <p role="note" className="text-[11px] leading-snug text-muted-foreground">
                            {syncCutSpanMessage}
                          </p>
                        )}
                      </div>
                    )}
                    {isTwoPanelSplit && splitScreen.clips.length > 0 && (
                      <div className="-mx-2.5 -mb-2.5 mt-0.5">
                        <SplitTimelineEditor
                          clips={splitScreen.clips}
                          duration={effectiveRowDuration}
                          value={rowTimeline}
                          onChange={(next) => updateRangeTimeline(index, next)}
                        />
                      </div>
                    )}
                  </div>
                  )
                })}
              </div>
              {combineRangesError && (
                <p role="alert" className="text-xs leading-snug text-destructive">
                  {combineRangesError}
                </p>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2 border-t border-border bg-card/95 px-3.5 py-3 backdrop-blur supports-[backdrop-filter]:bg-card/80">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={formValues.ranges.length >= 10}
                onClick={() => {
                  setCombineRangesError("")
                  form.setFieldValue("ranges", [...form.state.values.ranges, createEmptyClipRange()])
                  setManualSubmitted(false)
                }}
                className="min-h-11 flex-1 gap-1.5 rounded-md sm:h-9 sm:min-h-9"
              >
                <Plus aria-hidden="true" className="size-4" />
                {t.addRange}
              </Button>
              {formValues.ranges.length >= 2 && (() => {
                const combineLabel = t.combineMoments.replace("{count}", String(formValues.ranges.length))
                return (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant="secondary"
                        size="icon-sm"
                        data-testid="manual-combine-ranges"
                        aria-label={combineLabel}
                        onClick={combineRangeCards}
                        className="size-11 shrink-0 rounded-md sm:size-9"
                      >
                        <Layers aria-hidden="true" className="size-4" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="top">{combineLabel}</TooltipContent>
                  </Tooltip>
                )
              })()}
            </div>
          </>
        )}
      </section>
      <div className="order-1 flex min-h-0 min-w-0 flex-col gap-3 lg:order-none lg:col-start-2 lg:row-start-1 lg:h-full lg:overflow-y-auto">
      <section
        data-testid="panel-preview-layout"
        className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm lg:flex-auto lg:shrink-0"
        aria-label={t.sourceMonitor}
      >
        <div className="flex min-h-11 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 py-2 text-sm text-muted-foreground">
          <ToggleGroup
            type="single"
            data-testid="workspace-stage-switcher"
            aria-label={st.stageViewLabel}
            size="sm"
            value={stageView}
            onValueChange={(value) => {
              if (value) setStageView(value as "layout" | "source" | "frame")
            }}
            className="shrink-0 gap-0.5 rounded-lg border border-border bg-secondary/50 p-0.5 dark:bg-background/70"
          >
            <ToggleGroupItem
              value="layout"
              data-testid="stage-switch-layout"
              className="min-h-8 gap-1.5 px-2.5 text-xs data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs dark:data-[state=on]:bg-secondary"
            >
              <LayoutPanelTop aria-hidden="true" className="size-3.5" />
              {st.layoutView}
            </ToggleGroupItem>
            <ToggleGroupItem
              value="source"
              data-testid="stage-switch-source"
              className="min-h-8 gap-1.5 px-2.5 text-xs data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs dark:data-[state=on]:bg-secondary"
            >
              <Play aria-hidden="true" className="size-3.5" />
              {st.sourceVideo}
            </ToggleGroupItem>
            {activeFrame && (
              <ToggleGroupItem
                value="frame"
                data-testid="stage-switch-frame"
                className="min-h-8 gap-1.5 px-2.5 text-xs data-[state=on]:bg-card data-[state=on]:text-foreground data-[state=on]:shadow-xs dark:data-[state=on]:bg-secondary"
              >
                <ImageIcon aria-hidden="true" className="size-3.5" />
                {t.frameViewFrame}
              </ToggleGroupItem>
            )}
          </ToggleGroup>
          {stageView !== "source" && (hookBanner || aspectRatio === "9:16") && (
            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              {hookBanner && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant={showHookPreview ? "secondary" : "outline"}
                      size="sm"
                      aria-pressed={showHookPreview}
                      onClick={() => setShowHookPreview((value) => !value)}
                      className={`min-h-8 gap-1.5 px-2 text-xs sm:px-2.5 ${showHookPreview ? "border-amber-400/50 bg-amber-500/12 text-amber-700 hover:bg-amber-500/18 dark:text-amber-300" : ""}`}
                    >
                      <PanelTop aria-hidden="true" className="hidden size-3.5 sm:block" />
                      {t.hookPreviewButton}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t.hookPreviewTooltip}</TooltipContent>
                </Tooltip>
              )}
              {aspectRatio === "9:16" && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant={showSafeZone ? "secondary" : "outline"}
                      size="sm"
                      aria-pressed={showSafeZone}
                      onClick={() => setShowSafeZone((value) => !value)}
                      className={`min-h-8 gap-1.5 px-2 text-xs sm:px-2.5 ${showSafeZone ? "border-rose-400/50 bg-rose-500/12 text-rose-600 hover:bg-rose-500/18 dark:text-rose-300" : ""}`}
                    >
                      <Scan aria-hidden="true" className="hidden size-3.5 sm:block" />
                      {t.safeZone}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">{t.safeZoneTooltip}</TooltipContent>
                </Tooltip>
              )}
            </div>
          )}
        </div>
        <div className="shrink-0 border-b border-border bg-secondary/20 px-3.5 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="frame-time" className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
              <span>{t.frameTime}</span>
            </label>
            <Input
              id="frame-time"
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder={t.frameTimeHint}
              aria-label={t.frameTime}
              aria-invalid={framePreview.parsedSec === null}
              aria-describedby={framePreview.parsedSec === null ? "frame-time-error" : undefined}
              value={framePreview.timeText}
              onChange={(event) => framePreview.setTimeText(event.target.value)}
              className="h-8 min-h-9 sm:min-h-8 w-20 shrink-0 rounded-md bg-background font-mono text-xs tabular-nums"
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 min-h-9 sm:min-h-8 shrink-0 px-2.5 text-xs"
              disabled={!framePreview.hasUrl || framePreview.parsedSec === null || framePreview.running || cropSourcePreview.running || frameUnavailable}
              onClick={() => framePreview.render()}
            >
              {framePreview.running ? <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/> : <ImageIcon aria-hidden="true" className="mr-1.5 size-3.5"/>}
              {t.framePreview}
            </Button>
            {framePreview.lastAtSec !== null && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="h-8 min-h-9 sm:min-h-8 shrink-0 px-2.5 text-xs"
                disabled={!framePreview.hasUrl || framePreview.running || cropSourcePreview.running || frameUnavailable}
                onClick={() => framePreview.renderAnother()}
              >
                {t.frameAnother}
              </Button>
            )}
            <div className="flex min-w-0 items-center gap-2 sm:ml-auto">
              {framePreview.stale && !framePreview.running ? (
                <span role="status" className="truncate text-[11px] font-medium text-accent">{t.frameStale}</span>
              ) : activeFrame && !framePreview.running ? (
                <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">{t.frameViewFrame} · {formatFrameTime(activeFrame.atSec)}</Badge>
              ) : !framePreview.hasUrl ? (
                <span className="truncate text-[11px] text-muted-foreground">{t.frameNeedUrl}</span>
              ) : !framePreview.running ? (
                <span className="hidden truncate text-[11px] text-muted-foreground 2xl:inline">{t.framePreviewHint}</span>
              ) : null}
            </div>
          </div>
          {framePreview.parsedSec === null && <p id="frame-time-error" role="alert" className="mt-1.5 text-[11px] text-destructive">{t.frameTimeInvalid}</p>}
          {framePreview.running && (
            <div role="status" className="mt-2 flex items-center gap-2.5 rounded-md border border-border/70 bg-background px-2.5 py-1.5">
              <Skeleton className="size-6 shrink-0 rounded-sm"/>
              <div className="min-w-0">
                <span className="flex items-center gap-1.5 text-xs font-medium">
                  <LoaderCircle aria-hidden="true" className="size-3 animate-spin text-accent motion-reduce:animate-none"/>
                  {framePreview.queued ? t.frameQueued : t.frameRendering}
                </span>
                <span className="block text-[11px] text-muted-foreground">{t.frameRenderingHint}</span>
              </div>
            </div>
          )}
          {frameError && <Alert variant="destructive" className="mt-2 px-2.5 py-1.5"><AlertDescription className="text-xs">{frameError}</AlertDescription></Alert>}
        </div>
        <div className="relative flex min-h-0 flex-1 flex-col bg-muted/50 lg:min-h-48 dark:bg-zinc-950/50">
          {stageView === "source" ? (
            <div data-testid="source-video-pane" className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3.5">
                <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
                  {primarySource.label || (formValues.url.trim() ? sourceLabel(formValues.url.trim()) : t.noSource)}
                </span>
                <Badge variant="secondary" className="h-5 shrink-0 rounded-sm px-1.5 font-mono text-[10px] font-normal">
                  {st[primarySource.kind]}
                </Badge>
              </div>
              <div className="flex min-h-[260px] flex-1 items-center justify-center p-4 lg:min-h-0">
                <div className={`relative aspect-video w-full max-w-[760px] overflow-hidden rounded-lg shadow-md ${videoSrc || embed ? "border border-border/80 bg-black" : "border border-border bg-[radial-gradient(ellipse_at_center,var(--monitor-empty-center),var(--monitor-empty-edge))]"}`}>
                  {videoSrc ? (
                    <video className="absolute inset-0 size-full object-contain" src={videoSrc} controls playsInline />
                  ) : embed ? (
                    <iframe
                      key={embed.src}
                      src={embed.src}
                      title={embed.title}
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                      allowFullScreen
                      referrerPolicy="strict-origin-when-cross-origin"
                      className="absolute inset-0 size-full border-0"
                    />
                  ) : (
                    <div className="absolute inset-0 grid place-items-center">
                      <div className="max-w-xs px-5 text-center">
                        <span className="mx-auto mb-3 grid size-12 place-items-center rounded-xl border border-border bg-card text-primary shadow-xs">
                          <Play aria-hidden="true" className="ml-0.5 size-5" />
                        </span>
                        <p className="font-display text-base font-medium text-foreground">{t.sourceStatement}</p>
                        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t.pasteToPreview}</p>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div data-testid="output-preview-pane" className="flex min-h-0 flex-1 flex-col">
              <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-card/40 px-3.5">
                <span className="min-w-0 truncate text-xs font-medium text-muted-foreground">
                  {primarySource.label || (formValues.url.trim() ? sourceLabel(formValues.url.trim()) : st.outputPreview)}
                </span>
                {stageView === "frame" && activeFrame ? (
                  <Badge variant="secondary" className="h-5 min-w-0 max-w-full shrink-0 rounded-sm px-1.5 font-mono text-[10px] font-medium tabular-nums">
                    <span className="truncate">{`${t.frameViewFrame} · ${formatFrameTime(activeFrame.atSec)}`}</span>
                  </Badge>
                ) : (
                  <OutputLayoutMenu layout={workspaceLayout} onSelectLayout={selectWorkspaceLayout}>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      data-testid="output-layout-trigger"
                      aria-label={`${workspaceLayoutLabel}. ${st.switchLayout}`}
                      className="h-5 min-w-0 max-w-full shrink-0 gap-1 rounded-sm px-1.5 font-mono text-[10px] font-medium tabular-nums"
                    >
                      <span className="truncate">{workspaceLayoutLabel}</span>
                      <ChevronDown aria-hidden="true" className="size-2.5 shrink-0 opacity-70" />
                    </Button>
                  </OutputLayoutMenu>
                )}
                {splitLayeredFreeCrop && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        type="button"
                        variant={splitCanvasEditing ? "default" : "outline"}
                        size="icon"
                        data-testid="workspace-split-canvas-edit-toggle"
                        aria-label={splitCanvasEditing ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                        aria-pressed={splitCanvasEditing}
                        onClick={() => {
                          setStageView("layout")
                          setSplitCanvasEditing((v) => !v)
                        }}
                        className="size-11 shrink-0 sm:size-8"
                      >
                        <Layers aria-hidden="true" className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      {splitCanvasEditing ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
                <div className={`flex items-center justify-center p-4 ${cropEditing ? "h-[520px] shrink-0 sm:h-[460px] lg:h-auto lg:min-h-0 lg:flex-1" : outputWellHeightClass}`}>
                {cropEditing ? (
                  <FreeCropSource
                    src={videoSrc}
                    preview={cropSourcePreview}
                    blocked={frameUnavailable}
                    busy={framePreview.running}
                    aspectRatio={aspectRatio}
                    targetWidth={freeCropTarget.width}
                    targetHeight={freeCropTarget.height}
                    crop={freeCrop}
                    onChange={splitScreen.enabled && !splitLayeredFreeCrop ? undefined : (crop) => form.setFieldValue("freeCrop", crop)}
                    onSourceLoad={splitCanvasEditing && !splitLayeredFreeCrop ? seedSplitCanvas : undefined}
                    fallback={renderOutputOverlay(false)}
                    onExitLayered={
                      splitLayeredFreeCrop
                        ? toggleSplitPrimaryFreeCanvas
                        : () => form.setFieldValue("freeCrop", DEFAULT_FREE_CROP)
                    }
                    overlay={outputOverlay}
                    renderOutput={splitLayeredFreeCrop ? (primaryPanel) => (
                      <WorkspaceLayoutPreview
                        layout={workspaceLayout}
                        splitScreen={splitScreen}
                        layeredFreeCrop={splitLayeredFreeCrop}
                        primaryPanel={primaryPanel}
                      />
                    ) : undefined}
                  />
                ) : outputOverlay}
              </div>
            </div>
          )}
        </div>
      </section>
      </div>
      <aside
        data-testid="panel-tools-settings"
        className="order-3 relative min-h-0 min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-sm lg:order-none lg:col-start-3 lg:row-start-1 lg:flex lg:h-full lg:max-h-full lg:flex-col"
      >
        <div className="flex min-h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
          <h2 className="truncate font-display text-base font-medium">{t.toolsAndSettings}</h2>
          <WorkspaceTemplatesMenu currentSettings={currentTemplateSettings} activeTemplateId={activeTemplateId} onApply={(template) => applyWorkspaceTemplate(template)} onActiveTemplateChange={setActiveTemplateId} />
        </div>
        {(activeWorkspace || activeWorkspaceId === WORKSPACE_UNCATEGORIZED) && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/80 bg-secondary/25 px-4 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5">
              {activeWorkspace ? (
                <>
                  {workspaceColorDotClass(activeWorkspace.color) ? (
                    <span
                      aria-hidden="true"
                      className={`size-2 shrink-0 rounded-full ${workspaceColorDotClass(activeWorkspace.color)}`}
                    />
                  ) : (() => {
                    const WsIcon = workspaceIconComponent(activeWorkspace.icon)
                    return <WsIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  })()}
                  <span className="truncate font-medium text-foreground">{activeWorkspace.name}</span>
                </>
              ) : (
                <>
                  <Inbox aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-medium text-foreground">{t.workspaces.uncategorized}</span>
                </>
              )}
            </div>
            {activeWorkspace && (
              <div className="flex shrink-0 items-center gap-1">
                {activeWorkspace.preset && !activeWorkspacePresetMatches && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      applyPresetSettings(activeWorkspace.preset!, {
                        label: activeWorkspace.name,
                        source: "workspace",
                      })
                    }
                    className="h-8 px-2 text-xs text-muted-foreground hover:text-foreground sm:h-7"
                  >
                    {t.workspaces.applyPresetAction}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={saveWorkspacePreset.isPending}
                  onClick={() =>
                    saveWorkspacePreset.mutate({
                      id: activeWorkspace.id,
                      preset: currentTemplateSettings,
                    })
                  }
                  className="h-8 max-w-[14rem] gap-1.5 px-2 text-xs sm:h-7"
                >
                  {saveWorkspacePreset.isPending ? (
                    <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <BookmarkCheck aria-hidden="true" className="size-3.5 shrink-0" />
                  )}
                  <span className="truncate">
                    {saveWorkspacePreset.isPending
                      ? t.workspaces.savingPreset
                      : t.workspaces.saveCurrentToWorkspace.replace("{name}", activeWorkspace.name)}
                  </span>
                </Button>
              </div>
            )}
          </div>
        )}
        {isEditing && <div role="status" className="shrink-0 border-b border-accent/30 bg-accent/10 px-4 py-2.5 text-xs"><div className="flex items-start justify-between gap-2"><div className="flex min-w-0 items-start gap-2"><Pencil aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-accent" /><div className="min-w-0"><p className="font-medium text-foreground">{t.editingJobBanner.replace("{id}", editJobId.slice(0, 8))}</p><p className="mt-0.5 leading-relaxed text-muted-foreground">{isActive(editingJob) ? t.editingJobActiveHint : t.editingJobHint}</p></div></div><Button type="button" variant="ghost" size="sm" className="h-7 shrink-0 px-2 text-xs" onClick={() => void navigate({ to: "/", search: selectedJobId ? { job: selectedJobId } : {} })}>{t.cancelEdit}</Button></div></div>}
        <div className="relative min-h-0 flex-1 overflow-y-auto px-4 py-4"><div className="relative space-y-4">
          {aspectRatio==='9:16'&&<SplitScreenPanel selectImage={(side,id,name)=>setSplit(current=>setPanelImage(current,side,id,name))} targetDurationSec={formValues.duration} value={splitScreen} summaries={preview.data?.brollSummaries} onChange={next=>{if(next.enabled){setFacecam(false);setTwoSpeakers(false)}setSplit(next)}}/>}
          <Field>
            <FieldLabel>{t.creationMode}</FieldLabel>
            <ToggleGroup
              type="single"
              aria-label={t.creationMode}
              value={mode}
              onValueChange={(value) => {
                if (value && value !== mode) {
                  setMode(value as "auto" | "manual")
                  setManualSubmitted(false)
                  setActiveManualTimeKey(null)
                }
              }}
              className="grid w-full grid-cols-2 gap-1 rounded-md bg-secondary p-1"
            >
              <ToggleGroupItem
                value="auto"
                disabled={momentDetectionUnavailable}
                className="h-9 rounded-sm text-sm font-medium text-foreground hover:bg-background/60 data-[state=on]:bg-accent data-[state=on]:text-accent-foreground"
              >
                {t.autoMode}
              </ToggleGroupItem>
              <ToggleGroupItem
                value="manual"
                className="h-9 rounded-sm text-sm font-medium text-foreground hover:bg-background/60 data-[state=on]:bg-accent data-[state=on]:text-accent-foreground"
              >
                {t.manualMode}
              </ToggleGroupItem>
            </ToggleGroup>
          </Field>
          {mode === "auto" && <Field><FieldLabel htmlFor="source-duration-select">{t.videoDurationScan}</FieldLabel><Select value={maxSourceChoice} onValueChange={setMaxSourceChoice}><SelectTrigger id="source-duration-select" className="h-11 w-full rounded-md"><SelectValue /></SelectTrigger><SelectContent>{!isDemo && <SelectItem value="full">{t.fullVideo}</SelectItem>}<SelectItem value="600">{t.tenMinutes}</SelectItem><SelectItem value="1200">{t.twentyMinutes}</SelectItem><SelectItem value="1800">{t.thirtyMinutes}</SelectItem><SelectItem value="3600">{t.sixtyMinutes}</SelectItem><SelectItem value="5400">{t.ninetyMinutes}</SelectItem><SelectItem value="7200">{t.twoHours}</SelectItem><SelectItem value="custom">{t.customDuration}</SelectItem></SelectContent></Select><FieldDescription>{isDemo ? t.demoScanHint : t.scanDurationHint}</FieldDescription>{maxSourceChoice === "custom" && <Field className="mt-3"><FieldLabel htmlFor="custom-source-minutes">{t.customMinutesLabel}</FieldLabel><Input id="custom-source-minutes" type="number" min={1} max={maxCustomMinutes} step={1} inputMode="numeric" value={formValues.customMinutes} aria-invalid={!validCustomMinutes} onChange={(event) => form.setFieldValue("customMinutes", event.target.value)} required className="h-11 rounded-md tabular-nums" />{!validCustomMinutes && <FieldDescription className="text-destructive">{isDemo ? t.demoScanHint : t.customMinutesInvalid}</FieldDescription>}</Field>}</Field>}
          {!isLive && <Field>
            <FieldLabel id="transcript-source-label">{t.transcriptSource}</FieldLabel>
            <RadioGroup
              aria-labelledby="transcript-source-label"
              aria-describedby="transcript-source-hint"
              value={transcriptSource}
              onValueChange={(value) => {
                if (!isTranscriptSource(value)) return
                if (isDemo && value !== "youtube") {
                  trackUserEvent("locked_feature_clicked", { feature: "live_chat_stt", source: `transcript_${value}` })
                  toast.info(t.demoSttLocked)
                  return
                }
                setTranscriptSource(value)
              }}
              className="grid grid-cols-1 gap-1.5 rounded-lg bg-secondary p-1 sm:grid-cols-3"
            >
              {TRANSCRIPT_SOURCES.map((value) => {
                const Icon = transcriptSourceIcons[value]
                const lockedOption = isDemo && value !== "youtube"
                return (
                  <label
                    key={value}
                    htmlFor={`transcript-source-${value}`}
                    onClick={lockedOption ? (event) => {
                      event.preventDefault()
                      trackUserEvent("locked_feature_clicked", { feature: "live_chat_stt", source: `transcript_${value}` })
                      toast.info(t.demoSttLocked)
                    } : undefined}
                    className={`group relative flex min-w-0 items-center gap-2 rounded-md border border-transparent px-2 py-2 transition-colors sm:flex-col sm:justify-center sm:gap-0.5 sm:px-1.5 sm:text-center has-[:checked]:border-accent/50 has-[:checked]:bg-accent/15 has-[:checked]:shadow-sm has-[[data-state=checked]]:border-accent/50 has-[[data-state=checked]]:bg-accent/15 has-[[data-state=checked]]:shadow-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring ${lockedOption ? "cursor-not-allowed opacity-55 hover:bg-card/40" : "cursor-pointer hover:bg-card/60"}`}
                  >
                    <RadioGroupItem
                      id={`transcript-source-${value}`}
                      value={value}
                      disabled={lockedOption}
                      aria-label={t.transcriptSourceOptions[value]}
                      className="sr-only"
                    />
                    {lockedOption ? (
                      <Lock aria-hidden="true" className="mb-0.5 size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <Icon
                        aria-hidden="true"
                        className="mb-0.5 size-4 shrink-0 text-muted-foreground transition-colors group-has-[:checked]:text-accent group-has-[[data-state=checked]]:text-accent"
                      />
                    )}
                    <span className="min-w-0 space-y-0.5">
                      <span className="block text-xs font-medium leading-tight text-foreground">
                        <span className="sm:hidden">{t.transcriptSourceOptions[value]}</span>
                        <span className="hidden sm:inline">{t.transcriptSourceShort[value]}</span>
                      </span>
                      <span className="block text-[10px] leading-tight text-muted-foreground group-has-[:checked]:text-foreground/80 group-has-[[data-state=checked]]:text-foreground/80">
                        {lockedOption ? t.demoLockedBadge : t.transcriptSourceSub[value]}
                      </span>
                    </span>
                  </label>
                )
              })}
            </RadioGroup>
            <FieldDescription id="transcript-source-hint" aria-live="polite" className="text-xs leading-relaxed">
              <span className="font-medium text-foreground">{t.transcriptSourceOptions[transcriptSource]}</span>
              {" — "}
              {isDemo ? t.demoSttLocked : t.transcriptSourceHints[transcriptSource]}
            </FieldDescription>
          </Field>}
           <Field><FieldLabel id="aspect-ratio-label">{t.outputFormat}</FieldLabel><RadioGroup aria-labelledby="aspect-ratio-label" value={aspectRatio} onValueChange={changeAspectRatio} className="grid grid-cols-3 gap-1.5 rounded-lg bg-secondary p-1">{([{ value: "9:16", shape: "h-5 w-3" }, { value: "1:1", shape: "size-4" }, { value: "16:9", shape: "w-6 h-3.5" }] as const).map(({ value, shape }) => <label key={value} htmlFor={`aspect-${value}`} className="group relative flex min-w-0 cursor-pointer flex-col items-center justify-center gap-1.5 rounded-md border border-transparent px-1 py-2.5 !transition-none has-[:checked]:border-accent/50 has-[:checked]:bg-accent/15 has-[:checked]:shadow-sm hover:bg-card/60"><RadioGroupItem id={`aspect-${value}`} value={value} className="sr-only"/><span aria-hidden="true" className={`block ${shape} rounded-[3px] border-2 border-muted-foreground group-has-[:checked]:border-accent`}/><span className="font-mono text-xs font-semibold tabular-nums text-foreground">{value}</span></label>)}</RadioGroup><p className="mt-2 truncate text-xs text-muted-foreground">{{ "9:16": t.aspectPortrait, "1:1": t.aspectSquare, "16:9": t.aspectLandscape }[aspectRatio]}</p></Field>
            <Field className={reframeDisabled ? "opacity-50" : undefined}>
              <FieldLabel id="reframe-label">{splitScreen.enabled ? t.reframePrimaryPanel : t.freeCropReframe}</FieldLabel>
              <RadioGroup
                disabled={reframeDisabled}
                aria-labelledby="reframe-label"
                value={aspectRatio === "16:9" && reframe !== "free_crop" ? "center_crop" : reframe}
                onValueChange={(value) => selectReframe(value as Job["reframe"])}
                className="mt-2 grid min-w-0 gap-1.5"
              >
                {reframeOptions.map((option) => (
                  <label key={option.value} htmlFor={`reframe-${option.value}`} className="flex min-h-11 min-w-0 cursor-pointer items-start gap-2 rounded-md px-2 py-2 transition-colors has-[:checked]:bg-accent/15 has-[:checked]:ring-1 has-[:checked]:ring-accent/40 hover:bg-secondary/50 has-[:disabled]:cursor-not-allowed motion-reduce:transition-none">
                    <RadioGroupItem id={`reframe-${option.value}`} value={option.value} className="mt-0.5 shrink-0" />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium leading-5 text-foreground">{option.label}</span>
                      {option.hint && <span className="block whitespace-normal text-xs leading-4 text-muted-foreground">{option.hint}</span>}
                    </span>
                  </label>
                ))}
              </RadioGroup>
              {reframeDisabled && <FieldDescription>{t.reframeIgnored}</FieldDescription>}
              {splitScreen.enabled && aspectRatio === "9:16" && (
                <div className="mt-2 flex items-center justify-between gap-2 rounded-md border border-border bg-card/60 px-2.5 py-2">
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">{t.freeCanvasPrimaryPanel}</p>
                    <p className="text-[11px] text-muted-foreground">
                      {splitLayeredFreeCrop
                        ? t.freeCanvasLayersSummary.replace("{count}", String(splitLayeredFreeCrop.layers.length))
                        : t.freeCanvasHint}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {splitLayeredFreeCrop && (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Button
                            type="button"
                            size="icon"
                            variant={splitCanvasEditing ? "default" : "outline"}
                            aria-label={splitCanvasEditing ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                            aria-pressed={splitCanvasEditing}
                            onClick={() => {
                              setStageView("layout")
                              setSplitCanvasEditing((v) => !v)
                            }}
                            className="size-11 sm:size-8"
                          >
                            <Pencil aria-hidden="true" className="size-3.5" />
                          </Button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                          {splitCanvasEditing ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                        </TooltipContent>
                      </Tooltip>
                    )}
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          type="button"
                          size="icon"
                          variant={splitLayeredFreeCrop ? "default" : "outline"}
                          data-testid="inspector-split-free-canvas-toggle"
                          aria-label={splitLayeredFreeCrop ? t.freeCanvasDisable : t.freeCanvasEnable}
                          aria-pressed={Boolean(splitLayeredFreeCrop)}
                          onClick={toggleSplitPrimaryFreeCanvas}
                          className="size-11 sm:size-8"
                        >
                          <Layers aria-hidden="true" className="size-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent side="bottom">
                        {splitLayeredFreeCrop ? t.freeCanvasDisable : t.freeCanvasEnable}
                      </TooltipContent>
                    </Tooltip>
                  </div>
                </div>
              )}
            </Field>
            <Field>
              <FieldLabel>{t.processingOptions}</FieldLabel>
              <div className="divide-y divide-border border-y border-border">
                {[
                  {
                    key: "two-speakers",
                    icon: Users,
                    label: t.twoSpeakers,
                    hint: aspectRatio === "9:16" ? t.twoSpeakersHint : t.twoSpeakersUnavailable,
                    checked: twoSpeakers,
                    unavailable: aspectRatio !== "9:16",
                    onChange: (checked: boolean) => {
                      setTwoSpeakers(checked)
                      if (checked) {setSplit(v=>({...v,enabled:false}));setFacecam(false)}
                    },
                  },
                  {
                    key: "facecam",
                    icon: Video,
                    label: t.facecam,
                    hint: aspectRatio === "9:16" ? t.facecamHint : t.facecamUnavailable,
                    checked: facecam,
                    unavailable: aspectRatio !== "9:16",
                    onChange: (checked: boolean) => {
                      if(checked)setSplit(v=>({...v,enabled:false}));setFacecam(checked)
                      if (checked) setTwoSpeakers(false)
                    },
                  },
                  {
                    key: "burn-captions",
                    icon: Captions,
                    label: t.burnCaptions,
                    hint: isLive ? t.liveCaptionSource : t.burnCaptionsHint,
                    checked: captions,
                    unavailable: false,
                    onChange: setCaptions,
                  },
                  {
                    key: "hook-banner",
                    icon: PanelTop,
                    label: t.hookBanner,
                    hint: t.hookBannerHint,
                    checked: hookBanner,
                    unavailable: false,
                    onChange: setHookBanner,
                  },
                  {
                    key: "normalize-audio",
                    icon: AudioLines,
                    label: t.normalizeAudio,
                    hint: t.normalizeAudioHint,
                    checked: normalizeAudio,
                    unavailable: false,
                    onChange: setNormalizeAudio,
                  },
                  ...(mode === "auto" && (isDemo || isEditing)
                    ? [{
                        key: "review-first",
                        icon: ListChecks,
                        label: t.reviewMoments,
                        hint: isDemo ? t.demoReviewRequired : t.reviewMomentsHint,
                        checked: scanFirst,
                        unavailable: isDemo,
                        onChange: changeReviewFirst,
                      }]
                    : []),
                ].map(({ key, icon: Icon, label, hint, checked, unavailable, onChange }) => (
                  <div key={key} className="relative">
                    <label
                      htmlFor={`opt-${key}`}
                      className={`relative flex min-h-12 w-full items-center gap-3 py-2.5 text-left transition-colors ${unavailable ? "cursor-not-allowed opacity-50" : "cursor-pointer hover:bg-secondary/40"}`}
                    >
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-medium">{label}</span>
                        <span className="block text-xs leading-relaxed text-muted-foreground">{hint}</span>
                      </span>
                      <Switch
                        id={`opt-${key}`}
                        aria-label={label}
                        checked={checked}
                        disabled={unavailable}
                        onCheckedChange={onChange}
                      />
                    </label>
                    {key === "hook-banner" && hookBanner && (
                      <div className="relative mb-3 space-y-2 rounded-lg border border-border/70 bg-secondary/30 p-2.5">
                        <HookTemplatePreview
                          template={hookTemplate}
                          text={effectiveHookPreviewText}
                          displayMode={hookDisplayMode}
                          overlayDuration={hookOverlayDuration}
                          positionCenter={hookPositionCenter}
                          motion={showHookPreview ? hookMotion.style : undefined}
                          visible={showHookPreview ? hookMotion.overlayVisible : true}
                          hasMotion={!isNoHookMotion(hookMotion.pair)}
                          onReplay={() => {
                            setShowHookPreview(true)
                            hookMotion.replay()
                          }}
                        />
                        <HookTemplatePicker
                          value={hookTemplate}
                          label={st.hookStyle}
                          onChange={(next) => {
                            setHookTemplate(next)
                            setShowHookPreview(true)
                          }}
                        />
                        <div className="flex items-center justify-between gap-2">
                          <label htmlFor="hook-preview-text" className="text-[11px] font-medium text-foreground">
                            {t.hookPreviewInputLabel}
                          </label>
                          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            {hookPreviewText.length}/80
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Input
                            id="hook-preview-text"
                            type="text"
                            maxLength={80}
                            value={hookPreviewText}
                            placeholder={derivedHookSample}
                            onChange={(event) => setHookPreviewText(event.target.value)}
                            aria-describedby="hook-preview-hint"
                            className="h-8 min-w-0 flex-1 rounded-md bg-background px-2.5 text-xs"
                          />
                          <Button
                            type="button"
                            variant={showHookPreview ? "secondary" : "outline"}
                            size="sm"
                            aria-pressed={showHookPreview}
                            onClick={() => setShowHookPreview((value) => !value)}
                            className={`h-8 shrink-0 gap-1 px-2.5 text-xs ${showHookPreview ? "border-amber-400/50 bg-amber-500/12 text-amber-700 hover:bg-amber-500/18 dark:text-amber-300" : ""}`}
                          >
                            <PanelTop aria-hidden="true" className="size-3.5" />
                            {showHookPreview ? t.hookPreviewHide : t.hookPreviewShow}
                          </Button>
                        </div>
                        <div className="space-y-1.5">
                          <span className="block text-[11px] font-medium text-foreground">{t.hookDisplayModeLabel}</span>
                          <ToggleGroup
                            type="single"
                            value={hookDisplayMode}
                            onValueChange={(value) => {
                              if (!value) return
                              setHookDisplayMode(value as HookDisplayMode)
                              setShowHookPreview(true)
                            }}
                            aria-label={t.hookDisplayModeLabel}
                            spacing={1}
                            className="grid w-full grid-cols-2 rounded-lg border border-border bg-background p-0.5"
                          >
                            {HOOK_DISPLAY_MODES.map((modeOption) => (
                              <ToggleGroupItem
                                key={modeOption}
                                value={modeOption}
                                size="sm"
                                className="min-h-11 rounded-md px-2 text-xs font-medium data-[state=on]:bg-secondary data-[state=on]:text-foreground sm:min-h-8"
                              >
                                {t.hookDisplayModes[modeOption]}
                              </ToggleGroupItem>
                            ))}
                          </ToggleGroup>
                        </div>
                        {hookDisplayMode === "live_overlay" && (
                          <div className="space-y-1.5">
                            <span className="block text-[11px] font-medium text-foreground">{t.hookOverlayDurationLabel}</span>
                            <ToggleGroup
                              type="single"
                              value={String(hookOverlayDuration)}
                              onValueChange={(value) => {
                                if (!value) return
                                setHookOverlayDuration(value === "full_clip" ? "full_clip" : Number(value))
                                setShowHookPreview(true)
                              }}
                              aria-label={t.hookOverlayDurationLabel}
                              spacing={1}
                              className="grid w-full grid-cols-4 rounded-lg border border-border bg-background p-0.5"
                            >
                              {HOOK_OVERLAY_DURATION_PRESETS.map((sec) => (
                                <ToggleGroupItem
                                  key={sec}
                                  value={String(sec)}
                                  size="sm"
                                  className="min-h-11 rounded-md px-1 font-mono text-xs tabular-nums data-[state=on]:bg-secondary data-[state=on]:text-foreground sm:min-h-8"
                                >
                                  {sec}s
                                </ToggleGroupItem>
                              ))}
                              <ToggleGroupItem
                                value="full_clip"
                                size="sm"
                                className="min-h-11 rounded-md px-1 text-[11px] data-[state=on]:bg-secondary data-[state=on]:text-foreground sm:min-h-8"
                              >
                                {t.hookOverlayDurationFull}
                              </ToggleGroupItem>
                            </ToggleGroup>
                          </div>
                        )}
                        {hookDisplayMode === "live_overlay" && (
                          <HookOverlayPositionControl
                            value={hookOverlayPosition}
                            center={hookPositionCenter}
                            overlapsCaptions={overlapsCaptions}
                            onChange={(position) => {
                              setHookOverlayPosition(position)
                              setShowHookPreview(true)
                            }}
                          />
                        )}
                        <HookMotionControls
                          motion={hookMotion}
                          show={() => setShowHookPreview(true)}
                          hint={
                            hookDisplayMode === "live_overlay"
                              ? hookOverlayDuration === "full_clip"
                                ? t.hookOverlayFullHint
                                : t.hookOverlayFadeHint.replace("{duration}", `${hookOverlayDuration}s`)
                              : undefined
                          }
                        />
                        <p id="hook-preview-hint" className="text-[11px] leading-relaxed text-muted-foreground">
                          {t.hookPreviewInputHint}
                        </p>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </Field>
           {captions && <Field className="rounded-lg border border-border/80 bg-secondary/20 p-3">
             <FieldLabel>{t.captionStyle}</FieldLabel>
             <FieldDescription className="mb-3 text-xs">{t.captionStyleHint}</FieldDescription>
             <CaptionStyleEditor value={captionStyle} onChange={setCaptionStyle} twoSpeakers={twoSpeakers} />
           </Field>}
           <Field className="relative rounded-lg border border-border/80 bg-secondary/20 p-3">
             <div className="relative flex items-center justify-between gap-2">
               <div className="flex min-w-0 items-center gap-2">
                 <FieldLabel htmlFor="watermark-enabled">{t.overlayLayers}</FieldLabel>
                 {watermarkEnabled && (
                   <Badge variant="secondary" className="h-5 px-1.5 font-mono text-[10px] tabular-nums">
                     {watermarkLayers.length} / {WATERMARK_MAX_PER_JOB}
                   </Badge>
                 )}
               </div>
               <Switch id="watermark-enabled" aria-label={t.overlayLayers} checked={watermarkEnabled} onCheckedChange={toggleWatermarkEnabled}/>
             </div>
             <FieldDescription>{t.watermarkHint}</FieldDescription>
             <div className="mt-2">{layerTools.controls}</div>
             {watermarkEnabled && activeSelectedLayer && <div className="mt-3 space-y-3">
               <div className="space-y-1.5">
                 <div className="space-y-1" role="list" aria-label={t.overlayLayers}>
                   {watermarkLayers.map((layer, index) => {
                     const wm = watermarkMap.get(layer.watermarkId)
                     const isSelected = layer.layerId === activeSelectedLayer.layerId
                     const isVideo = isVideoWatermark(wm)
                     const hasCk = isVideo && Boolean(layer.chromaKey?.enabled)
                     const layerNum = index + 1
                     return (
                       <div
                         key={layer.layerId}
                         role="listitem"
                         className={`flex items-center gap-1.5 rounded-lg border px-2 py-1.5 transition-colors ${
                           isSelected
                             ? "border-accent bg-accent/10 shadow-2xs"
                             : "border-border/70 bg-card/70 hover:border-accent/40 hover:bg-card"
                         }`}
                       >
                         <button
                           type="button"
                           aria-current={isSelected ? "true" : undefined}
                           onClick={() => setSelectedLayerId(layer.layerId)}
                           className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                         >
                           <span className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-md border border-border/80 bg-[linear-gradient(45deg,var(--muted)_25%,transparent_25%,transparent_75%,var(--muted)_75%),linear-gradient(45deg,var(--muted)_25%,transparent_25%,transparent_75%,var(--muted)_75%)] bg-[length:8px_8px] bg-[position:0_0,4px_4px] text-[10px] text-muted-foreground">
                             {wm ? <WatermarkMedia watermark={wm} chromaKey={layer.chromaKey} compact className="size-full"/> : "—"}
                           </span>
                           <span className="min-w-0 flex-1">
                             <span className="flex items-center gap-1.5">
                               <span className={`shrink-0 font-mono text-[10px] font-semibold tabular-nums ${isSelected ? "text-accent" : "text-muted-foreground"}`}>#{layerNum}</span>
                               <span className="min-w-0 truncate text-xs font-medium text-foreground">{wm?.name ?? t.watermarkSelectAsset}</span>
                             </span>
                             {(isVideo || hasCk) && (
                               <span className="mt-0.5 flex items-center gap-1">
                                 {isVideo && <Badge variant="secondary" className="h-3.5 rounded-sm px-1 text-[9px] leading-none">{t.watermarkVideoBadge}</Badge>}
                                 {hasCk && (
                                   <Badge variant="secondary" className="h-3.5 gap-0.5 rounded-sm px-1 font-mono text-[9px] leading-none">
                                     <span aria-hidden="true" className="size-1.5 rounded-full border border-black/20" style={{ backgroundColor: layer.chromaKey?.color ?? DEFAULT_CHROMA_KEY.color }}/>
                                     {t.watermarkChromaKeyShort}
                                   </Badge>
                                 )}
                               </span>
                             )}
                           </span>
                         </button>
                         <div className="flex shrink-0 items-center gap-1.5 sm:gap-0.5">
                           {watermarkLayers.length > 1 && (
                             <>
                               <Button
                                 type="button"
                                 variant="ghost"
                                 size="icon-xs"
                                 className="size-9 sm:size-6"
                                 disabled={index === 0}
                                 aria-label={t.watermarkMoveUp.replace("{index}", String(layerNum))}
                                 title={t.watermarkMoveUp.replace("{index}", String(layerNum))}
                                 onClick={() => moveWatermarkLayer(layer.layerId, -1)}
                               >
                                 <ArrowUp aria-hidden="true"/>
                               </Button>
                               <Button
                                 type="button"
                                 variant="ghost"
                                 size="icon-xs"
                                 className="size-9 sm:size-6"
                                 disabled={index === watermarkLayers.length - 1}
                                 aria-label={t.watermarkMoveDown.replace("{index}", String(layerNum))}
                                 title={t.watermarkMoveDown.replace("{index}", String(layerNum))}
                                 onClick={() => moveWatermarkLayer(layer.layerId, 1)}
                               >
                                 <ArrowDown aria-hidden="true"/>
                               </Button>
                             </>
                           )}
                           <Button
                             type="button"
                             variant="ghost"
                             size="icon-xs"
                             aria-label={t.watermarkRemoveLayer.replace("{index}", String(layerNum))}
                             title={t.watermarkRemoveLayer.replace("{index}", String(layerNum))}
                             className="size-9 text-muted-foreground hover:text-destructive sm:size-6"
                             onClick={() => removeWatermarkLayer(layer.layerId)}
                           >
                             <X aria-hidden="true"/>
                           </Button>
                         </div>
                       </div>
                     )
                   })}
                 </div>
                 {watermarkLayers.length > 1 && (
                   <p className="text-[11px] text-muted-foreground">
                     {t.watermarkStackHint.replace("{count}", String(watermarkLayers.length))}
                   </p>
                 )}
               </div>

               {watermarkLayers.length > 1 && (
                 <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                   <span className="min-w-0 truncate text-xs font-medium text-foreground">
                     {t.watermarkLayerLabel.replace("{index}", String(activeSelectedLayerIndex + 1))}
                     {selectedWatermark ? ` · ${selectedWatermark.name}` : ""}
                   </span>
                   <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                     {Math.round(activeSelectedLayer.x * 100)}%, {Math.round(activeSelectedLayer.y * 100)}%
                   </span>
                 </div>
               )}

               {!activeSelectedLayer.text && <WatermarkManager
                 compact
                 selectedId={activeSelectedLayer.watermarkId}
                 onDeleted={handleWatermarkAssetDeleted}
                 onSelect={(watermark) => {
                   if (!watermark.id) return
                   updateWatermarkLayer(activeSelectedLayer.layerId, (layer) => ({
                     ...stripLayerId(layer),
                     watermarkId: watermark.id,
                     ...(isVideoWatermark(watermark) ? {} : { chromaKey: undefined }),
                   }))
                 }}
               />}
               <div className="space-y-2"><div className="flex items-center justify-between gap-2"><FieldLabel htmlFor="watermark-size" className="text-xs font-normal text-muted-foreground">{t.watermarkSize}</FieldLabel><span className="font-mono text-xs tabular-nums text-foreground">{Math.round(activeSelectedLayer.scale * 100)}%</span></div><input id="watermark-size" type="range" min={WATERMARK_SCALE_MIN} max={WATERMARK_SCALE_MAX} step={0.01} value={activeSelectedLayer.scale} onChange={(event) => updateWatermarkLayer(activeSelectedLayer.layerId, (layer) => ({ ...stripLayerId(layer), scale: clamp(Number(event.target.value), WATERMARK_SCALE_MIN, WATERMARK_SCALE_MAX) }))} className="h-8 w-full cursor-pointer accent-accent sm:h-5"/></div>
               <div className="space-y-2"><div className="flex items-center justify-between gap-2"><FieldLabel htmlFor="watermark-opacity" className="text-xs font-normal text-muted-foreground">{t.watermarkOpacity}</FieldLabel><span className="font-mono text-xs tabular-nums text-foreground">{Math.round(activeSelectedLayer.opacity * 100)}%</span></div><input id="watermark-opacity" type="range" min={0.1} max={1} step={0.05} value={activeSelectedLayer.opacity} onChange={(event) => updateWatermarkLayer(activeSelectedLayer.layerId, (layer) => ({ ...stripLayerId(layer), opacity: clamp(Number(event.target.value), 0.1, 1) }))} className="h-8 w-full cursor-pointer accent-accent sm:h-5"/></div>
               <p className="text-xs leading-relaxed text-muted-foreground">{t.watermarkPositionHint}</p>
               {selectedWatermarkIsVideo && (
                 <Field className="relative space-y-2.5 rounded-lg border border-border/70 bg-card/60 p-2.5">
                   <div className="relative flex items-center justify-between gap-2">
                     <FieldLabel htmlFor="watermark-chroma-enabled" className="text-xs font-medium text-foreground">{t.watermarkChromaKey}</FieldLabel>
                     <Switch
                       id="watermark-chroma-enabled"
                       aria-label={t.watermarkChromaKey}
                       checked={activeChromaKey.enabled}
                       onCheckedChange={(enabled) => updateChromaKey({ enabled })}
                     />
                   </div>
                   <FieldDescription className="text-[11px] leading-relaxed">{t.watermarkChromaKeyHint}</FieldDescription>
                   {activeChromaKey.enabled && (
                     <div className="space-y-3 border-t border-border/60 pt-2.5">
                       <div className="flex flex-wrap items-center justify-between gap-2">
                         <label htmlFor="watermark-chroma-color" className="text-xs text-muted-foreground">{t.watermarkChromaColor}</label>
                         <div className="flex flex-wrap items-center gap-1.5">
                           {chromaPresets.map((preset) => {
                             const selected = activeChromaKey.color.toUpperCase() === preset.hex
                             return (
                               <Button
                                 key={preset.key}
                                  variant="ghost"
                                  size="icon-xs"
                                 type="button"
                                 aria-label={`${t.watermarkChromaColor}: ${t.watermarkChromaPresets[preset.key]}`}
                                 title={t.watermarkChromaPresets[preset.key]}
                                 aria-pressed={selected}
                                 onClick={() => updateChromaKey({ color: preset.hex })}
                                 className={`size-7 rounded-full sm:size-5 border border-black/20 transition-transform hover:scale-110 focus-visible:outline-2 focus-visible:outline-ring dark:border-white/20 ${selected ? "ring-2 ring-accent ring-offset-1 ring-offset-background" : ""}`}
                                 style={{ backgroundColor: preset.hex }}
                               />
                             )
                           })}
                           <input
                             id="watermark-chroma-color"
                             type="color"
                             value={activeChromaKey.color}
                             onChange={(event) => updateChromaKey({ color: event.target.value.toUpperCase() })}
                             aria-label={t.watermarkChromaColor}
                             className="size-8 cursor-pointer sm:size-6 rounded-full border-0 bg-transparent p-0"
                           />
                           <span className="font-mono text-[11px] tabular-nums text-foreground">{activeChromaKey.color}</span>
                         </div>
                       </div>
                       <div className="space-y-1.5">
                         <div className="flex items-center justify-between gap-2">
                           <FieldLabel htmlFor="watermark-chroma-similarity" className="text-xs font-normal text-muted-foreground">{t.watermarkChromaSimilarity}</FieldLabel>
                           <span className="font-mono text-xs tabular-nums text-foreground">{Math.round(activeChromaKey.similarity * 100)}%</span>
                         </div>
                         <input
                           id="watermark-chroma-similarity"
                           type="range"
                           min={WATERMARK_CHROMA_SIMILARITY_MIN}
                           max={WATERMARK_CHROMA_SIMILARITY_MAX}
                           step={0.01}
                           value={activeChromaKey.similarity}
                           onChange={(event) => updateChromaKey({ similarity: Number(event.target.value) })}
                           className="h-8 w-full cursor-pointer accent-accent sm:h-5"
                         />
                       </div>
                       <div className="space-y-1.5">
                         <div className="flex items-center justify-between gap-2">
                           <FieldLabel htmlFor="watermark-chroma-blend" className="text-xs font-normal text-muted-foreground">{t.watermarkChromaBlend}</FieldLabel>
                           <span className="font-mono text-xs tabular-nums text-foreground">{Math.round(activeChromaKey.blend * 100)}%</span>
                         </div>
                         <input
                           id="watermark-chroma-blend"
                           type="range"
                           min={WATERMARK_CHROMA_BLEND_MIN}
                           max={WATERMARK_CHROMA_BLEND_MAX}
                           step={0.01}
                           value={activeChromaKey.blend}
                           onChange={(event) => updateChromaKey({ blend: Number(event.target.value) })}
                           className="h-8 w-full cursor-pointer accent-accent sm:h-5"
                         />
                       </div>
                     </div>
                   )}
                   <p className="text-[11px] leading-relaxed text-muted-foreground">{t.watermarkVideoLoopNote}</p>
                 </Field>
               )}
               <div className="flex flex-wrap items-center gap-2">
                 <Button
                   type="button"
                   variant="outline"
                   size="sm"
                   className="flex-auto rounded-md"
                   disabled={saveWatermarkDefault.isPending || !serializedWatermark || !!missingText}
                   onClick={() => persistWatermarkDefault(serializedWatermark)}
                 >
                   {saveWatermarkDefault.isPending && <LoaderCircle aria-hidden="true" className="mr-1.5 size-3.5 animate-spin motion-reduce:animate-none"/>}
                   {t.watermarkSaveDefault}
                 </Button>
                 {hasSavedWatermarkDefault && (
                   <Button
                     type="button"
                     variant="ghost"
                     size="sm"
                     className="shrink-0 rounded-md text-xs text-muted-foreground hover:text-foreground"
                     disabled={saveWatermarkDefault.isPending}
                     onClick={() => persistWatermarkDefault(null)}
                   >
                     {t.watermarkClearDefault}
                   </Button>
                 )}
               </div>
             </div>}
             {!watermarkEnabled && hasSavedWatermarkDefault && (
               <div className="mt-2 flex justify-end">
                 <Button
                   type="button"
                   variant="ghost"
                   size="sm"
                   className="h-7 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
                   disabled={saveWatermarkDefault.isPending}
                   onClick={() => persistWatermarkDefault(null)}
                 >
                   {t.watermarkClearDefault}
                 </Button>
               </div>
             )}
             {watermarkError && <p role="alert" className="mt-2 text-xs text-destructive">{watermarkError}</p>}
           </Field>
           <Field className="relative rounded-lg border border-border/80 bg-secondary/20 p-3">
             <div className="relative flex items-center justify-between gap-2">
               <FieldLabel htmlFor="source-watermark-enabled">{t.sourceWatermark}</FieldLabel>
               <Switch
                 id="source-watermark-enabled"
                 aria-label={t.sourceWatermark}
                 checked={!!sourceWatermark}
                 onCheckedChange={(checked) => setSourceWatermark(checked ? { ...DEFAULT_SOURCE_WATERMARK } : null)}
               />
             </div>
             <FieldDescription>{t.sourceWatermarkHint}</FieldDescription>
             {sourceWatermark && (
               <div className="mt-3 space-y-3">
                 <div className="rounded-md border border-border/70 bg-card/70 px-2.5 py-2">
                   <div className="flex items-center justify-between gap-2">
                     <span className="text-[11px] font-medium text-muted-foreground">{t.sourceWatermarkDetected}</span>
                     {sourceInfoQuery.isFetching && sourceWatermark.format !== "custom" && (
                       <LoaderCircle aria-hidden="true" className="size-3 animate-spin text-muted-foreground motion-reduce:animate-none" />
                     )}
                   </div>
                   <div className="mt-1 flex items-center gap-1.5">
                     {sourceWatermarkPreview.platform && (
                       <SourcePlatformIcon
                         platform={sourceWatermarkPreview.platform}
                         tone="auto"
                         className="size-4 shrink-0"
                       />
                     )}
                     <p
                       className={`min-w-0 truncate font-mono text-xs ${
                         sourceWatermarkPreview.isPlaceholder ? "italic text-muted-foreground" : "text-foreground"
                       }`}
                       title={sourceWatermarkPreview.text}
                     >
                       {sourceWatermarkPreview.text}
                     </p>
                   </div>
                   {sourceWatermark.format !== "custom" && sourceWatermarkPreview.isPlaceholder && (
                     <p className="mt-1 text-[11px] leading-snug text-muted-foreground">
                       {sourceInfoQuery.isFetching ? t.sourceWatermarkDetecting : t.sourceWatermarkDetectFallback}
                     </p>
                   )}
                 </div>

                 <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                   <div className="space-y-1.5">
                     <FieldLabel htmlFor="source-watermark-format" className="text-xs font-normal text-muted-foreground">
                       {t.sourceWatermarkFormat}
                     </FieldLabel>
                     <Select
                       value={sourceWatermark.format}
                       onValueChange={(value) => {
                         if ((SOURCE_WATERMARK_FORMATS as readonly string[]).includes(value)) {
                           setSourceWatermark((current) =>
                             current ? { ...current, format: value as SourceWatermarkFormat } : current,
                           )
                         }
                       }}
                     >
                       <SelectTrigger id="source-watermark-format" className="h-9 w-full rounded-md bg-background text-xs">
                         <SelectValue />
                       </SelectTrigger>
                       <SelectContent>
                         {SOURCE_WATERMARK_FORMATS.map((fmt) => (
                           <SelectItem key={fmt} value={fmt}>
                             {t.sourceWatermarkFormatOptions[fmt]}
                           </SelectItem>
                         ))}
                       </SelectContent>
                     </Select>
                   </div>

                   <div className="space-y-1.5">
                     <FieldLabel htmlFor="source-watermark-icon" className="text-xs font-normal text-muted-foreground">
                       {t.sourceWatermarkIcon}
                     </FieldLabel>
                     <Select
                       value={sourceWatermark.icon ?? DEFAULT_SOURCE_WATERMARK_ICON}
                       onValueChange={(value) => {
                         if ((SOURCE_WATERMARK_ICONS as readonly string[]).includes(value)) {
                           setSourceWatermark((current) =>
                             current ? { ...current, icon: value as SourceWatermarkIcon } : current,
                           )
                         }
                       }}
                     >
                       <SelectTrigger id="source-watermark-icon" className="h-9 w-full rounded-md bg-background text-xs">
                         <SelectValue />
                       </SelectTrigger>
                       <SelectContent>
                         {SOURCE_WATERMARK_ICONS.map((iconOpt) => (
                           <SelectItem key={iconOpt} value={iconOpt}>
                             <span className="inline-flex items-center gap-1.5">
                               {iconOpt !== "auto" && iconOpt !== "none" && (
                                 <SourcePlatformIcon platform={iconOpt} tone="auto" className="size-3.5 shrink-0" />
                               )}
                               <span>{t.sourceWatermarkIconOptions[iconOpt]}</span>
                             </span>
                           </SelectItem>
                         ))}
                       </SelectContent>
                     </Select>
                   </div>
                 </div>

                 {sourceWatermark.format === "custom" && (
                   <div className="space-y-1.5">
                     <FieldLabel htmlFor="source-watermark-custom-text" className="text-xs font-normal text-muted-foreground">
                       {t.sourceWatermarkCustomText}
                     </FieldLabel>
                     <Input
                       id="source-watermark-custom-text"
                       type="text"
                       maxLength={SOURCE_WATERMARK_TEXT_MAX}
                       placeholder={t.sourceWatermarkCustomPlaceholder}
                       value={sourceWatermark.text ?? ""}
                       aria-invalid={!sourceWatermark.text?.trim()}
                       onChange={(event) =>
                         setSourceWatermark((current) =>
                           current ? { ...current, text: event.target.value.slice(0, SOURCE_WATERMARK_TEXT_MAX) } : current,
                         )
                       }
                       className="h-9 rounded-md bg-background text-xs"
                     />
                     {!sourceWatermark.text?.trim() && (
                       <p className="text-[11px] text-destructive">{t.sourceWatermarkCustomRequired}</p>
                     )}
                   </div>
                 )}

                 <div className="space-y-1.5">
                   <FieldLabel htmlFor="source-watermark-prefix" className="text-xs font-normal text-muted-foreground">
                     {t.sourceWatermarkPrefix}
                   </FieldLabel>
                   <Input
                     id="source-watermark-prefix"
                     type="text"
                     maxLength={SOURCE_WATERMARK_PREFIX_MAX}
                     placeholder={t.sourceWatermarkPrefixPlaceholder}
                     value={sourceWatermark.prefix}
                     onChange={(event) =>
                       setSourceWatermark((current) =>
                         current ? { ...current, prefix: event.target.value.slice(0, SOURCE_WATERMARK_PREFIX_MAX) } : current,
                       )
                     }
                     className="h-9 rounded-md bg-background text-xs"
                   />
                 </div>

                 <div className="space-y-1.5">
                   <FieldLabel className="text-xs font-normal text-muted-foreground">{t.sourceWatermarkStyle}</FieldLabel>
                   <ToggleGroup
                     type="single"
                     value={sourceWatermark.style}
                     onValueChange={(value) => {
                       if ((SOURCE_WATERMARK_STYLES as readonly string[]).includes(value)) {
                         setSourceWatermark((current) =>
                           current ? { ...current, style: value as SourceWatermarkStyle } : current,
                         )
                       }
                     }}
                     className="grid w-full grid-cols-3 gap-1"
                   >
                     {SOURCE_WATERMARK_STYLES.map((styleOption) => (
                       <ToggleGroupItem
                         key={styleOption}
                         value={styleOption}
                         variant="outline"
                         size="sm"
                         className="h-8 min-w-0 px-2 text-xs data-[state=on]:border-accent data-[state=on]:bg-accent/15 data-[state=on]:text-foreground"
                       >
                         <span className="truncate">{t.sourceWatermarkStyleOptions[styleOption]}</span>
                       </ToggleGroupItem>
                     ))}
                   </ToggleGroup>
                 </div>

                 <div className="space-y-2">
                   <div className="flex items-center justify-between gap-2">
                     <FieldLabel htmlFor="source-watermark-font-size" className="text-xs font-normal text-muted-foreground">
                       {t.sourceWatermarkFontSize}
                     </FieldLabel>
                     <span className="font-mono text-xs tabular-nums text-foreground">{sourceWatermark.fontSize}px</span>
                   </div>
                   <input
                     id="source-watermark-font-size"
                     type="range"
                     min={SOURCE_WATERMARK_FONT_SIZE_MIN}
                     max={SOURCE_WATERMARK_FONT_SIZE_MAX}
                     step={1}
                     value={sourceWatermark.fontSize}
                     onChange={(event) =>
                       setSourceWatermark((current) =>
                         current
                           ? {
                               ...current,
                               fontSize: Math.round(
                                 clamp(Number(event.target.value), SOURCE_WATERMARK_FONT_SIZE_MIN, SOURCE_WATERMARK_FONT_SIZE_MAX),
                               ),
                             }
                           : current,
                       )
                     }
                     className="h-8 w-full cursor-pointer accent-accent sm:h-5"
                   />
                 </div>

                 <div className="space-y-2">
                   <div className="flex items-center justify-between gap-2">
                     <FieldLabel htmlFor="source-watermark-opacity" className="text-xs font-normal text-muted-foreground">
                       {t.sourceWatermarkOpacity}
                     </FieldLabel>
                     <span className="font-mono text-xs tabular-nums text-foreground">
                       {Math.round(sourceWatermark.opacity * 100)}%
                     </span>
                   </div>
                   <input
                     id="source-watermark-opacity"
                     type="range"
                     min={SOURCE_WATERMARK_OPACITY_MIN}
                     max={SOURCE_WATERMARK_OPACITY_MAX}
                     step={0.05}
                     value={sourceWatermark.opacity}
                     onChange={(event) =>
                       setSourceWatermark((current) =>
                         current
                           ? {
                               ...current,
                               opacity: Math.round(
                                 clamp(Number(event.target.value), SOURCE_WATERMARK_OPACITY_MIN, SOURCE_WATERMARK_OPACITY_MAX) * 100,
                               ) / 100,
                             }
                           : current,
                       )
                     }
                     className="h-8 w-full cursor-pointer accent-accent sm:h-5"
                   />
                 </div>

                 <div className="flex items-center justify-between gap-2">
                   <p className="text-xs leading-relaxed text-muted-foreground">{t.sourceWatermarkPositionHint}</p>
                   {(Math.abs(sourceWatermark.x - DEFAULT_SOURCE_WATERMARK.x) > 0.005 ||
                     Math.abs(sourceWatermark.y - DEFAULT_SOURCE_WATERMARK.y) > 0.005) && (
                     <Button
                       type="button"
                       variant="ghost"
                       size="sm"
                       className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                       onClick={() =>
                         setSourceWatermark((current) =>
                           current
                             ? { ...current, x: DEFAULT_SOURCE_WATERMARK.x, y: DEFAULT_SOURCE_WATERMARK.y }
                             : current,
                         )
                       }
                     >
                       {t.sourceWatermarkResetPosition}
                     </Button>
                   )}
                 </div>
               </div>
             )}
           </Field>
           <Field className="relative rounded-lg border border-border/80 bg-secondary/20 p-3">
             <div className="relative flex items-center justify-between gap-2"><FieldLabel htmlFor="outro-enabled">{t.outro}</FieldLabel><Switch id="outro-enabled" aria-label={t.outro} checked={!!outroId} disabled={outros.isPending || !outros.data?.length} onCheckedChange={(checked) => { outroPrefilled.current = true; const saved = outroDefaults.data?.default?.outroId; setOutroId(checked ? (outros.data?.find((item) => item.id === saved)?.id ?? outros.data?.[0]?.id ?? null) : null) }}/></div>
             <FieldDescription>{t.outroEnableHint}</FieldDescription>
             {outros.isSuccess && outros.data.length === 0 && <p className="mt-2 text-xs text-muted-foreground">{t.outroEmpty} <Link to="/settings" search={{}} className="font-medium text-accent underline-offset-2 hover:underline">{t.outroLibraryLink}</Link></p>}
             {outros.isError && <p role="alert" className="mt-2 text-xs text-destructive">{t.outroLibraryFailed}</p>}
             {outroId && chosenOutro && <div className="mt-3 flex items-start gap-3">
               <OutroPreview outro={chosenOutro} className="h-16 w-24"/>
               <div className="min-w-0 flex-1 space-y-2">
                 <Select value={chosenOutro.id} onValueChange={(nextId) => { outroPrefilled.current = true; setOutroId(nextId) }}><SelectTrigger aria-label={t.outroSelectLabel} className="h-9 w-full rounded-md"><SelectValue placeholder={t.outroNone}/></SelectTrigger><SelectContent>{outros.data?.map((item) => <SelectItem key={item.id} value={item.id}>{item.name} · {formatOutroDuration(item.durationSec)}</SelectItem>)}</SelectContent></Select>
                 <p className="text-xs leading-relaxed text-muted-foreground">{t.outroDurationHint.replace("{duration}", String(Number(chosenOutro.durationSec.toFixed(1))))}</p>
               </div>
             </div>}
           </Field>
           <Field><FieldLabel htmlFor="caption-language-select">{t.captionLanguage}</FieldLabel><Select value={captionLanguage} onValueChange={(value) => { if (isCaptionLanguage(value)) setCaptionLanguage(value) }}><SelectTrigger id="caption-language-select" className="h-11 w-full rounded-md" aria-describedby="caption-language-hint"><SelectValue /></SelectTrigger><SelectContent>{CAPTION_LANGUAGES.map((option) => <SelectItem key={option} value={option}>{t.captionLanguageOptions[option]}</SelectItem>)}</SelectContent></Select><FieldDescription id="caption-language-hint">{t.captionLanguageHint}</FieldDescription></Field>
           <Field>
             <div className="flex items-center justify-between gap-2">
               <FieldLabel htmlFor="custom-hashtags-input">{t.customHashtags}</FieldLabel>
               {parsedCustomHashtags.length > 0 && (
                 <div className="flex items-center gap-1.5">
                   <Badge variant="secondary" className="font-mono text-[10px] tabular-nums">
                     {parsedCustomHashtags.length}/{CUSTOM_HASHTAGS_MAX}
                   </Badge>
                   <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => setCustomHashtagsInput("")}>
                     {t.customHashtagsClear}
                   </Button>
                 </div>
               )}
             </div>
             <Input id="custom-hashtags-input" type="text" maxLength={500} placeholder={t.customHashtagsPlaceholder} value={customHashtagsInput} onChange={(event) => setCustomHashtagsInput(event.target.value)} aria-describedby="custom-hashtags-hint" className="h-11 rounded-md" />
             {parsedCustomHashtags.length > 0 && (
               <div className="flex flex-wrap gap-1.5 pt-0.5">
                 {parsedCustomHashtags.map((tag) => (
                   <Badge key={tag} variant="secondary" asChild>
                     <button
                       type="button"
                       aria-label={`${t.customHashtagsClear}: #${tag}`}
                       onClick={() => setCustomHashtagsInput(formatCustomHashtagsInput(parsedCustomHashtags.filter((item) => item !== tag)))}
                       className="cursor-pointer font-mono text-xs font-normal hover:bg-secondary/80"
                     >
                       <span>#{tag}</span>
                       <X aria-hidden="true" className="opacity-65 transition-opacity group-hover/badge:opacity-100" />
                     </button>
                   </Badge>
                 ))}
               </div>
             )}
             <FieldDescription id="custom-hashtags-hint">{parsedCustomHashtags.length > 0 ? t.customHashtagsActiveHint.replace("{count}", String(parsedCustomHashtags.length)) : t.customHashtagsHint}</FieldDescription>
           </Field>
           <Field>
             <FieldLabel htmlFor="scan-clip-goal">{t.scanClipGoalLabel}</FieldLabel>
             <Select
               value={clipGoal}
               onValueChange={(value) => {
                 if (!isClipGoal(value)) return
                 clipGoalTouchedRef.current = true
                 setClipGoal(value)
               }}
             >
               <SelectTrigger
                 id="scan-clip-goal"
                 data-testid="scan-clip-goal"
                 aria-describedby="scan-clip-goal-hint"
                 className="min-h-11 w-full rounded-md bg-background sm:min-h-10"
               >
                 <SelectValue />
               </SelectTrigger>
               <SelectContent position="popper">
                 {CLIP_GOALS.map((goal) => (
                   <SelectItem key={goal} value={goal}>
                     {t.captionGoals[goal]}
                   </SelectItem>
                 ))}
               </SelectContent>
             </Select>
             <FieldDescription id="scan-clip-goal-hint">{t.scanClipGoalHint}</FieldDescription>
           </Field>
           {mode === "auto" ? <div className="grid gap-4 sm:grid-cols-2">{!scanFirst && <Field><FieldLabel htmlFor="clip-count">{t.clipCount}</FieldLabel><Input id="clip-count" type="number" min={1} max={10} step={1} required value={Number.isNaN(formValues.clipCount) ? "" : formValues.clipCount} onChange={(e) => form.setFieldValue("clipCount", e.target.value === "" ? Number.NaN : Number(e.target.value))} className="h-11 rounded-md tabular-nums" /></Field>}<Field className={scanFirst ? "sm:col-span-2" : undefined}><FieldLabel htmlFor="target-duration">{t.duration}</FieldLabel><div className="relative"><Input id="target-duration" type="number" min={15} max={maxTargetDurationSec} step={1} required value={Number.isNaN(formValues.duration) ? "" : formValues.duration} onChange={(e) => form.setFieldValue("duration", e.target.value === "" ? Number.NaN : Number(e.target.value))} className="h-11 rounded-md pr-14 tabular-nums" /><span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">{t.seconds}</span></div>{isDemo && <FieldDescription>{t.demoDurationHint}</FieldDescription>}</Field><Field className="sm:col-span-2"><div className="flex flex-wrap items-center justify-between gap-2"><FieldLabel htmlFor="clip-description">{t.description}</FieldLabel><div className="flex flex-wrap items-center gap-1.5 sm:gap-2"><span className="text-xs tabular-nums text-muted-foreground">{description.length}/500</span><BriefHistoryMenu brief={description} disabled={locked} onPick={(text) => { setDescription(text.slice(0, 500)); setPreviousBrief(null); setEnhanceError("") }}/><Button type="button" variant="outline" size="sm" className="min-h-9 gap-1 rounded-md px-2 text-xs sm:min-h-7" aria-label={t.enhanceBrief} disabled={description.trim().length < 2 || enhanceBrief.isPending || locked} onClick={() => { setEnhanceError(""); setPreviousBrief(null); enhanceBrief.mutate(description.trim()) }}>{enhanceBrief.isPending ? <LoaderCircle aria-hidden="true" className="size-3 animate-spin motion-reduce:animate-none" /> : <Sparkles aria-hidden="true" className="size-3" />}{enhanceBrief.isPending ? t.enhancingBrief : t.enhanceBrief}</Button></div></div><textarea id="clip-description" maxLength={500} rows={3} value={description} onChange={(e) => { setDescription(e.target.value); setPreviousBrief(null); setEnhanceError("") }} readOnly={enhanceBrief.isPending} placeholder={t.descriptionHint} className="w-full resize-y rounded-md border border-input bg-background px-3 py-2.5 text-sm outline-none transition read-only:opacity-70 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50" />{previousBrief !== null && <div className="mt-1 flex justify-end"><Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground" onClick={() => { setDescription(previousBrief); setPreviousBrief(null) }}>{t.undoEnhance}</Button></div>}{enhanceError && <FieldDescription role="alert" className="text-destructive">{enhanceError}</FieldDescription>}</Field></div> : <Field><FieldLabel htmlFor="target-duration-manual">{t.duration}</FieldLabel><div className="relative"><Input id="target-duration-manual" type="number" min={15} max={maxTargetDurationSec} step={1} required value={Number.isNaN(formValues.duration) ? "" : formValues.duration} onChange={(e) => form.setFieldValue("duration", e.target.value === "" ? Number.NaN : Number(e.target.value))} className="h-11 rounded-md pr-14 tabular-nums" /><span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground">{t.seconds}</span></div>{isDemo && <FieldDescription>{t.demoDurationHint}</FieldDescription>}</Field>}
      </div></div>
        <div className="flex shrink-0 flex-col gap-3 border-t border-border bg-card/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur lg:sticky lg:bottom-0 lg:pb-3 supports-[backdrop-filter]:bg-card/80">
          <div className="min-w-0">
            {!isLive && (
              <p className="text-xs leading-5 text-muted-foreground">
                {mode === "manual" ? t.manualSummary.replace("{count}", String(formValues.ranges.length))
                  : scanFirst ? t.reviewSummary.replace("{duration}", Number.isFinite(formValues.duration) ? String(formValues.duration) : "—").replace("{max}", String(REVIEW_MAX_SELECTABLE))
                  : t.autoSummary.replace("{count}", String(formValues.clipCount)).replace("{duration}", String(formValues.duration))}
              </p>
            )}
            {mode === "auto" && <LlmStatus compact prominent jobStatus={jobs.data?.find((job) => ["done", "failed", "cancelled"].includes(job.status))?.status} />}
          </div>
          {!scanInSourceBar && submitActions}
        </div>
      </aside>
    </div>
      </form>
    </div>
    <ReviewPreviewDialog
      moment={manualMoment}
      onClose={() => setManualPreviewRowId(null)}
      restoreFocus={() => {
        const trigger = manualPreviewTriggerRef.current
        if (trigger?.isConnected) trigger.focus()
      }}
    />
    <section aria-labelledby="results-heading" className="mt-3 min-w-0 overflow-hidden rounded-xl border border-border bg-card shadow-sm xl:mt-3.5"><div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3"><div><h3 id="results-heading" className="font-display text-lg font-medium">{t.results}</h3></div>{resultJob && <div className="flex flex-wrap items-center gap-2">{isActive(resultJob) && <Button type="button" variant={resultActiveClips.length > 0 ? "secondary" : "outline"} size="sm" data-testid="results-header-cancel" className={resultActiveClips.length > 0 ? "min-h-9 gap-1.5 text-xs sm:h-8 sm:min-h-0" : "min-h-9 gap-1.5 border-destructive/35 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-8 sm:min-h-0"} disabled={stopResultJob.isPending} onClick={() => stopResultJob.mutate(resultJob.id)}>{cancellingJobId === resultJob.id ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : resultActiveClips.length > 0 ? <CheckCircle2 aria-hidden="true" className="size-3.5" /> : <Square aria-hidden="true" className="size-3.5" />}{cancellingJobId === resultJob.id ? t.cancelling : resultActiveClips.length > 0 ? t.finishJobWithCount.replace("{count}", String(resultActiveClips.length)) : t.cancelGenerate}</Button>}<Button type="button" variant="outline" size="sm" asChild className="min-h-9 gap-1.5 text-xs sm:h-8 sm:min-h-0"><Link to="/" search={{ edit: resultJob.id, job: resultJob.id }}><Pencil aria-hidden="true" className="size-3.5" />{t.editJob}</Link></Button><Button type="button" variant="outline" size="sm" asChild className="min-h-9 gap-1.5 text-xs sm:h-8 sm:min-h-0"><Link to="/" search={{ from: resultJob.id }}><RefreshCw aria-hidden="true" className="size-3.5" />{t.regenerate}</Link></Button>{publishEnabled && !isDesktop && resultActiveClips.length > 0 && <Button type="button" variant="outline" size="sm" className="min-h-9 gap-1.5 text-xs sm:h-8 sm:min-h-0" onClick={() => { if (isDemo) { trackUserEvent("locked_feature_clicked", { feature: "batch_schedule", source: "studio_results" }); toast.info(t.demoPublishLocked); return } setBatchScheduleOpen(true) }}>{isDemo ? <Lock aria-hidden="true" className="size-3.5" /> : <CalendarClock aria-hidden="true" className="size-3.5" />}{t.scheduleBatch}</Button>}<Link to="/jobs/$jobId" params={{ jobId: resultJob.id }} className="inline-flex min-h-10 items-center gap-2 text-xs text-muted-foreground hover:text-foreground">{t.openFullJob}<ArrowUpRight className="size-4"/></Link></div>}</div><div className="space-y-4 p-4">
      <div ref={resultsJobRef}>
      {selectedJobId && selectedJob.isPending ? <div role="status" className="flex items-center gap-3 py-5 text-sm text-muted-foreground"><LoaderCircle className="size-4 animate-spin text-primary"/>{t.loading}</div> : selectedJob.isError ? <Alert variant="destructive"><AlertDescription className="flex flex-wrap items-center justify-between gap-3"><span>{t.apiError}</span><Button variant="outline" onClick={() => selectedJob.refetch()}>{t.retry}</Button></AlertDescription></Alert> : resultJob ? resultJob.status === "failed" || resultJob.status === "cancelled" ? <div className="space-y-4"><div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-destructive/25 bg-destructive/5 p-4"><div className="flex min-w-0 gap-3"><CircleAlert className="mt-0.5 size-5 shrink-0 text-destructive"/><div><p className="font-medium">{t.status[resultJob.status]}</p><p className="mt-1 break-words text-sm text-muted-foreground">{resultJob.error || (resultJob.status === "cancelled" ? t.jobCancelledFallback : t.jobFailedFallback)}</p></div></div><Button className="min-h-11" disabled={retryJob.isPending} onClick={() => retryJob.mutate()}>{retryJob.isPending && <LoaderCircle className="mr-2 size-4 animate-spin"/>}{t.retryJobInline}</Button></div>{resultActiveClips.length > 0 && <ClipCardCarousel aspectRatio={resultJob.aspectRatio} aria-label={t.readyClips}>{resultActiveClips.map((clip, index) => <ClipCard key={clip.id} clip={clipCardFromJob(resultJob, clip)} index={index} meta={`${formatClipTimecode(clip.startSec)}–${formatClipTimecode(clip.endSec)}`}/>)}</ClipCardCarousel>}</div> : <JobAssembly job={resultJob} t={t} layout="carousel"/>
      : visibleActiveJobs.length ? <div className="grid gap-3 md:grid-cols-2">{visibleActiveJobs.map((job) => { const stopping = cancellingJobId === job.id; return <div key={job.id} className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border p-3 transition-colors hover:bg-secondary/30"><Link to="/" search={(previous) => ({ ...previous, job: job.id })} className="block min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><div className="flex items-center justify-between gap-2"><span className="truncate text-sm font-medium">{job.primarySource?.label || sourceLabel(job.url)}</span><span className="shrink-0 text-xs text-muted-foreground">{job.status === "running" && job.stage ? t.stages[job.stage] : t.status[job.status]}</span></div>{activeWorkspaceId === "all" && job.workspaceId && <div className="mt-1.5"><WorkspaceBadge workspaceId={job.workspaceId} /></div>}<div className="mt-3 h-1 overflow-hidden rounded-full bg-secondary"><span className="block h-full bg-accent" style={{ width: `${Math.max(0, Math.min(100, job.progress))}%` }}/></div></Link><div className="flex justify-end"><Button type="button" size="sm" variant={job.clipsCount > 0 ? "secondary" : "outline"} data-testid={`active-job-cancel-${job.id}`} disabled={stopResultJob.isPending} onClick={() => stopResultJob.mutate(job.id)} className={job.clipsCount > 0 ? "h-8 gap-1.5 text-xs" : "h-8 gap-1.5 border-destructive/35 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"}>{stopping ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : job.clipsCount > 0 ? <CheckCircle2 aria-hidden="true" className="size-3.5" /> : <Square aria-hidden="true" className="size-3.5" />}{stopping ? t.cancelling : job.clipsCount > 0 ? t.finishJobWithCount.replace("{count}", String(job.clipsCount)) : t.cancelGenerate}</Button></div></div> })}</div> : <div className="grid min-h-28 place-items-center rounded-lg border border-dashed border-border text-sm text-muted-foreground">{t.generatedAppear}</div>}
      </div>
      {!isDesktopBuild() && resultJob && (resultJob.status === "done" || resultJob.status === "failed") && (
        <PostGenerateFeedback
          jobId={resultJob.id}
          jobStatus={resultJob.status}
          source="post_generate"
        />
      )}
      {!isDesktopBuild() && resultJob?.status === "done" && resultActiveClips.length > 0 && <p className="text-sm text-muted-foreground">{t.supportClipNote} <a href="https://saweria.co/rizkyalfnsyh" target="_blank" rel="noopener noreferrer" className="underline underline-offset-4 hover:text-foreground">{t.supportClipLink}</a></p>}
      </div></section>
    {publishEnabled && !isDesktop && resultJob && resultActiveClips.length > 0 && (
      <BatchScheduleDialog
        jobId={resultJob.id}
        workspaceId={resultJob.workspaceId ?? null}
        clips={resultBatchClips}
        open={batchScheduleOpen}
        onOpenChange={setBatchScheduleOpen}
      />
    )}
    <Dialog
      open={pendingEditBody !== null}
      onOpenChange={(open) => {
        if (!open && !updateJob.isPending) setPendingEditBody(null)
      }}
    >
      <DialogContent className="max-w-md">
        <div className="space-y-1.5">
          <DialogTitle>{t.editClipsDialogTitle}</DialogTitle>
          <DialogDescription>
            {t.editClipsDialogDesc.replace("{count}", String(editingActiveClipsCount))}
          </DialogDescription>
        </div>
        <div className="flex flex-col gap-2.5">
          <button
            type="button"
            disabled={updateJob.isPending}
            onClick={() => {
              if (!editJobId || !pendingEditBody) return
              updateJob.mutate({ id: editJobId, body: pendingEditBody, existingClips: "replace" })
            }}
            className="flex w-full items-start gap-3 rounded-lg border border-border bg-secondary/40 p-3.5 text-left transition-colors hover:border-accent/60 hover:bg-accent/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            <RefreshCw aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">{t.editClipsReplace}</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                {t.editClipsReplaceHint.replace("{count}", String(editingActiveClipsCount))}
              </span>
            </span>
          </button>
          <button
            type="button"
            disabled={updateJob.isPending}
            onClick={() => {
              if (!editJobId || !pendingEditBody) return
              updateJob.mutate({ id: editJobId, body: pendingEditBody, existingClips: "keep" })
            }}
            className="flex w-full items-start gap-3 rounded-lg border border-border bg-card p-3.5 text-left transition-colors hover:border-accent/60 hover:bg-secondary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50"
          >
            <Plus aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">{t.editClipsKeep}</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                {t.editClipsKeepHint.replace("{count}", String(editingActiveClipsCount))}
              </span>
            </span>
          </button>
        </div>
        <div className="flex items-center justify-end gap-2 pt-1">
          {updateJob.isPending && <LoaderCircle aria-hidden="true" className="size-4 animate-spin text-muted-foreground" />}
          <Button
            type="button"
            variant="ghost"
            disabled={updateJob.isPending}
            onClick={() => setPendingEditBody(null)}
          >
            {t.cancelAction}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
    {manualClipDialog && (
      <ReviewClipDialog
        open
        onOpenChange={(open) => {
          if (!open) setManualClipDialog(null)
        }}
        title={`${manualClipDialog.isEditing ? st.reviewEditClip : st.reviewAddClip} · ${manualClipDialog.title}`}
        fallbackLabel={manualClipDialog.fallbackLabel}
        durationSec={manualClipDialog.durationSec}
        initialClip={manualClipDialog.initialClip}
        isEditing={manualClipDialog.isEditing}
        onSave={handleSaveManualClip}
        onDelete={
          manualClipDialog.isEditing
            ? () => removeManualClipFromMoment(manualClipDialog.index, manualClipDialog.initialClip.id)
            : undefined
        }
      />
    )}
    {manualSplitCutIndex !== null && (() => {
      const target = formValues.ranges[manualSplitCutIndex]
      if (!target) return null
      const targetValidation = validateManualRangeParts(target.parts, manualValidationOptions)
      if (
        !targetValidation.valid ||
        !targetValidation.segments?.length ||
        targetValidation.startSec === null ||
        targetValidation.endSec === null
      ) {
        return null
      }
      const startSec = targetValidation.startSec
      const endSec = targetValidation.endSec
      if (
        isWorkspacePreviewSpanExceeded({
          sourceKind: primarySource.kind,
          startSec,
          endSec,
          isDesktop,
        })
      ) {
        return null
      }
      const initialPrimary =
        targetValidation.segments.length >= 2 ? targetValidation.segments : undefined
      return (
        <WorkspaceSplitCutDialog
          open
          onOpenChange={(open) => {
            if (!open) setManualSplitCutIndex(null)
          }}
          title={`${t.clip} ${String(manualSplitCutIndex + 1).padStart(2, "0")}`}
          primarySource={primarySource}
          sourceUrl={formValues.url.trim()}
          splitScreen={splitScreen}
          freeCrop={splitLayeredFreeCrop}
          initialStart={startSec}
          initialEnd={endSec}
          initialPrimarySegments={initialPrimary}
          initialSplitTimeline={target.splitParts?.length ? undefined : target.splitTimeline}
          initialSplitParts={target.splitParts ?? undefined}
          isolatedScope={Boolean(target.splitParts?.length)}
          multiRangeNote={formValues.ranges.length > 1}
          onApply={(result) => {
            const idx = manualSplitCutIndex
            const returnedSegments =
              Array.isArray(result.primarySegments) && result.primarySegments.length > 0
                ? result.primarySegments
                : [{ startSec: result.start, endSec: result.end }]
            const hasParts = Array.isArray(result.splitParts) && result.splitParts.length > 0
            form.setFieldValue(
              "ranges",
              form.state.values.ranges.map((item, i) => {
                if (i !== idx) return item
                const nextParts: ManualRangePart[] = returnedSegments.map((seg, partIdx) => ({
                  id: item.parts[partIdx]?.id ?? createManualRangeId("part"),
                  start: formatManualPartTime(seg.startSec, Boolean(dvrWindow)),
                  end: formatManualPartTime(seg.endSec, Boolean(dvrWindow)),
                }))
                return {
                  ...item,
                  start: nextParts[0]?.start ?? "",
                  end: nextParts[nextParts.length - 1]?.end ?? "",
                  parts: nextParts,
                  primarySegments: returnedSegments.length >= 2 ? returnedSegments : undefined,
                  splitParts: hasParts ? result.splitParts : undefined,
                  splitTimeline: hasParts ? undefined : result.splitTimeline,
                }
              }),
            )
            if (!hasParts) {
              setSplit((current) => ({
                ...current,
                syncOffsetSec: result.syncOffsetSec || undefined,
                loopSecondary: result.loopSecondary || undefined,
              }))
            }
          }}
        />
      )
    })()}
  </>
}
