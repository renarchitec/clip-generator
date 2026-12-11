import type { ClipGoal, HookVariant } from "@clipper/shared"
import { api, mediaFileUrl } from "@/lib/api"
import { useSplitText } from "./media-source-picker"
import { PanelImageInput } from "./panel-image-input"
import { ReviewClipDialog } from "./review-clip-dialog"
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
  Film,
  Flame,
  Globe,
  ImageIcon,
  ListChecks,
  LoaderCircle,
  Plus,
  RotateCcw,
  Scissors,
  Sparkles,
  Square,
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
import {
  CANDIDATE_SORT_OPTIONS,
  primarySubScoreForGoal,
  sortReviewCandidates,
  type CandidateSortOption,
} from "@/lib/engagement"
import { momentKey, type MomentState, type ReviewMomentRange } from "@/lib/review-moments"
import type { JobPreview } from "@/lib/api"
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
  title: string
  fallbackLabel: string
  initialClip: SplitScreenClipSource
  isEditing: boolean
}

type PanelTarget =
  | { kind: "candidate"; index: number }
  | { kind: "cue"; cueKey: string }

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

type ReviewPanelProps = {
  primarySource?: PrimaryMediaSource
  sourceUrl?: string
  splitScreen?: SplitScreenConfig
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
  renderMoment?: (range: ReviewRange) => void
  getMomentState?: (moment: { start: number; end: number }) => MomentState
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
  preview,
  clipGoal,
  loading,
  error,
  t,
  maxSelectable,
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
  const [edits, setEdits] = useState<Record<number, SplitScreenSegment[]>>({})
  const [rangeEdits, setRangeEdits] = useState<
    Record<number, { start: number; end: number; primarySegments?: MediaCutSegment[] | null }>
  >({})
  const [hookEdits, setHookEdits] = useState<Record<number, string>>({})
  const [activeHook, setActiveHook] = useState<string | null>(null)
  const [candidateSort, setCandidateSort] = useState<CandidateSortOption>("best_for_goal")
  const [cueEdits, setCueEdits] = useState<Record<string, SplitScreenSegment[]>>({})
  const [cueCutEdits, setCueCutEdits] = useState<
    Record<string, { start: number; end: number; primarySegments?: MediaCutSegment[] | null }>
  >({})
  const [candidatePanels, setCandidatePanels] = useState<Record<number, ThreePanelImages>>({})
  const [cuePanels, setCuePanels] = useState<Record<string, ThreePanelImages>>({})
  const [panelPending, setPanelPending] = useState<Record<string, boolean>>({})
  const [panelErrors, setPanelErrors] = useState<Record<string, string>>({})
  const [panelPicker, setPanelPicker] = useState<PanelPickerState | null>(null)
  const [clipDialog, setClipDialog] = useState<ClipDialogState | null>(null)
  const [splitCutTarget, setSplitCutTarget] = useState<
    | { kind: "candidate"; index: number; title: string }
    | { kind: "cue"; cueKey: string; title: string }
    | null
  >(null)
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
    if (!usedByCandidate && !usedByCue) {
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
    } else {
      const nextSegs = removeClipFromTimeline(
        filterExisting(cueEdits[target.cueKey]),
        clipId,
      )
      const nextCueEdits = { ...cueEdits, [target.cueKey]: nextSegs }
      setCueEdits(nextCueEdits)
      maybePruneClip(clipId, edits, nextCueEdits)
    }
  }

  const openAddClipDialog = (
    target: ClipDialogState["target"],
    title: string,
    defaultLabel: string,
  ) => {
    if (!splitScreen?.enabled || splitScreen.clips.length >= SPLIT_SCREEN_MAX_CLIPS) return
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
      } else {
        const current = filterExisting(cueEdits[target.cueKey])
        setCueEdits((prev) => ({
          ...prev,
          [target.cueKey]: appendClipToTimeline(current, savedClip.id, target.duration),
        }))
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
    target.kind === "candidate" ? `cand-${target.index}-${side}` : `cue-${target.cueKey}-${side}`

  const getMomentPanels = (target: PanelTarget): ThreePanelImages | undefined =>
    target.kind === "candidate" ? candidatePanels[target.index] : cuePanels[target.cueKey]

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
    } else {
      setCuePanels((prev) => ({
        ...prev,
        [target.cueKey]: { ...prev[target.cueKey], [side]: source },
      }))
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
    } else {
      setCuePanels((prev) => prune(prev, target.cueKey))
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
  const selectedThreePanelEntries = [
    ...selectedCandidates.flatMap((index) =>
      candidates[index] ? [{ panelImages: candidatePanels[index] }] : [],
    ),
    ...cueRanges.map((range) => ({ panelImages: cuePanels[cueRangeKey(range)] })),
  ]
  const threePanelReady =
    !isThreePanel ||
    !splitScreen ||
    hasCompleteThreePanelImages(splitScreen, selectedThreePanelEntries)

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
    const testPrefix = target.kind === "candidate" ? `cand-${target.index}` : `cue-${target.cueKey}`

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
                    onClick={() =>
                      setPanelPicker({
                        target,
                        side,
                        title: dialogTitle,
                        defaultMode: "web",
                        initialQuery: suggestedQuery,
                      })
                    }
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
                    onClick={() =>
                      setPanelPicker({
                        target,
                        side,
                        title: dialogTitle,
                        defaultMode: "existing",
                        initialQuery: suggestedQuery,
                      })
                    }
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
    } else {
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
    }
    onChangeSyncOffset?.(result.syncOffsetSec)
    onChangeLoopSecondary?.(result.loopSecondary)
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
  ) => {
    if (!renderMoment) return null
    const key = momentKey(range.start, range.end)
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
            onClick={() => renderMoment(range)}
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
            onClick={() => renderMoment(range)}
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
        onClick={() => renderMoment(range)}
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
            <span
              aria-hidden="true"
              className="mb-3 grid size-10 place-items-center rounded-xl border border-accent/30 bg-accent/10 text-accent"
            >
              <ListChecks className="size-5" />
            </span>
            <p className="text-sm font-medium text-foreground">{t.reviewMoments}</p>
            <p className="mt-1.5 max-w-[260px] text-xs leading-relaxed text-muted-foreground">
              {t.reviewEmptyHint}
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
              {onStartReview && (
                <Button
                  type="button"
                  size="sm"
                  data-testid="review-panel-start"
                  disabled={!hasSource || startReviewDisabled}
                  onClick={onStartReview}
                  className="gap-1.5"
                >
                  {startReviewPending ? (
                    <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                  ) : (
                    <Sparkles aria-hidden="true" className="size-3.5" />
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
                                onClick={() =>
                                  setSplitCutTarget({
                                    kind: "candidate",
                                    index,
                                    title: candidate.title,
                                  })
                                }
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
                  {selectedCount}/{maxSelectable}
                </Badge>
              </div>
              {selectedCount > maxSelectable && (
                <p role="alert" className="text-xs text-destructive">
                  {t.selectedMomentsOverLimit.replace("{max}", String(maxSelectable))}
                </p>
              )}
              {selectedCandidates.map((index) => {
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
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t.removeRange}
                      title={t.removeRange}
                      className="size-7 shrink-0 text-muted-foreground hover:text-destructive"
                      onClick={() =>
                        setSelectedCandidates((current) => current.filter((item) => item !== index))
                      }
                    >
                      <X aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                ) : null
              })}
              {cueRanges.length > 0 && (
                <Accordion
                  key={`cue-ranges-${preview?.id ?? "custom"}`}
                  type="multiple"
                  className="space-y-2"
                >
                  {cueRanges.map((range, index) => {
                    const cueKey = cueRangeKey(range)
                    const duplicateCount = cueRanges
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
                          <div className="flex shrink-0 items-center border-l border-border/50 px-1">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t.removeRange}
                              title={t.removeRange}
                              className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-7"
                              onClick={() =>
                                setCueRanges((current) => current.filter((_, item) => item !== index))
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
                                  itemIndex === index ? { ...item, hookText: value } : item,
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
                                    onClick={() =>
                                      setSplitCutTarget({
                                        kind: "cue",
                                        cueKey,
                                        title: rangeLabel,
                                      })
                                    }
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

      {preview?.status === "done" && (
        <div className="shrink-0 space-y-2 border-t border-border bg-card/95 px-3.5 py-3 backdrop-blur supports-[backdrop-filter]:bg-card/80">
          {isThreePanel && selectedCount > 0 && !threePanelReady && (
            <p role="status" className="text-xs text-amber-700 dark:text-amber-300">
              {st.needMomentPanelImages}
            </p>
          )}
          <Button
            type="button"
            className="h-10 w-full rounded-md"
            disabled={
              !!pending ||
              anyPanelPending ||
              (isTwoPanel && !splitScreen?.clips.length) ||
              (isThreePanel && selectedCount > 0 && !threePanelReady) ||
              selectedCount < 1 ||
              selectedCount > maxSelectable ||
              createPending
            }
            onClick={() =>
              renderSelected([
                ...selectedCandidates.flatMap((index) => {
                  const candidate = candidates[index]
                  return candidate ? [buildCandidateRange(candidate, index)] : []
                }),
                ...cueRanges.map((range) => buildCueRange(range)),
              ])
            }
          >
            {createPending && <LoaderCircle className="mr-2 size-4 animate-spin" />}
            {t.renderClips.replace("{count}", String(selectedCount))}
          </Button>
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
      )}

      {panelPicker && splitScreen && (() => {
        const current = effectivePanelImage(
          splitScreen,
          panelPicker.side,
          getMomentPanels(panelPicker.target),
        )
        const pct = panelPicker.side === "top" ? threePcts.topPct : threePcts.bottomPct
        const sideLabel = panelPicker.side === "top" ? st.topImage : st.bottomImage
        return (
          <ResponsiveDialog
            open
            onOpenChange={(open) => {
              if (!open) setPanelPicker(null)
            }}
          >
            <ResponsiveDialogContent className="max-w-lg space-y-3">
              <ResponsiveDialogTitle className="text-base">
                {sideLabel} · {panelPicker.title}
              </ResponsiveDialogTitle>
              <PanelImageInput
                key={`${panelPicker.target.kind}-${panelPicker.target.kind === "candidate" ? panelPicker.target.index : panelPicker.target.cueKey}-${panelPicker.side}-${panelPicker.defaultMode}`}
                label={sideLabel}
                pct={pct}
                name={current?.label}
                mediaId={current?.mediaId}
                defaultMode={panelPicker.defaultMode}
                initialQuery={panelPicker.initialQuery}
                select={(id, name) => {
                  setMomentPanelImage(panelPicker.target, panelPicker.side, id, name)
                  setPanelPicker(null)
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
            if (!open) setClipDialog(null)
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
        const current =
          splitCutTarget.kind === "candidate"
            ? candidates[splitCutTarget.index]
              ? buildCandidateRange(candidates[splitCutTarget.index], splitCutTarget.index)
              : null
            : (() => {
                const match = cueRanges.find((r) => cueRangeKey(r) === splitCutTarget.cueKey)
                return match ? buildCueRange(match) : null
              })()
        if (!current) return null
        return (
          <WorkspaceSplitCutDialog
            open
            onOpenChange={(open) => {
              if (!open) setSplitCutTarget(null)
            }}
            title={splitCutTarget.title}
            primarySource={primarySource}
            sourceUrl={sourceUrl}
            splitScreen={splitScreen}
            initialStart={current.start}
            initialEnd={current.end}
            initialPrimarySegments={current.primarySegments}
            initialSplitTimeline={current.splitTimeline}
            multiRangeNote={selectedCount > 1 || candidates.length + cueRanges.length > 1}
            onApply={handleApplySplitCut}
          />
        )
      })()}
    </div>
  )
}
