import { useCallback, useEffect, useRef, useState } from "react"
import { AlignVerticalJustifyCenter, PanelBottom, PanelTop, RotateCcw } from "lucide-react"
import { HOOK_OVERLAY_POSITIONS, isHookOverlayPosition, type HookOverlayPosition } from "@clipper/shared"
import { Button } from "@/components/ui/button"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useT } from "@/lib/i18n"
import {
  clampMs,
  ENTRANCE_MS,
  HOOK_PREVIEW_MS,
  hookMotionPresets,
  resolveHookMotion,
  type HookMotionPair,
  type HookMotionPreset,
} from "@/lib/hook-motion"
import {
  DEFAULT_HOOK_OVERLAY_DURATION,
  hookPreviewDurationMs,
  LEGACY_HOOK_DISPLAY_MODE,
  resolveLiveOverlayMotion,
  type HookDisplayMode,
  type HookOverlayDuration,
} from "@/lib/engagement"

function parsePreset(value: string): HookMotionPreset {
  return hookMotionPresets.find((preset) => preset === value) ?? "none"
}


function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

export function useHookMotion(
  pair: HookMotionPair,
  visible: boolean,
  onChange: (next: HookMotionPair) => void,
  mediaMs?: number,
  options?: {
    displayMode?: HookDisplayMode
    overlayDuration?: HookOverlayDuration
  },
) {
  const displayMode: HookDisplayMode = options?.displayMode ?? LEGACY_HOOK_DISPLAY_MODE
  const overlayDuration: HookOverlayDuration = options?.overlayDuration ?? DEFAULT_HOOK_OVERLAY_DURATION
  const maxMs = hookPreviewDurationMs(displayMode, overlayDuration)
  const clampWindow = useCallback((ms: number) => Math.max(0, Math.min(maxMs, ms)), [maxMs])

  const [replayMs, setReplayMs] = useState(0)
  const [overrideMs, setOverrideMs] = useState<number | null>(null)
  const [replaying, setReplaying] = useState(false)
  const [replayToken, setReplayToken] = useState(0)
  const [reduced, setReduced] = useState(reducedMotion)
  const raf = useRef<number | null>(null)

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)")
    const sync = () => setReduced(query.matches)
    query.addEventListener("change", sync)
    return () => query.removeEventListener("change", sync)
  }, [])

  const stopReplay = useCallback(() => {
    if (raf.current !== null) cancelAnimationFrame(raf.current)
    raf.current = null
    setReplaying(false)
  }, [])

  useEffect(() => {
    if (!visible || !replaying) return
    if (reduced) {
      setReplayMs(displayMode === "live_overlay" ? Math.min(ENTRANCE_MS, maxMs) : maxMs)
      setReplaying(false)
      return
    }
    const start = performance.now() - replayMs
    const tick = (now: number) => {
      const ms = clampWindow(now - start)
      setReplayMs(ms)
      if (ms < maxMs) raf.current = requestAnimationFrame(tick)
      else {
        raf.current = null
        setReplaying(false)
        setOverrideMs(maxMs)
      }
    }
    raf.current = requestAnimationFrame(tick)
    return () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current)
      raf.current = null
    }
  }, [visible, replaying, replayToken, reduced, displayMode, maxMs, clampWindow]) // replayMs is read only when a replay starts

  useEffect(() => {
    if (!visible) {
      stopReplay()
      setOverrideMs(null)
    }
  }, [visible, stopReplay])

  useEffect(() => {
    if (mediaMs === undefined) return
    setOverrideMs(null)
    setReplaying(false)
    if (raf.current !== null) cancelAnimationFrame(raf.current)
    raf.current = null
  }, [mediaMs])

  const defaultStaticMs = displayMode === "live_overlay" ? Math.min(ENTRANCE_MS, maxMs) : HOOK_PREVIEW_MS / 2
  const effectiveMs = replaying
    ? replayMs
    : overrideMs !== null
      ? overrideMs
      : mediaMs !== undefined
        ? displayMode === "live_overlay"
          ? Math.max(0, mediaMs)
          : clampMs(mediaMs)
        : defaultStaticMs

  const liveResolved =
    visible && displayMode === "live_overlay"
      ? resolveLiveOverlayMotion(pair, effectiveMs, overlayDuration, reduced)
      : null
  const style = visible
    ? displayMode === "live_overlay"
      ? liveResolved?.motion
      : !reduced
        ? resolveHookMotion(pair, effectiveMs)
        : undefined
    : undefined
  const overlayVisible = visible ? (displayMode === "live_overlay" ? Boolean(liveResolved?.visible) : true) : false

  const choose = useCallback(
    (side: keyof HookMotionPair, value: HookMotionPreset) => {
      onChange({ ...pair, [side]: parsePreset(value) })
    },
    [onChange, pair],
  )

  const replay = useCallback(() => {
    stopReplay()
    setOverrideMs(null)
    setReplayMs(0)
    setReplaying(true)
    setReplayToken((value) => value + 1)
  }, [stopReplay])

  const seek = useCallback(
    (ms: number) => {
      stopReplay()
      const next = clampWindow(ms)
      setReplayMs(next)
      setOverrideMs(next)
    },
    [stopReplay, clampWindow],
  )

  return { pair, style, overlayVisible, ms: effectiveMs, maxMs, replaying, choose, replay, seek }
}

type HookMotionControlsProps = {
  motion: ReturnType<typeof useHookMotion>
  show: () => void
  hint?: string
}

const hookPositionIcons = { top: PanelTop, middle: AlignVerticalJustifyCenter, bottom: PanelBottom }

export function HookOverlayPositionControl({
  value,
  onChange,
  center,
  overlapsCaptions,
}: {
  value: HookOverlayPosition
  onChange: (value: HookOverlayPosition) => void
  center?: number
  overlapsCaptions: boolean
}) {
  const t = useT()
  const hint = value === "bottom" && center !== undefined && center <= 0.5
    ? t.hookOverlayBottomRaised : overlapsCaptions ? t.hookOverlayCaptionOverlap : ""
  return (
    <div className="space-y-1.5">
      <span className="block text-xs font-medium text-foreground">{t.hookOverlayPositionLabel}</span>
      <ToggleGroup
        aria-label={t.hookOverlayPositionLabel}
        type="single"
        value={value}
        onValueChange={(next) => { if (isHookOverlayPosition(next)) onChange(next) }}
        spacing={1}
        className="grid w-full grid-cols-3 rounded-lg border border-border bg-background p-0.5"
      >
        {HOOK_OVERLAY_POSITIONS.map((position) => {
          const Icon = hookPositionIcons[position]
          const label = t.hookOverlayPositions[position]
          return (
            <Tooltip key={position}>
              <TooltipTrigger asChild>
                <ToggleGroupItem
                  value={position}
                  aria-label={label}
                  size="sm"
                  className="min-h-[44px] cursor-pointer rounded-md aria-checked:bg-accent aria-checked:text-accent-foreground sm:min-h-8"
                >
                  <Icon aria-hidden="true" />
                </ToggleGroupItem>
              </TooltipTrigger>
              <TooltipContent>{label}</TooltipContent>
            </Tooltip>
          )
        })}
      </ToggleGroup>
      <p role="status" className={hint ? "text-xs text-foreground" : "sr-only"}>{hint}</p>
    </div>
  )
}

export function HookMotionControls({ motion, show, hint }: HookMotionControlsProps) {
  const t = useT()
  const names = t.hookMotionNames as Record<HookMotionPreset, string>

  return (
    <fieldset className="space-y-2 rounded-md border border-border/70 bg-background/50 p-2.5">
      <legend className="px-1 text-[11px] font-medium text-foreground">{t.hookMotion}</legend>
      <div className="grid grid-cols-2 gap-2">
        {(["entrance", "exit"] as const).map((side) => (
          <label key={side} className="block min-w-0 space-y-1">
            <span className="block text-[11px] font-medium text-muted-foreground">{t[side]}</span>
            <select
              value={motion.pair[side]}
              onChange={(event) => {
                show()
                motion.choose(side, parsePreset(event.target.value))
              }}
              className="min-h-11 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
            >
              {hookMotionPresets.map((preset) => (
                <option key={preset} value={preset}>
                  {names[preset] ?? preset}
                </option>
              ))}
            </select>
          </label>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0 gap-1.5 px-2.5 text-xs"
          onClick={() => {
            show()
            motion.replay()
          }}
        >
          <RotateCcw aria-hidden="true" className="size-3.5" />
          {t.hookReplay}
        </Button>
        <label className="flex min-w-0 flex-1 items-center gap-2">
          <span className="sr-only">{t.hookSeek}</span>
          <input
            aria-label={t.hookSeek}
            type="range"
            min={0}
            max={motion.maxMs}
            step={10}
            value={Math.min(motion.maxMs, Math.round(motion.ms))}
            onChange={(event) => {
              show()
              motion.seek(Number(event.target.value))
            }}
            className="h-11 min-w-0 flex-1 accent-foreground"
          />
        </label>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">{hint ?? t.hookMotionHint}</p>
    </fieldset>
  )
}
