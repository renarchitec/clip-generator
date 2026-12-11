import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import {
  ChevronsLeft,
  ChevronsRight,
  CircleAlert,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Redo2,
  Repeat,
  RotateCcw,
  Scissors,
  SlidersHorizontal,
  Trash2,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react"
import { EditorCaptionPopover } from "@/components/editor-caption-popover"
import { EditorFilmstripTrack } from "@/components/editor-filmstrip"
import { EditorMotionPanel } from "@/components/editor-motion-panel"
import { useSplitText } from "@/components/media-source-picker"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { type Settings } from "@/lib/clip-editor"
import { apiUrl } from "@/lib/desktop"
import {
  TIMELINE_ZOOM_LEVELS,
  buildPrimaryTimelineMap,
  computeAdaptiveRulerTicks,
  computeAnchoredScrollLeft,
  computePlaybackFollowScrollLeft,
  computeTimelineGeometry,
  formatTimelineClock,
  getEditableCueBounds,
  type ProjectedCaptionInstance,
  type TimelineZoomLevel,
} from "@/lib/editor-nle"
import {
  TIMELINE_FPS,
  type CaptionCueEdit,
  type EditorCaptionSource,
  type EditorCaptionSourceStatus,
  type EditorCompositionPreview,
  type EditorFilmstripSources,
  type MotionPreset,
  type MotionSegment,
} from "@/lib/editor-nle-types"
import { useT } from "@/lib/i18n"
import {
  MIN_SEGMENT_SEC,
  trimPrimarySegment,
  trimSecondarySegment,
} from "@/lib/split-cuts"
import { clipColor, type MediaCutSegment, type SplitScreenSegment } from "@/lib/split-screen"
import { cn } from "@/lib/utils"

export type InspectorTab = "framing" | "text" | "brand"
export type SplitTrackId = "primary" | "secondary"
export type TimelineMode = "normal" | "motion"

export type SplitCutTimelineProps = {
  swap: boolean
  syncOffsetSec: number
  loopSecondary?: boolean
  primarySegments: MediaCutSegment[]
  secondarySegments: SplitScreenSegment[]
  totalOutDuration: number
  maxPrimarySourceSec?: number
  maxSecondaryDurationByClipId?: Record<string, number>
  selectedTrack: SplitTrackId
  selectedSegmentIndex: number
  canSplit: boolean
  canDelete: boolean
  canUndo: boolean
  hasCuts: boolean
  onSelectSegment: (track: SplitTrackId, index: number) => void
  onSplitAtPlayhead: () => void
  onDeleteSelected: () => void
  onUndo: () => void
  onResetCuts: () => void
  onBeginTrackEdit: () => void
  onChangePrimarySegments: (next: {
    segments: MediaCutSegment[]
    start: number
    end: number
  }) => void
  onCommitPrimarySegments: (next: {
    segments: MediaCutSegment[]
    start: number
    end: number
  }) => void
  onChangeSecondarySegments: (next: SplitScreenSegment[]) => void
  onCommitSecondarySegments: (next: SplitScreenSegment[]) => void
}

export type NleTimelineProps = {
  clipId: string
  mode: TimelineMode
  onChangeMode: (mode: TimelineMode) => void
  expanded: boolean
  onToggleExpanded: () => void
  primarySegments: MediaCutSegment[]
  maxPrimarySourceSec?: number
  secondary?: {
    swap: boolean
    syncOffsetSec: number
    loopSecondary?: boolean
    segments: SplitScreenSegment[]
    maxDurationByClipId?: Record<string, number>
    onChangeSegments: (next: SplitScreenSegment[]) => void
    onCommitSegments: (next: SplitScreenSegment[]) => void
  } | null
  selectedTrack: SplitTrackId
  selectedSegmentIndex: number
  onSelectSegment: (track: SplitTrackId, index: number) => void
  canSplit: boolean
  canDelete: boolean
  canUndo: boolean
  canRedo: boolean
  hasCuts: boolean
  onSplitAtPlayhead: () => void
  onDeleteSelected: () => void
  onUndo: () => void
  onRedo: () => void
  onResetCuts: () => void
  onBeginTrackEdit: () => void
  onCancelTrackEdit?: () => void
  onChangePrimarySegments: (next: {
    segments: MediaCutSegment[]
    start: number
    end: number
  }) => void
  onCommitPrimarySegments: (next: {
    segments: MediaCutSegment[]
    start: number
    end: number
  }) => void
  filmstrip?: EditorFilmstripSources | null
  captionSource?: EditorCaptionSource | null
  captionSourceStatus?: EditorCaptionSourceStatus | null
  captionCueEdits?: CaptionCueEdit[] | null
  projectedCaptions: ProjectedCaptionInstance[]
  uncoveredCaptionRanges: MediaCutSegment[]
  captionsPreparing?: boolean
  onPrepareCaptions?: () => void
  selectedCueInstanceId: string | null
  onSelectCueInstance: (instance: ProjectedCaptionInstance | null) => void
  onApplyCaptionEdit: (
    instance: ProjectedCaptionInstance,
    patch: { text: string; outStartSec: number; outEndSec: number },
  ) => void
  onToggleCaptionHidden: (instance: ProjectedCaptionInstance, hidden: boolean) => void
  motionSegments: MotionSegment[]
  selectedMotionId: string | null
  onSelectMotionId: (id: string | null) => void
  onSaveMotion: (next: MotionSegment) => boolean
  onRemoveMotion: (id: string) => void
  compositionPreview?: EditorCompositionPreview | null
  needsCompositionPreview?: boolean
  savedFallbackMode?: boolean
}

type Props = {
  settings: Settings
  offset: number
  duration: number
  cursor: number
  playing: boolean
  disabled?: boolean
  validTrim: boolean
  splitCut?: SplitCutTimelineProps
  nle?: NleTimelineProps
  showOverlayTracks?: boolean
  onTogglePlay: () => void
  onSeek: (timeSec: number) => void
  onStep: (deltaSec: number) => void
  onChangeTrim: (patch: { start?: number; end?: number }) => void
  onTrimCommit?: (patch: { start: number; end: number }) => void
  onSelectTab: (tab: InspectorTab) => void
}

const MIN_SPAN_SEC = MIN_SEGMENT_SEC
const KEYBOARD_COMMIT_DEBOUNCE_MS = 350
const FRAME_SEC = 1 / TIMELINE_FPS
const SHIFT_STEP_SEC = 15 / TIMELINE_FPS
const LABEL_COL_PX = 84
const round1 = (n: number) => Math.round(n * 10) / 10
const round2 = (n: number) => Math.round(n * 100) / 100

type HandleDragState = {
  track: SplitTrackId
  index: number
  edge: "start" | "end"
  startClientX: number
  startScrollLeft: number
  frozenPxPerSec: number
  origPrimary: MediaCutSegment[]
  origSecondary: SplitScreenSegment[]
  origTotalDur: number
  lastPrimary: { segments: MediaCutSegment[]; start: number; end: number } | null
  lastSecondary: SplitScreenSegment[] | null
  lastClientX: number
}

function formatInputNum(n: number): string {
  return Number.isFinite(n) ? String(round1(n)) : ""
}

export function EditorTimeline({
  settings,
  offset,
  duration,
  cursor,
  playing,
  disabled,
  validTrim,
  splitCut,
  nle,
  onTogglePlay,
  onSeek,
  onStep,
  onTrimCommit,
}: Props) {
  const t = useT()
  const nt = useSplitText()

  const scrollRef = useRef<HTMLDivElement>(null)
  const expandBtnRef = useRef<HTMLButtonElement>(null)
  const playheadDragRef = useRef(false)
  const handleDragRef = useRef<HandleDragState | null>(null)
  const autoscrollRafRef = useRef<number>(0)
  const manualScrollUntilRef = useRef<number>(0)
  const keyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const [viewportWidth, setViewportWidth] = useState(600)
  const [scrollLeft, setScrollLeft] = useState(0)
  const [zoomIndex, setZoomIndex] = useState(0)
  const [showPrecisionInputs, setShowPrecisionInputs] = useState(!nle)
  const [ghostDeltaPx, setGhostDeltaPx] = useState<{
    track: SplitTrackId
    index: number
    edge: "start" | "end"
    px: number
  } | null>(null)

  const zoom: TimelineZoomLevel = TIMELINE_ZOOM_LEVELS[zoomIndex] ?? 1

  // Normalize active primary & secondary timeline model for both full NLE and WorkspaceSplitCutDialog.
  const primarySegments = useMemo<MediaCutSegment[]>(() => {
    if (nle) return nle.primarySegments
    if (splitCut) return splitCut.primarySegments
    const sStart = Number.isFinite(settings.start) ? settings.start : offset
    const sEnd = Number.isFinite(settings.end) ? settings.end : Math.max(sStart + MIN_SPAN_SEC, offset + duration)
    return [{ startSec: sStart, endSec: Math.max(sStart + MIN_SPAN_SEC, sEnd) }]
  }, [duration, nle, offset, settings.end, settings.start, splitCut])

  const primaryMap = useMemo(() => buildPrimaryTimelineMap(primarySegments), [primarySegments])
  const totalFrames = Math.max(6, primaryMap.totalFrames)
  const totalDurationSec = Math.max(MIN_SPAN_SEC, primaryMap.totalDurationSec)

  const hasSecondary = Boolean(nle?.secondary || splitCut)
  const secondarySwap = nle ? Boolean(nle.secondary?.swap) : Boolean(splitCut?.swap)
  const secondarySyncOffset = nle ? (nle.secondary?.syncOffsetSec ?? 0) : (splitCut?.syncOffsetSec ?? 0)
  const secondaryLoop = nle ? Boolean(nle.secondary?.loopSecondary) : Boolean(splitCut?.loopSecondary)
  const secondarySegments = useMemo(
    () => (nle ? (nle.secondary?.segments ?? []) : (splitCut?.secondarySegments ?? [])),
    [nle, splitCut?.secondarySegments],
  )
  const maxPrimarySourceSec = nle ? nle.maxPrimarySourceSec : splitCut?.maxPrimarySourceSec
  const maxSecondaryDurationByClipId = nle
    ? nle.secondary?.maxDurationByClipId
    : splitCut?.maxSecondaryDurationByClipId

  const selectedTrack: SplitTrackId = nle
    ? nle.selectedTrack
    : (splitCut?.selectedTrack ?? "primary")
  const selectedSegmentIndex = nle
    ? nle.selectedSegmentIndex
    : (splitCut?.selectedSegmentIndex ?? 0)

  const canSplit = nle ? nle.canSplit : Boolean(splitCut?.canSplit)
  const canDelete = nle ? nle.canDelete : Boolean(splitCut?.canDelete)
  const canUndo = nle ? nle.canUndo : Boolean(splitCut?.canUndo)
  const canRedo = nle ? nle.canRedo : false
  const hasCuts = nle ? nle.hasCuts : Boolean(splitCut?.hasCuts)

  const timelineMode: TimelineMode = nle?.mode ?? "normal"
  const isExpanded = Boolean(nle?.expanded)

  const { contentWidth, pxPerFrame, pxPerSecond } = useMemo(
    () => computeTimelineGeometry(viewportWidth, zoom, totalFrames),
    [viewportWidth, zoom, totalFrames],
  )

  const rulerTicks = useMemo(
    () => computeAdaptiveRulerTicks(totalDurationSec, contentWidth, 72),
    [totalDurationSec, contentWidth],
  )

  const clampedCursor = Math.max(0, Math.min(totalDurationSec, Number.isFinite(cursor) ? cursor : 0))
  const playheadX = Math.max(0, Math.min(contentWidth, clampedCursor * pxPerSecond))

  // Observe usable timeline viewport width (excluding sticky track label column).
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const updateWidth = () => {
      const usable = Math.max(180, el.clientWidth - LABEL_COL_PX)
      setViewportWidth((prev) => (Math.abs(prev - usable) < 1 ? prev : usable))
    }
    updateWidth()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(updateWidth)
    observer.observe(el)
    return () => observer.disconnect()
  }, [isExpanded])

  // Escape collapses expanded timeline and restores focus to the expand toggle button.
  useEffect(() => {
    if (!isExpanded || !nle) return
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (nle.selectedCueInstanceId) return
      event.preventDefault()
      nle.onToggleExpanded()
      requestAnimationFrame(() => expandBtnRef.current?.focus())
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isExpanded, nle])

  useEffect(
    () => () => {
      if (keyCommitTimerRef.current) clearTimeout(keyCommitTimerRef.current)
      if (autoscrollRafRef.current) cancelAnimationFrame(autoscrollRafRef.current)
    },
    [],
  )

  // Playback auto-follow: keep playhead inside 15-85% safe band, paused during manual scroll/drag/caption edit.
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !playing) return
    if (playheadDragRef.current || handleDragRef.current) return
    if (nle?.selectedCueInstanceId) return
    if (Date.now() < manualScrollUntilRef.current) return
    const nextScroll = computePlaybackFollowScrollLeft({
      playheadX,
      scrollLeft: el.scrollLeft,
      viewportWidth,
      contentWidth,
    })
    if (nextScroll !== null) {
      el.scrollLeft = nextScroll
      setScrollLeft(nextScroll)
    }
  }, [contentWidth, nle?.selectedCueInstanceId, playheadX, playing, viewportWidth])

  // Playhead-anchored zoom.
  const applyZoomStep = useCallback(
    (delta: -1 | 1) => {
      const nextIndex = Math.max(0, Math.min(TIMELINE_ZOOM_LEVELS.length - 1, zoomIndex + delta))
      if (nextIndex === zoomIndex) return
      const el = scrollRef.current
      const oldScrollLeft = el?.scrollLeft ?? 0
      const oldW = contentWidth
      const nextZoom = TIMELINE_ZOOM_LEVELS[nextIndex]
      const { contentWidth: newW } = computeTimelineGeometry(viewportWidth, nextZoom, totalFrames)
      const anchorFraction = totalDurationSec > 0 ? clampedCursor / totalDurationSec : 0
      const targetScroll = computeAnchoredScrollLeft({
        oldScrollLeft,
        oldContentWidth: oldW,
        newContentWidth: newW,
        viewportWidth,
        anchorFraction,
      })
      setZoomIndex(nextIndex)
      requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollLeft = targetScroll
          setScrollLeft(targetScroll)
        }
      })
    },
    [clampedCursor, contentWidth, totalDurationSec, totalFrames, viewportWidth, zoomIndex],
  )

  const scheduleCommit = (fn: () => void) => {
    if (keyCommitTimerRef.current) clearTimeout(keyCommitTimerRef.current)
    keyCommitTimerRef.current = setTimeout(() => {
      keyCommitTimerRef.current = null
      fn()
    }, KEYBOARD_COMMIT_DEBOUNCE_MS)
  }

  const onSelectSegment = useCallback(
    (track: SplitTrackId, index: number) => {
      if (nle) nle.onSelectSegment(track, index)
      else splitCut?.onSelectSegment(track, index)
    },
    [nle, splitCut],
  )

  const onBeginTrackEdit = useCallback(() => {
    if (nle) nle.onBeginTrackEdit()
    else splitCut?.onBeginTrackEdit()
  }, [nle, splitCut])

  const onChangePrimary = useCallback(
    (res: { segments: MediaCutSegment[]; start: number; end: number }) => {
      if (nle) nle.onChangePrimarySegments(res)
      else splitCut?.onChangePrimarySegments(res)
    },
    [nle, splitCut],
  )

  const onCommitPrimary = useCallback(
    (res: { segments: MediaCutSegment[]; start: number; end: number }) => {
      if (nle) nle.onCommitPrimarySegments(res)
      else if (splitCut) splitCut.onCommitPrimarySegments(res)
      else onTrimCommit?.({ start: res.start, end: res.end })
    },
    [nle, onTrimCommit, splitCut],
  )

  const onChangeSecondary = useCallback(
    (next: SplitScreenSegment[]) => {
      if (nle?.secondary) nle.secondary.onChangeSegments(next)
      else splitCut?.onChangeSecondarySegments(next)
    },
    [nle, splitCut],
  )

  const onCommitSecondary = useCallback(
    (next: SplitScreenSegment[]) => {
      if (nle?.secondary) nle.secondary.onCommitSegments(next)
      else splitCut?.onCommitSecondarySegments(next)
    },
    [nle, splitCut],
  )

  // Hit-test clientX into output frame -> output seconds.
  const outTimeFromClientX = useCallback(
    (clientX: number) => {
      const el = scrollRef.current
      if (!el) return clampedCursor
      const rect = el.getBoundingClientRect()
      const contentX = Math.max(
        0,
        Math.min(contentWidth, clientX - rect.left - LABEL_COL_PX + el.scrollLeft),
      )
      const frame = Math.max(0, Math.min(totalFrames, Math.round(contentX / pxPerFrame)))
      return frame / TIMELINE_FPS
    },
    [clampedCursor, contentWidth, pxPerFrame, totalFrames],
  )

  const beginPlayheadScrub = (event: PointerEvent<HTMLElement>) => {
    if (disabled) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    playheadDragRef.current = true
    onSeek(outTimeFromClientX(event.clientX))
  }

  const movePlayheadScrub = (event: PointerEvent<HTMLElement>) => {
    if (!playheadDragRef.current) return
    onSeek(outTimeFromClientX(event.clientX))
  }

  const endPlayheadScrub = (event: PointerEvent<HTMLElement>) => {
    if (!playheadDragRef.current) return
    playheadDragRef.current = false
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const applyHandleDragAt = useCallback(
    (drag: HandleDragState, clientX: number) => {
      const el = scrollRef.current
      const curScroll = el?.scrollLeft ?? drag.startScrollLeft
      const deltaPx = clientX - drag.startClientX + (curScroll - drag.startScrollLeft)
      const deltaSec = round1(deltaPx / drag.frozenPxPerSec)
      setGhostDeltaPx({
        track: drag.track,
        index: drag.index,
        edge: drag.edge,
        px: Math.max(-48, Math.min(48, Math.round(deltaPx))),
      })

      if (drag.track === "primary") {
        const orig = drag.origPrimary[drag.index]
        if (!orig) return
        const nextSource = round1(
          (drag.edge === "start" ? orig.startSec : orig.endSec) + deltaSec,
        )
        const res = trimPrimarySegment(
          drag.origPrimary,
          drag.index,
          drag.edge,
          nextSource,
          maxPrimarySourceSec,
        )
        drag.lastPrimary = res
        onChangePrimary(res)
        return
      }
      const orig = drag.origSecondary[drag.index]
      if (!orig) return
      const maxSecDur = maxSecondaryDurationByClipId?.[orig.clipId]
      const res = trimSecondarySegment(
        drag.origSecondary,
        drag.index,
        drag.edge,
        deltaSec,
        drag.origTotalDur,
        maxSecDur,
      )
      drag.lastSecondary = res
      onChangeSecondary(res)
    },
    [maxPrimarySourceSec, maxSecondaryDurationByClipId, onChangePrimary, onChangeSecondary],
  )

  const beginHandleDrag = (
    event: PointerEvent<HTMLElement>,
    track: SplitTrackId,
    index: number,
    edge: "start" | "end",
  ) => {
    if (disabled) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    onSelectSegment(track, index)
    onBeginTrackEdit()
    const drag: HandleDragState = {
      track,
      index,
      edge,
      startClientX: event.clientX,
      startScrollLeft: scrollRef.current?.scrollLeft ?? 0,
      frozenPxPerSec: Math.max(1, pxPerSecond),
      origPrimary: primarySegments,
      origSecondary: secondarySegments,
      origTotalDur: totalDurationSec,
      lastPrimary: null,
      lastSecondary: null,
      lastClientX: event.clientX,
    }
    handleDragRef.current = drag

    const edgeScrollTick = () => {
      const active = handleDragRef.current
      const scroller = scrollRef.current
      if (!active || !scroller) {
        autoscrollRafRef.current = 0
        return
      }
      const rect = scroller.getBoundingClientRect()
      const leftEdge = rect.left + LABEL_COL_PX + 28
      const rightEdge = rect.right - 28
      let speed = 0
      if (active.lastClientX < leftEdge) speed = -8
      else if (active.lastClientX > rightEdge) speed = 8
      if (speed !== 0) {
        const prev = scroller.scrollLeft
        scroller.scrollLeft = Math.max(0, Math.min(scroller.scrollWidth - scroller.clientWidth, prev + speed))
        if (scroller.scrollLeft !== prev) {
          setScrollLeft(scroller.scrollLeft)
          applyHandleDragAt(active, active.lastClientX)
        }
      }
      autoscrollRafRef.current = requestAnimationFrame(edgeScrollTick)
    }
    autoscrollRafRef.current = requestAnimationFrame(edgeScrollTick)
  }

  const moveHandleDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = handleDragRef.current
    if (!drag) return
    drag.lastClientX = event.clientX
    applyHandleDragAt(drag, event.clientX)
  }

  const finishHandleDrag = (event: PointerEvent<HTMLElement>, cancelled: boolean) => {
    const drag = handleDragRef.current
    if (!drag) return
    handleDragRef.current = null
    setGhostDeltaPx(null)
    if (autoscrollRafRef.current) {
      cancelAnimationFrame(autoscrollRafRef.current)
      autoscrollRafRef.current = 0
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (cancelled) {
      if (drag.track === "primary") {
        onChangePrimary({
          segments: drag.origPrimary,
          start: drag.origPrimary[0]?.startSec ?? 0,
          end: drag.origPrimary[drag.origPrimary.length - 1]?.endSec ?? 0,
        })
      } else {
        onChangeSecondary(drag.origSecondary)
      }
      nle?.onCancelTrackEdit?.()
      return
    }
    if (drag.track === "primary" && drag.lastPrimary) {
      onCommitPrimary(drag.lastPrimary)
    } else if (drag.track === "secondary" && drag.lastSecondary) {
      onCommitSecondary(drag.lastSecondary)
    }
  }

  const handleSegmentHandleKey = (
    event: KeyboardEvent<HTMLElement>,
    track: SplitTrackId,
    index: number,
    edge: "start" | "end",
  ) => {
    if (disabled) return
    const delta =
      event.key === "ArrowLeft"
        ? -(event.shiftKey ? 1 : 0.1)
        : event.key === "ArrowRight"
          ? event.shiftKey
            ? 1
            : 0.1
          : 0
    if (!delta) return
    event.preventDefault()
    if (!event.repeat) onBeginTrackEdit()
    if (track === "primary") {
      const seg = primarySegments[index]
      if (!seg) return
      const nextSource = round1((edge === "start" ? seg.startSec : seg.endSec) + delta)
      const res = trimPrimarySegment(primarySegments, index, edge, nextSource, maxPrimarySourceSec)
      onChangePrimary(res)
      scheduleCommit(() => onCommitPrimary(res))
      return
    }
    const seg = secondarySegments[index]
    if (!seg) return
    const maxSecDur = maxSecondaryDurationByClipId?.[seg.clipId]
    const res = trimSecondarySegment(
      secondarySegments,
      index,
      edge,
      delta,
      totalDurationSec,
      maxSecDur,
    )
    onChangeSecondary(res)
    scheduleCommit(() => onCommitSecondary(res))
  }

  // Precision numeric Start / End for selected segment.
  const selectedPrimarySeg =
    selectedTrack === "primary"
      ? (primarySegments[selectedSegmentIndex] ?? primarySegments[0])
      : undefined
  const selectedSecondarySeg =
    selectedTrack === "secondary"
      ? (secondarySegments[selectedSegmentIndex] ?? secondarySegments[0])
      : undefined
  const activeNumericStart =
    selectedTrack === "primary"
      ? (selectedPrimarySeg?.startSec ?? 0)
      : Math.max(0, selectedSecondarySeg?.sourceStartSec ?? 0)
  const activeNumericEnd =
    selectedTrack === "primary"
      ? (selectedPrimarySeg?.endSec ?? 0)
      : selectedSecondarySeg
        ? (selectedSecondarySeg.sourceEndSec ??
          round1(
            Math.max(0, selectedSecondarySeg.sourceStartSec ?? 0) +
              (selectedSecondarySeg.atEnd - selectedSecondarySeg.atStart),
          ))
        : 0

  const [startDraft, setStartDraft] = useState(() => formatInputNum(activeNumericStart))
  const [endDraft, setEndDraft] = useState(() => formatInputNum(activeNumericEnd))
  const [editingField, setEditingField] = useState<"start" | "end" | null>(null)

  useEffect(() => {
    if (editingField !== "start") setStartDraft(formatInputNum(activeNumericStart))
  }, [activeNumericStart, editingField])

  useEffect(() => {
    if (editingField !== "end") setEndDraft(formatInputNum(activeNumericEnd))
  }, [activeNumericEnd, editingField])

  const commitNumericEdge = (edge: "start" | "end", raw: string) => {
    const parsed = Number(raw)
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      if (edge === "start") setStartDraft(formatInputNum(activeNumericStart))
      else setEndDraft(formatInputNum(activeNumericEnd))
      return
    }
    if (selectedTrack === "primary") {
      const idx = Math.min(Math.max(0, selectedSegmentIndex), primarySegments.length - 1)
      onBeginTrackEdit()
      const res = trimPrimarySegment(primarySegments, idx, edge, round1(parsed), maxPrimarySourceSec)
      onChangePrimary(res)
      onCommitPrimary(res)
      const updated = res.segments[idx]
      if (updated) {
        setStartDraft(formatInputNum(updated.startSec))
        setEndDraft(formatInputNum(updated.endSec))
      }
      return
    }
    const idx = Math.min(Math.max(0, selectedSegmentIndex), secondarySegments.length - 1)
    const seg = secondarySegments[idx]
    if (!seg) return
    const curStart = Math.max(0, seg.sourceStartSec ?? 0)
    const curEnd = seg.sourceEndSec ?? round1(curStart + (seg.atEnd - seg.atStart))
    const delta = edge === "start" ? round1(parsed - curStart) : round1(parsed - curEnd)
    if (Math.abs(delta) < 1e-6) return
    const maxSecDur = maxSecondaryDurationByClipId?.[seg.clipId]
    onBeginTrackEdit()
    const next = trimSecondarySegment(
      secondarySegments,
      idx,
      edge,
      delta,
      totalDurationSec,
      maxSecDur,
    )
    onChangeSecondary(next)
    onCommitSecondary(next)
  }

  // Active caption popover instance + editable bounds.
  const selectedCaptionInstance = useMemo(() => {
    if (!nle?.selectedCueInstanceId) return null
    return (
      nle.projectedCaptions.find((c) => c.instanceId === nle.selectedCueInstanceId) ?? null
    )
  }, [nle?.projectedCaptions, nle?.selectedCueInstanceId])

  const selectedCaptionBounds = useMemo(() => {
    if (!selectedCaptionInstance || !nle?.captionSource) {
      return { minOutSec: 0, maxOutSec: totalDurationSec }
    }
    const b = getEditableCueBounds(
      selectedCaptionInstance.cueId,
      selectedCaptionInstance.primaryCutIndex,
      nle.captionSource,
      nle.captionCueEdits,
      primarySegments,
    )
    if (!b) return { minOutSec: 0, maxOutSec: totalDurationSec }
    return {
      minOutSec: Math.max(0, b.cutOutStartSec + (b.minSourceSec - b.cutStartSec)),
      maxOutSec: Math.min(totalDurationSec, b.cutOutStartSec + (b.maxSourceSec - b.cutStartSec)),
    }
  }, [nle?.captionCueEdits, nle?.captionSource, primarySegments, selectedCaptionInstance, totalDurationSec])

  // Selected Motion segment or default range from selected primary segment.
  const selectedMotion = useMemo(() => {
    if (!nle?.selectedMotionId) return null
    return nle.motionSegments.find((m) => m.id === nle.selectedMotionId) ?? null
  }, [nle?.motionSegments, nle?.selectedMotionId])

  const defaultMotionRange = useMemo(() => {
    const seg =
      primaryMap.segments[
        Math.min(Math.max(0, selectedSegmentIndex), primaryMap.segments.length - 1)
      ] ?? primaryMap.segments[0]
    if (!seg) return null
    return { startSec: seg.outStartSec, endSec: seg.outEndSec }
  }, [primaryMap.segments, selectedSegmentIndex])

  const motionPresetName = (preset: MotionPreset): string => {
    switch (preset) {
      case "zoom_in":
        return nt.nleMotionZoomIn
      case "zoom_out":
        return nt.nleMotionZoomOut
      case "punch_in":
        return nt.nleMotionPunchIn
      case "pan_left":
        return nt.nleMotionPanLeft
      case "pan_right":
        return nt.nleMotionPanRight
    }
  }

  const videoLaneOrder: SplitTrackId[] = hasSecondary
    ? secondarySwap
      ? ["secondary", "primary"]
      : ["primary", "secondary"]
    : ["primary"]

  const getVideoLabel = (idx: number) => {
    if (!hasSecondary) return nt.nleTrackVideo
    return idx === 0 ? nt.nleTrackVideoTop : nt.nleTrackVideoBottom
  }

  const zoomLabel = `${zoom}x`
  const stickyCellStyle = { width: `${LABEL_COL_PX}px`, minWidth: `${LABEL_COL_PX}px` }
  const trackRowWidth = LABEL_COL_PX + contentWidth

  const renderPrimaryVideoTrack = (label: string) => {
    const isTrackSelected = selectedTrack === "primary"
    return (
      <div
        key="track-primary"
        className="flex border-b border-border/60"
        style={{ width: `${trackRowWidth}px` }}
      >
        <button
          type="button"
          disabled={disabled}
          aria-pressed={isTrackSelected}
          onClick={() => onSelectSegment("primary", 0)}
          style={stickyCellStyle}
          className={cn(
            "sticky left-0 z-20 flex h-12 shrink-0 items-center gap-1.5 border-r border-border bg-card px-2.5 text-left text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            isTrackSelected
              ? "font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {hasSecondary && (
            <span
              aria-hidden="true"
              className="size-1.5 shrink-0 rounded-full bg-[#087f68] dark:bg-[#5CE1C4]"
            />
          )}
          <span className="truncate">{label}</span>
        </button>

        <div
          onPointerDown={(e) => {
            onSelectSegment("primary", Math.min(selectedSegmentIndex, Math.max(0, primarySegments.length - 1)))
            beginPlayheadScrub(e)
          }}
          onPointerMove={movePlayheadScrub}
          onPointerUp={endPlayheadScrub}
          onPointerCancel={endPlayheadScrub}
          className="relative h-12 shrink-0 bg-muted/35"
          style={{ width: `${contentWidth}px` }}
        >
          {primaryMap.segments.map((item) => {
            const leftPx = item.outStartFrame * pxPerFrame
            const widthPx = Math.max(8, item.frames * pxPerFrame)
            const isSelected = isTrackSelected && selectedSegmentIndex === item.index
            const durSec = item.frames / TIMELINE_FPS
            const segAria = t.clipEditorSegmentLabel
              .replace("{track}", label)
              .replace("{index}", String(item.index + 1))
              .replace("{duration}", durSec.toFixed(1))
            const startHandleAria = t.clipEditorSegmentStartHandle
              .replace("{track}", label)
              .replace("{index}", String(item.index + 1))
            const endHandleAria = t.clipEditorSegmentEndHandle
              .replace("{track}", label)
              .replace("{index}", String(item.index + 1))
            const activeGhost =
              ghostDeltaPx &&
              ghostDeltaPx.track === "primary" &&
              ghostDeltaPx.index === item.index
                ? ghostDeltaPx
                : null

            return (
              <div key={`p-${item.index}-${item.startSec}`}>
                {activeGhost && Math.abs(activeGhost.px) >= 4 && (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-1 z-10 rounded-sm border border-dashed border-foreground/30 bg-muted/60"
                    style={
                      activeGhost.edge === "start"
                        ? {
                            left: `${Math.max(0, leftPx - Math.abs(activeGhost.px))}px`,
                            width: `${Math.abs(activeGhost.px)}px`,
                          }
                        : {
                            left: `${leftPx + widthPx}px`,
                            width: `${Math.min(Math.abs(activeGhost.px), Math.max(0, contentWidth - (leftPx + widthPx)))}px`,
                          }
                    }
                  />
                )}

                <button
                  type="button"
                  disabled={disabled}
                  aria-label={segAria}
                  aria-pressed={isSelected}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    onSelectSegment("primary", item.index)
                    if (nle && timelineMode === "motion") {
                      const matchingMotion = nle.motionSegments.find(
                        (m) =>
                          m.startSec >= item.outStartSec - 0.04 &&
                          m.endSec <= item.outEndSec + 0.04,
                      )
                      nle.onSelectMotionId(matchingMotion?.id ?? null)
                    }
                  }}
                  style={{
                    left: `${leftPx}px`,
                    width: `${widthPx}px`,
                  }}
                  className={cn(
                    "absolute inset-y-1 overflow-hidden rounded-md border text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    !validTrim
                      ? "border-destructive bg-destructive/20"
                      : isSelected
                        ? "z-10 border-[#087f68] bg-[#087f68]/20 ring-1 ring-[#087f68] dark:border-[#5CE1C4] dark:bg-[#5CE1C4]/20 dark:ring-[#5CE1C4]"
                        : "border-border bg-muted/80 hover:border-foreground/40",
                  )}
                >
                  {nle && (
                    <EditorFilmstripTrack
                      clipId={nle.clipId}
                      source={nle.filmstrip?.primary}
                      segmentWidthPx={widthPx}
                      segmentLeftPx={leftPx}
                      sourceStartSec={item.startSec}
                      sourceDurationSec={Math.max(0.05, item.endSec - item.startSec)}
                      scrollLeft={scrollLeft}
                      viewportWidth={viewportWidth}
                      disabled={disabled}
                    />
                  )}
                  <span className="relative z-10 inline-flex items-center rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-white ml-1.5 mt-1">
                    {durSec.toFixed(1)}s
                  </span>
                </button>

                {isSelected && (
                  <>
                    <div
                      role="slider"
                      tabIndex={disabled ? -1 : 0}
                      aria-label={startHandleAria}
                      aria-valuemin={0}
                      aria-valuemax={round1(Math.max(0, item.endSec - MIN_SPAN_SEC))}
                      aria-valuenow={round1(item.startSec)}
                      onPointerDown={(e) => beginHandleDrag(e, "primary", item.index, "start")}
                      onPointerMove={moveHandleDrag}
                      onPointerUp={(e) => finishHandleDrag(e, false)}
                      onPointerCancel={(e) => finishHandleDrag(e, true)}
                      onKeyDown={(e) => handleSegmentHandleKey(e, "primary", item.index, "start")}
                      style={{ left: `${leftPx}px` }}
                      className="group absolute inset-y-0.5 z-20 flex w-6 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none sm:w-4"
                    >
                      <span className="flex h-full w-2.5 items-center justify-center rounded-l-sm bg-[#087f68] text-white shadow-xs ring-ring group-focus-visible:ring-2 dark:bg-[#5CE1C4] dark:text-[#09090b]">
                        <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                      </span>
                    </div>
                    <div
                      role="slider"
                      tabIndex={disabled ? -1 : 0}
                      aria-label={endHandleAria}
                      aria-valuemin={round1(item.startSec + MIN_SPAN_SEC)}
                      aria-valuemax={round1(maxPrimarySourceSec ?? item.endSec + 60)}
                      aria-valuenow={round1(item.endSec)}
                      onPointerDown={(e) => beginHandleDrag(e, "primary", item.index, "end")}
                      onPointerMove={moveHandleDrag}
                      onPointerUp={(e) => finishHandleDrag(e, false)}
                      onPointerCancel={(e) => finishHandleDrag(e, true)}
                      onKeyDown={(e) => handleSegmentHandleKey(e, "primary", item.index, "end")}
                      style={{ left: `${leftPx + widthPx}px` }}
                      className="group absolute inset-y-0.5 z-20 flex w-6 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none sm:w-4"
                    >
                      <span className="flex h-full w-2.5 items-center justify-center rounded-r-sm bg-[#087f68] text-white shadow-xs ring-ring group-focus-visible:ring-2 dark:bg-[#5CE1C4] dark:text-[#09090b]">
                        <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                      </span>
                    </div>
                  </>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const renderSecondaryVideoTrack = (label: string) => {
    const isTrackSelected = selectedTrack === "secondary"
    const delayWidthPx =
      secondarySyncOffset > 0
        ? Math.min(contentWidth, secondarySyncOffset * pxPerSecond)
        : 0
    const clipsList = settings.splitScreen?.clips ?? []

    return (
      <div
        key="track-secondary"
        className="flex border-b border-border/60"
        style={{ width: `${trackRowWidth}px` }}
      >
        <button
          type="button"
          disabled={disabled}
          aria-pressed={isTrackSelected}
          onClick={() => onSelectSegment("secondary", 0)}
          style={stickyCellStyle}
          className={cn(
            "sticky left-0 z-20 flex h-12 shrink-0 items-center gap-1.5 border-r border-border bg-card px-2.5 text-left text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
            isTrackSelected
              ? "font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-amber-700 dark:bg-amber-400"
          />
          <span className="truncate">{label}</span>
        </button>

        <div
          onPointerDown={(e) => {
            onSelectSegment("secondary", Math.min(selectedSegmentIndex, Math.max(0, secondarySegments.length - 1)))
            beginPlayheadScrub(e)
          }}
          onPointerMove={movePlayheadScrub}
          onPointerUp={endPlayheadScrub}
          onPointerCancel={endPlayheadScrub}
          className="relative h-12 shrink-0 bg-muted/35"
          style={{ width: `${contentWidth}px` }}
        >
          {delayWidthPx > 0 && (
            <div
              aria-hidden="true"
              style={{ width: `${delayWidthPx}px` }}
              className="pointer-events-none absolute inset-y-1 left-0 flex items-center justify-center overflow-hidden rounded-l-md border border-dashed border-amber-700/45 bg-[repeating-linear-gradient(-45deg,transparent,transparent_4px,rgba(180,83,9,0.12)_4px,rgba(180,83,9,0.12)_8px)] px-1 dark:border-amber-400/45 dark:bg-[repeating-linear-gradient(-45deg,transparent,transparent_4px,rgba(251,191,36,0.14)_4px,rgba(251,191,36,0.14)_8px)]"
            >
              {delayWidthPx >= 56 && (
                <span className="truncate font-mono text-[10px] font-medium tabular-nums text-amber-800 dark:text-amber-300">
                  {t.clipEditorSyncDelayLabel.replace("{sec}", secondarySyncOffset.toFixed(1))}
                </span>
              )}
            </div>
          )}

          {secondaryLoop && (() => {
            const cycleVisualEnd = secondarySegments.reduce(
              (max, seg) => Math.max(max, seg.atEnd + secondarySyncOffset),
              Number.NEGATIVE_INFINITY,
            )
            if (!Number.isFinite(cycleVisualEnd) || cycleVisualEnd >= totalDurationSec - 1e-3) return null
            const startSec = Math.max(0, cycleVisualEnd)
            const leftPx = startSec * pxPerSecond
            const widthPx = Math.max(0, (totalDurationSec - startSec) * pxPerSecond)
            if (widthPx < 2) return null
            return (
              <div
                aria-hidden="true"
                style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                className="pointer-events-none absolute inset-y-1 z-0 flex items-center justify-center overflow-hidden rounded-md border border-dashed border-amber-700/40 bg-amber-500/10 dark:border-amber-400/40 dark:bg-amber-400/10"
              >
                {widthPx >= 28 && (
                  <Repeat className="size-3.5 text-amber-800/80 dark:text-amber-300/80" />
                )}
              </div>
            )
          })()}

          {secondarySegments.map((seg, index) => {
            const visStart = Math.max(0, seg.atStart + secondarySyncOffset)
            const visEnd = Math.min(totalDurationSec, seg.atEnd + secondarySyncOffset)
            if (visEnd <= visStart + 1e-4) return null
            const leftPx = visStart * pxPerSecond
            const widthPx = Math.max(8, (visEnd - visStart) * pxPerSecond)
            const durSec = Math.max(0, seg.atEnd - seg.atStart)
            const isSelected = isTrackSelected && selectedSegmentIndex === index
            const srcStart = Math.max(0, seg.sourceStartSec ?? 0)
            const srcEnd = seg.sourceEndSec ?? round1(srcStart + durSec)
            const clipOrder = clipsList.findIndex((c) => c.id === seg.clipId)
            const clipMeta = clipsList[clipOrder]
            const showClipTag = clipsList.length > 1 && clipOrder >= 0
            const staticImageUrl =
              clipMeta?.mediaType === "image" && clipMeta.mediaId
                ? apiUrl(`/media/${encodeURIComponent(clipMeta.mediaId)}/file`)
                : null
            const secFilmstrip = nle?.filmstrip?.secondary?.[seg.clipId]
            const segAria = t.clipEditorSegmentLabel
              .replace("{track}", label)
              .replace("{index}", String(index + 1))
              .replace("{duration}", durSec.toFixed(1))
            const startHandleAria = t.clipEditorSegmentStartHandle
              .replace("{track}", label)
              .replace("{index}", String(index + 1))
            const endHandleAria = t.clipEditorSegmentEndHandle
              .replace("{track}", label)
              .replace("{index}", String(index + 1))

            return (
              <div key={`s-${index}-${seg.clipId}-${seg.atStart}`}>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={segAria}
                  aria-pressed={isSelected}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    onSelectSegment("secondary", index)
                  }}
                  style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                  className={cn(
                    "absolute inset-y-1 overflow-hidden rounded-md border text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isSelected
                      ? "z-10 border-amber-700 bg-amber-500/20 ring-1 ring-amber-700 dark:border-amber-400 dark:bg-amber-400/20 dark:ring-amber-400"
                      : "border-amber-700/50 bg-amber-500/12 hover:border-amber-700 dark:border-amber-400/50 dark:bg-amber-400/12",
                  )}
                >
                  {nle && (
                    <EditorFilmstripTrack
                      clipId={nle.clipId}
                      source={secFilmstrip}
                      staticImageUrl={staticImageUrl}
                      segmentWidthPx={widthPx}
                      segmentLeftPx={leftPx}
                      sourceStartSec={(clipMeta?.startSec ?? 0) + srcStart}
                      sourceDurationSec={Math.max(0.05, srcEnd - srcStart)}
                      scrollLeft={scrollLeft}
                      viewportWidth={viewportWidth}
                      disabled={disabled}
                    />
                  )}
                  <span className="relative z-10 ml-1.5 mt-1 inline-flex items-center gap-1 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-white">
                    {showClipTag && (
                      <span
                        aria-hidden="true"
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: clipColor(seg.clipId) }}
                      />
                    )}
                    {showClipTag ? `#${clipOrder + 1} · ${durSec.toFixed(1)}s` : `${durSec.toFixed(1)}s`}
                  </span>
                </button>

                {isSelected && (
                  <>
                    <div
                      role="slider"
                      tabIndex={disabled ? -1 : 0}
                      aria-label={startHandleAria}
                      aria-valuemin={0}
                      aria-valuemax={round1(Math.max(0, srcEnd - MIN_SPAN_SEC))}
                      aria-valuenow={round1(srcStart)}
                      onPointerDown={(e) => beginHandleDrag(e, "secondary", index, "start")}
                      onPointerMove={moveHandleDrag}
                      onPointerUp={(e) => finishHandleDrag(e, false)}
                      onPointerCancel={(e) => finishHandleDrag(e, true)}
                      onKeyDown={(e) => handleSegmentHandleKey(e, "secondary", index, "start")}
                      style={{ left: `${leftPx}px` }}
                      className="group absolute inset-y-0.5 z-20 flex w-6 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none sm:w-4"
                    >
                      <span className="flex h-full w-2.5 items-center justify-center rounded-l-sm bg-amber-700 text-white shadow-xs ring-ring group-focus-visible:ring-2 dark:bg-amber-400 dark:text-[#09090b]">
                        <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                      </span>
                    </div>
                    <div
                      role="slider"
                      tabIndex={disabled ? -1 : 0}
                      aria-label={endHandleAria}
                      aria-valuemin={round1(srcStart + MIN_SPAN_SEC)}
                      aria-valuemax={round1(maxSecondaryDurationByClipId?.[seg.clipId] ?? srcEnd + 60)}
                      aria-valuenow={round1(srcEnd)}
                      onPointerDown={(e) => beginHandleDrag(e, "secondary", index, "end")}
                      onPointerMove={moveHandleDrag}
                      onPointerUp={(e) => finishHandleDrag(e, false)}
                      onPointerCancel={(e) => finishHandleDrag(e, true)}
                      onKeyDown={(e) => handleSegmentHandleKey(e, "secondary", index, "end")}
                      style={{ left: `${leftPx + widthPx}px` }}
                      className="group absolute inset-y-0.5 z-20 flex w-6 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none sm:w-4"
                    >
                      <span className="flex h-full w-2.5 items-center justify-center rounded-r-sm bg-amber-700 text-white shadow-xs ring-ring group-focus-visible:ring-2 dark:bg-amber-400 dark:text-[#09090b]">
                        <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                      </span>
                    </div>
                  </>
                )}
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <section
      aria-label={nt.nleTimelineTitle}
      className={cn(
        "flex shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card",
        isExpanded && "min-h-0 flex-1",
      )}
    >
      {/* Compact NLE Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        {/* Left: Timeline title, live clock, Normal | Motion toggle */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-baseline gap-2">
            <span className="text-xs font-semibold text-foreground">
              {nt.nleTimelineTitle}
            </span>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              <span className="font-medium text-foreground">
                {formatTimelineClock(clampedCursor)}
              </span>
              {" / "}
              {formatTimelineClock(totalDurationSec)}
            </span>
          </div>

          {nle && (
            <div
              role="group"
              aria-label={nt.nleModeGroupLabel}
              className="inline-flex items-center rounded-lg border border-border bg-background p-0.5"
            >
              {(["normal", "motion"] as const).map((modeOption) => {
                const active = timelineMode === modeOption
                return (
                  <button
                    key={modeOption}
                    type="button"
                    disabled={disabled}
                    aria-pressed={active}
                    onClick={() => nle.onChangeMode(modeOption)}
                    className={cn(
                      "min-h-11 rounded-md px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-7 sm:px-2.5",
                      active
                        ? "bg-[#087f68] text-white dark:bg-[#5CE1C4] dark:text-[#09090b]"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {modeOption === "normal" ? nt.nleModeNormal : nt.nleModeMotion}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* Right: Icon-First Grouped Controls */}
        <div className="flex flex-wrap items-center gap-1">
          {/* Transport Group */}
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled}
                  onClick={() => onStep(-FRAME_SEC)}
                  aria-label={nt.nleStepBack}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <ChevronsLeft className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleStepBack}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-sm"
                  disabled={disabled}
                  onClick={onTogglePlay}
                  aria-label={playing ? t.clipEditorPause : t.clipEditorPlay}
                  className="size-11 sm:size-8"
                >
                  {playing ? (
                    <Pause className="size-4" aria-hidden="true" />
                  ) : (
                    <Play className="size-4" aria-hidden="true" />
                  )}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {playing ? t.clipEditorPause : t.clipEditorPlay} (Space)
              </TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled}
                  onClick={() => onStep(FRAME_SEC)}
                  aria-label={nt.nleStepForward}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <ChevronsRight className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleStepForward}</TooltipContent>
            </Tooltip>
          </div>

          <div aria-hidden="true" className="mx-0.5 hidden h-4 w-px bg-border sm:block" />

          {/* Scale Group */}
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || zoomIndex <= 0}
                  onClick={() => applyZoomStep(-1)}
                  aria-label={nt.nleZoomOut}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <ZoomOut className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleZoomOut}</TooltipContent>
            </Tooltip>

            <span
              aria-label={nt.nleZoomLevel.replace("{zoom}", String(zoom))}
              className="min-w-[2.25rem] text-center font-mono text-xs font-medium tabular-nums text-foreground"
            >
              {zoomLabel}
            </span>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || zoomIndex >= TIMELINE_ZOOM_LEVELS.length - 1}
                  onClick={() => applyZoomStep(1)}
                  aria-label={nt.nleZoomIn}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <ZoomIn className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleZoomIn}</TooltipContent>
            </Tooltip>
          </div>

          <div aria-hidden="true" className="mx-0.5 hidden h-4 w-px bg-border sm:block" />

          {/* Edit Group */}
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || !canSplit}
                  onClick={() => (nle ? nle.onSplitAtPlayhead() : splitCut?.onSplitAtPlayhead())}
                  aria-label={nt.nleSplit}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <Scissors className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleSplit}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || !canDelete}
                  onClick={() => (nle ? nle.onDeleteSelected() : splitCut?.onDeleteSelected())}
                  aria-label={nt.nleDelete}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <Trash2 className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleDelete}</TooltipContent>
            </Tooltip>

            {nle && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    ref={expandBtnRef}
                    type="button"
                    variant={isExpanded ? "secondary" : "ghost"}
                    size="icon-sm"
                    aria-pressed={isExpanded}
                    onClick={nle.onToggleExpanded}
                    aria-label={isExpanded ? nt.nleCollapse : nt.nleExpand}
                    className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                  >
                    {isExpanded ? (
                      <Minimize2 className="size-4" aria-hidden="true" />
                    ) : (
                      <Maximize2 className="size-4" aria-hidden="true" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {isExpanded ? nt.nleCollapse : nt.nleExpand}
                </TooltipContent>
              </Tooltip>
            )}
          </div>

          <div aria-hidden="true" className="mx-0.5 hidden h-4 w-px bg-border sm:block" />

          {/* History + Utility Group */}
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || !canUndo}
                  onClick={() => (nle ? nle.onUndo() : splitCut?.onUndo())}
                  aria-label={nt.nleUndo}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <Undo2 className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nleUndo}</TooltipContent>
            </Tooltip>

            {nle && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={disabled || !canRedo}
                    onClick={nle.onRedo}
                    aria-label={nt.nleRedo}
                    className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                  >
                    <Redo2 className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{nt.nleRedo}</TooltipContent>
              </Tooltip>
            )}

            {hasCuts && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    disabled={disabled}
                    onClick={() => (nle ? nle.onResetCuts() : splitCut?.onResetCuts())}
                    aria-label={nt.nleResetCuts}
                    className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                  >
                    <RotateCcw className="size-4" aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{nt.nleResetCuts}</TooltipContent>
              </Tooltip>
            )}

            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant={showPrecisionInputs ? "secondary" : "ghost"}
                  size="icon-sm"
                  aria-pressed={showPrecisionInputs}
                  onClick={() => setShowPrecisionInputs((v) => !v)}
                  aria-label={nt.nlePrecisionToggle}
                  className="size-11 sm:size-8 text-muted-foreground hover:text-foreground"
                >
                  <SlidersHorizontal className="size-4" aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{nt.nlePrecisionToggle}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </div>

      {/* Optional Focused Numeric Trim Row */}
      {showPrecisionInputs && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 bg-muted/20 px-3 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span
                className={cn(
                  "font-mono uppercase tracking-wider",
                  selectedTrack === "primary"
                    ? "text-[#087f68] dark:text-[#5CE1C4]"
                    : "text-amber-700 dark:text-amber-400",
                )}
              >
                {t.clipEditorSegmentStartInput}
              </span>
              <Input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.1"
                disabled={disabled}
                aria-label={t.clipEditorSegmentStartInput}
                value={startDraft}
                onFocus={() => setEditingField("start")}
                onChange={(e) => setStartDraft(e.target.value)}
                onBlur={() => {
                  setEditingField(null)
                  commitNumericEdge("start", startDraft)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur()
                }}
                className="h-11 w-[82px] px-2 font-mono text-xs tabular-nums sm:h-7"
              />
            </label>
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span
                className={cn(
                  "font-mono uppercase tracking-wider",
                  selectedTrack === "primary"
                    ? "text-[#087f68] dark:text-[#5CE1C4]"
                    : "text-amber-700 dark:text-amber-400",
                )}
              >
                {t.clipEditorSegmentEndInput}
              </span>
              <Input
                type="number"
                inputMode="decimal"
                min="0"
                step="0.1"
                disabled={disabled}
                aria-label={t.clipEditorSegmentEndInput}
                value={endDraft}
                onFocus={() => setEditingField("end")}
                onChange={(e) => setEndDraft(e.target.value)}
                onBlur={() => {
                  setEditingField(null)
                  commitNumericEdge("end", endDraft)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur()
                }}
                className="h-11 w-[82px] px-2 font-mono text-xs tabular-nums sm:h-7"
              />
            </label>
          </div>
          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
            {totalDurationSec.toFixed(1)}s ({totalFrames}f)
          </span>
        </div>
      )}

      {/* Unified Horizontal Scroll Viewport */}
      <div
        ref={scrollRef}
        onScroll={(e) => {
          const nextLeft = e.currentTarget.scrollLeft
          setScrollLeft(nextLeft)
          if (playing && !playheadDragRef.current) {
            manualScrollUntilRef.current = Date.now() + 2500
          }
        }}
        className="relative overflow-x-auto overflow-y-hidden bg-background/60 select-none"
      >
        <div className="relative" style={{ width: `${trackRowWidth}px` }}>
          {/* Time Ruler Row */}
          <div
            className="flex border-b border-border/70"
            style={{ width: `${trackRowWidth}px` }}
          >
            <div
              style={stickyCellStyle}
              className="sticky left-0 z-20 flex h-8 shrink-0 items-center border-r border-border bg-card px-2.5 text-[11px] text-muted-foreground"
            >
              {nt.nleTrackTime}
            </div>

            <div
              role="slider"
              tabIndex={disabled ? -1 : 0}
              aria-label={t.clipEditorPlayhead}
              aria-valuemin={0}
              aria-valuemax={round2(totalDurationSec)}
              aria-valuenow={round2(clampedCursor)}
              aria-valuetext={formatTimelineClock(clampedCursor)}
              onPointerDown={beginPlayheadScrub}
              onPointerMove={movePlayheadScrub}
              onPointerUp={endPlayheadScrub}
              onPointerCancel={endPlayheadScrub}
              onKeyDown={(e) => {
                if (disabled) return
                if (e.key === "ArrowLeft") {
                  e.preventDefault()
                  onStep(e.shiftKey ? -SHIFT_STEP_SEC : -FRAME_SEC)
                } else if (e.key === "ArrowRight") {
                  e.preventDefault()
                  onStep(e.shiftKey ? SHIFT_STEP_SEC : FRAME_SEC)
                }
              }}
              className="relative h-8 shrink-0 cursor-ew-resize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              style={{ width: `${contentWidth}px` }}
            >
              {rulerTicks.map((tick) => (
                <span
                  key={`${tick.timeSec}-${tick.isTerminal ? "end" : "mid"}`}
                  className={cn(
                    "pointer-events-none absolute bottom-1.5 font-mono text-[10px] tabular-nums text-muted-foreground",
                    tick.leftPx <= 1
                      ? "left-1.5"
                      : tick.isTerminal
                        ? "right-1.5"
                        : "-translate-x-1/2",
                  )}
                  style={
                    tick.leftPx > 1 && !tick.isTerminal
                      ? { left: `${tick.leftPx}px` }
                      : undefined
                  }
                >
                  {tick.label}
                </span>
              ))}
            </div>
          </div>

          {/* Video Track(s) */}
          {videoLaneOrder.map((track, idx) =>
            track === "primary"
              ? renderPrimaryVideoTrack(getVideoLabel(idx))
              : renderSecondaryVideoTrack(getVideoLabel(idx)),
          )}

          {/* Captions Track (Full NLE mode) */}
          {nle && (
            <div
              className={cn(
                "flex",
                timelineMode === "motion" && "border-b border-border/60",
              )}
              style={{ width: `${trackRowWidth}px` }}
            >
              <div
                style={stickyCellStyle}
                className="sticky left-0 z-20 flex h-12 shrink-0 items-center border-r border-border bg-card px-2.5 text-[11px] text-muted-foreground sm:h-11"
              >
                <span className="truncate">{nt.nleTrackCaptions}</span>
              </div>

              <div
                onPointerDown={beginPlayheadScrub}
                onPointerMove={movePlayheadScrub}
                onPointerUp={endPlayheadScrub}
                onPointerCancel={endPlayheadScrub}
                className="relative h-12 shrink-0 bg-muted/20 sm:h-11"
                style={{ width: `${contentWidth}px` }}
              >
                {nle.captionSourceStatus === "preparing" || nle.captionsPreparing ? (
                  <div className="flex h-full items-center gap-2 px-3 text-xs text-muted-foreground">
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 animate-spin motion-reduce:animate-none"
                    />
                    <span>{nt.nleCaptionsPreparing}</span>
                  </div>
                ) : nle.captionSourceStatus === "unavailable" ? (
                  <div className="flex h-full items-center px-3 text-xs text-muted-foreground">
                    <span>{nt.nleCaptionsUnavailable}</span>
                  </div>
                ) : nle.captionSourceStatus === "failed" ? (
                  <div className="flex h-full items-center gap-2 px-3 text-xs text-muted-foreground">
                    <CircleAlert aria-hidden="true" className="size-3.5 text-destructive" />
                    <span>{nt.nleCaptionsFailed}</span>
                    {nle.onPrepareCaptions && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={disabled}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation()
                          nle.onPrepareCaptions?.()
                        }}
                        className="min-h-11 px-2.5 text-[11px] sm:min-h-7 sm:h-7"
                      >
                        {t.retry}
                      </Button>
                    )}
                  </div>
                ) : !nle.captionSource && nle.onPrepareCaptions ? (
                  <div className="flex h-full items-center gap-2 px-3 text-xs">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation()
                        nle.onPrepareCaptions?.()
                      }}
                      className="min-h-11 px-2.5 text-[11px] sm:min-h-7 sm:h-7"
                    >
                      {nt.nleCaptionsLoad}
                    </Button>
                  </div>
                ) : nle.projectedCaptions.length === 0 && nle.uncoveredCaptionRanges.length === 0 ? (
                  <div className="flex h-full items-center px-3 text-xs text-muted-foreground">
                    <span>{nt.nleCaptionsEmpty}</span>
                  </div>
                ) : (
                  <>
                    {/* Uncovered coverage stripes when partial */}
                    {nle.uncoveredCaptionRanges.length > 0 && nle.onPrepareCaptions && (
                      <div className="pointer-events-auto absolute right-2 top-0.5 z-10 sm:top-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={disabled}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation()
                            nle.onPrepareCaptions?.()
                          }}
                          className="min-h-11 px-2 text-[11px] sm:min-h-7 sm:h-7"
                        >
                          {nt.nleCaptionsLoad}
                        </Button>
                      </div>
                    )}

                    {nle.projectedCaptions.map((inst) => {
                      const leftPx = inst.outStartSec * pxPerSecond
                      const rawWidth = (inst.outEndSec - inst.outStartSec) * pxPerSecond
                      const widthPx = Math.max(24, rawWidth)
                      const isSelected = nle.selectedCueInstanceId === inst.instanceId
                      const isActive =
                        clampedCursor >= inst.outStartSec - 0.01 &&
                        clampedCursor < inst.outEndSec
                      const cueAria = nt.nleCaptionCueLabel
                        .replace("{time}", formatTimelineClock(inst.outStartSec))
                        .replace("{text}", inst.text)

                      return (
                        <button
                          key={inst.instanceId}
                          type="button"
                          disabled={disabled}
                          aria-label={cueAria}
                          aria-pressed={isSelected}
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation()
                            onSeek(inst.outStartSec)
                            nle.onSelectCueInstance(isSelected ? null : inst)
                          }}
                          style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                          className={cn(
                            "absolute inset-y-1.5 flex items-center overflow-hidden rounded-md border px-2 text-left text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            inst.hidden
                              ? "border-dashed border-border bg-muted/30 text-muted-foreground line-through opacity-65"
                              : isSelected
                                ? "z-10 border-[#087f68] bg-[#ecfdf5] text-[#065f46] ring-1 ring-[#087f68] dark:border-[#5CE1C4] dark:bg-[#5CE1C4]/15 dark:text-[#5CE1C4] dark:ring-[#5CE1C4]"
                                : isActive
                                  ? "border-[#087f68]/75 bg-[#087f68]/10 text-foreground dark:border-[#5CE1C4]/75 dark:bg-[#5CE1C4]/12"
                                  : "border-border bg-card text-foreground hover:border-foreground/40",
                          )}
                        >
                          <span className="truncate">
                            {widthPx >= 72
                              ? inst.text
                              : formatTimelineClock(inst.outStartSec)}
                          </span>
                        </button>
                      )
                    })}
                  </>
                )}
              </div>
            </div>
          )}

          {/* Motion Track (visible in Motion mode) */}
          {nle && timelineMode === "motion" && (
            <div className="flex" style={{ width: `${trackRowWidth}px` }}>
              <div
                style={stickyCellStyle}
                className="sticky left-0 z-20 flex h-10 shrink-0 items-center border-r border-border bg-card px-2.5 text-[11px] font-medium text-foreground"
              >
                <span className="truncate">{nt.nleTrackMotion}</span>
              </div>

              <div
                onPointerDown={beginPlayheadScrub}
                onPointerMove={movePlayheadScrub}
                onPointerUp={endPlayheadScrub}
                onPointerCancel={endPlayheadScrub}
                className="relative h-10 shrink-0 bg-muted/25"
                style={{ width: `${contentWidth}px` }}
              >
                {nle.motionSegments.map((m) => {
                  const leftPx = m.startSec * pxPerSecond
                  const widthPx = Math.max(24, (m.endSec - m.startSec) * pxPerSecond)
                  const isSelected = nle.selectedMotionId === m.id
                  const label = motionPresetName(m.preset)
                  const aria = nt.nleMotionBlockLabel
                    .replace("{preset}", label)
                    .replace("{start}", formatTimelineClock(m.startSec))
                    .replace("{end}", formatTimelineClock(m.endSec))
                  return (
                    <button
                      key={m.id}
                      type="button"
                      disabled={disabled}
                      aria-label={aria}
                      aria-pressed={isSelected}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation()
                        nle.onSelectMotionId(m.id)
                        onSeek(m.startSec)
                      }}
                      style={{ left: `${leftPx}px`, width: `${widthPx}px` }}
                      className={cn(
                        "absolute inset-y-1 flex items-center gap-1.5 overflow-hidden rounded-md border px-2 text-left text-[11px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isSelected
                          ? "z-10 border-[#087f68] bg-[#087f68] text-white dark:border-[#5CE1C4] dark:bg-[#5CE1C4] dark:text-[#09090b]"
                          : "border-[#087f68]/60 bg-[#087f68]/15 text-[#065f46] hover:bg-[#087f68]/25 dark:border-[#5CE1C4]/60 dark:bg-[#5CE1C4]/15 dark:text-[#5CE1C4] dark:hover:bg-[#5CE1C4]/25",
                      )}
                    >
                      <span className="truncate">{label}</span>
                      {widthPx >= 88 && (
                        <span className="shrink-0 font-mono text-[10px] tabular-nums opacity-85">
                          {Math.round(m.intensity * 100)}%
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {/* Single Vertical Playhead spanning all tracks (zero CSS transition) */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 z-30 w-0.5 bg-[#087f68] dark:bg-[#5CE1C4]"
            style={{ left: `${LABEL_COL_PX + playheadX}px` }}
          >
            <span className="absolute -left-[5px] top-1 block size-3 rounded-full bg-[#087f68] shadow-xs dark:bg-[#5CE1C4]" />
          </div>
        </div>
      </div>

      {/* Global captions-off hint when cues exist */}
      {nle && !settings.captions && nle.projectedCaptions.length > 0 && (
        <div className="border-t border-border/60 bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground">
          {nt.nleCaptionsOffHint}
        </div>
      )}

      {/* Focused Caption Cue Editor Popover Panel */}
      {nle && selectedCaptionInstance && (
        <EditorCaptionPopover
          instance={selectedCaptionInstance}
          minOutSec={selectedCaptionBounds.minOutSec}
          maxOutSec={selectedCaptionBounds.maxOutSec}
          disabled={disabled}
          onApply={(patch) => nle.onApplyCaptionEdit(selectedCaptionInstance, patch)}
          onToggleHidden={(hidden) => nle.onToggleCaptionHidden(selectedCaptionInstance, hidden)}
          onClose={() => nle.onSelectCueInstance(null)}
        />
      )}

      {/* Focused Motion Inspector Panel (shown in Motion mode) */}
      {nle && timelineMode === "motion" && (
        <EditorMotionPanel
          selectedMotion={selectedMotion}
          defaultRange={defaultMotionRange}
          totalDurationSec={totalDurationSec}
          compositionPreview={nle.compositionPreview}
          needsCompositionPreview={nle.needsCompositionPreview}
          disabled={disabled}
          onSaveMotion={nle.onSaveMotion}
          onRemoveMotion={nle.onRemoveMotion}
        />
      )}

      {/* Desktop Shortcut Footer */}
      <div className="hidden items-center justify-between border-t border-border/70 bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground lg:flex">
        <span>{t.clipEditorPreviewNote}</span>
        <span className="font-mono text-[10px] tracking-wide">
          {nle ? nt.nleShortcutsHint : t.clipEditorShortcutsHintSplit}
        </span>
      </div>
    </section>
  )
}
