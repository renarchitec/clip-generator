import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RotateCcw,
  Scissors,
  Sparkles,
  Stamp,
  Subtitles,
  Trash2,
  Undo2,
} from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  formatEditorTimecode,
  timeFromPercent,
  timelinePercent,
  type Settings,
} from "@/lib/clip-editor"
import { useT } from "@/lib/i18n"
import {
  MIN_SEGMENT_SEC,
  primarySegmentDuration,
  trimPrimarySegment,
  trimSecondarySegment,
} from "@/lib/split-cuts"
import { clipColor, type MediaCutSegment, type SplitScreenSegment } from "@/lib/split-screen"
import { cn } from "@/lib/utils"
import { normalizeWatermarkSettingsList } from "@/lib/watermark"

export type InspectorTab = "framing" | "text" | "brand"
export type SplitTrackId = "primary" | "secondary"

export type SplitCutTimelineProps = {
  swap: boolean
  syncOffsetSec: number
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

type Props = {
  settings: Settings
  offset: number
  duration: number
  cursor: number
  playing: boolean
  disabled?: boolean
  validTrim: boolean
  splitCut?: SplitCutTimelineProps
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
const round1 = (n: number) => Math.round(n * 10) / 10

type SplitHandleDrag = {
  track: SplitTrackId
  index: number
  edge: "start" | "end"
  startClientX: number
  origTotalDur: number
  origPrimary: MediaCutSegment[]
  origSecondary: SplitScreenSegment[]
  lastPrimary: { segments: MediaCutSegment[]; start: number; end: number } | null
  lastSecondary: SplitScreenSegment[] | null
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
  showOverlayTracks = true,
  onTogglePlay,
  onSeek,
  onStep,
  onChangeTrim,
  onTrimCommit,
  onSelectTab,
}: Props) {
  const t = useT()
  const laneRef = useRef<HTMLDivElement>(null)
  const dragModeRef = useRef<"playhead" | "start" | "end" | null>(null)
  const splitDragRef = useRef<SplitHandleDrag | null>(null)
  const keyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const minTime = splitCut ? 0 : offset
  const maxTime = splitCut
    ? Math.max(MIN_SPAN_SEC, splitCut.totalOutDuration)
    : Math.max(
        offset + duration,
        Number.isFinite(settings.end) ? settings.end : offset,
        Number.isFinite(settings.start) ? settings.start + 1 : offset + 1,
        offset + 1,
      )

  const safeStart = Number.isFinite(settings.start) ? settings.start : minTime
  const safeEnd = Number.isFinite(settings.end) ? settings.end : maxTime
  const latestTrimRef = useRef({ start: safeStart, end: safeEnd })
  latestTrimRef.current = { start: safeStart, end: safeEnd }

  const clipDuration = splitCut
    ? Math.max(0, splitCut.totalOutDuration)
    : Math.max(0, safeEnd - safeStart)

  const startPct = splitCut ? 0 : timelinePercent(safeStart, minTime, maxTime)
  const endPct = splitCut ? 100 : timelinePercent(safeEnd, minTime, maxTime)
  const playheadPct = timelinePercent(cursor, minTime, maxTime)

  const outroSec = settings.outro?.durationSec ?? 0
  const watermarkCount = normalizeWatermarkSettingsList(settings.watermark).length
  const hasWatermark = watermarkCount > 0
  const hasSourceWatermark = Boolean(settings.sourceWatermark)

  useEffect(
    () => () => {
      if (keyCommitTimerRef.current) clearTimeout(keyCommitTimerRef.current)
    },
    [],
  )

  const scheduleCommit = (fn: () => void) => {
    if (keyCommitTimerRef.current) clearTimeout(keyCommitTimerRef.current)
    keyCommitTimerRef.current = setTimeout(() => {
      keyCommitTimerRef.current = null
      fn()
    }, KEYBOARD_COMMIT_DEBOUNCE_MS)
  }

  const selectedPrimarySeg =
    splitCut?.selectedTrack === "primary"
      ? (splitCut.primarySegments[splitCut.selectedSegmentIndex] ??
        splitCut.primarySegments[0])
      : undefined
  const selectedSecondarySeg =
    splitCut?.selectedTrack === "secondary"
      ? (splitCut.secondarySegments[splitCut.selectedSegmentIndex] ??
        splitCut.secondarySegments[0])
      : undefined

  const activeNumericStart = splitCut
    ? splitCut.selectedTrack === "primary"
      ? (selectedPrimarySeg?.startSec ?? 0)
      : Math.max(0, selectedSecondarySeg?.sourceStartSec ?? 0)
    : safeStart
  const activeNumericEnd = splitCut
    ? splitCut.selectedTrack === "primary"
      ? (selectedPrimarySeg?.endSec ?? 0)
      : selectedSecondarySeg
        ? (selectedSecondarySeg.sourceEndSec ??
          round1(
            Math.max(0, selectedSecondarySeg.sourceStartSec ?? 0) +
              (selectedSecondarySeg.atEnd - selectedSecondarySeg.atStart),
          ))
        : 0
    : safeEnd

  const [startDraft, setStartDraft] = useState(() => formatInputNum(activeNumericStart))
  const [endDraft, setEndDraft] = useState(() => formatInputNum(activeNumericEnd))
  const [editingField, setEditingField] = useState<"start" | "end" | null>(null)

  useEffect(() => {
    if (editingField !== "start") {
      setStartDraft(formatInputNum(activeNumericStart))
    }
  }, [activeNumericStart, editingField])

  useEffect(() => {
    if (editingField !== "end") {
      setEndDraft(formatInputNum(activeNumericEnd))
    }
  }, [activeNumericEnd, editingField])

  const commitSplitNumericEdge = (edge: "start" | "end", raw: string) => {
    if (!splitCut) return
    const parsed = Number(raw)
    if (raw.trim() === "" || !Number.isFinite(parsed)) {
      if (edge === "start") setStartDraft(formatInputNum(activeNumericStart))
      else setEndDraft(formatInputNum(activeNumericEnd))
      return
    }
    if (splitCut.selectedTrack === "primary") {
      const idx = Math.min(
        Math.max(0, splitCut.selectedSegmentIndex),
        splitCut.primarySegments.length - 1,
      )
      splitCut.onBeginTrackEdit()
      const res = trimPrimarySegment(
        splitCut.primarySegments,
        idx,
        edge,
        round1(parsed),
        splitCut.maxPrimarySourceSec,
      )
      splitCut.onChangePrimarySegments(res)
      splitCut.onCommitPrimarySegments(res)
      const updated = res.segments[idx]
      if (updated) {
        setStartDraft(formatInputNum(updated.startSec))
        setEndDraft(formatInputNum(updated.endSec))
      }
      return
    }

    const idx = Math.min(
      Math.max(0, splitCut.selectedSegmentIndex),
      splitCut.secondarySegments.length - 1,
    )
    const seg = splitCut.secondarySegments[idx]
    if (!seg) return
    const curStart = Math.max(0, seg.sourceStartSec ?? 0)
    const curEnd =
      seg.sourceEndSec ?? round1(curStart + (seg.atEnd - seg.atStart))
    const delta = edge === "start" ? round1(parsed - curStart) : round1(parsed - curEnd)
    if (Math.abs(delta) < 1e-6) return
    const maxSecDur = splitCut.maxSecondaryDurationByClipId?.[seg.clipId]
    splitCut.onBeginTrackEdit()
    const next = trimSecondarySegment(
      splitCut.secondarySegments,
      idx,
      edge,
      delta,
      splitCut.totalOutDuration,
      maxSecDur,
    )
    splitCut.onChangeSecondarySegments(next)
    splitCut.onCommitSecondarySegments(next)
  }

  const timeFromClientX = (clientX: number) => {
    const lane = laneRef.current
    if (!lane) return cursor
    const rect = lane.getBoundingClientRect()
    if (!rect.width) return cursor
    const pct = ((clientX - rect.left) / rect.width) * 100
    return timeFromPercent(pct, minTime, maxTime)
  }

  const applyDrag = (clientX: number, mode: "playhead" | "start" | "end") => {
    const time = timeFromClientX(clientX)
    if (mode === "playhead") {
      onSeek(time)
      return
    }
    if (mode === "start") {
      const clamped = round1(Math.min(time, Math.max(minTime, safeEnd - MIN_SPAN_SEC)))
      const nextStart = Math.max(0, clamped)
      latestTrimRef.current = { start: nextStart, end: safeEnd }
      onChangeTrim({ start: nextStart })
      onSeek(nextStart)
      return
    }
    const clamped = round1(Math.max(time, safeStart + MIN_SPAN_SEC))
    latestTrimRef.current = { start: safeStart, end: clamped }
    onChangeTrim({ end: clamped })
    onSeek(clamped)
  }

  const beginDrag = (
    event: PointerEvent<HTMLElement>,
    mode: "playhead" | "start" | "end",
  ) => {
    if (disabled) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    dragModeRef.current = mode
    applyDrag(event.clientX, mode)
  }

  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const mode = dragModeRef.current
    if (!mode) return
    applyDrag(event.clientX, mode)
  }

  const endDrag = (event: PointerEvent<HTMLElement>) => {
    const mode = dragModeRef.current
    if (mode) {
      dragModeRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
      if (mode === "start" || mode === "end") {
        onTrimCommit?.(latestTrimRef.current)
      }
    }
  }

  const beginSplitHandleDrag = (
    event: PointerEvent<HTMLElement>,
    track: SplitTrackId,
    index: number,
    edge: "start" | "end",
  ) => {
    if (disabled || !splitCut) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    splitCut.onSelectSegment(track, index)
    splitCut.onBeginTrackEdit()
    splitDragRef.current = {
      track,
      index,
      edge,
      startClientX: event.clientX,
      origTotalDur: Math.max(MIN_SPAN_SEC, splitCut.totalOutDuration),
      origPrimary: splitCut.primarySegments,
      origSecondary: splitCut.secondarySegments,
      lastPrimary: null,
      lastSecondary: null,
    }
  }

  const moveSplitHandleDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = splitDragRef.current
    if (!drag || !splitCut) return
    const rect = laneRef.current?.getBoundingClientRect()
    if (!rect || !rect.width) return
    const deltaSec = round1(((event.clientX - drag.startClientX) / rect.width) * drag.origTotalDur)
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
        splitCut.maxPrimarySourceSec,
      )
      drag.lastPrimary = res
      splitCut.onChangePrimarySegments(res)
      return
    }
    const orig = drag.origSecondary[drag.index]
    if (!orig) return
    const maxSecDur = splitCut.maxSecondaryDurationByClipId?.[orig.clipId]
    const res = trimSecondarySegment(
      drag.origSecondary,
      drag.index,
      drag.edge,
      deltaSec,
      drag.origTotalDur,
      maxSecDur,
    )
    drag.lastSecondary = res
    splitCut.onChangeSecondarySegments(res)
  }

  const endSplitHandleDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = splitDragRef.current
    if (!drag || !splitCut) return
    splitDragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    if (drag.track === "primary" && drag.lastPrimary) {
      splitCut.onCommitPrimarySegments(drag.lastPrimary)
    } else if (drag.track === "secondary" && drag.lastSecondary) {
      splitCut.onCommitSecondarySegments(drag.lastSecondary)
    }
  }

  const handleKeyAdjust = (
    event: KeyboardEvent<HTMLElement>,
    which: "start" | "end",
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
    if (which === "start") {
      const next = round1(
        Math.max(0, Math.min(safeStart + delta, safeEnd - MIN_SPAN_SEC)),
      )
      latestTrimRef.current = { start: next, end: safeEnd }
      onChangeTrim({ start: next })
      onSeek(next)
      scheduleCommit(() => onTrimCommit?.(latestTrimRef.current))
    } else {
      const next = round1(
        Math.min(maxTime, Math.max(safeEnd + delta, safeStart + MIN_SPAN_SEC)),
      )
      latestTrimRef.current = { start: safeStart, end: next }
      onChangeTrim({ end: next })
      onSeek(next)
      scheduleCommit(() => onTrimCommit?.(latestTrimRef.current))
    }
  }

  const handleSplitHandleKey = (
    event: KeyboardEvent<HTMLElement>,
    track: SplitTrackId,
    index: number,
    edge: "start" | "end",
  ) => {
    if (disabled || !splitCut) return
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
    splitCut.onBeginTrackEdit()
    if (track === "primary") {
      const seg = splitCut.primarySegments[index]
      if (!seg) return
      const nextSource = round1((edge === "start" ? seg.startSec : seg.endSec) + delta)
      const res = trimPrimarySegment(
        splitCut.primarySegments,
        index,
        edge,
        nextSource,
        splitCut.maxPrimarySourceSec,
      )
      splitCut.onChangePrimarySegments(res)
      scheduleCommit(() => splitCut.onCommitPrimarySegments(res))
      return
    }
    const seg = splitCut.secondarySegments[index]
    if (!seg) return
    const maxSecDur = splitCut.maxSecondaryDurationByClipId?.[seg.clipId]
    const res = trimSecondarySegment(
      splitCut.secondarySegments,
      index,
      edge,
      delta,
      splitCut.totalOutDuration,
      maxSecDur,
    )
    splitCut.onChangeSecondarySegments(res)
    scheduleCommit(() => splitCut.onCommitSecondarySegments(res))
  }

  const rulerTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
    fraction,
    time: minTime + (maxTime - minTime) * fraction,
  }))

  const videoLaneOrder: SplitTrackId[] = splitCut
    ? splitCut.swap
      ? ["secondary", "primary"]
      : ["primary", "secondary"]
    : []

  const getLaneLabel = (track: SplitTrackId, position: "top" | "bottom") => {
    if (position === "top") {
      return track === "primary"
        ? t.clipEditorTrackTopPrimary
        : t.clipEditorTrackTopSecondary
    }
    return track === "primary"
      ? t.clipEditorTrackBottomPrimary
      : t.clipEditorTrackBottomSecondary
  }

  const renderSplitVideoLane = (track: SplitTrackId, position: "top" | "bottom") => {
    if (!splitCut) return null
    const isPrimary = track === "primary"
    const label = getLaneLabel(track, position)
    const isTrackSelected = splitCut.selectedTrack === track
    const segCount = isPrimary
      ? splitCut.primarySegments.length
      : splitCut.secondarySegments.length
    const totalOut = Math.max(MIN_SPAN_SEC, splitCut.totalOutDuration)

    const primaryBoxes: Array<{
      seg: MediaCutSegment
      index: number
      leftPct: number
      widthPct: number
      durSec: number
    }> = []
    if (isPrimary) {
      let outCursor = 0
      for (let i = 0; i < splitCut.primarySegments.length; i++) {
        const seg = splitCut.primarySegments[i]
        const durSec = primarySegmentDuration(seg, splitCut.primarySegments.length > 1)
        const leftPct = timelinePercent(outCursor, 0, totalOut)
        const rightPct = timelinePercent(outCursor + durSec, 0, totalOut)
        primaryBoxes.push({
          seg,
          index: i,
          leftPct,
          widthPct: Math.max(1, rightPct - leftPct),
          durSec,
        })
        outCursor += durSec
      }
    }

    const delayWidthPct =
      !isPrimary && splitCut.syncOffsetSec > 0
        ? timelinePercent(Math.min(splitCut.syncOffsetSec, totalOut), 0, totalOut)
        : 0

    return (
      <div key={track} className="border-b border-border/60">
        {/* Mobile inline track header so Top/Bottom labels stay visible below sm */}
        <div className="flex items-center justify-between border-b border-border/40 bg-muted/20 px-2.5 py-1 sm:hidden">
          <button
            type="button"
            disabled={disabled}
            onClick={() => splitCut.onSelectSegment(track, 0)}
            aria-pressed={isTrackSelected}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-1.5 text-left text-xs font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-2 shrink-0 rounded-full",
                isPrimary
                  ? "bg-[#087f68] dark:bg-[#5CE1C4]"
                  : "bg-amber-700 dark:bg-amber-400",
              )}
            />
            <span className="truncate">{label}</span>
            {segCount > 1 && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                {segCount}
              </span>
            )}
          </button>
        </div>

        {/* Interactive Track Strip */}
        <div
          onPointerDown={(e) => {
            splitCut.onSelectSegment(track, Math.min(splitCut.selectedSegmentIndex, Math.max(0, segCount - 1)))
            beginDrag(e, "playhead")
          }}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          className={cn(
            "relative h-11 bg-muted/35 transition-colors",
            isTrackSelected && "bg-muted/55",
          )}
        >
          {/* Positive syncOffsetSec lead-in block on Secondary lane */}
          {!isPrimary && delayWidthPct > 0 && (
            <div
              aria-hidden="true"
              style={{ width: `${delayWidthPct}%` }}
              className="pointer-events-none absolute inset-y-1 left-0 flex items-center justify-center overflow-hidden rounded-l-sm border border-dashed border-amber-700/40 bg-[repeating-linear-gradient(-45deg,transparent,transparent_4px,rgba(180,83,9,0.12)_4px,rgba(180,83,9,0.12)_8px)] px-1 dark:border-amber-400/45 dark:bg-[repeating-linear-gradient(-45deg,transparent,transparent_4px,rgba(251,191,36,0.14)_4px,rgba(251,191,36,0.14)_8px)]"
            >
              {delayWidthPct >= 10 && (
                <span className="truncate font-mono text-[10px] font-medium tabular-nums text-amber-700 dark:text-amber-400">
                  {t.clipEditorSyncDelayLabel.replace(
                    "{sec}",
                    splitCut.syncOffsetSec.toFixed(1),
                  )}
                </span>
              )}
            </div>
          )}

          {isPrimary
            ? primaryBoxes.map(({ seg, index, leftPct, widthPct, durSec }) => {
                const isSelected =
                  isTrackSelected && splitCut.selectedSegmentIndex === index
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
                const rightPct = Math.min(100, leftPct + widthPct)

                return (
                  <div key={`p-${index}-${seg.startSec}`}>
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={segAria}
                      aria-pressed={isSelected}
                      onPointerDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation()
                        splitCut.onSelectSegment("primary", index)
                      }}
                      style={{
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                      }}
                      className={cn(
                        "absolute inset-y-1 flex items-center justify-center overflow-hidden rounded-sm border px-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isSelected
                          ? "z-10 border-[#087f68] bg-[#087f68]/25 ring-1 ring-[#087f68] dark:border-[#5CE1C4] dark:bg-[#5CE1C4]/25 dark:ring-[#5CE1C4]"
                          : "border-[#087f68]/60 bg-[#087f68]/15 hover:bg-[#087f68]/22 dark:border-[#5CE1C4]/65 dark:bg-[#5CE1C4]/15 dark:hover:bg-[#5CE1C4]/22",
                      )}
                    >
                      <span className="truncate font-mono text-[11px] font-medium tabular-nums text-foreground">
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
                          aria-valuemax={round1(Math.max(0, seg.endSec - MIN_SPAN_SEC))}
                          aria-valuenow={round1(seg.startSec)}
                          onPointerDown={(e) =>
                            beginSplitHandleDrag(e, "primary", index, "start")
                          }
                          onPointerMove={moveSplitHandleDrag}
                          onPointerUp={endSplitHandleDrag}
                          onPointerCancel={endSplitHandleDrag}
                          onKeyDown={(e) =>
                            handleSplitHandleKey(e, "primary", index, "start")
                          }
                          style={{ left: `${leftPct}%` }}
                          className="group absolute inset-y-0.5 z-20 flex w-4 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none"
                        >
                          <span className="flex h-full w-2.5 items-center justify-center rounded-l-sm bg-[#087f68] text-white shadow-xs ring-ring transition-transform group-hover:scale-x-110 group-focus-visible:ring-2 dark:bg-[#5CE1C4] dark:text-[#09090b]">
                            <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                          </span>
                        </div>
                        <div
                          role="slider"
                          tabIndex={disabled ? -1 : 0}
                          aria-label={endHandleAria}
                          aria-valuemin={round1(seg.startSec + MIN_SPAN_SEC)}
                          aria-valuemax={round1(
                            splitCut.maxPrimarySourceSec ?? seg.endSec + 60,
                          )}
                          aria-valuenow={round1(seg.endSec)}
                          onPointerDown={(e) =>
                            beginSplitHandleDrag(e, "primary", index, "end")
                          }
                          onPointerMove={moveSplitHandleDrag}
                          onPointerUp={endSplitHandleDrag}
                          onPointerCancel={endSplitHandleDrag}
                          onKeyDown={(e) =>
                            handleSplitHandleKey(e, "primary", index, "end")
                          }
                          style={{ left: `${rightPct}%` }}
                          className="group absolute inset-y-0.5 z-20 flex w-4 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none"
                        >
                          <span className="flex h-full w-2.5 items-center justify-center rounded-r-sm bg-[#087f68] text-white shadow-xs ring-ring transition-transform group-hover:scale-x-110 group-focus-visible:ring-2 dark:bg-[#5CE1C4] dark:text-[#09090b]">
                            <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                )
              })
            : splitCut.secondarySegments.map((seg, index) => {
                const visStart = Math.max(0, seg.atStart + splitCut.syncOffsetSec)
                const visEnd = Math.min(totalOut, seg.atEnd + splitCut.syncOffsetSec)
                if (visEnd <= visStart + 1e-4) return null
                const leftPct = timelinePercent(visStart, 0, totalOut)
                const rightPct = timelinePercent(visEnd, 0, totalOut)
                const widthPct = Math.max(1, rightPct - leftPct)
                const durSec = Math.max(0, seg.atEnd - seg.atStart)
                const isSelected =
                  isTrackSelected && splitCut.selectedSegmentIndex === index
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
                const srcStart = Math.max(0, seg.sourceStartSec ?? 0)
                const srcEnd = seg.sourceEndSec ?? round1(srcStart + durSec)
                const clipsList = settings.splitScreen?.clips ?? []
                const clipOrder = clipsList.findIndex((c) => c.id === seg.clipId)
                const showClipTag = clipsList.length > 1 && clipOrder >= 0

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
                        splitCut.onSelectSegment("secondary", index)
                      }}
                      style={{
                        left: `${leftPct}%`,
                        width: `${widthPct}%`,
                      }}
                      className={cn(
                        "absolute inset-y-1 flex items-center justify-center gap-1 overflow-hidden rounded-sm border px-2 text-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        isSelected
                          ? "z-10 border-amber-700 bg-amber-500/22 ring-1 ring-amber-700 dark:border-amber-400 dark:bg-amber-400/25 dark:ring-amber-400"
                          : "border-amber-600/55 bg-amber-500/12 hover:bg-amber-500/18 dark:border-amber-400/55 dark:bg-amber-400/15 dark:hover:bg-amber-400/22",
                      )}
                    >
                      {showClipTag && (
                        <span
                          aria-hidden="true"
                          className="size-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: clipColor(seg.clipId) }}
                        />
                      )}
                      <span className="truncate font-mono text-[11px] font-medium tabular-nums text-foreground">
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
                          onPointerDown={(e) =>
                            beginSplitHandleDrag(e, "secondary", index, "start")
                          }
                          onPointerMove={moveSplitHandleDrag}
                          onPointerUp={endSplitHandleDrag}
                          onPointerCancel={endSplitHandleDrag}
                          onKeyDown={(e) =>
                            handleSplitHandleKey(e, "secondary", index, "start")
                          }
                          style={{ left: `${leftPct}%` }}
                          className="group absolute inset-y-0.5 z-20 flex w-4 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none"
                        >
                          <span className="flex h-full w-2.5 items-center justify-center rounded-l-sm bg-amber-700 text-white shadow-xs ring-ring transition-transform group-hover:scale-x-110 group-focus-visible:ring-2 dark:bg-amber-400 dark:text-[#09090b]">
                            <span className="h-3.5 w-0.5 rounded-full bg-current opacity-85" />
                          </span>
                        </div>
                        <div
                          role="slider"
                          tabIndex={disabled ? -1 : 0}
                          aria-label={endHandleAria}
                          aria-valuemin={round1(srcStart + MIN_SPAN_SEC)}
                          aria-valuemax={round1(
                            splitCut.maxSecondaryDurationByClipId?.[seg.clipId] ??
                              srcEnd + 60,
                          )}
                          aria-valuenow={round1(srcEnd)}
                          onPointerDown={(e) =>
                            beginSplitHandleDrag(e, "secondary", index, "end")
                          }
                          onPointerMove={moveSplitHandleDrag}
                          onPointerUp={endSplitHandleDrag}
                          onPointerCancel={endSplitHandleDrag}
                          onKeyDown={(e) =>
                            handleSplitHandleKey(e, "secondary", index, "end")
                          }
                          style={{ left: `${rightPct}%` }}
                          className="group absolute inset-y-0.5 z-20 flex w-4 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none"
                        >
                          <span className="flex h-full w-2.5 items-center justify-center rounded-r-sm bg-amber-700 text-white shadow-xs ring-ring transition-transform group-hover:scale-x-110 group-focus-visible:ring-2 dark:bg-amber-400 dark:text-[#09090b]">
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
      aria-label={t.clipEditorTrackVideo}
      className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      {/* Transport & Trim / Cut Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-1">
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
                  <Pause className="size-3.5" aria-hidden="true" />
                ) : (
                  <Play className="size-3.5" aria-hidden="true" />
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
                onClick={() => onStep(-0.5)}
                aria-label={t.clipEditorStepBack}
                className="size-11 sm:size-8"
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t.clipEditorStepBack}</TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                onClick={() => onStep(0.5)}
                aria-label={t.clipEditorStepForward}
                className="size-11 sm:size-8"
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t.clipEditorStepForward}</TooltipContent>
          </Tooltip>

          <div
            aria-hidden="true"
            className="mx-0.5 hidden h-4 w-px bg-border sm:block"
          />

          {splitCut ? (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || !splitCut.canSplit}
                    onClick={splitCut.onSplitAtPlayhead}
                    className="min-h-11 gap-1.5 px-2.5 text-xs sm:min-h-8 sm:px-2"
                  >
                    <Scissors className="size-3.5" aria-hidden="true" />
                    <span>{t.clipEditorCutSplit}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t.clipEditorCutSplitTooltip}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={disabled || !splitCut.canDelete}
                    onClick={splitCut.onDeleteSelected}
                    className="min-h-11 gap-1.5 px-2.5 text-xs sm:min-h-8 sm:px-2"
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                    <span>{t.clipEditorCutDelete}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t.clipEditorCutDeleteTooltip}
                </TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled || !splitCut.canUndo}
                    onClick={splitCut.onUndo}
                    aria-label={t.clipEditorCutUndo}
                    className="min-h-11 gap-1 px-2 text-xs sm:min-h-8"
                  >
                    <Undo2 className="size-3.5" aria-hidden="true" />
                    <span className="hidden md:inline">{t.clipEditorCutUndo}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t.clipEditorCutUndoTooltip}
                </TooltipContent>
              </Tooltip>

              {splitCut.hasCuts && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      onClick={splitCut.onResetCuts}
                      className="min-h-11 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground sm:min-h-8"
                    >
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      <span>{t.clipEditorCutReset}</span>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {t.clipEditorCutResetTooltip}
                  </TooltipContent>
                </Tooltip>
              )}
            </>
          ) : (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() => {
                      const next = round1(cursor)
                      onChangeTrim({ start: next })
                      onTrimCommit?.({ start: next, end: safeEnd })
                    }}
                    className="h-9 gap-1 px-2 text-xs sm:h-8"
                  >
                    <ArrowLeftToLine className="size-3.5" aria-hidden="true" />
                    <span>{t.clipEditorSetIn}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{t.clipEditorSetIn} (I)</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() => {
                      const next = round1(cursor)
                      onChangeTrim({ end: next })
                      onTrimCommit?.({ start: safeStart, end: next })
                    }}
                    className="h-9 gap-1 px-2 text-xs sm:h-8"
                  >
                    <ArrowRightToLine className="size-3.5" aria-hidden="true" />
                    <span>{t.clipEditorSetOut}</span>
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{t.clipEditorSetOut} (O)</TooltipContent>
              </Tooltip>
            </>
          )}
        </div>

        {/* Center Timecode Readout */}
        <div className="flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
          <div className="flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1">
            <span className="font-semibold text-foreground">
              {formatEditorTimecode(cursor)}
            </span>
            <span className="text-muted-foreground">/</span>
            <span className="text-muted-foreground">
              {formatEditorTimecode(maxTime)}
            </span>
          </div>
          <Badge
            variant={validTrim ? "secondary" : "destructive"}
            className="rounded-md font-mono text-[11px] font-medium tabular-nums"
          >
            {t.clipEditorClipLength} {clipDuration.toFixed(1)}s
            {outroSec > 0 ? ` + ${outroSec.toFixed(1)}s` : ""}
          </Badge>
        </div>

        {/* Precision Numeric In/Out or Selected Segment Start/End */}
        {splitCut ? (
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span
                className={cn(
                  "font-mono uppercase tracking-wider",
                  splitCut.selectedTrack === "primary"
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
                  commitSplitNumericEdge("start", startDraft)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur()
                  }
                }}
                className="h-11 w-[78px] px-2 font-mono text-xs tabular-nums sm:h-8"
              />
            </label>
            <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span
                className={cn(
                  "font-mono uppercase tracking-wider",
                  splitCut.selectedTrack === "primary"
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
                  commitSplitNumericEdge("end", endDraft)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur()
                  }
                }}
                className="h-11 w-[78px] px-2 font-mono text-xs tabular-nums sm:h-8"
              />
            </label>
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSeek(safeStart)}
                title={t.clipEditorJumpIn}
                className="font-mono uppercase tracking-wider hover:text-foreground"
              >
                {t.clipEditorInLabel}
              </button>
              <Input
                type="number"
                min="0"
                step="0.1"
                disabled={disabled}
                aria-label={t.clipEditorTrimStartHandle}
                value={Number.isFinite(settings.start) ? settings.start : ""}
                onChange={(e) => {
                  const val = e.target.valueAsNumber
                  latestTrimRef.current = { start: val, end: safeEnd }
                  onChangeTrim({ start: val })
                }}
                onBlur={() => onTrimCommit?.(latestTrimRef.current)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    onTrimCommit?.(latestTrimRef.current)
                  }
                }}
                className="h-8 w-[76px] px-2 font-mono text-xs tabular-nums"
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSeek(safeEnd)}
                title={t.clipEditorJumpOut}
                className="font-mono uppercase tracking-wider hover:text-foreground"
              >
                {t.clipEditorOutLabel}
              </button>
              <Input
                type="number"
                min="0"
                step="0.1"
                disabled={disabled}
                aria-label={t.clipEditorTrimEndHandle}
                value={Number.isFinite(settings.end) ? settings.end : ""}
                onChange={(e) => {
                  const val = e.target.valueAsNumber
                  latestTrimRef.current = { start: safeStart, end: val }
                  onChangeTrim({ end: val })
                }}
                onBlur={() => onTrimCommit?.(latestTrimRef.current)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    onTrimCommit?.(latestTrimRef.current)
                  }
                }}
                className="h-8 w-[76px] px-2 font-mono text-xs tabular-nums"
              />
            </label>
          </div>
        )}
      </div>

      {/* Multi-Track Lanes */}
      <div
        className={cn(
          "grid grid-cols-1",
          splitCut
            ? "sm:grid-cols-[164px_minmax(0,1fr)]"
            : "sm:grid-cols-[136px_minmax(0,1fr)]",
        )}
      >
        {/* Track Header Column (desktop/tablet) */}
        <div className="hidden select-none flex-col border-r border-border bg-muted/25 text-[11px] text-muted-foreground sm:flex">
          <div className="flex h-6 items-center border-b border-border/70 px-3 font-mono text-[10px] uppercase tracking-wider">
            {t.clipEditorPlayhead}
          </div>

          {splitCut ? (
            videoLaneOrder.map((track, idx) => {
              const pos = idx === 0 ? "top" : "bottom"
              const isPrimary = track === "primary"
              const isSelected = splitCut.selectedTrack === track
              const segCount = isPrimary
                ? splitCut.primarySegments.length
                : splitCut.secondarySegments.length
              return (
                <button
                  key={track}
                  type="button"
                  disabled={disabled}
                  aria-pressed={isSelected}
                  onClick={() => splitCut.onSelectSegment(track, 0)}
                  className={cn(
                    "flex h-11 items-center gap-1.5 border-b border-border/60 px-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    isSelected
                      ? "bg-muted/70 font-medium text-foreground"
                      : "hover:bg-muted/50 hover:text-foreground",
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      isPrimary
                        ? "bg-[#087f68] dark:bg-[#5CE1C4]"
                        : "bg-amber-700 dark:bg-amber-400",
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {getLaneLabel(track, pos)}
                  </span>
                  {segCount > 1 && (
                    <span className="shrink-0 rounded bg-background px-1 font-mono text-[10px] tabular-nums text-muted-foreground ring-1 ring-border">
                      {segCount}
                    </span>
                  )}
                </button>
              )
            })
          ) : (
            <div className="flex h-10 items-center gap-1.5 border-b border-border/60 px-3 font-medium text-foreground">
              <Scissors className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">{t.clipEditorTrackVideo}</span>
            </div>
          )}

          {showOverlayTracks && (
            <>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSelectTab("text")}
                className="flex h-8 items-center gap-1.5 border-b border-border/60 px-3 text-left transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                <Subtitles className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{t.clipEditorTrackText}</span>
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onSelectTab("brand")}
                className="flex h-8 items-center gap-1.5 px-3 text-left transition-colors hover:bg-muted/60 hover:text-foreground"
              >
                <Stamp className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate">{t.clipEditorTrackOverlays}</span>
              </button>
            </>
          )}
        </div>

        {/* Interactive Timeline Canvas */}
        <div
          ref={laneRef}
          className="relative min-w-0 select-none bg-background/60"
        >
          {/* Ruler */}
          <div
            role="slider"
            tabIndex={disabled ? -1 : 0}
            aria-label={t.clipEditorPlayhead}
            aria-valuemin={round1(minTime)}
            aria-valuemax={round1(maxTime)}
            aria-valuenow={round1(cursor)}
            onPointerDown={(e) => beginDrag(e, "playhead")}
            onPointerMove={moveDrag}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onKeyDown={(e) => {
              if (disabled) return
              if (e.key === "ArrowLeft") {
                e.preventDefault()
                onStep(e.shiftKey ? -2 : -0.5)
              } else if (e.key === "ArrowRight") {
                e.preventDefault()
                onStep(e.shiftKey ? 2 : 0.5)
              }
            }}
            className="relative flex h-6 cursor-ew-resize items-end border-b border-border/70 px-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            {rulerTicks.map((tick, index) => (
              <span
                key={tick.fraction}
                className={cn(
                  "pointer-events-none absolute bottom-1 font-mono text-[10px] tabular-nums text-muted-foreground",
                  index === 0
                    ? "left-1.5"
                    : index === rulerTicks.length - 1
                      ? "right-1.5"
                      : "-translate-x-1/2",
                )}
                style={
                  index > 0 && index < rulerTicks.length - 1
                    ? { left: `${tick.fraction * 100}%` }
                    : undefined
                }
              >
                {formatEditorTimecode(tick.time)}
              </span>
            ))}
          </div>

          {/* Video Track(s) */}
          {splitCut ? (
            videoLaneOrder.map((track, idx) =>
              renderSplitVideoLane(track, idx === 0 ? "top" : "bottom"),
            )
          ) : (
            <div
              onPointerDown={(e) => beginDrag(e, "playhead")}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              className="relative h-10 border-b border-border/60 bg-muted/40"
            >
              {/* Dimmed pre-In region */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 bg-black/35 dark:bg-black/55"
                style={{ width: `${startPct}%` }}
              />
              {/* Dimmed post-Out region */}
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 bg-black/35 dark:bg-black/55"
                style={{ width: `${Math.max(0, 100 - endPct)}%` }}
              />
              {/* Active Clip Segment */}
              <div
                className={cn(
                  "absolute inset-y-1 flex items-center justify-center overflow-hidden rounded-sm border",
                  validTrim
                    ? "border-foreground/35 bg-primary/15 dark:border-[#5CE1C4]/65 dark:bg-[#5CE1C4]/15"
                    : "border-destructive bg-destructive/20",
                )}
                style={{
                  left: `${startPct}%`,
                  width: `${Math.max(0.5, endPct - startPct)}%`,
                }}
              >
                <span className="truncate px-3 font-mono text-[11px] font-medium tabular-nums text-foreground">
                  {clipDuration.toFixed(1)}s
                </span>
              </div>

              {/* Left Trim Handle (In) */}
              <div
                role="slider"
                tabIndex={disabled ? -1 : 0}
                aria-label={t.clipEditorTrimStartHandle}
                aria-valuemin={round1(minTime)}
                aria-valuemax={round1(Math.max(minTime, safeEnd - MIN_SPAN_SEC))}
                aria-valuenow={round1(safeStart)}
                onPointerDown={(e) => beginDrag(e, "start")}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onKeyDown={(e) => handleKeyAdjust(e, "start")}
                style={{ left: `${startPct}%` }}
                className="group absolute inset-y-0.5 z-20 flex w-4 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none"
              >
                <span className="flex h-full w-2.5 items-center justify-center rounded-l-sm bg-foreground text-background shadow-xs ring-ring transition-transform group-hover:scale-x-110 group-focus-visible:ring-2 dark:bg-[#5CE1C4] dark:text-[#09090b]">
                  <span className="h-3.5 w-0.5 rounded-full bg-current opacity-75" />
                </span>
              </div>

              {/* Right Trim Handle (Out) */}
              <div
                role="slider"
                tabIndex={disabled ? -1 : 0}
                aria-label={t.clipEditorTrimEndHandle}
                aria-valuemin={round1(safeStart + MIN_SPAN_SEC)}
                aria-valuemax={round1(maxTime)}
                aria-valuenow={round1(safeEnd)}
                onPointerDown={(e) => beginDrag(e, "end")}
                onPointerMove={moveDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onKeyDown={(e) => handleKeyAdjust(e, "end")}
                style={{ left: `${endPct}%` }}
                className="group absolute inset-y-0.5 z-20 flex w-4 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center focus-visible:outline-none"
              >
                <span className="flex h-full w-2.5 items-center justify-center rounded-r-sm bg-foreground text-background shadow-xs ring-ring transition-transform group-hover:scale-x-110 group-focus-visible:ring-2 dark:bg-[#5CE1C4] dark:text-[#09090b]">
                  <span className="h-3.5 w-0.5 rounded-full bg-current opacity-75" />
                </span>
              </div>
            </div>
          )}

          {showOverlayTracks && (
            <>
              {/* Track T1: Hook & Captions */}
              <div className="relative h-8 border-b border-border/60">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onSelectTab("text")}
                  style={{
                    left: `${startPct}%`,
                    width: `${Math.max(2, endPct - startPct)}%`,
                  }}
                  className={cn(
                    "absolute inset-y-1 flex items-center gap-1.5 overflow-hidden rounded-sm border px-2 text-left text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    settings.hookBanner || settings.captions
                      ? "border-border bg-secondary text-secondary-foreground hover:border-foreground/40"
                      : "border-dashed border-border/80 bg-transparent text-muted-foreground hover:border-foreground/30",
                  )}
                >
                  {settings.hookBanner && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded bg-background px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground ring-1 ring-border">
                      <Sparkles className="size-2.5" aria-hidden="true" />
                      Hook
                    </span>
                  )}
                  {settings.captions && (
                    <span className="truncate font-medium">
                      {t.clipEditorShowCaptions}
                    </span>
                  )}
                  {!settings.hookBanner && !settings.captions && (
                    <span className="truncate text-[10px] opacity-75">
                      {t.clipEditorTabText}
                    </span>
                  )}
                </button>
              </div>

              {/* Track FX: Brand & Outro */}
              <div className="relative h-8">
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => onSelectTab("brand")}
                  style={{
                    left: `${startPct}%`,
                    width: `${Math.max(2, endPct - startPct)}%`,
                  }}
                  className={cn(
                    "absolute inset-y-1 flex items-center gap-1.5 overflow-hidden rounded-sm border px-2 text-left text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    hasWatermark || hasSourceWatermark
                      ? "border-border bg-secondary/80 text-secondary-foreground hover:border-foreground/40"
                      : "border-dashed border-border/80 bg-transparent text-muted-foreground hover:border-foreground/30",
                  )}
                >
                  {hasWatermark && (
                    <span className="shrink-0 rounded bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground ring-1 ring-border">
                      WM
                    </span>
                  )}
                  {hasSourceWatermark && (
                    <span className="shrink-0 rounded bg-background px-1.5 py-0.5 font-mono text-[10px] text-foreground ring-1 ring-border">
                      SRC
                    </span>
                  )}
                  {!hasWatermark && !hasSourceWatermark && (
                    <span className="truncate text-[10px] opacity-75">
                      {t.clipEditorTabBrand}
                    </span>
                  )}
                </button>
                {outroSec > 0 && (
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => onSelectTab("brand")}
                    style={{
                      left: `${Math.min(endPct, 88)}%`,
                      width: `${Math.max(6, Math.min(100 - Math.min(endPct, 88), 12))}%`,
                    }}
                    className="absolute inset-y-1 flex items-center justify-center overflow-hidden rounded-sm border border-border bg-primary/10 px-1.5 font-mono text-[10px] font-medium tabular-nums text-foreground hover:border-foreground/40"
                  >
                    <span className="truncate">+{outroSec.toFixed(1)}s</span>
                  </button>
                )}
              </div>
            </>
          )}

          {/* Playhead Needle */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 z-30 w-px bg-[#087f68] dark:bg-[#5CE1C4]"
            style={{ left: `${playheadPct}%` }}
          >
            <span className="absolute -left-[5px] top-0 block h-2.5 w-[11px] rounded-b-sm bg-[#087f68] dark:bg-[#5CE1C4]" />
          </div>
        </div>
      </div>

      {/* Subtle shortcut footer (desktop only) */}
      <div className="hidden items-center justify-between border-t border-border/70 bg-muted/20 px-3 py-1 text-[11px] text-muted-foreground lg:flex">
        <span>{t.clipEditorPreviewNote}</span>
        <span className="font-mono text-[10px] tracking-wide">
          {splitCut ? t.clipEditorShortcutsHintSplit : t.clipEditorShortcutsHint}
        </span>
      </div>
    </section>
  )
}
