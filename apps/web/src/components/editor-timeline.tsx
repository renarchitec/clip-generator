import { useRef, type KeyboardEvent, type PointerEvent } from "react"
import {
  ArrowLeftToLine,
  ArrowRightToLine,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  Scissors,
  Sparkles,
  Stamp,
  Subtitles,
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
import { cn } from "@/lib/utils"
import { normalizeWatermarkSettingsList } from "@/lib/watermark"

export type InspectorTab = "framing" | "text" | "brand"

type Props = {
  settings: Settings
  offset: number
  duration: number
  cursor: number
  playing: boolean
  disabled?: boolean
  validTrim: boolean
  onTogglePlay: () => void
  onSeek: (absoluteSec: number) => void
  onStep: (deltaSec: number) => void
  onChangeTrim: (patch: { start?: number; end?: number }) => void
  onSelectTab: (tab: InspectorTab) => void
}

const MIN_SPAN_SEC = 0.2
const round1 = (n: number) => Math.round(n * 10) / 10

export function EditorTimeline({
  settings,
  offset,
  duration,
  cursor,
  playing,
  disabled,
  validTrim,
  onTogglePlay,
  onSeek,
  onStep,
  onChangeTrim,
  onSelectTab,
}: Props) {
  const t = useT()
  const laneRef = useRef<HTMLDivElement>(null)
  const dragModeRef = useRef<"playhead" | "start" | "end" | null>(null)

  const minTime = offset
  const maxTime = Math.max(
    offset + duration,
    Number.isFinite(settings.end) ? settings.end : offset,
    Number.isFinite(settings.start) ? settings.start + 1 : offset + 1,
    offset + 1,
  )

  const safeStart = Number.isFinite(settings.start) ? settings.start : minTime
  const safeEnd = Number.isFinite(settings.end) ? settings.end : maxTime
  const clipDuration = Math.max(0, safeEnd - safeStart)

  const startPct = timelinePercent(safeStart, minTime, maxTime)
  const endPct = timelinePercent(safeEnd, minTime, maxTime)
  const playheadPct = timelinePercent(cursor, minTime, maxTime)

  const outroSec = settings.outro?.durationSec ?? 0
  const watermarkCount = normalizeWatermarkSettingsList(settings.watermark).length
  const hasWatermark = watermarkCount > 0
  const hasSourceWatermark = Boolean(settings.sourceWatermark)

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
      onChangeTrim({ start: Math.max(0, clamped) })
      onSeek(Math.max(0, clamped))
      return
    }
    const clamped = round1(Math.max(time, safeStart + MIN_SPAN_SEC))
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
    if (dragModeRef.current) {
      dragModeRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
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
      onChangeTrim({ start: next })
      onSeek(next)
    } else {
      const next = round1(
        Math.min(maxTime, Math.max(safeEnd + delta, safeStart + MIN_SPAN_SEC)),
      )
      onChangeTrim({ end: next })
      onSeek(next)
    }
  }

  const rulerTicks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => ({
    fraction,
    time: minTime + (maxTime - minTime) * fraction,
  }))

  return (
    <section
      aria-label={t.clipEditorTrackVideo}
      className="flex shrink-0 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      {/* Transport & Trim Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="secondary"
                size="icon-sm"
                disabled={disabled}
                onClick={onTogglePlay}
                aria-label={playing ? t.clipEditorPause : t.clipEditorPlay}
                className="size-9 sm:size-8"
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
                className="size-9 sm:size-8"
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
                className="size-9 sm:size-8"
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t.clipEditorStepForward}</TooltipContent>
          </Tooltip>

          <div
            aria-hidden="true"
            className="mx-1 hidden h-4 w-px bg-border sm:block"
          />

          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={() => onChangeTrim({ start: round1(cursor) })}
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
                onClick={() => onChangeTrim({ end: round1(cursor) })}
                className="h-9 gap-1 px-2 text-xs sm:h-8"
              >
                <ArrowRightToLine className="size-3.5" aria-hidden="true" />
                <span>{t.clipEditorSetOut}</span>
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{t.clipEditorSetOut} (O)</TooltipContent>
          </Tooltip>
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

        {/* Precision Numeric In / Out */}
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
              onChange={(e) => onChangeTrim({ start: e.target.valueAsNumber })}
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
              onChange={(e) => onChangeTrim({ end: e.target.valueAsNumber })}
              className="h-8 w-[76px] px-2 font-mono text-xs tabular-nums"
            />
          </label>
        </div>
      </div>

      {/* Multi-Track Lanes */}
      <div className="grid grid-cols-1 sm:grid-cols-[136px_minmax(0,1fr)]">
        {/* Track Header Column (desktop/tablet) */}
        <div className="hidden select-none flex-col border-r border-border bg-muted/25 text-[11px] text-muted-foreground sm:flex">
          <div className="flex h-6 items-center border-b border-border/70 px-3 font-mono text-[10px] uppercase tracking-wider">
            {t.clipEditorPlayhead}
          </div>
          <div className="flex h-10 items-center gap-1.5 border-b border-border/60 px-3 font-medium text-foreground">
            <Scissors className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate">{t.clipEditorTrackVideo}</span>
          </div>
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

          {/* Track V1: Video & Trim Handles */}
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
          {t.clipEditorShortcutsHint}
        </span>
      </div>
    </section>
  )
}
