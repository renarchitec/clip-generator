import type { ClipGoal, HookVariant } from "@clipper/shared"
import { api, mediaFileUrl } from "@/lib/api"
import { useSplitText } from "./media-source-picker"
import { PanelImageInput } from "./panel-image-input"
import { ReviewClipDialog } from "./review-clip-dialog"
import { ReviewPreviewButton, ReviewPreviewDialog } from "./review-preview-dialog"
import { getYouTubeVideoId } from "@/lib/embed"
import type { FrameParams } from "@/lib/frame-preview"
import { formatTimeInput } from "@/lib/time-input"
import {
  WorkspaceSplitCutDialog,
  countWorkspaceSplitEdits,
  type WorkspaceSplitCutResult,
} from "./workspace-split-cut-dialog"
import {
  createPanelImageSource,
  effectivePanelImage,
  hasCompleteThreePanelImages,
  momentSearchQuery,
  panelImage,
  setPanelImage,
  threePanelDiscussionPrompt,
  type PanelSide,
} from "@/lib/panel-images"
import {
  appendClipToTimeline,
  createSplitClipId,
  discussionPrompt,
  imageSegment,
  removeClipFromTimeline,
  reviewImageId,
} from "@/lib/review-image"
import { useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { SplitTimelineEditor } from "./split-timeline-editor"
import {
  clipColor,
  panelImageAspectRatio,
  resolveThreePanelPcts,
  SPLIT_SCREEN_MAX_CLIPS,
  type MediaAssetResponse,
  type MediaCutSegment,
  type PrimaryMediaSource,
  type SplitScreenClipSource,
  type SplitScreenConfig,
  type SplitScreenSegment,
  type ThreePanelImages,
} from "@/lib/split-screen"
import {
  Check,
  CheckCircle2,
  CircleAlert,
  Clock,
  Combine,
  Film,
  Flame,
  Globe,
  ImageIcon,
  Layers,
  ListChecks,
  LoaderCircle,
  Plus,
  RotateCcw,
  Scissors,
  Sparkles,
  Square,
  Ungroup,
  X,
} from "lucide-react"
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  ResponsiveDialog,
  ResponsiveDialogContent,
  ResponsiveDialogTitle,
} from "@/components/ui/responsive-dialog"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  CANDIDATE_SORT_OPTIONS,
  primarySubScoreForGoal,
  sortReviewCandidates,
  type CandidateSortOption,
} from "@/lib/engagement"
import type {
  ReviewMemberId,
  ReviewMergedGroupDraft,
  ReviewMomentEditDraft,
  ReviewPanelDraftState,
} from "@/lib/review-draft"
import {
  mergedGroupKey,
  reviewRangeKey,
  type MomentState,
  type MomentTimingInput,
  type ReviewMomentRange,
} from "@/lib/review-moments"
import {
  buildReviewSplitParts,
  reviewPreviewSegments,
  validateReviewMergeMembers,
  type ReviewMergeIssueCode,
  type ReviewMergeMemberInput,
} from "@/lib/split-cuts"
import type { JobPreview } from "@/lib/api"
import type { LayeredFreeCrop } from "@/lib/free-crop"
import type { useT } from "@/lib/i18n"

type ReviewRange = ReviewMomentRange
type CueRange = { start: number; end: number; hookText?: string }

function clipHookValue(value: string) {
  return Array.from(value).slice(0, 80).join("")
}

function ClipHookField({
  id,
  label,
  placeholder,
  value,
  variants,
  variantsLabel,
  archetypeLabels,
  onChange,
  onFocus,
}: {
  id: string
  label: string
  placeholder: string
  value: string
  variants?: HookVariant[]
  variantsLabel?: string
  archetypeLabels?: Record<HookVariant["archetype"], string>
  onChange: (value: string) => void
  onFocus: () => void
}) {
  const validVariants = (variants ?? []).filter((variant) => variant?.text?.trim()).slice(0, 3)

  return (
    <div className="space-y-2 border-t border-border/60 px-2.5 py-2">
      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <label htmlFor={id} className="text-[11px] font-medium text-foreground">
            {label}
          </label>
          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
            {Array.from(value).length}/80
          </span>
        </div>
        <Input
          id={id}
          type="text"
          maxLength={80}
          value={value}
          placeholder={placeholder}
          data-testid={id}
          onFocus={onFocus}
          onChange={(event) => onChange(clipHookValue(event.target.value))}
          className="h-9 min-h-11 rounded-md bg-background text-xs sm:min-h-9"
        />
      </div>
      {validVariants.length > 0 && (
        <div className="space-y-1.5" role="group" aria-label={variantsLabel}>
          {variantsLabel && (
            <span className="block text-[10px] font-medium text-muted-foreground">
              {variantsLabel}
            </span>
          )}
          <div className="flex flex-wrap gap-1.5">
            {validVariants.map((variant, variantIdx) => {
              const clipped = clipHookValue(variant.text.trim())
              const active = value.trim() === clipped
              const archetypeLabel = archetypeLabels?.[variant.archetype] ?? variant.archetype
              return (
                <button
                  key={`${variant.archetype}-${variantIdx}`}
                  type="button"
                  data-testid={`${id}-variant-${variantIdx}`}
                  aria-pressed={active}
                  onClick={() => {
                    onFocus()
                    onChange(clipped)
                  }}
                  title={clipped}
                  className={`inline-flex min-h-11 max-w-full cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-left text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8 sm:py-1 ${
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-secondary/40 text-foreground hover:border-foreground/40 hover:bg-secondary/70"
                  }`}
                >
                  <span
                    className={`shrink-0 rounded px-1 py-0.5 text-[10px] font-medium ${
                      active
                        ? "bg-primary-foreground/15 text-primary-foreground"
                        : "bg-background text-muted-foreground"
                    }`}
                  >
                    {archetypeLabel}
                  </span>
                  <span className="min-w-0 truncate">{clipped}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

type ClipDialogState = {
  target:
    | { kind: "candidate"; index: number; duration: number }
    | { kind: "cue"; cueKey: string; duration: number }
    | { kind: "group"; groupId: string; duration: number }
  title: string
  fallbackLabel: string
  initialClip: SplitScreenClipSource
  isEditing: boolean
}

type PanelTarget =
  | { kind: "candidate"; index: number }
  | { kind: "cue"; cueKey: string }
  | { kind: "group"; groupId: string }

type PanelPickerState = {
  target: PanelTarget
  side: PanelSide
  title: string
  defaultMode: "existing" | "web" | "generate"
  initialQuery?: string
}

function formatMomentTime(seconds: number) {
  const total = Math.max(0, Math.round(seconds))
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`
}

function previewRange(range: ReviewRange) {
  const segments = reviewPreviewSegments(range)
  if (!segments) return null
  const name = range.title?.trim() || [range.start, range.end]
    .map(seconds => formatTimeInput(seconds, { preserveDecimals: true })).join("–")
  return { name, segments }
}

type ReviewPanelProps = {
  primarySource?: PrimaryMediaSource
  sourceUrl?: string
  splitScreen?: SplitScreenConfig
  freeCrop?: LayeredFreeCrop | null
  splitFraming?: Pick<FrameParams, "reframe" | "freeCrop">
  onChangeSyncOffset?: (syncOffsetSec: number) => void
  onChangeLoopSecondary?: (loopSecondary: boolean) => void
  attachImage: (key: string, mediaId: string, label: string) => void
  onUpsertClip?: (clip: SplitScreenClipSource) => void
  onRemoveClip?: (clipId: string) => void
  preview?: JobPreview
  clipGoal?: ClipGoal
  loading: boolean
  error: string
  t: ReturnType<typeof useT>
  maxSelectable: number
  maxOutputClips?: number
  isDemo?: boolean
  sourceDurationSec?: number | null
  initialReviewState?: ReviewPanelDraftState | null
  onReviewStateChange?: (state: ReviewPanelDraftState | null) => void
  selectedCandidates: number[]
  setSelectedCandidates: React.Dispatch<React.SetStateAction<number[]>>
  selectedCueStart: number | null
  setSelectedCueStart: React.Dispatch<React.SetStateAction<number | null>>
  selectedCueEnd: number | null
  setSelectedCueEnd: React.Dispatch<React.SetStateAction<number | null>>
  cueRanges: CueRange[]
  setCueRanges: React.Dispatch<React.SetStateAction<CueRange[]>>
  onHookPreview?: (text: string | null) => void
  createPending: boolean
  renderSelected: (ranges: ReviewRange[]) => void
  renderMoment?: (range: ReviewRange, customKey?: string) => void
  getMomentState?: (moment: MomentTimingInput) => MomentState
  onRemoveQueuedMoment?: (key: string) => void
  onClearQueue?: () => void
  canGenerateSingle?: boolean
  singleDisabledReason?: string
  queuedCount?: number
  sessionClipsCount?: number
  sessionJobId?: string | null
  sessionJobActive?: boolean
  onCancelSessionJob?: () => void
  cancelSessionPending?: boolean
  onViewResults?: () => void
  retry: () => void
  reviewRef: React.RefObject<HTMLDivElement | null>
  hasSource?: boolean
  onStartReview?: () => void
  onFocusSource?: () => void
  startReviewPending?: boolean
  startReviewDisabled?: boolean
}

export function ReviewPanel({
  primarySource,
  sourceUrl = "",
  attachImage,
  onUpsertClip,
  onRemoveClip,
  onChangeSyncOffset,
  onChangeLoopSecondary,
  splitScreen,
  freeCrop,
  splitFraming,
  preview,
  clipGoal,
  loading,
  error,
  t,
  maxSelectable,
  maxOutputClips: maxOutputClipsProp,
  isDemo = false,
  sourceDurationSec = null,
  initialReviewState = null,
  onReviewStateChange,
  selectedCandidates,
  setSelectedCandidates,
  selectedCueStart,
  setSelectedCueStart,
  selectedCueEnd,
  setSelectedCueEnd,
  cueRanges,
  setCueRanges,
  onHookPreview,
  createPending,
  renderSelected,
  renderMoment,
  getMomentState,
  onRemoveQueuedMoment,
  onClearQueue,
  canGenerateSingle = true,
  singleDisabledReason,
  queuedCount = 0,
  sessionClipsCount = 0,
  sessionJobId = null,
  sessionJobActive = false,
  onCancelSessionJob,
  cancelSessionPending = false,
  onViewResults,
  retry,
  reviewRef,
  hasSource = false,
  onStartReview,
  onFocusSource,
  startReviewPending = false,
  startReviewDisabled = false,
}: ReviewPanelProps) {
  const maxOutputClips = maxOutputClipsProp ?? maxSelectable
  const matchedDraft =
    initialReviewState && preview?.id && initialReviewState.previewId === preview.id
      ? initialReviewState
      : initialReviewState && !preview?.id
        ? initialReviewState
        : null

  const [mergedGroups, setMergedGroups] = useState<ReviewMergedGroupDraft[]>(
    () => matchedDraft?.groups ?? [],
  )
  const [mergeError, setMergeError] = useState<string>("")
  const [mergeAnnouncement, setMergeAnnouncement] = useState<string>("")
  const [edits, setEdits] = useState<Record<number, SplitScreenSegment[]>>(() => {
    const out: Record<number, SplitScreenSegment[]> = {}
    for (const [k, v] of Object.entries(matchedDraft?.candidateEdits ?? {})) {
      if (v.splitTimeline) out[Number(k)] = v.splitTimeline
    }
    return out
  })
  const [rangeEdits, setRangeEdits] = useState<
    Record<number, { start: number; end: number; primarySegments?: MediaCutSegment[] | null }>
  >(() => {
    const out: Record<number, { start: number; end: number; primarySegments?: MediaCutSegment[] | null }> = {}
    for (const [k, v] of Object.entries(matchedDraft?.candidateEdits ?? {})) {
      if (v.start !== undefined && v.end !== undefined) {
        out[Number(k)] = { start: v.start, end: v.end, primarySegments: v.primarySegments }
      }
    }
    return out
  })
  const [candidateSyncOffsets, setCandidateSyncOffsets] = useState<Record<number, number>>(() => {
    const out: Record<number, number> = {}
    for (const [k, v] of Object.entries(matchedDraft?.candidateEdits ?? {})) {
      if (v.syncOffsetSec !== undefined) out[Number(k)] = v.syncOffsetSec
    }
    return out
  })
  const [candidateLoops, setCandidateLoops] = useState<Record<number, boolean>>(() => {
    const out: Record<number, boolean> = {}
    for (const [k, v] of Object.entries(matchedDraft?.candidateEdits ?? {})) {
      if (v.loopSecondary !== undefined) out[Number(k)] = v.loopSecondary
    }
    return out
  })
  const [hookEdits, setHookEdits] = useState<Record<number, string>>(() => {
    const out: Record<number, string> = {}
    for (const [k, v] of Object.entries(matchedDraft?.candidateEdits ?? {})) {
      if (v.hookText !== undefined) out[Number(k)] = v.hookText
    }
    return out
  })
  const [activeHook, setActiveHook] = useState<string | null>(null)
  const [candidateSort, setCandidateSort] = useState<CandidateSortOption>("best_for_goal")
  const [cueEdits, setCueEdits] = useState<Record<string, SplitScreenSegment[]>>(() => {
    const out: Record<string, SplitScreenSegment[]> = {}
    for (const [k, v] of Object.entries(matchedDraft?.cueEdits ?? {})) {
      if (v.splitTimeline) out[k] = v.splitTimeline
    }
    return out
  })
  const [cueCutEdits, setCueCutEdits] = useState<
    Record<string, { start: number; end: number; primarySegments?: MediaCutSegment[] | null }>
  >(() => {
    const out: Record<string, { start: number; end: number; primarySegments?: MediaCutSegment[] | null }> = {}
    for (const [k, v] of Object.entries(matchedDraft?.cueEdits ?? {})) {
      if (v.start !== undefined && v.end !== undefined) {
        out[k] = { start: v.start, end: v.end, primarySegments: v.primarySegments }
      }
    }
    return out
  })
  const [cueSyncOffsets, setCueSyncOffsets] = useState<Record<string, number>>(() => {
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(matchedDraft?.cueEdits ?? {})) {
      if (v.syncOffsetSec !== undefined) out[k] = v.syncOffsetSec
    }
    return out
  })
  const [cueLoops, setCueLoops] = useState<Record<string, boolean>>(() => {
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(matchedDraft?.cueEdits ?? {})) {
      if (v.loopSecondary !== undefined) out[k] = v.loopSecondary
    }
    return out
  })
  const [candidatePanels, setCandidatePanels] = useState<Record<number, ThreePanelImages>>(() => {
    const out: Record<number, ThreePanelImages> = {}
    for (const [k, v] of Object.entries(matchedDraft?.candidateEdits ?? {})) {
      if (v.panelImages) out[Number(k)] = v.panelImages
    }
    return out
  })
  const [cuePanels, setCuePanels] = useState<Record<string, ThreePanelImages>>(() => {
    const out: Record<string, ThreePanelImages> = {}
    for (const [k, v] of Object.entries(matchedDraft?.cueEdits ?? {})) {
      if (v.panelImages) out[k] = v.panelImages
    }
    return out
  })
  const [panelPending, setPanelPending] = useState<Record<string, boolean>>({})
  const [panelErrors, setPanelErrors] = useState<Record<string, string>>({})
  const [panelPicker, setPanelPicker] = useState<PanelPickerState | null>(null)
  const [clipDialog, setClipDialog] = useState<ClipDialogState | null>(null)
  const [previewTarget, setPreviewTarget] = useState<PanelTarget | null>(null)
  const previewTrigger = useRef<HTMLButtonElement | null>(null)
  const [splitCutTarget, setSplitCutTarget] = useState<
    | { kind: "candidate"; index: number; title: string; isolated?: boolean }
    | { kind: "cue"; cueKey: string; title: string; isolated?: boolean }
    | { kind: "group"; groupId: string; title: string }
    | null
  >(null)
  const lastDialogTriggerRef = useRef<HTMLElement | null>(null)
  const captureDialogTrigger = () => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      lastDialogTriggerRef.current = document.activeElement
    }
  }
  const restoreDialogTriggerFocus = () => {
    const el = lastDialogTriggerRef.current
    lastDialogTriggerRef.current = null
    if (el && el.isConnected) {
      window.requestAnimationFrame(() => el.focus())
    }
  }
  const queryClient = useQueryClient()
  const candidates = preview?.candidates ?? []
  const cues = preview?.cues ?? []
  const activeGoal: ClipGoal = clipGoal ?? preview?.clipGoal ?? "reach"
  const orderedCandidates = sortReviewCandidates(candidates, candidateSort, activeGoal)
  const st = useSplitText()
  const lock = useRef(false)
  const panelLocks = useRef<Set<string>>(new Set())
  const [pending, setPending] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  type Candidate = (typeof candidates)[number]

  useEffect(() => {
    if (!onReviewStateChange || !preview?.id) return
    const candIndices = new Set<number>([
      ...Object.keys(edits).map(Number),
      ...Object.keys(rangeEdits).map(Number),
      ...Object.keys(hookEdits).map(Number),
      ...Object.keys(candidateSyncOffsets).map(Number),
      ...Object.keys(candidateLoops).map(Number),
      ...Object.keys(candidatePanels).map(Number),
    ])
    const candidateEditsDraft: Record<number, ReviewMomentEditDraft> = {}
    for (const idx of candIndices) {
      const entry: ReviewMomentEditDraft = {}
      if (rangeEdits[idx]) {
        entry.start = rangeEdits[idx].start
        entry.end = rangeEdits[idx].end
        if (rangeEdits[idx].primarySegments !== undefined) {
          entry.primarySegments = rangeEdits[idx].primarySegments
        }
      }
      if (edits[idx]) entry.splitTimeline = edits[idx]
      if (candidateSyncOffsets[idx] !== undefined) entry.syncOffsetSec = candidateSyncOffsets[idx]
      if (candidateLoops[idx] !== undefined) entry.loopSecondary = candidateLoops[idx]
      if (candidatePanels[idx]) entry.panelImages = candidatePanels[idx]
      if (hookEdits[idx] !== undefined) entry.hookText = hookEdits[idx]
      if (Object.keys(entry).length > 0) candidateEditsDraft[idx] = entry
    }

    const cueKeys = new Set<string>([
      ...Object.keys(cueEdits),
      ...Object.keys(cueCutEdits),
      ...Object.keys(cueSyncOffsets),
      ...Object.keys(cueLoops),
      ...Object.keys(cuePanels),
    ])
    const cueEditsDraft: Record<string, ReviewMomentEditDraft> = {}
    for (const key of cueKeys) {
      const entry: ReviewMomentEditDraft = {}
      if (cueCutEdits[key]) {
        entry.start = cueCutEdits[key].start
        entry.end = cueCutEdits[key].end
        if (cueCutEdits[key].primarySegments !== undefined) {
          entry.primarySegments = cueCutEdits[key].primarySegments
        }
      }
      if (cueEdits[key]) entry.splitTimeline = cueEdits[key]
      if (cueSyncOffsets[key] !== undefined) entry.syncOffsetSec = cueSyncOffsets[key]
      if (cueLoops[key] !== undefined) entry.loopSecondary = cueLoops[key]
      if (cuePanels[key]) entry.panelImages = cuePanels[key]
      if (Object.keys(entry).length > 0) cueEditsDraft[key] = entry
    }

    const hasAnyState =
      mergedGroups.length > 0 ||
      Object.keys(candidateEditsDraft).length > 0 ||
      Object.keys(cueEditsDraft).length > 0
    onReviewStateChange(
      hasAnyState
        ? {
            previewId: preview.id,
            groups: mergedGroups,
            ...(Object.keys(candidateEditsDraft).length > 0
              ? { candidateEdits: candidateEditsDraft }
              : {}),
            ...(Object.keys(cueEditsDraft).length > 0 ? { cueEdits: cueEditsDraft } : {}),
          }
        : null,
    )
  }, [
    candidateLoops,
    candidatePanels,
    candidateSyncOffsets,
    cueCutEdits,
    cueEdits,
    cueLoops,
    cuePanels,
    cueSyncOffsets,
    edits,
    hookEdits,
    mergedGroups,
    onReviewStateChange,
    preview?.id,
    rangeEdits,
  ])

  const isThreePanel = Boolean(splitScreen?.enabled && splitScreen.layout === "three_panel")
  const isTwoPanel = Boolean(splitScreen?.enabled && splitScreen.layout !== "three_panel")
  const hasTwoPanelVideo = Boolean(
    isTwoPanel && splitScreen?.clips.some((clip) => clip.mediaType !== "image"),
  )
  const hasValidPrimarySource = Boolean(
    primarySource &&
      (primarySource.kind === "upload"
        ? primarySource.mediaId
        : primarySource.kind === "clip"
          ? primarySource.clipId
          : /^https?:\/\//i.test((primarySource.url?.trim() || sourceUrl.trim()))),
  )
  const canOpenSplitCut = hasTwoPanelVideo && hasValidPrimarySource
  const threePcts = splitScreen ? resolveThreePanelPcts(splitScreen) : { topPct: 25, middlePct: 50, bottomPct: 25 }

  const clipMap = new Map((splitScreen?.clips ?? []).map((clip) => [clip.id, clip]))
  const filterExisting = (segments: SplitScreenSegment[] | undefined) =>
    (segments ?? []).filter((seg) => clipMap.has(seg.clipId))

  const keyFor = (c: Candidate) => reviewImageId(preview!.id, c)
  const attached = (c: Candidate) => splitScreen?.clips.find((clip) => clip.id === keyFor(c))
  const timeline = (c: Candidate, index: number): SplitScreenSegment[] => {
    const raw =
      edits[index] ?? (attached(c) ? imageSegment(keyFor(c), c) : c.splitTimeline)
    return filterExisting(raw)
  }
  const cueRangeKey = (range: { start: number; end: number }) =>
    `${range.start}-${range.end}`
  const cueTimeline = (range: { start: number; end: number }): SplitScreenSegment[] =>
    filterExisting(cueEdits[cueRangeKey(range)])

  const isReviewOwnedClip = (clipId: string) =>
    clipId.startsWith("review-") || /^r\d+$/.test(clipId)

  const maybePruneClip = (
    clipId: string,
    nextEdits: Record<number, SplitScreenSegment[]>,
    nextCueEdits: Record<string, SplitScreenSegment[]>,
    nextGroups: ReviewMergedGroupDraft[] = mergedGroups,
  ) => {
    if (!onRemoveClip || !isReviewOwnedClip(clipId)) return
    const usedByCandidate = candidates.some((c, idx) => {
      const segs =
        nextEdits[idx] ?? (attached(c) ? imageSegment(keyFor(c), c) : c.splitTimeline) ?? []
      return segs.some((s) => s.clipId === clipId)
    })
    const usedByCue = cueRanges.some((r) => {
      const segs = nextCueEdits[cueRangeKey(r)] ?? []
      return segs.some((s) => s.clipId === clipId)
    })
    const usedByGroup = nextGroups.some((g) =>
      (g.sharedTimeline ?? []).some((s) => s.clipId === clipId),
    )
    if (!usedByCandidate && !usedByCue && !usedByGroup) {
      onRemoveClip(clipId)
    }
  }

  const removeClipFromMoment = (
    target: ClipDialogState["target"],
    clipId: string,
  ) => {
    if (target.kind === "candidate") {
      const c = candidates[target.index]
      if (!c) return
      const nextSegs = removeClipFromTimeline(timeline(c, target.index), clipId)
      const nextEdits = { ...edits, [target.index]: nextSegs }
      setEdits(nextEdits)
      maybePruneClip(clipId, nextEdits, cueEdits)
    } else if (target.kind === "cue") {
      const nextSegs = removeClipFromTimeline(
        filterExisting(cueEdits[target.cueKey]),
        clipId,
      )
      const nextCueEdits = { ...cueEdits, [target.cueKey]: nextSegs }
      setCueEdits(nextCueEdits)
      maybePruneClip(clipId, edits, nextCueEdits)
    } else {
      const nextGroups = mergedGroups.map((g) =>
        g.id === target.groupId
          ? {
              ...g,
              sharedTimeline: removeClipFromTimeline(filterExisting(g.sharedTimeline), clipId),
            }
          : g,
      )
      setMergedGroups(nextGroups)
      maybePruneClip(clipId, edits, cueEdits, nextGroups)
    }
  }

  const openAddClipDialog = (
    target: ClipDialogState["target"],
    title: string,
    defaultLabel: string,
  ) => {
    if (!splitScreen?.enabled || splitScreen.clips.length >= SPLIT_SCREEN_MAX_CLIPS) return
    captureDialogTrigger()
    setClipDialog({
      target,
      title,
      fallbackLabel: defaultLabel.slice(0, 80),
      initialClip: {
        id: createSplitClipId(),
        kind: "upload",
        label: "",
      },
      isEditing: false,
    })
  }

  const openEditClipDialog = (
    target: ClipDialogState["target"],
    title: string,
    clip: SplitScreenClipSource,
  ) => {
    captureDialogTrigger()
    setClipDialog({
      target,
      title,
      fallbackLabel: clip.label || title,
      initialClip: clip,
      isEditing: true,
    })
  }

  const handleSaveClip = (savedClip: SplitScreenClipSource) => {
    if (!clipDialog || !onUpsertClip) return
    onUpsertClip(savedClip)
    const { target, isEditing } = clipDialog
    if (!isEditing) {
      if (target.kind === "candidate") {
        const c = candidates[target.index]
        if (c) {
          const current = timeline(c, target.index)
          setEdits((prev) => ({
            ...prev,
            [target.index]: appendClipToTimeline(current, savedClip.id, target.duration),
          }))
          if (
            !selectedCandidates.includes(target.index) &&
            selectedCount < maxSelectable
          ) {
            setSelectedCandidates((curr) =>
              curr.includes(target.index) ? curr : [...curr, target.index],
            )
          }
        }
      } else if (target.kind === "cue") {
        const current = filterExisting(cueEdits[target.cueKey])
        setCueEdits((prev) => ({
          ...prev,
          [target.cueKey]: appendClipToTimeline(current, savedClip.id, target.duration),
        }))
      } else {
        setMergedGroups((prev) =>
          prev.map((g) => {
            if (g.id !== target.groupId) return g
            const current = filterExisting(g.sharedTimeline)
            return {
              ...g,
              sharedTimeline: appendClipToTimeline(current, savedClip.id, target.duration),
            }
          }),
        )
      }
    }
  }

  async function generate(c: Candidate, index: number, prompt: string) {
    if (
      lock.current ||
      attached(c) ||
      !splitScreen?.enabled ||
      splitScreen.clips.length >= SPLIT_SCREEN_MAX_CLIPS
    ) {
      return
    }
    const key = keyFor(c)
    lock.current = true
    setPending(key)
    setFailed(null)
    try {
      const asset = await api<{ id: string }>("/media/generate-image", {
        method: "POST",
        body: JSON.stringify({ prompt, aspectRatio: "16:9" }),
      })
      attachImage(key, asset.id, c.title)
      setEdits((prev) => {
        const existing = prev[index] ?? filterExisting(c.splitTimeline)
        return {
          ...prev,
          [index]: appendClipToTimeline(
            existing,
            key,
            Math.max(0.1, c.end - c.start),
          ),
        }
      })
    } catch {
      setFailed(key)
    } finally {
      lock.current = false
      setPending(null)
    }
  }

  const selectedCount = selectedCandidates.length + cueRanges.length
  const clipsFull = (splitScreen?.clips.length ?? 0) >= SPLIT_SCREEN_MAX_CLIPS

  const panelSlotKey = (target: PanelTarget, side: PanelSide) =>
    target.kind === "candidate"
      ? `cand-${target.index}-${side}`
      : target.kind === "cue"
        ? `cue-${target.cueKey}-${side}`
        : `grp-${target.groupId}-${side}`

  const getMomentPanels = (target: PanelTarget): ThreePanelImages | undefined =>
    target.kind === "candidate"
      ? candidatePanels[target.index]
      : target.kind === "cue"
        ? cuePanels[target.cueKey]
        : mergedGroups.find((g) => g.id === target.groupId)?.sharedPanelImages

  const setMomentPanelImage = (
    target: PanelTarget,
    side: PanelSide,
    mediaId: string,
    label?: string,
  ) => {
    const source = createPanelImageSource(mediaId, label)
    if (target.kind === "candidate") {
      setCandidatePanels((prev) => ({
        ...prev,
        [target.index]: { ...prev[target.index], [side]: source },
      }))
      setSelectedCandidates((curr) =>
        curr.includes(target.index) || curr.length + cueRanges.length >= maxSelectable
          ? curr
          : [...curr, target.index],
      )
    } else if (target.kind === "cue") {
      setCuePanels((prev) => ({
        ...prev,
        [target.cueKey]: { ...prev[target.cueKey], [side]: source },
      }))
    } else {
      setMergedGroups((prev) =>
        prev.map((g) =>
          g.id === target.groupId
            ? { ...g, sharedPanelImages: { ...g.sharedPanelImages, [side]: source } }
            : g,
        ),
      )
    }
    const slotKey = panelSlotKey(target, side)
    setPanelErrors((prev) => {
      if (!prev[slotKey]) return prev
      const next = { ...prev }
      delete next[slotKey]
      return next
    })
  }

  const clearMomentPanelImage = (target: PanelTarget, side: PanelSide) => {
    const prune = <K extends string | number>(prev: Record<K, ThreePanelImages>, key: K) => {
      const current = prev[key]
      if (!current || !current[side]) return prev
      const nextEntry: ThreePanelImages = { ...current }
      delete nextEntry[side]
      const next = { ...prev }
      if (!nextEntry.top && !nextEntry.bottom) {
        delete next[key]
      } else {
        next[key] = nextEntry
      }
      return next
    }
    if (target.kind === "candidate") {
      setCandidatePanels((prev) => prune(prev, target.index))
    } else if (target.kind === "cue") {
      setCuePanels((prev) => prune(prev, target.cueKey))
    } else {
      setMergedGroups((prev) =>
        prev.map((g) => {
          if (g.id !== target.groupId || !g.sharedPanelImages?.[side]) return g
          const nextEntry: ThreePanelImages = { ...g.sharedPanelImages }
          delete nextEntry[side]
          return {
            ...g,
            sharedPanelImages: nextEntry.top || nextEntry.bottom ? nextEntry : undefined,
          }
        }),
      )
    }
  }

  async function generateMomentPanel(
    target: PanelTarget,
    moment: { start: number; end: number; title?: string; reason?: string },
    side: PanelSide,
  ) {
    if (!isThreePanel || !splitScreen) return
    const prompt = threePanelDiscussionPrompt(moment, cues, side)
    if (!prompt) return
    const slotKey = panelSlotKey(target, side)
    if (panelLocks.current.has(slotKey)) return
    panelLocks.current.add(slotKey)
    setPanelPending((prev) => ({ ...prev, [slotKey]: true }))
    setPanelErrors((prev) => {
      if (!prev[slotKey]) return prev
      const next = { ...prev }
      delete next[slotKey]
      return next
    })
    try {
      const pct = side === "top" ? threePcts.topPct : threePcts.bottomPct
      const asset = await api<MediaAssetResponse>("/media/generate-image", {
        method: "POST",
        body: JSON.stringify({
          prompt,
          aspectRatio: panelImageAspectRatio(pct),
        }),
      })
      void queryClient.invalidateQueries({ queryKey: ["media"] })
      setMomentPanelImage(
        target,
        side,
        asset.id,
        asset.name || moment.title || (side === "top" ? st.topImage : st.bottomImage),
      )
    } catch (err) {
      const message = err instanceof Error && err.message ? err.message : st.failed
      setPanelErrors((prev) => ({ ...prev, [slotKey]: message }))
    } finally {
      panelLocks.current.delete(slotKey)
      setPanelPending((prev) => {
        const next = { ...prev }
        delete next[slotKey]
        return next
      })
    }
  }

  const generateBothMomentPanels = (
    target: PanelTarget,
    moment: { start: number; end: number; title?: string; reason?: string },
  ) => {
    void Promise.allSettled([
      generateMomentPanel(target, moment, "top"),
      generateMomentPanel(target, moment, "bottom"),
    ])
  }

  const anyPanelPending = Object.values(panelPending).some(Boolean)

  const renderThreePanelControls = (
    target: PanelTarget,
    moment: { start: number; end: number; title?: string; reason?: string },
    dialogTitle: string,
    isSelected: boolean,
  ) => {
    if (!isThreePanel || !splitScreen) return null
    const overrides = getMomentPanels(target)
    const hasPrompt = Boolean(threePanelDiscussionPrompt(moment, cues, "top"))
    const suggestedQuery = momentSearchQuery(moment, cues)
    const topKey = panelSlotKey(target, "top")
    const bottomKey = panelSlotKey(target, "bottom")
    const anySlotBusy = Boolean(panelPending[topKey] || panelPending[bottomKey])
    const testPrefix =
      target.kind === "candidate"
        ? `cand-${target.index}`
        : target.kind === "cue"
          ? `cue-${target.cueKey}`
          : `grp-${target.groupId}`

    return (
      <div className="space-y-2 border-t border-border/60 bg-card/40 px-3 py-2.5 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-muted-foreground">
            {st.threePanels} · {threePcts.topPct}/{threePcts.middlePct}/{threePcts.bottomPct}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            {!hasPrompt && (
              <span className="text-[11px] text-muted-foreground">{st.clipImageNoCues}</span>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={`three-panel-gen-both-${testPrefix}`}
              disabled={!hasPrompt || anySlotBusy}
              onClick={() => generateBothMomentPanels(target, moment)}
              className="h-7 gap-1 px-2 text-xs"
            >
              {anySlotBusy ? (
                <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
              ) : (
                <Sparkles aria-hidden="true" className="size-3" />
              )}
              {anySlotBusy ? st.working : st.generateBothPanels}
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-2 @[420px]:grid-cols-2">
          {(["top", "bottom"] as const).map((side) => {
            const slotKey = panelSlotKey(target, side)
            const busy = Boolean(panelPending[slotKey])
            const errMsg = panelErrors[slotKey]
            const effective = effectivePanelImage(splitScreen, side, overrides)
            const hasGlobalDefault = Boolean(panelImage(splitScreen, side)?.mediaId)
            const pct = side === "top" ? threePcts.topPct : threePcts.bottomPct
            const missingRequired = isSelected && !effective

            return (
              <div
                key={side}
                data-testid={`three-panel-slot-${testPrefix}-${side}`}
                className={`min-w-0 space-y-1.5 rounded-md border p-2 ${
                  missingRequired
                    ? "border-amber-500/50 bg-amber-500/5"
                    : "border-border/70 bg-background/70"
                }`}
              >
                <div className="flex items-center gap-2">
                  <div className="relative grid size-9 shrink-0 place-items-center overflow-hidden rounded border border-border/80 bg-secondary/40">
                    {effective ? (
                      <img
                        src={mediaFileUrl(effective.mediaId)}
                        alt={effective.label || (side === "top" ? st.topImage : st.bottomImage)}
                        className="size-full object-cover"
                      />
                    ) : (
                      <ImageIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">
                        {side === "top" ? st.topImage : st.bottomImage}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
                        {pct}%
                      </span>
                      {effective && !effective.isOverride && (
                        <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">
                          {st.defaultPanelBadge}
                        </span>
                      )}
                    </div>
                    <p className="truncate text-[11px] text-muted-foreground">
                      {busy
                        ? st.working
                        : effective
                          ? effective.label || st.image
                          : st.noImageSelected}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    data-testid={`three-panel-gen-${testPrefix}-${side}`}
                    disabled={!hasPrompt || busy}
                    onClick={() => void generateMomentPanel(target, moment, side)}
                    className="h-7 flex-1 gap-1 px-2 text-[11px]"
                  >
                    {busy ? (
                      <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                    ) : (
                      <Sparkles aria-hidden="true" className="size-3" />
                    )}
                    <span className="truncate">{busy ? st.working : st.generatePanelAi}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`three-panel-web-${testPrefix}-${side}`}
                    disabled={busy}
                    onClick={() => {
                      captureDialogTrigger()
                      setPanelPicker({
                        target,
                        side,
                        title: dialogTitle,
                        defaultMode: "web",
                        initialQuery: suggestedQuery,
                      })
                    }}
                    className="h-7 gap-1 px-2 text-[11px]"
                  >
                    <Globe aria-hidden="true" className="size-3" />
                    <span>{st.webImage}</span>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`three-panel-pick-${testPrefix}-${side}`}
                    disabled={busy}
                    onClick={() => {
                      captureDialogTrigger()
                      setPanelPicker({
                        target,
                        side,
                        title: dialogTitle,
                        defaultMode: "existing",
                        initialQuery: suggestedQuery,
                      })
                    }}
                    className="h-7 px-2 text-[11px]"
                  >
                    {effective ? st.changeImage : st.chooseImage}
                  </Button>
                  {effective?.isOverride && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      title={hasGlobalDefault ? st.resetPanelOverride : st.clearPanelImage}
                      aria-label={hasGlobalDefault ? st.resetPanelOverride : st.clearPanelImage}
                      onClick={() => clearMomentPanelImage(target, side)}
                      className="size-7 shrink-0 p-0 text-muted-foreground hover:text-destructive"
                    >
                      {hasGlobalDefault ? (
                        <RotateCcw aria-hidden="true" className="size-3" />
                      ) : (
                        <X aria-hidden="true" className="size-3" />
                      )}
                    </Button>
                  )}
                </div>
                {errMsg && (
                  <p role="alert" className="text-[11px] text-destructive">
                    {errMsg}
                  </p>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const addCueRange = () => {
    if (selectedCueStart === null || selectedCueEnd === null || selectedCount >= maxSelectable) return
    const first = cues[selectedCueStart]
    const last = cues[selectedCueEnd]
    if (!first || !last) return
    const range = { start: Math.min(first.start, last.start), end: Math.max(first.end, last.end) }
    if (range.start >= range.end) return
    setCueRanges((ranges) =>
      ranges.some((item) => item.start === range.start && item.end === range.end)
        ? ranges
        : [...ranges, range],
    )
    setSelectedCueStart(null)
    setSelectedCueEnd(null)
  }

  const renderMomentClipChips = (
    segments: SplitScreenSegment[],
    target: ClipDialogState["target"],
    dialogTitle: string,
  ) => {
    const seen = new Set<string>()
    const momentClips: SplitScreenClipSource[] = []
    for (const seg of segments) {
      if (seen.has(seg.clipId)) continue
      const clip = clipMap.get(seg.clipId)
      if (clip) {
        seen.add(seg.clipId)
        momentClips.push(clip)
      }
    }
    if (!momentClips.length) return null
    return momentClips.map((clip) => (
      <span
        key={clip.id}
        data-testid={`moment-clip-chip-${clip.id}`}
        className="inline-flex max-w-full items-center gap-1 rounded-md border border-border/80 bg-secondary/50 py-0.5 pl-1.5 pr-1 text-xs"
      >
        <button
          type="button"
          title={st.reviewEditClip}
          onClick={() => openEditClipDialog(target, dialogTitle, clip)}
          className="inline-flex min-w-0 items-center gap-1.5 text-left outline-none hover:text-foreground focus-visible:underline"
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
              className="size-4 shrink-0 rounded-[2px] object-cover"
            />
          )}
          <span className="max-w-[160px] truncate font-medium">
            {clip.label || st.broll}
          </span>
        </button>
        <button
          type="button"
          aria-label={st.reviewRemoveClip}
          title={st.reviewRemoveClip}
          onClick={() => removeClipFromMoment(target, clip.id)}
          className="grid size-4 shrink-0 place-items-center rounded text-muted-foreground outline-none transition-colors hover:bg-destructive/15 hover:text-destructive focus-visible:ring-1 focus-visible:ring-accent"
        >
          <X aria-hidden="true" className="size-3" />
        </button>
      </span>
    ))
  }

  const candidateHook = (candidate: Candidate, index: number) =>
    (hookEdits[index] ?? candidate.hookText ?? "").trim()

  const buildCandidateRange = (candidate: Candidate, index: number): ReviewRange => {
    const tl = isTwoPanel ? timeline(candidate, index) : []
    const panels = isThreePanel ? candidatePanels[index] : undefined
    const hookText = candidateHook(candidate, index)
    const cutEdit = rangeEdits[index]
    const primarySegments = cutEdit?.primarySegments ?? undefined
    return {
      ...(tl.length ? { splitTimeline: tl } : {}),
      ...(primarySegments?.length ? { primarySegments } : {}),
      ...(panels && (panels.top || panels.bottom) ? { panelImages: panels } : {}),
      start: cutEdit?.start ?? candidate.start,
      end: cutEdit?.end ?? candidate.end,
      title: candidate.title,
      reason: candidate.reason,
      viralScore: candidate.viralScore ?? undefined,
      scores: candidate.scores,
      primaryGoalFit: candidate.primaryGoalFit,
      selectionReason: candidate.selectionReason,
      hookVariants: candidate.hookVariants,
      ...(hookText ? { hookText } : {}),
    }
  }

  const buildCueRange = (range: CueRange): ReviewRange => {
    const cueKey = cueRangeKey(range)
    const tl = isTwoPanel ? cueTimeline(range) : []
    const panels = isThreePanel ? cuePanels[cueKey] : undefined
    const hookText = range.hookText?.trim() ?? ""
    const cutEdit = cueCutEdits[cueKey]
    const primarySegments = cutEdit?.primarySegments ?? undefined
    return {
      ...(tl.length ? { splitTimeline: tl } : {}),
      ...(primarySegments?.length ? { primarySegments } : {}),
      ...(panels && (panels.top || panels.bottom) ? { panelImages: panels } : {}),
      start: cutEdit?.start ?? range.start,
      end: cutEdit?.end ?? range.end,
      ...(hookText ? { hookText } : {}),
    }
  }

  const handleApplySplitCut = (result: WorkspaceSplitCutResult) => {
    if (!splitCutTarget) return
    if (splitCutTarget.kind === "candidate") {
      const idx = splitCutTarget.index
      setRangeEdits((prev) => ({
        ...prev,
        [idx]: {
          start: result.start,
          end: result.end,
          primarySegments: result.primarySegments ?? null,
        },
      }))
      setEdits((prev) => ({
        ...prev,
        [idx]: result.splitTimeline ?? [],
      }))
      setCandidateSyncOffsets((prev) => ({ ...prev, [idx]: result.syncOffsetSec }))
      setCandidateLoops((prev) => ({ ...prev, [idx]: result.loopSecondary }))
      if (!splitCutTarget.isolated) {
        onChangeSyncOffset?.(result.syncOffsetSec)
        onChangeLoopSecondary?.(result.loopSecondary)
      }
    } else if (splitCutTarget.kind === "cue") {
      const key = splitCutTarget.cueKey
      setCueCutEdits((prev) => ({
        ...prev,
        [key]: {
          start: result.start,
          end: result.end,
          primarySegments: result.primarySegments ?? null,
        },
      }))
      setCueEdits((prev) => ({
        ...prev,
        [key]: result.splitTimeline ?? [],
      }))
      setCueSyncOffsets((prev) => ({ ...prev, [key]: result.syncOffsetSec }))
      setCueLoops((prev) => ({ ...prev, [key]: result.loopSecondary }))
      if (!splitCutTarget.isolated) {
        onChangeSyncOffset?.(result.syncOffsetSec)
        onChangeLoopSecondary?.(result.loopSecondary)
      }
    } else {
      const groupId = splitCutTarget.groupId
      setMergedGroups((prev) =>
        prev.map((g) =>
          g.id === groupId
            ? {
                ...g,
                sharedTimeline: result.splitTimeline ?? [],
                sharedSyncOffsetSec: result.syncOffsetSec,
                sharedLoopSecondary: result.loopSecondary,
              }
            : g,
        ),
      )
    }
  }

  const formatMergeIssue = (
    issue: ReviewMergeIssueCode,
    conflictMembers?: [string, string],
  ): string => {
    if (issue === "overlap") {
      return t.reviewMergeErrorOverlap
        .replace("{first}", conflictMembers?.[0] ?? "1")
        .replace("{second}", conflictMembers?.[1] ?? "2")
    }
    if (issue === "max_parts") return t.reviewMergeErrorMaxCuts
    if (issue === "min_duration") return t.reviewMergeErrorMinDuration
    if (issue === "source_bounds") return t.reviewMergeErrorSourceBounds
    if (issue === "demo_duration") return t.reviewMergeErrorDemoDuration
    if (issue === "demo_source") return t.reviewMergeErrorDemoSource
    return t.reviewMergeErrorMaxDuration
  }

  const buildMemberInput = (memberId: ReviewMemberId): ReviewMergeMemberInput | null => {
    if (memberId.startsWith("cand:")) {
      const idx = Number(memberId.slice(5))
      const candidate = candidates[idx]
      if (!candidate) return null
      const cutEdit = rangeEdits[idx]
      const start = cutEdit?.start ?? candidate.start
      const end = cutEdit?.end ?? candidate.end
      return {
        id: memberId,
        label: candidate.title || `${formatMomentTime(start)}-${formatMomentTime(end)}`,
        start,
        end,
        title: candidate.title,
        hookText: candidateHook(candidate, idx),
        primarySegments: cutEdit?.primarySegments ?? undefined,
        splitTimeline: isTwoPanel ? timeline(candidate, idx) : undefined,
        syncOffsetSec: candidateSyncOffsets[idx],
        loopSecondary: candidateLoops[idx],
        panelImages: isThreePanel ? candidatePanels[idx] : undefined,
      }
    }
    const cueKey = memberId.slice(4)
    const range = cueRanges.find((r) => cueRangeKey(r) === cueKey)
    if (!range) return null
    const cutEdit = cueCutEdits[cueKey]
    const start = cutEdit?.start ?? range.start
    const end = cutEdit?.end ?? range.end
    const label = `${formatMomentTime(start)}-${formatMomentTime(end)}`
    return {
      id: memberId,
      label,
      start,
      end,
      hookText: range.hookText?.trim() ?? "",
      primarySegments: cutEdit?.primarySegments ?? undefined,
      splitTimeline: isTwoPanel ? cueTimeline(range) : undefined,
      syncOffsetSec: cueSyncOffsets[cueKey],
      loopSecondary: cueLoops[cueKey],
      panelImages: isThreePanel ? cuePanels[cueKey] : undefined,
    }
  }

  const activeMergedGroups = mergedGroups
    .map((group) => {
      const members = group.memberIds
        .map((id) => buildMemberInput(id))
        .filter((m): m is ReviewMergeMemberInput => m !== null)
      if (members.length < 2) return null
      const validation = validateReviewMergeMembers(members, {
        sourceDurationSec,
        isDemo,
      })
      return { group, members, validation }
    })
    .filter((item): item is NonNullable<typeof item> => item !== null)

  const groupedMemberIds = new Set<ReviewMemberId>(
    activeMergedGroups.flatMap(({ group }) => group.memberIds),
  )
  const ungroupedSelectedCandidates = selectedCandidates.filter(
    (idx) => !groupedMemberIds.has(`cand:${idx}`),
  )
  const ungroupedCueRanges = cueRanges.filter(
    (range) => !groupedMemberIds.has(`cue:${cueRangeKey(range)}`),
  )
  const ungroupedMemberIds: ReviewMemberId[] = [
    ...ungroupedSelectedCandidates.map((idx): ReviewMemberId => `cand:${idx}`),
    ...ungroupedCueRanges.map((range): ReviewMemberId => `cue:${cueRangeKey(range)}`),
  ]
  const outputClipCount =
    activeMergedGroups.length + ungroupedSelectedCandidates.length + ungroupedCueRanges.length

  const buildMergedGroupRange = (
    item: (typeof activeMergedGroups)[number],
  ): ReviewRange | null => {
    if (!item.validation.ok) return null
    const { group, members, validation } = item
    const splitParts = buildReviewSplitParts({
      splitScreen,
      scope: group.splitScope,
      primarySegments: validation.primarySegments,
      cutOwners: validation.cutOwners,
      members,
      sharedTimeline: filterExisting(group.sharedTimeline),
      sharedSyncOffsetSec: group.sharedSyncOffsetSec,
      sharedLoopSecondary: group.sharedLoopSecondary,
      sharedPanelImages: group.sharedPanelImages,
    })
    const effectiveTitle = group.title.trim() || validation.defaultTitle
    const effectiveHook = group.hookCleared
      ? ""
      : group.hookText.trim()
    return {
      start: validation.start,
      end: validation.end,
      primarySegments: validation.primarySegments,
      ...(effectiveTitle ? { title: effectiveTitle } : {}),
      ...(effectiveHook ? { hookText: effectiveHook } : {}),
      ...(splitParts && splitParts.length > 0 ? { splitParts } : {}),
    }
  }

  const videoId = preview?.status === "done" && (!preview.primarySource || preview.primarySource.kind === "url")
    ? getYouTubeVideoId(preview.primarySource?.url?.trim() || preview.url)
    : null
  const momentFrameParams = (range: ReviewRange): FrameParams | null => {
    if (!splitScreen?.enabled || !splitFraming) return null
    let config = splitScreen
    const firstPart = range.splitParts?.find(part => part.primaryCutIndices.includes(0))
    if (config.layout === "three_panel") {
      const overrides = firstPart?.kind === "banners" ? firstPart.panelImages : range.panelImages
      if (!hasCompleteThreePanelImages(config, [{ panelImages: overrides }])) return null
      for (const side of ["top", "bottom"] as const) {
        const image = overrides?.[side]
        if (image?.mediaId) config = setPanelImage(config, side, image.mediaId, image.label ?? "")
      }
    } else {
      if (firstPart?.kind === "empty") return null
      const segment = (firstPart?.kind === "broll" ? firstPart.splitTimeline : range.splitTimeline)?.[0]
      const clip = config.clips.find(item => item.id === segment?.clipId) ?? config.clips[0]
      if (!clip) return null
      config = { ...config, clips: [clip] }
      if (firstPart?.kind === "broll") {
        config = { ...config, syncOffsetSec: firstPart.syncOffsetSec, loopSecondary: firstPart.loopSecondary }
      }
    }
    return { ...splitFraming, primarySource, url: sourceUrl, splitScreen: config, aspectRatio: "9:16", twoSpeakers: false, facecam: false }
  }
  const reviewMoment = (range: ReviewRange) => {
    const moment = previewRange(range)
    const frame = momentFrameParams(range)
    return moment && (videoId || frame) ? { ...moment, videoId, frame } : null
  }
  const previewButton = (target: PanelTarget, range: ReviewRange | null, issue?: string, title?: string) => {
    const moment = range && reviewMoment(range)
    if (!moment && !(videoId && issue)) return null
    return (
      <ReviewPreviewButton
        name={title || moment?.name || t.reviewMergedClipBadge}
        issue={issue}
        hasSourceVideo={Boolean(videoId)}
        onOpen={trigger => {
          previewTrigger.current = trigger
          setPreviewTarget(target)
        }}
      />
    )
  }
  const openMoment = (() => {
    if (!previewTarget) return null
    if (previewTarget.kind === "candidate") {
      const candidate = candidates[previewTarget.index]
      return candidate ? reviewMoment(buildCandidateRange(candidate, previewTarget.index)) : null
    }
    if (previewTarget.kind === "cue") {
      const cue = ungroupedCueRanges.find(range => cueRangeKey(range) === previewTarget.cueKey)
      return cue ? reviewMoment(buildCueRange(cue)) : null
    }
    const item = activeMergedGroups.find(({ group }) => group.id === previewTarget.groupId)
    const range = item && buildMergedGroupRange(item)
    return range ? reviewMoment(range) : null
  })()
  useEffect(() => {
    if (previewTarget && !openMoment) setPreviewTarget(null)
  }, [previewTarget, openMoment])

  const handleMergeSelected = () => {
    setMergeError("")
    const members = ungroupedMemberIds
      .map((id) => buildMemberInput(id))
      .filter((m): m is ReviewMergeMemberInput => m !== null)
    const validation = validateReviewMergeMembers(members, {
      sourceDurationSec,
      isDemo,
    })
    if (!validation.ok) {
      setMergeError(formatMergeIssue(validation.issue, validation.conflictMembers))
      return
    }
    const newGroup: ReviewMergedGroupDraft = {
      id: `grp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      memberIds: validation.orderedMembers.map((m) => m.id as ReviewMemberId),
      title: validation.defaultTitle,
      hookText: validation.defaultHookText,
      hookCleared: false,
      splitScope: "keep",
    }
    setMergedGroups((prev) => [...prev, newGroup])
    setMergeAnnouncement(
      `${t.reviewMergedClipBadge}: ${validation.primarySegments.length} ${t.reviewMergedCutCount.replace("{count}", String(validation.primarySegments.length))}`,
    )
  }

  const handleUnmergeGroup = (groupId: string) => {
    setMergeError("")
    setMergedGroups((prev) => prev.filter((g) => g.id !== groupId))
    setMergeAnnouncement(t.reviewUnmerge)
  }

  useEffect(() => {
    if (!onHookPreview) return
    if (activeHook !== null) {
      onHookPreview(activeHook)
      return
    }
    const index = selectedCandidates[0]
    const candidate = index === undefined ? undefined : candidates[index]
    onHookPreview(candidate ? (hookEdits[index] ?? candidate.hookText ?? "") : null)
  }, [activeHook, selectedCandidates, candidates, hookEdits, onHookPreview])

  const isMomentMediaReady = (panelImages?: ThreePanelImages) => {
    if (isTwoPanel && !splitScreen?.clips.length) return false
    if (
      isThreePanel &&
      splitScreen &&
      !hasCompleteThreePanelImages(splitScreen, [{ panelImages }])
    ) {
      return false
    }
    return true
  }

  const canCancelSession = Boolean(sessionJobActive && sessionJobId && onCancelSessionJob)
  const cancelSessionLabel = cancelSessionPending
    ? t.cancelling
    : sessionClipsCount > 0
      ? t.finishJobWithCount.replace("{count}", String(sessionClipsCount))
      : t.cancelGenerate

  const renderMomentActions = (
    range: ReviewRange,
    momentState: MomentState,
    testIdSuffix: string,
    panelTarget?: PanelTarget,
    customKey?: string,
  ) => {
    if (!renderMoment) return null
    const key = customKey ?? reviewRangeKey(range)
    const mediaReady = isMomentMediaReady(range.panelImages)
    const momentPanelBusy = panelTarget
      ? Boolean(
          panelPending[panelSlotKey(panelTarget, "top")] ||
            panelPending[panelSlotKey(panelTarget, "bottom")],
        )
      : anyPanelPending
    const actionDisabled = !canGenerateSingle || !!pending || momentPanelBusy || !mediaReady
    const disabledTitle = !mediaReady
      ? isThreePanel
        ? st.needMomentPanelImages
        : st.need
      : !canGenerateSingle
        ? singleDisabledReason
        : undefined

    if (momentState.status === "generating") {
      return (
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <Badge
            variant="secondary"
            data-testid={`moment-status-${testIdSuffix}`}
            className="h-7 gap-1.5 border border-accent/40 bg-accent/15 px-2.5 text-xs font-medium text-foreground"
          >
            <LoaderCircle aria-hidden="true" className="size-3 animate-spin text-accent motion-reduce:animate-none" />
            {t.momentGenerating}
          </Badge>
          {canCancelSession && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={`moment-cancel-${testIdSuffix}`}
              title={cancelSessionLabel}
              disabled={cancelSessionPending}
              onClick={onCancelSessionJob}
              className="h-8 gap-1 border-destructive/35 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-7"
            >
              {cancelSessionPending ? (
                <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
              ) : (
                <Square aria-hidden="true" className="size-3" />
              )}
              {cancelSessionPending ? t.cancelling : t.cancel}
            </Button>
          )}
        </div>
      )
    }

    if (momentState.status === "queued") {
      return (
        <div className="inline-flex items-center gap-1">
          <Badge
            variant="secondary"
            data-testid={`moment-status-${testIdSuffix}`}
            className="h-7 gap-1 px-2 text-xs font-medium tabular-nums"
          >
            <Clock aria-hidden="true" className="size-3 text-muted-foreground" />
            {momentState.queuePosition
              ? `${t.momentQueued} #${momentState.queuePosition}`
              : t.momentQueued}
          </Badge>
          {onRemoveQueuedMoment && (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              data-testid={`moment-dequeue-${testIdSuffix}`}
              aria-label={t.removeFromQueue}
              title={t.removeFromQueue}
              onClick={() => onRemoveQueuedMoment(key)}
              className="size-7 text-muted-foreground hover:text-destructive"
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          )}
        </div>
      )
    }

    if (momentState.status === "generated") {
      return (
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <Badge
            variant="outline"
            data-testid={`moment-status-${testIdSuffix}`}
            className="h-7 gap-1 border-emerald-500/35 bg-emerald-500/10 px-2 text-xs font-medium text-emerald-800 dark:text-emerald-300"
          >
            <Check aria-hidden="true" className="size-3" />
            {t.momentGenerated}
          </Badge>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid={`moment-generate-${testIdSuffix}`}
            disabled={actionDisabled}
            title={disabledTitle}
            onClick={() => renderMoment(range, customKey)}
            className="h-8 gap-1 px-2.5 text-xs sm:h-7"
          >
            <RotateCcw aria-hidden="true" className="size-3" />
            {t.regenerateMoment}
          </Button>
        </div>
      )
    }

    if (momentState.status === "failed") {
      return (
        <div className="inline-flex flex-wrap items-center gap-1.5">
          <Badge
            variant="outline"
            data-testid={`moment-status-${testIdSuffix}`}
            className="h-7 gap-1 border-destructive/40 bg-destructive/10 px-2 text-xs font-medium text-destructive"
          >
            <CircleAlert aria-hidden="true" className="size-3" />
            {t.momentFailed}
          </Badge>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid={`moment-generate-${testIdSuffix}`}
            disabled={actionDisabled}
            title={disabledTitle}
            onClick={() => renderMoment(range, customKey)}
            className="h-8 gap-1 px-2.5 text-xs sm:h-7"
          >
            <RotateCcw aria-hidden="true" className="size-3" />
            {t.retryMoment}
          </Button>
        </div>
      )
    }

    return (
      <Button
        type="button"
        size="sm"
        variant="secondary"
        data-testid={`moment-generate-${testIdSuffix}`}
        disabled={actionDisabled}
        title={disabledTitle}
        onClick={() => renderMoment(range, customKey)}
        className="h-8 gap-1.5 px-2.5 text-xs sm:h-7"
      >
        <Film aria-hidden="true" className="size-3" />
        {t.generateClip}
      </Button>
    )
  }

  const renderMomentHeaderStatus = (
    momentState: MomentState,
    missingMedia: boolean,
    mediaGenStatus?: "pending" | "failed",
  ) => (
    <>
      {momentState.status === "generating" ? (
        <span className="inline-flex h-5 items-center gap-1 rounded-full border border-accent/40 bg-accent/15 px-1.5 text-[10px] font-medium text-foreground">
          <LoaderCircle
            aria-hidden="true"
            className="size-2.5 shrink-0 animate-spin motion-reduce:animate-none"
          />
          <span>{t.momentGenerating}</span>
        </span>
      ) : momentState.status === "queued" ? (
        <span className="inline-flex h-5 items-center gap-1 rounded-full bg-secondary px-1.5 text-[10px] font-medium tabular-nums text-secondary-foreground">
          <Clock aria-hidden="true" className="size-2.5 shrink-0 text-muted-foreground" />
          <span>
            {momentState.queuePosition
              ? `${t.momentQueued} #${momentState.queuePosition}`
              : t.momentQueued}
          </span>
        </span>
      ) : momentState.status === "generated" ? (
        <span className="inline-flex h-5 items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-1.5 text-[10px] font-medium text-emerald-800 dark:text-emerald-300">
          <Check aria-hidden="true" className="size-2.5 shrink-0" />
          <span>{t.momentGenerated}</span>
        </span>
      ) : momentState.status === "failed" ? (
        <span className="inline-flex h-5 items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-1.5 text-[10px] font-medium text-destructive">
          <CircleAlert aria-hidden="true" className="size-2.5 shrink-0" />
          <span>{t.momentFailed}</span>
        </span>
      ) : null}
      {mediaGenStatus === "pending" ? (
        <span className="inline-flex h-5 items-center gap-1 rounded-full border border-accent/40 bg-accent/15 px-1.5 text-[10px] font-medium text-foreground">
          <LoaderCircle
            aria-hidden="true"
            className="size-2.5 shrink-0 animate-spin motion-reduce:animate-none"
          />
          <span>{st.working}</span>
        </span>
      ) : mediaGenStatus === "failed" ? (
        <span
          role="alert"
          title={st.failed}
          className="inline-flex h-5 items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-1.5 text-[10px] font-medium text-destructive"
        >
          <CircleAlert aria-hidden="true" className="size-2.5 shrink-0" />
          <span>{`${st.image}: ${t.momentFailed}`}</span>
        </span>
      ) : null}
      {missingMedia ? (
        <span
          title={isThreePanel ? st.needMomentPanelImages : st.need}
          className="inline-flex h-5 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] font-medium text-amber-800 dark:text-amber-300"
        >
          <CircleAlert aria-hidden="true" className="size-2.5 shrink-0" />
          <span>{t.momentMediaNeeded}</span>
        </span>
      ) : null}
    </>
  )

  const showSessionBar = sessionClipsCount > 0 || queuedCount > 0 || sessionJobActive

  return (
    <div
      ref={reviewRef}
      tabIndex={-1}
      data-testid="review-panel-body"
      className="@container relative flex min-h-0 flex-1 flex-col outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="relative min-h-0 flex-1 space-y-4 overflow-y-auto px-3.5 py-3.5">
        {loading && (
          <div role="status" className="flex items-center gap-3 rounded-lg border border-border/70 bg-secondary/25 p-3.5 text-sm">
            <LoaderCircle className="size-4 shrink-0 animate-spin text-primary" />
            <span>{t.scanningMoments}</span>
          </div>
        )}
        {error && (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 break-words">{error}</span>
              <Button type="button" size="sm" variant="ghost" className="shrink-0" onClick={retry}>
                {t.retry}
              </Button>
            </AlertDescription>
          </Alert>
        )}
        {!loading && !error && preview?.status !== "done" && (
          <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border/80 bg-secondary/20 px-4 py-8 text-center">
            <p className="max-w-[260px] text-xs leading-relaxed text-muted-foreground">
              {t.reviewEmptyHint}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2 empty:hidden">
              {onStartReview && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="review-panel-start"
                  variant={isDemo ? "default" : "secondary"}
                  disabled={!hasSource || startReviewDisabled}
                  onClick={onStartReview}
                  className="h-auto min-h-11 whitespace-normal focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card data-[variant=secondary]:border-muted-foreground"
                >
                  {startReviewPending ? (
                    <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin motion-reduce:animate-none" />
                  ) : (
                    <ListChecks aria-hidden="true" className="size-3.5" />
                  )}
                  {t.startReview}
                </Button>
              )}
              {!hasSource && onFocusSource && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onFocusSource}
                  className="h-auto min-h-11 border-muted-foreground whitespace-normal focus-visible:ring-ring dark:border-muted-foreground"
                >
                  {st.source}
                </Button>
              )}
            </div>
          </div>
        )}
        {preview?.status === "done" && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs text-muted-foreground">{t.reviewReady}</p>
                {isThreePanel && (
                  <p className="mt-0.5 text-xs text-muted-foreground">{st.momentPanelsHint}</p>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 shrink-0 px-2.5 text-xs"
                onClick={retry}
                disabled={loading || !!pending || anyPanelPending || sessionJobActive || queuedCount > 0}
              >
                {t.reviewAgain}
              </Button>
            </div>
            {showSessionBar && (
              <div
                role="status"
                data-testid="review-session-bar"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/80 bg-secondary/25 px-2.5 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {sessionJobActive ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 shrink-0 animate-spin text-accent motion-reduce:animate-none"
                    />
                  ) : (
                    <Check
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                    />
                  )}
                  <span className="font-medium text-foreground tabular-nums">
                    {t.reviewSessionClipsReady.replace("{count}", String(sessionClipsCount))}
                  </span>
                  {queuedCount > 0 && (
                    <Badge variant="secondary" className="h-5 px-1.5 text-[11px] tabular-nums">
                      {t.reviewSessionQueuedCount.replace("{count}", String(queuedCount))}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {canCancelSession && (
                    <Button
                      type="button"
                      size="sm"
                      variant={sessionClipsCount > 0 ? "secondary" : "outline"}
                      data-testid="review-session-cancel"
                      disabled={cancelSessionPending}
                      onClick={onCancelSessionJob}
                      className={
                        sessionClipsCount > 0
                          ? "h-7 gap-1 px-2 text-xs"
                          : "h-7 gap-1 border-destructive/35 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                      }
                    >
                      {cancelSessionPending ? (
                        <LoaderCircle aria-hidden="true" className="size-3 animate-spin" />
                      ) : sessionClipsCount > 0 ? (
                        <CheckCircle2 aria-hidden="true" className="size-3" />
                      ) : (
                        <Square aria-hidden="true" className="size-3" />
                      )}
                      {cancelSessionLabel}
                    </Button>
                  )}
                  {queuedCount > 0 && onClearQueue && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={onClearQueue}
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t.clearQueue}
                    </Button>
                  )}
                  {sessionJobId && onViewResults && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={onViewResults}
                      className="h-7 px-2 text-xs"
                    >
                      {t.viewResults}
                    </Button>
                  )}
                </div>
              </div>
            )}
            <div>
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t.candidateMoments}
                  </p>
                  <Badge variant="secondary" className="h-5 rounded-full px-1.5 font-mono text-[10px] font-normal tabular-nums">
                    {candidates.length}
                  </Badge>
                </div>
                {candidates.length > 1 && (
                  <Select
                    value={candidateSort}
                    onValueChange={(value) => {
                      if ((CANDIDATE_SORT_OPTIONS as readonly string[]).includes(value)) {
                        setCandidateSort(value as CandidateSortOption)
                      }
                    }}
                  >
                    <SelectTrigger
                      aria-label={t.candidateSortLabel}
                      data-testid="review-candidate-sort"
                      className="min-h-11 w-auto min-w-[140px] max-w-full bg-background text-xs sm:h-8 sm:min-h-8"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {CANDIDATE_SORT_OPTIONS.map((option) => (
                        <SelectItem key={option} value={option}>
                          {t.candidateSortOptions[option]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              </div>
              <Accordion
                key={preview?.id ?? "review-candidates"}
                type="multiple"
                className="space-y-2"
              >
                {orderedCandidates.map(({ candidate, originalIndex: index }) => {
                  const checked = selectedCandidates.includes(index)
                  const disabled = !checked && selectedCount >= maxSelectable
                  const score =
                    typeof candidate.viralScore === "number" && Number.isFinite(candidate.viralScore)
                      ? Math.max(0, Math.min(100, Math.round(candidate.viralScore)))
                      : null
                  const subScore = primarySubScoreForGoal(candidate, activeGoal)
                  const scoreToneFor = (value: number) =>
                    value >= 80
                      ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-800 dark:text-emerald-300"
                      : value >= 60
                        ? "border-amber-500/30 bg-amber-500/12 text-amber-800 dark:text-amber-300"
                        : "border-zinc-500/30 bg-zinc-500/12 text-zinc-700 dark:text-zinc-300"
                  const scoreTone = score === null ? "" : scoreToneFor(score)
                  const scoreTooltip =
                    score !== null ? t.viralScoreTooltip.replace("{score}", String(score)) : undefined
                  const subScoreLabel = subScore ? t.goalScoreLabels[subScore.goal] : null
                  const subScoreTooltip =
                    subScore && subScoreLabel
                      ? t.goalScoreTooltip
                          .replace("{label}", subScoreLabel)
                          .replace("{score}", String(subScore.score))
                      : undefined
                  const selectionReason = candidate.selectionReason?.trim() || ""
                  const showLegacyReason = Boolean(candidate.reason?.trim() && candidate.reason.trim() !== selectionReason)
                  const prompt = isTwoPanel ? discussionPrompt(candidate, cues) : null
                  const image = isTwoPanel ? attached(candidate) : undefined
                  const segments = isTwoPanel ? timeline(candidate, index) : []
                  const candidateRange = buildCandidateRange(candidate, index)
                  const effectiveDuration = Math.max(0.1, candidateRange.end - candidateRange.start)
                  const target: ClipDialogState["target"] = {
                    kind: "candidate",
                    index,
                    duration: effectiveDuration,
                  }
                  const dialogTitle = `${candidate.title} (${formatMomentTime(candidateRange.start)}–${formatMomentTime(candidateRange.end)})`
                  const momentState: MomentState = getMomentState
                    ? getMomentState(candidateRange)
                    : { status: "idle" }
                  const cutEditCount = countWorkspaceSplitEdits(
                    candidateRange.primarySegments,
                    segments,
                  )
                  const missingMedia = checked && !isMomentMediaReady(candidateRange.panelImages)
                  const candPanelTarget: PanelTarget = { kind: "candidate", index }
                  const candidateMediaGenStatus =
                    (isTwoPanel && pending === keyFor(candidate)) ||
                    (isThreePanel &&
                      Boolean(
                        panelPending[panelSlotKey(candPanelTarget, "top")] ||
                          panelPending[panelSlotKey(candPanelTarget, "bottom")],
                      ))
                      ? "pending"
                      : (isTwoPanel && failed === keyFor(candidate)) ||
                          (isThreePanel &&
                            Boolean(
                              panelErrors[panelSlotKey(candPanelTarget, "top")] ||
                                panelErrors[panelSlotKey(candPanelTarget, "bottom")],
                            ))
                        ? "failed"
                        : undefined
                  const checkboxId = `review-candidate-check-${index}`

                  return (
                    <AccordionItem
                      key={`${candidate.start}-${candidate.end}-${index}`}
                      value={`candidate-${index}`}
                      data-testid={`review-candidate-item-${index}`}
                      className={`overflow-hidden rounded-lg border transition-colors ${
                        checked
                          ? "border-accent bg-accent/10"
                          : momentState.status === "generating"
                            ? "border-accent/60 bg-card"
                            : "border-border/80 bg-card hover:border-border"
                      }`}
                    >
                      <div className="flex items-stretch">
                        <label
                          htmlFor={checkboxId}
                          className={`flex min-h-11 min-w-11 shrink-0 items-start justify-center pt-3 transition-colors sm:min-h-0 sm:min-w-0 sm:pl-2.5 sm:pr-1.5 sm:pt-3 ${
                            disabled
                              ? "cursor-not-allowed opacity-60"
                              : "cursor-pointer hover:bg-secondary/35"
                          }`}
                        >
                          <input
                            id={checkboxId}
                            type="checkbox"
                            className="size-4 shrink-0 cursor-pointer rounded accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-card disabled:cursor-not-allowed"
                            checked={checked}
                            disabled={disabled}
                            onChange={(event) =>
                              setSelectedCandidates((current) =>
                                event.target.checked
                                  ? [...current, index]
                                  : current.filter((item) => item !== index),
                              )
                            }
                            aria-label={`${candidate.title}, ${formatMomentTime(candidateRange.start)}–${formatMomentTime(candidateRange.end)}`}
                          />
                        </label>
                        <AccordionTrigger
                          data-testid={`review-candidate-trigger-${index}`}
                          className="min-h-11 rounded-none py-2.5 pl-1 pr-2.5 hover:bg-secondary/35 sm:min-h-0 [&>svg]:mt-0.5"
                        >
                          <span className="min-w-0 flex-1">
                            <span
                              title={candidate.title}
                              className="line-clamp-1 break-words text-sm font-medium leading-snug text-foreground group-data-[state=open]:line-clamp-none"
                            >
                              {candidate.title}
                            </span>
                            <span className="mt-1 flex flex-wrap items-center gap-1.5">
                              <span className="font-mono text-[11px] font-normal tabular-nums text-muted-foreground">
                                {formatMomentTime(candidateRange.start)}–{formatMomentTime(candidateRange.end)}
                              </span>
                              {subScore && subScoreLabel && (
                                <span
                                  data-testid={`candidate-subscore-${index}`}
                                  title={subScoreTooltip}
                                  aria-label={subScoreTooltip}
                                  className={`inline-flex h-5 items-center gap-1 rounded-full border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${scoreToneFor(subScore.score)}`}
                                >
                                  <span>{subScoreLabel}</span>
                                  <span>{subScore.score}</span>
                                </span>
                              )}
                              {score !== null && (
                                <span
                                  title={scoreTooltip}
                                  aria-label={scoreTooltip}
                                  className={`inline-flex h-5 items-center gap-0.5 rounded-full border px-1.5 font-mono text-[10px] font-semibold tabular-nums ${scoreTone}`}
                                >
                                  <Flame aria-hidden="true" className="size-3 shrink-0" />
                                  <span>{score}/100</span>
                                </span>
                              )}
                              {renderMomentHeaderStatus(momentState, missingMedia, candidateMediaGenStatus)}
                            </span>
                          </span>
                        </AccordionTrigger>
                        {previewButton(candPanelTarget, candidateRange)}
                      </div>
                      <AccordionContent className="pb-0">
                        {(selectionReason || showLegacyReason) && (
                          <div className="space-y-1 border-t border-border/60 px-2.5 py-2">
                            {selectionReason && (
                              <p
                                data-testid={`candidate-selection-reason-${index}`}
                                className="break-words text-xs font-medium leading-relaxed text-foreground/90"
                              >
                                {selectionReason}
                              </p>
                            )}
                            {showLegacyReason && (
                              <p className="break-words text-xs leading-relaxed text-muted-foreground">
                                {candidate.reason}
                              </p>
                            )}
                          </div>
                        )}
                        <ClipHookField
                          id={`clip-hook-candidate-${index}`}
                          label={t.clipHookLabel}
                          placeholder={t.clipHookPlaceholder}
                          value={hookEdits[index] ?? candidate.hookText ?? ""}
                          variants={candidate.hookVariants}
                          variantsLabel={t.hookVariantsLabel}
                          archetypeLabels={t.hookVariantArchetypes}
                          onFocus={() => setActiveHook(hookEdits[index] ?? candidate.hookText ?? "")}
                          onChange={(value) => {
                            setHookEdits((current) => ({ ...current, [index]: value }))
                            setActiveHook(value)
                          }}
                        />
                        {renderMoment && (
                          <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 bg-secondary/15 px-2.5 py-1.5">
                            {renderMomentActions(candidateRange, momentState, `candidate-${index}`, { kind: "candidate", index })}
                          </div>
                        )}
                        {isTwoPanel && splitScreen && (
                          <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 bg-card/40 px-3 py-2 text-xs">
                            {renderMomentClipChips(segments, target, dialogTitle)}
                            {hasTwoPanelVideo && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid={`review-sync-cut-${index}`}
                                disabled={!canOpenSplitCut}
                                title={!hasValidPrimarySource ? t.workspaceSplitCutNeedSource : undefined}
                                onClick={() => {
                                  captureDialogTrigger()
                                  setSplitCutTarget({
                                    kind: "candidate",
                                    index,
                                    title: candidate.title,
                                  })
                                }}
                                className="min-h-11 gap-1 px-2 text-xs sm:h-7"
                              >
                                <Scissors aria-hidden="true" className="size-3" />
                                <span>{t.workspaceSplitCutAction}</span>
                                {cutEditCount > 0 && (
                                  <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px] tabular-nums">
                                    {cutEditCount}
                                  </Badge>
                                )}
                              </Button>
                            )}
                            {onUpsertClip && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                data-testid={`review-add-clip-${index}`}
                                disabled={clipsFull}
                                onClick={() => openAddClipDialog(target, dialogTitle, candidate.title)}
                                className="h-7 gap-1 px-2 text-xs"
                              >
                                <Plus aria-hidden="true" className="size-3" />
                                {st.reviewAddClip}
                              </Button>
                            )}
                            {!image && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={!prompt || !!pending || clipsFull}
                                onClick={() => prompt && void generate(candidate, index, prompt)}
                                className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                              >
                                <Sparkles aria-hidden="true" className="size-3" />
                                {pending === keyFor(candidate) ? st.working : st.clipImageGenerate}
                              </Button>
                            )}
                            {!image && !prompt && (
                              <span className="text-muted-foreground">{st.clipImageNoCues}</span>
                            )}
                            {clipsFull && (
                              <span className="text-muted-foreground">{st.clipImageFull}</span>
                            )}
                            {failed === keyFor(candidate) && (
                              <span role="alert" className="text-destructive">
                                {st.failed}
                              </span>
                            )}
                          </div>
                        )}
                        {isTwoPanel && splitScreen && (
                          <SplitTimelineEditor
                            clips={splitScreen.clips}
                            duration={effectiveDuration}
                            value={segments}
                            original={candidate.splitTimeline}
                            onChange={(v) => setEdits((prev) => ({ ...prev, [index]: v }))}
                          />
                        )}
                        {isThreePanel &&
                          renderThreePanelControls(
                            { kind: "candidate", index },
                            candidate,
                            dialogTitle,
                            checked,
                          )}
                      </AccordionContent>
                    </AccordionItem>
                  )
                })}
              </Accordion>
            </div>
            <div>
              <p className="mb-1 text-xs font-medium text-muted-foreground">{t.transcript}</p>
              <p className="mb-2 text-[11px] text-muted-foreground">{t.selectCueRange}</p>
              <div
                role="group"
                aria-label={t.transcript}
                className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-border/80 bg-secondary/20 p-1.5"
              >
                {cues.map((cue, index) => {
                  const isStart = selectedCueStart === index
                  const isEnd = selectedCueEnd === index
                  return (
                    <Button
                      key={`${cue.start}-${index}`}
                      type="button"
                      variant="ghost"
                      aria-pressed={isStart || isEnd}
                      onClick={() => {
                        if (selectedCueStart === null || selectedCueEnd !== null) {
                          setSelectedCueStart(index)
                          setSelectedCueEnd(null)
                        } else {
                          setSelectedCueEnd(index)
                        }
                      }}
                      className={`h-auto min-h-9 w-full shrink items-center justify-start gap-2.5 whitespace-normal rounded-md px-2 py-1.5 text-left text-xs font-normal sm:min-h-8 ${isStart || isEnd ? "bg-primary/10 ring-1 ring-primary" : ""}`}
                    >
                      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                        {formatMomentTime(cue.start)}
                        {isStart ? ` · ${t.startSec}` : isEnd ? ` · ${t.endSec}` : ""}
                      </span>
                      <span className="min-w-0 break-words">{cue.text}</span>
                    </Button>
                  )
                })}
              </div>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 px-2.5 text-xs"
                  disabled={
                    selectedCueStart === null ||
                    selectedCueEnd === null ||
                    selectedCount >= maxSelectable ||
                    cues[selectedCueStart]?.start === cues[selectedCueEnd]?.end
                  }
                  onClick={addCueRange}
                >
                  {t.addRange}
                </Button>
                <span aria-live="polite" className="text-[11px] text-muted-foreground">
                  {selectedCueStart === null
                    ? t.chooseStartCue
                    : selectedCueEnd === null
                      ? t.chooseEndCue
                      : `${t.selectedMoments}: ${formatMomentTime(cues[selectedCueStart]?.start ?? 0)}–${formatMomentTime(cues[selectedCueEnd]?.end ?? 0)}`}
                </span>
              </div>
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground">
                  {t.selectedMoments}
                </p>
                <Badge variant="secondary" className="h-5 rounded-full px-1.5 font-mono text-[10px] font-normal tabular-nums">
                  {outputClipCount}/{maxOutputClips}
                </Badge>
              </div>
              <span className="sr-only" aria-live="polite">
                {mergeAnnouncement}
              </span>
              {outputClipCount > maxOutputClips && (
                <p role="alert" className="text-xs text-destructive">
                  {isDemo && maxOutputClips === 1 && ungroupedMemberIds.length >= 2
                    ? t.reviewDemoMergeHint
                    : t.selectedMomentsOverLimit.replace("{max}", String(maxOutputClips))}
                </p>
              )}
              {activeMergedGroups.length > 0 && (
                <Accordion
                  key={`merged-groups-${preview?.id ?? "merged"}`}
                  type="multiple"
                  className="space-y-2"
                >
                  {activeMergedGroups.map((item, groupIdx) => {
                    const { group, members, validation } = item
                    const mergedRange = buildMergedGroupRange(item)
                    const groupTitle = group.title.trim() || (validation.ok ? validation.defaultTitle : "") || t.reviewMergedClipBadge
                    const stitchedDuration = validation.ok ? validation.stitchedDurationSec : 0
                    const cutCount = validation.ok ? validation.primarySegments.length : 0
                    const groupKey =
                      validation.ok
                        ? mergedGroupKey(group.memberIds, validation.primarySegments)
                        : group.id
                    const groupState: MomentState =
                      getMomentState && mergedRange
                        ? getMomentState({
                            start: mergedRange.start,
                            end: mergedRange.end,
                            primarySegments: mergedRange.primarySegments,
                            memberIds: group.memberIds,
                          })
                        : { status: "idle" }
                    const groupThreePanelEntries =
                      group.splitScope === "shared"
                        ? [{ panelImages: group.sharedPanelImages }]
                        : members.map((m) => ({ panelImages: m.panelImages }))
                    const groupThreePanelReady =
                      !isThreePanel ||
                      !splitScreen ||
                      hasCompleteThreePanelImages(splitScreen, groupThreePanelEntries)
                    const groupMissingMedia =
                      (isTwoPanel && !splitScreen?.clips.length) ||
                      (isThreePanel && !groupThreePanelReady)
                    const sharedSegments = filterExisting(group.sharedTimeline)
                    const sharedCutCount = countWorkspaceSplitEdits(
                      validation.ok ? validation.primarySegments : undefined,
                      sharedSegments,
                    )
                    const sharedTarget: ClipDialogState["target"] = {
                      kind: "group",
                      groupId: group.id,
                      duration: Math.max(0.1, stitchedDuration),
                    }
                    const groupPanelTarget: PanelTarget = { kind: "group", groupId: group.id }
                    const groupInvalidError = !validation.ok
                      ? formatMergeIssue(validation.issue, validation.conflictMembers)
                      : ""

                    return (
                      <AccordionItem
                        key={group.id}
                        value={`merged-${group.id}`}
                        data-testid={`review-merged-item-${groupIdx}`}
                        className={`overflow-hidden rounded-lg border ${
                          groupInvalidError
                            ? "border-destructive/60 bg-destructive/5"
                            : "border-primary/40 bg-card"
                        }`}
                      >
                        <div className="flex items-stretch">
                          <AccordionTrigger
                            data-testid={`review-merged-trigger-${groupIdx}`}
                            className="min-h-11 items-start rounded-none px-2.5 py-2.5 text-left text-xs hover:bg-secondary/35 sm:min-h-0"
                          >
                            <span className="min-w-0 flex-1 space-y-1">
                              <span className="flex flex-wrap items-center gap-1.5">
                                <Badge variant="secondary" className="h-5 gap-1 rounded px-1.5 text-[10px] font-medium">
                                  <Layers aria-hidden="true" className="size-2.5 shrink-0" />
                                  {t.reviewMergedClipBadge}
                                </Badge>
                                <span className="line-clamp-1 break-words font-medium text-foreground">
                                  {groupTitle}
                                </span>
                              </span>
                              <span className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">
                                {validation.ok && (
                                  <>
                                    <span>{t.reviewMergedCutCount.replace("{count}", String(cutCount))}</span>
                                    <span aria-hidden="true">·</span>
                                    <span>{formatMomentTime(stitchedDuration)}</span>
                                  </>
                                )}
                                {renderMomentHeaderStatus(groupState, groupMissingMedia)}
                              </span>
                            </span>
                          </AccordionTrigger>
                          <div className="flex shrink-0 items-center gap-1 border-l border-border/50 px-1">
                            {previewButton(groupPanelTarget, mergedRange, groupInvalidError, groupTitle)}
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  data-testid={`review-unmerge-${groupIdx}`}
                                  aria-label={t.reviewUnmerge}
                                  className="size-11 shrink-0 text-muted-foreground hover:text-foreground md:size-7 pointer-coarse:size-11"
                                  onClick={() => handleUnmergeGroup(group.id)}
                                >
                                  <Ungroup aria-hidden="true" className="size-3.5" />
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent side="left">{t.reviewUnmerge}</TooltipContent>
                            </Tooltip>
                          </div>
                        </div>
                        <AccordionContent className="pb-0">
                          {groupInvalidError && (
                            <p role="alert" className="border-t border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive">
                              {groupInvalidError}
                            </p>
                          )}
                          {validation.ok && (
                            <div className="flex flex-wrap gap-1 border-t border-border/60 bg-secondary/20 px-2.5 py-2">
                              {validation.primarySegments.map((seg, segIdx) => (
                                <span
                                  key={`${seg.startSec}-${seg.endSec}-${segIdx}`}
                                  className="inline-flex items-center rounded border border-border/70 bg-background px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground"
                                >
                                  {formatMomentTime(seg.startSec)}-{formatMomentTime(seg.endSec)}
                                </span>
                              ))}
                            </div>
                          )}
                          <div className="border-t border-border/60 px-2.5 py-2">
                            <div className="mb-1 flex items-center justify-between gap-2">
                              <label
                                htmlFor={`merged-title-${group.id}`}
                                className="text-[11px] font-medium text-foreground"
                              >
                                {t.reviewMergedTitleLabel}
                              </label>
                              <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                                {Array.from(group.title).length}/120
                              </span>
                            </div>
                            <Input
                              id={`merged-title-${group.id}`}
                              type="text"
                              maxLength={120}
                              value={group.title}
                              placeholder={t.reviewMergedTitlePlaceholder}
                              data-testid={`merged-title-${groupIdx}`}
                              onChange={(event) => {
                                const val = Array.from(event.target.value).slice(0, 120).join("")
                                setMergedGroups((prev) =>
                                  prev.map((g) => (g.id === group.id ? { ...g, title: val } : g)),
                                )
                              }}
                              className="h-9 min-h-11 rounded-md bg-background text-xs sm:min-h-9"
                            />
                          </div>
                          <ClipHookField
                            id={`clip-hook-merged-${groupIdx}`}
                            label={t.clipHookLabel}
                            placeholder={t.clipHookPlaceholder}
                            value={group.hookText}
                            onFocus={() => setActiveHook(group.hookText)}
                            onChange={(value) => {
                              setMergedGroups((prev) =>
                                prev.map((g) =>
                                  g.id === group.id
                                    ? { ...g, hookText: value, hookCleared: value.trim() === "" }
                                    : g,
                                ),
                              )
                              setActiveHook(value)
                            }}
                          />
                          {renderMoment && mergedRange && (
                            <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 bg-secondary/15 px-2.5 py-1.5">
                              {renderMomentActions(
                                mergedRange,
                                groupState,
                                `merged-${groupIdx}`,
                                group.splitScope === "shared" ? groupPanelTarget : undefined,
                                groupKey,
                              )}
                            </div>
                          )}
                          {isTwoPanel && splitScreen && validation.ok && (
                            <div className="space-y-2 border-t border-border/60 bg-card/40 px-2.5 py-2.5 text-xs">
                              <div
                                role="group"
                                aria-label={st.broll}
                                className="flex flex-wrap gap-1.5"
                              >
                                <Button
                                  type="button"
                                  size="sm"
                                  variant={group.splitScope === "keep" ? "default" : "outline"}
                                  aria-pressed={group.splitScope === "keep"}
                                  data-testid={`merged-scope-keep-${groupIdx}`}
                                  onClick={() =>
                                    setMergedGroups((prev) =>
                                      prev.map((g) =>
                                        g.id === group.id ? { ...g, splitScope: "keep" } : g,
                                      ),
                                    )
                                  }
                                  className="min-h-11 flex-1 px-2.5 text-xs sm:h-8 sm:min-h-8"
                                >
                                  {t.reviewBrollScopeKeep}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant={group.splitScope === "shared" ? "default" : "outline"}
                                  aria-pressed={group.splitScope === "shared"}
                                  data-testid={`merged-scope-shared-${groupIdx}`}
                                  onClick={() =>
                                    setMergedGroups((prev) =>
                                      prev.map((g) =>
                                        g.id === group.id ? { ...g, splitScope: "shared" } : g,
                                      ),
                                    )
                                  }
                                  className="min-h-11 flex-1 px-2.5 text-xs sm:h-8 sm:min-h-8"
                                >
                                  {t.reviewBrollScopeShared}
                                </Button>
                              </div>

                              {group.splitScope === "keep" ? (
                                <div className="space-y-1.5">
                                  {validation.orderedMembers.map((member, mIdx) => {
                                    const memberSegs = filterExisting(member.splitTimeline ?? undefined)
                                    const memberTarget: ClipDialogState["target"] = member.id.startsWith("cand:")
                                      ? {
                                          kind: "candidate",
                                          index: Number(member.id.slice(5)),
                                          duration: Math.max(0.1, member.end - member.start),
                                        }
                                      : {
                                          kind: "cue",
                                          cueKey: member.id.slice(4),
                                          duration: Math.max(0.1, member.end - member.start),
                                        }
                                    return (
                                      <div
                                        key={member.id}
                                        data-testid={`merged-part-${groupIdx}-${mIdx}`}
                                        className="space-y-1.5 rounded-md border border-border/70 bg-background/70 p-2"
                                      >
                                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                                          <span className="min-w-0 truncate font-medium text-foreground">
                                            {t.reviewPartLabel.replace("{n}", String(mIdx + 1))}: {member.label}
                                          </span>
                                          <div className="flex shrink-0 items-center gap-1">
                                            {hasTwoPanelVideo && (
                                              <Tooltip>
                                                <TooltipTrigger asChild>
                                                  <Button
                                                    type="button"
                                                    size="icon-xs"
                                                    variant="outline"
                                                    disabled={!canOpenSplitCut}
                                                    aria-label={t.workspaceSplitCutAction}
                                                    className="size-11 sm:size-7"
                                                    onClick={() => {
                                                      captureDialogTrigger()
                                                      if (memberTarget.kind === "candidate") {
                                                        setSplitCutTarget({
                                                          kind: "candidate",
                                                          index: memberTarget.index,
                                                          title: member.label,
                                                          isolated: true,
                                                        })
                                                      } else {
                                                        setSplitCutTarget({
                                                          kind: "cue",
                                                          cueKey: memberTarget.cueKey,
                                                          title: member.label,
                                                          isolated: true,
                                                        })
                                                      }
                                                    }}
                                                  >
                                                    <Scissors aria-hidden="true" className="size-3.5" />
                                                  </Button>
                                                </TooltipTrigger>
                                                <TooltipContent>{t.workspaceSplitCutAction}</TooltipContent>
                                              </Tooltip>
                                            )}
                                            {onUpsertClip && (
                                              <Tooltip>
                                                <TooltipTrigger asChild>
                                                  <Button
                                                    type="button"
                                                    size="icon-xs"
                                                    variant="outline"
                                                    disabled={clipsFull}
                                                    aria-label={st.reviewAddClip}
                                                    className="size-11 sm:size-7"
                                                    onClick={() =>
                                                      openAddClipDialog(memberTarget, member.label, member.label)
                                                    }
                                                  >
                                                    <Plus aria-hidden="true" className="size-3.5" />
                                                  </Button>
                                                </TooltipTrigger>
                                                <TooltipContent>{st.reviewAddClip}</TooltipContent>
                                              </Tooltip>
                                            )}
                                          </div>
                                        </div>
                                        {memberSegs.length > 0 ? (
                                          <div className="flex flex-wrap items-center gap-1.5">
                                            {renderMomentClipChips(memberSegs, memberTarget, member.label)}
                                          </div>
                                        ) : (
                                          <p
                                            data-testid={`merged-part-empty-${groupIdx}-${mIdx}`}
                                            className="text-[11px] text-muted-foreground"
                                          >
                                            {t.reviewEmptyBrollNotice}
                                          </p>
                                        )}
                                      </div>
                                    )
                                  })}
                                </div>
                              ) : (
                                <div className="space-y-2">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {renderMomentClipChips(sharedSegments, sharedTarget, groupTitle)}
                                    {hasTwoPanelVideo && (
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="outline"
                                            data-testid={`merged-shared-sync-cut-${groupIdx}`}
                                            disabled={!canOpenSplitCut}
                                            aria-label={t.reviewSharedBrollSyncCut}
                                            onClick={() => {
                                              captureDialogTrigger()
                                              setSplitCutTarget({
                                                kind: "group",
                                                groupId: group.id,
                                                title: groupTitle,
                                              })
                                            }}
                                            className="min-h-11 gap-1 px-2 text-xs sm:h-7 sm:min-h-7"
                                          >
                                            <Scissors aria-hidden="true" className="size-3.5" />
                                            {sharedCutCount > 0 && (
                                              <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px] tabular-nums">
                                                {sharedCutCount}
                                              </Badge>
                                            )}
                                          </Button>
                                        </TooltipTrigger>
                                        <TooltipContent>{t.reviewSharedBrollSyncCut}</TooltipContent>
                                      </Tooltip>
                                    )}
                                    {onUpsertClip && (
                                      <Tooltip>
                                        <TooltipTrigger asChild>
                                          <Button
                                            type="button"
                                            size="icon-xs"
                                            variant="outline"
                                            data-testid={`merged-shared-add-clip-${groupIdx}`}
                                            disabled={clipsFull}
                                            aria-label={t.reviewSharedBrollAdd}
                                            onClick={() =>
                                              openAddClipDialog(sharedTarget, groupTitle, groupTitle)
                                            }
                                            className="size-11 sm:size-7"
                                          >
                                            <Plus aria-hidden="true" className="size-3.5" />
                                          </Button>
                                        </TooltipTrigger>
                                        <TooltipContent>{t.reviewSharedBrollAdd}</TooltipContent>
                                      </Tooltip>
                                    )}
                                  </div>
                                  <SplitTimelineEditor
                                    clips={splitScreen.clips}
                                    duration={Math.max(0.1, stitchedDuration)}
                                    value={sharedSegments}
                                    onChange={(nextSegs) =>
                                      setMergedGroups((prev) =>
                                        prev.map((g) =>
                                          g.id === group.id ? { ...g, sharedTimeline: nextSegs } : g,
                                        ),
                                      )
                                    }
                                  />
                                </div>
                              )}
                            </div>
                          )}
                          {isThreePanel && splitScreen && validation.ok && (
                            <div className="space-y-2 border-t border-border/60 bg-card/40 px-2.5 py-2.5 text-xs">
                              <div
                                role="group"
                                aria-label={st.threePanels}
                                className="flex flex-wrap gap-1.5"
                              >
                                <Button
                                  type="button"
                                  size="sm"
                                  variant={group.splitScope === "keep" ? "default" : "outline"}
                                  aria-pressed={group.splitScope === "keep"}
                                  data-testid={`merged-banners-keep-${groupIdx}`}
                                  onClick={() =>
                                    setMergedGroups((prev) =>
                                      prev.map((g) =>
                                        g.id === group.id ? { ...g, splitScope: "keep" } : g,
                                      ),
                                    )
                                  }
                                  className="min-h-11 flex-1 px-2.5 text-xs sm:h-8 sm:min-h-8"
                                >
                                  {t.reviewBannersScopeKeep}
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant={group.splitScope === "shared" ? "default" : "outline"}
                                  aria-pressed={group.splitScope === "shared"}
                                  data-testid={`merged-banners-shared-${groupIdx}`}
                                  onClick={() =>
                                    setMergedGroups((prev) =>
                                      prev.map((g) =>
                                        g.id === group.id ? { ...g, splitScope: "shared" } : g,
                                      ),
                                    )
                                  }
                                  className="min-h-11 flex-1 px-2.5 text-xs sm:h-8 sm:min-h-8"
                                >
                                  {t.reviewBannersScopeShared}
                                </Button>
                              </div>
                              {group.splitScope === "shared" ? (
                                renderThreePanelControls(
                                  groupPanelTarget,
                                  { start: validation.start, end: validation.end, title: groupTitle },
                                  groupTitle,
                                  true,
                                )
                              ) : (
                                <div className="space-y-2">
                                  {validation.orderedMembers.map((member, mIdx) => {
                                    const memberPanelTarget: PanelTarget = member.id.startsWith("cand:")
                                      ? { kind: "candidate", index: Number(member.id.slice(5)) }
                                      : { kind: "cue", cueKey: member.id.slice(4) }
                                    return (
                                      <div key={member.id} className="rounded-md border border-border/60">
                                        <p className="px-2.5 pt-2 text-[11px] font-medium text-foreground">
                                          {t.reviewPartLabel.replace("{n}", String(mIdx + 1))}: {member.label}
                                        </p>
                                        {renderThreePanelControls(
                                          memberPanelTarget,
                                          { start: member.start, end: member.end, title: member.label },
                                          member.label,
                                          true,
                                        )}
                                      </div>
                                    )
                                  })}
                                </div>
                              )}
                            </div>
                          )}
                        </AccordionContent>
                      </AccordionItem>
                    )
                  })}
                </Accordion>
              )}
              {ungroupedSelectedCandidates.map((index) => {
                const candidate = candidates[index]
                const effectiveRange = candidate ? buildCandidateRange(candidate, index) : null
                return candidate && effectiveRange ? (
                  <div
                    key={`candidate-${index}`}
                    className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-secondary/20 px-2.5 py-2 text-xs"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-2 break-words font-medium text-foreground">
                        {candidate.title}
                      </span>
                      <span className="mt-0.5 block font-mono text-[11px] tabular-nums text-muted-foreground">
                        {formatMomentTime(effectiveRange.start)}–{formatMomentTime(effectiveRange.end)}
                      </span>
                    </span>
                    {previewButton({ kind: "candidate", index }, effectiveRange)}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t.removeRange}
                      title={t.removeRange}
                      className="size-11 shrink-0 text-muted-foreground hover:text-destructive md:size-7 pointer-coarse:size-11"
                      onClick={() =>
                        setSelectedCandidates((current) => current.filter((item) => item !== index))
                      }
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                ) : null
              })}
              {ungroupedCueRanges.length > 0 && (
                <Accordion
                  key={`cue-ranges-${preview?.id ?? "custom"}`}
                  type="multiple"
                  className="space-y-2"
                >
                  {ungroupedCueRanges.map((range, index) => {
                    const cueKey = cueRangeKey(range)
                    const originalCueIndex = cueRanges.indexOf(range)
                    const duplicateCount = ungroupedCueRanges
                      .slice(0, index)
                      .filter((item) => cueRangeKey(item) === cueKey).length
                    const cueItemId = duplicateCount === 0 ? cueKey : `${cueKey}-${duplicateCount}`
                    const cuePayload = buildCueRange(range)
                    const duration = Math.max(0.1, cuePayload.end - cuePayload.start)
                    const segments = cueTimeline(range)
                    const target: ClipDialogState["target"] = {
                      kind: "cue",
                      cueKey,
                      duration,
                    }
                    const rangeLabel = `${formatMomentTime(cuePayload.start)}–${formatMomentTime(cuePayload.end)}`
                    const cueState: MomentState = getMomentState ? getMomentState(cuePayload) : { status: "idle" }
                    const cueCutCount = countWorkspaceSplitEdits(cuePayload.primarySegments, segments)
                    const missingMedia = !isMomentMediaReady(cuePayload.panelImages)
                    const cuePanelTarget: PanelTarget = { kind: "cue", cueKey }
                    const cueMediaGenStatus =
                      isThreePanel &&
                      Boolean(
                        panelPending[panelSlotKey(cuePanelTarget, "top")] ||
                          panelPending[panelSlotKey(cuePanelTarget, "bottom")],
                      )
                        ? "pending"
                        : isThreePanel &&
                            Boolean(
                              panelErrors[panelSlotKey(cuePanelTarget, "top")] ||
                                panelErrors[panelSlotKey(cuePanelTarget, "bottom")],
                            )
                          ? "failed"
                          : undefined

                    return (
                      <AccordionItem
                        key={`cue-range-${cueItemId}`}
                        value={`cue-${cueItemId}`}
                        data-testid={`review-cue-item-${index}`}
                        className="overflow-hidden rounded-lg border border-border/70 bg-card"
                      >
                        <div className="flex items-stretch">
                          <AccordionTrigger
                            data-testid={`review-cue-trigger-${index}`}
                            className="min-h-11 items-center rounded-none px-2.5 py-2 text-xs hover:bg-secondary/35 sm:min-h-0"
                          >
                            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium tabular-nums text-foreground">
                                {rangeLabel}
                              </span>
                              {renderMomentHeaderStatus(cueState, missingMedia, cueMediaGenStatus)}
                            </span>
                          </AccordionTrigger>
                          <div className="flex shrink-0 items-center gap-1 border-l border-border/50 px-1">
                            {previewButton(cuePanelTarget, cuePayload)}
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t.removeRange}
                              title={t.removeRange}
                              className="size-11 shrink-0 text-muted-foreground hover:text-destructive md:size-7 pointer-coarse:size-11"
                              onClick={() =>
                                setCueRanges((current) =>
                                  current.filter((_, item) => item !== originalCueIndex),
                                )
                              }
                            >
                              <X aria-hidden="true" className="size-3.5" />
                            </Button>
                          </div>
                        </div>
                        <AccordionContent className="pb-0">
                          <ClipHookField
                            id={`clip-hook-cue-${index}`}
                            label={t.clipHookLabel}
                            placeholder={t.clipHookPlaceholder}
                            value={range.hookText ?? ""}
                            onFocus={() => setActiveHook(range.hookText ?? "")}
                            onChange={(value) => {
                              setCueRanges((current) =>
                                current.map((item, itemIndex) =>
                                  itemIndex === originalCueIndex ? { ...item, hookText: value } : item,
                                ),
                              )
                              setActiveHook(value)
                            }}
                          />
                          {renderMoment && (
                            <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 bg-secondary/15 px-2.5 py-1.5">
                              {renderMomentActions(cuePayload, cueState, `cue-${index}`, { kind: "cue", cueKey })}
                            </div>
                          )}
                          {isTwoPanel && splitScreen && (
                            <>
                              <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 bg-card/40 px-3 py-2 text-xs">
                                {renderMomentClipChips(segments, target, rangeLabel)}
                                {hasTwoPanelVideo && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid={`review-cue-sync-cut-${index}`}
                                    disabled={!canOpenSplitCut}
                                    title={!hasValidPrimarySource ? t.workspaceSplitCutNeedSource : undefined}
                                    onClick={() => {
                                      captureDialogTrigger()
                                      setSplitCutTarget({
                                        kind: "cue",
                                        cueKey,
                                        title: rangeLabel,
                                      })
                                    }}
                                    className="min-h-11 gap-1 px-2 text-xs sm:h-7"
                                  >
                                    <Scissors aria-hidden="true" className="size-3" />
                                    <span>{t.workspaceSplitCutAction}</span>
                                    {cueCutCount > 0 && (
                                      <Badge variant="secondary" className="h-4 px-1 font-mono text-[10px] tabular-nums">
                                        {cueCutCount}
                                      </Badge>
                                    )}
                                  </Button>
                                )}
                                {onUpsertClip && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid={`review-cue-add-clip-${index}`}
                                    disabled={clipsFull}
                                    onClick={() => openAddClipDialog(target, rangeLabel, rangeLabel)}
                                    className="h-7 gap-1 px-2 text-xs"
                                  >
                                    <Plus aria-hidden="true" className="size-3" />
                                    {st.reviewAddClip}
                                  </Button>
                                )}
                              </div>
                              <SplitTimelineEditor
                                clips={splitScreen.clips}
                                duration={duration}
                                value={segments}
                                onChange={(v) => setCueEdits((prev) => ({ ...prev, [cueKey]: v }))}
                              />
                            </>
                          )}
                          {isThreePanel &&
                            renderThreePanelControls(
                              { kind: "cue", cueKey },
                              range,
                              rangeLabel,
                              true,
                            )}
                        </AccordionContent>
                      </AccordionItem>
                    )
                  })}
                </Accordion>
              )}
            </div>
          </>
        )}
      </div>

      <ReviewPreviewDialog
        moment={openMoment}
        onClose={() => setPreviewTarget(null)}
        restoreFocus={() => {
          const trigger = previewTrigger.current
          if (trigger?.isConnected) trigger.focus()
        }}
      />

      {preview?.status === "done" && (() => {
        const hasInvalidGroup = activeMergedGroups.some((item) => !item.validation.ok)
        const allThreePanelEntries = [
          ...activeMergedGroups.flatMap((item) =>
            item.group.splitScope === "shared"
              ? [{ panelImages: item.group.sharedPanelImages }]
              : item.members.map((m) => ({ panelImages: m.panelImages })),
          ),
          ...ungroupedSelectedCandidates.flatMap((index) =>
            candidates[index] ? [{ panelImages: candidatePanels[index] }] : [],
          ),
          ...ungroupedCueRanges.map((range) => ({ panelImages: cuePanels[cueRangeKey(range)] })),
        ]
        const footerThreePanelReady =
          !isThreePanel ||
          !splitScreen ||
          hasCompleteThreePanelImages(splitScreen, allThreePanelEntries)

        return (
          <div className="shrink-0 space-y-2 border-t border-border bg-card/95 px-3.5 py-3 backdrop-blur supports-[backdrop-filter]:bg-card/80">
            {mergeError && (
              <p role="alert" data-testid="review-merge-error" className="text-xs text-destructive">
                {mergeError}
              </p>
            )}
            {isThreePanel && outputClipCount > 0 && !footerThreePanelReady && (
              <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
                {st.needMomentPanelImages}
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {ungroupedMemberIds.length >= 2 && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon"
                      data-testid="review-merge-selected"
                      aria-label={t.reviewMergeSelected}
                      onClick={handleMergeSelected}
                      className="size-11 shrink-0 rounded-md sm:size-10"
                    >
                      <Combine aria-hidden="true" className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t.reviewMergeSelected}</TooltipContent>
                </Tooltip>
              )}
              <Button
                type="button"
                data-testid="review-render-cta"
                className="h-11 min-w-0 flex-1 rounded-md sm:h-10"
                disabled={
                  !!pending ||
                  anyPanelPending ||
                  hasInvalidGroup ||
                  (isTwoPanel && !splitScreen?.clips.length) ||
                  (isThreePanel && outputClipCount > 0 && !footerThreePanelReady) ||
                  outputClipCount < 1 ||
                  outputClipCount > maxOutputClips ||
                  createPending
                }
                onClick={() => {
                  const groupPayloads = activeMergedGroups
                    .map((item) => buildMergedGroupRange(item))
                    .filter((r): r is ReviewRange => r !== null)
                  renderSelected([
                    ...groupPayloads,
                    ...ungroupedSelectedCandidates.flatMap((index) => {
                      const candidate = candidates[index]
                      return candidate ? [buildCandidateRange(candidate, index)] : []
                    }),
                    ...ungroupedCueRanges.map((range) => buildCueRange(range)),
                  ])
                }}
              >
                {createPending && <LoaderCircle className="mr-2 size-4 animate-spin" />}
                {outputClipCount === 1
                  ? t.reviewRenderClipSingle
                  : t.renderClips.replace("{count}", String(outputClipCount))}
              </Button>
            </div>
            {canCancelSession && (
              <Button
                type="button"
                variant={sessionClipsCount > 0 ? "secondary" : "outline"}
                data-testid="review-footer-cancel"
                className={
                  sessionClipsCount > 0
                    ? "h-10 w-full gap-1.5 rounded-md"
                    : "h-10 w-full gap-1.5 rounded-md border-destructive/35 text-destructive hover:bg-destructive/10 hover:text-destructive"
                }
                disabled={cancelSessionPending}
                onClick={onCancelSessionJob}
              >
                {cancelSessionPending ? (
                  <LoaderCircle aria-hidden="true" className="size-4 animate-spin" />
                ) : sessionClipsCount > 0 ? (
                  <CheckCircle2 aria-hidden="true" className="size-4 shrink-0" />
                ) : (
                  <Square aria-hidden="true" className="size-4 shrink-0" />
                )}
                {cancelSessionLabel}
              </Button>
            )}
          </div>
        )
      })()}

      {panelPicker && splitScreen && (() => {
        const current = effectivePanelImage(
          splitScreen,
          panelPicker.side,
          getMomentPanels(panelPicker.target),
        )
        const pct = panelPicker.side === "top" ? threePcts.topPct : threePcts.bottomPct
        const sideLabel = panelPicker.side === "top" ? st.topImage : st.bottomImage
        const targetKey =
          panelPicker.target.kind === "candidate"
            ? String(panelPicker.target.index)
            : panelPicker.target.kind === "cue"
              ? panelPicker.target.cueKey
              : panelPicker.target.groupId
        return (
          <ResponsiveDialog
            open
            onOpenChange={(open) => {
              if (!open) {
                setPanelPicker(null)
                restoreDialogTriggerFocus()
              }
            }}
          >
            <ResponsiveDialogContent className="max-w-lg space-y-3">
              <ResponsiveDialogTitle className="text-base">
                {sideLabel} · {panelPicker.title}
              </ResponsiveDialogTitle>
              <PanelImageInput
                key={`${panelPicker.target.kind}-${targetKey}-${panelPicker.side}-${panelPicker.defaultMode}`}
                label={sideLabel}
                pct={pct}
                name={current?.label}
                mediaId={current?.mediaId}
                defaultMode={panelPicker.defaultMode}
                initialQuery={panelPicker.initialQuery}
                select={(id, name) => {
                  setMomentPanelImage(panelPicker.target, panelPicker.side, id, name)
                  setPanelPicker(null)
                  restoreDialogTriggerFocus()
                }}
              />
            </ResponsiveDialogContent>
          </ResponsiveDialog>
        )
      })()}

      {clipDialog && (
        <ReviewClipDialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setClipDialog(null)
              restoreDialogTriggerFocus()
            }
          }}
          title={clipDialog.title}
          fallbackLabel={clipDialog.fallbackLabel}
          durationSec={clipDialog.target.duration}
          initialClip={clipDialog.initialClip}
          isEditing={clipDialog.isEditing}
          onSave={handleSaveClip}
          onDelete={
            clipDialog.isEditing
              ? () => removeClipFromMoment(clipDialog.target, clipDialog.initialClip.id)
              : undefined
          }
        />
      )}

      {splitCutTarget && splitScreen && primarySource && (() => {
        let initialStart = 0
        let initialEnd = 0
        let initialPrimarySegments: MediaCutSegment[] | undefined
        let initialSplitTimeline: SplitScreenSegment[] | undefined
        let initialSyncOffsetSec: number | undefined
        let initialLoopSecondary: boolean | undefined
        let isolatedScope = false

        if (splitCutTarget.kind === "candidate") {
          const cand = candidates[splitCutTarget.index]
          if (!cand) return null
          const current = buildCandidateRange(cand, splitCutTarget.index)
          initialStart = current.start
          initialEnd = current.end
          initialPrimarySegments = current.primarySegments
          initialSplitTimeline = current.splitTimeline
          initialSyncOffsetSec = candidateSyncOffsets[splitCutTarget.index]
          initialLoopSecondary = candidateLoops[splitCutTarget.index]
          isolatedScope = Boolean(
            splitCutTarget.isolated || groupedMemberIds.has(`cand:${splitCutTarget.index}`),
          )
        } else if (splitCutTarget.kind === "cue") {
          const match = cueRanges.find((r) => cueRangeKey(r) === splitCutTarget.cueKey)
          if (!match) return null
          const current = buildCueRange(match)
          initialStart = current.start
          initialEnd = current.end
          initialPrimarySegments = current.primarySegments
          initialSplitTimeline = current.splitTimeline
          initialSyncOffsetSec = cueSyncOffsets[splitCutTarget.cueKey]
          initialLoopSecondary = cueLoops[splitCutTarget.cueKey]
          isolatedScope = Boolean(
            splitCutTarget.isolated || groupedMemberIds.has(`cue:${splitCutTarget.cueKey}`),
          )
        } else {
          const match = activeMergedGroups.find((item) => item.group.id === splitCutTarget.groupId)
          if (!match || !match.validation.ok) return null
          initialStart = match.validation.start
          initialEnd = match.validation.end
          initialPrimarySegments = match.validation.primarySegments
          initialSplitTimeline = filterExisting(match.group.sharedTimeline)
          initialSyncOffsetSec = match.group.sharedSyncOffsetSec
          initialLoopSecondary = match.group.sharedLoopSecondary
          isolatedScope = true
        }

        return (
          <WorkspaceSplitCutDialog
            open
            onOpenChange={(open) => {
              if (!open) {
                setSplitCutTarget(null)
                restoreDialogTriggerFocus()
              }
            }}
            title={splitCutTarget.title}
            primarySource={primarySource}
            sourceUrl={sourceUrl}
            splitScreen={splitScreen}
            freeCrop={freeCrop}
            initialStart={initialStart}
            initialEnd={initialEnd}
            initialPrimarySegments={initialPrimarySegments}
            initialSplitTimeline={initialSplitTimeline}
            initialSyncOffsetSec={initialSyncOffsetSec}
            initialLoopSecondary={initialLoopSecondary}
            isolatedScope={isolatedScope}
            readOnlyPrimary={splitCutTarget.kind === "group"}
            multiRangeNote={outputClipCount > 1 || candidates.length + cueRanges.length > 1}
            onApply={handleApplySplitCut}
          />
        )
      })()}
    </div>
  )
}
