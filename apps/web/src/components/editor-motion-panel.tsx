import { useEffect, useState } from "react"
import { CircleAlert, LoaderCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Slider } from "@/components/ui/slider"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { useSplitText } from "@/components/media-source-picker"
import {
  MOTION_DEFAULT_EASING,
  MOTION_DEFAULT_INTENSITY,
  MOTION_INTENSITY_MAX,
  MOTION_INTENSITY_MIN,
  MOTION_MIN_FRAMES,
  MOTION_PRESETS,
  TIMELINE_FPS,
  type EditorCompositionPreview,
  type MotionEasing,
  type MotionPreset,
  type MotionSegment,
} from "@/lib/editor-nle-types"
import { cn } from "@/lib/utils"

const round2 = (n: number) => Math.round(n * 100) / 100

export function EditorMotionPanel({
  selectedMotion,
  defaultRange,
  totalDurationSec,
  compositionPreview,
  needsCompositionPreview,
  disabled = false,
  onSaveMotion,
  onRemoveMotion,
}: {
  selectedMotion: MotionSegment | null
  defaultRange: { startSec: number; endSec: number } | null
  totalDurationSec: number
  compositionPreview?: EditorCompositionPreview | null
  needsCompositionPreview?: boolean
  disabled?: boolean
  onSaveMotion: (next: MotionSegment) => boolean
  onRemoveMotion: (id: string) => void
}) {
  const nt = useSplitText()

  const activePreset: MotionPreset | "none" = selectedMotion?.preset ?? "none"
  const activeIntensity = selectedMotion?.intensity ?? MOTION_DEFAULT_INTENSITY
  const activeEasing: MotionEasing = selectedMotion?.easing ?? MOTION_DEFAULT_EASING
  const activeStart = selectedMotion?.startSec ?? defaultRange?.startSec ?? 0
  const activeEnd = selectedMotion?.endSec ?? defaultRange?.endSec ?? totalDurationSec

  const [startStr, setStartStr] = useState(() => String(round2(activeStart)))
  const [endStr, setEndStr] = useState(() => String(round2(activeEnd)))
  const [localIntensity, setLocalIntensity] = useState(activeIntensity)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setStartStr(String(round2(activeStart)))
    setEndStr(String(round2(activeEnd)))
    setLocalIntensity(activeIntensity)
    setError(null)
  }, [activeStart, activeEnd, activeIntensity, selectedMotion?.id])

  const presetLabel = (preset: MotionPreset | "none"): string => {
    switch (preset) {
      case "none":
        return nt.nleMotionNone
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

  const commitPatch = (
    preset: MotionPreset | "none",
    intensity: number,
    easing: MotionEasing,
    rawStart: number,
    rawEnd: number,
  ) => {
    if (preset === "none") {
      if (selectedMotion) onRemoveMotion(selectedMotion.id)
      setError(null)
      return
    }
    const id = selectedMotion?.id ?? `m_${Date.now().toString(36)}`
    const snappedStart = Math.max(0, Math.round(rawStart * TIMELINE_FPS) / TIMELINE_FPS)
    const snappedEnd = Math.min(totalDurationSec, Math.round(rawEnd * TIMELINE_FPS) / TIMELINE_FPS)
    const ok = onSaveMotion({
      id,
      preset,
      intensity: Math.min(MOTION_INTENSITY_MAX, Math.max(MOTION_INTENSITY_MIN, intensity)),
      easing,
      startSec: snappedStart,
      endSec: snappedEnd,
    })
    setError(ok ? null : nt.nleMotionOverlapError)
  }

  const hasTarget = Boolean(selectedMotion || defaultRange)

  return (
    <div
      aria-label={nt.nleMotionInspectorTitle}
      className="flex flex-col gap-3 border-t border-border bg-card px-3 py-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {nt.nleMotionInspectorTitle}
        </span>

        {needsCompositionPreview && compositionPreview?.status === "preparing" && (
          <span
            role="status"
            className="inline-flex items-center gap-1.5 rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
          >
            <LoaderCircle
              aria-hidden="true"
              className="size-3 animate-spin motion-reduce:animate-none"
            />
            {nt.nleCompositionPreparing}
          </span>
        )}
        {needsCompositionPreview &&
          (compositionPreview?.status === "failed" ||
            compositionPreview?.status === "unavailable") && (
            <span
              role="status"
              className="inline-flex items-center gap-1.5 rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
            >
              <CircleAlert aria-hidden="true" className="size-3 text-amber-600 dark:text-amber-400" />
              {nt.nleCompositionUnavailable}
            </span>
          )}
      </div>

      {!hasTarget ? (
        <p className="text-xs text-muted-foreground">{nt.nleMotionSelectHint}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={nt.nleMotionPresetLabel}>
            {(["none", ...MOTION_PRESETS] as const).map((preset) => {
              const selected = activePreset === preset
              return (
                <Button
                  key={preset}
                  type="button"
                  size="sm"
                  variant={selected ? "default" : "outline"}
                  aria-pressed={selected}
                  disabled={disabled}
                  onClick={() =>
                    commitPatch(
                      preset,
                      localIntensity,
                      activeEasing,
                      Number(startStr) || activeStart,
                      Number(endStr) || activeEnd,
                    )
                  }
                  className={cn(
                    "min-h-11 px-2.5 text-xs sm:min-h-8",
                    selected &&
                      "border-[#087f68] bg-[#087f68] text-white hover:bg-[#087f68]/90 dark:border-[#5CE1C4] dark:bg-[#5CE1C4] dark:text-[#09090b] dark:hover:bg-[#5CE1C4]/90",
                  )}
                >
                  {presetLabel(preset)}
                </Button>
              )
            })}
          </div>

          {activePreset !== "none" && (
            <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto] sm:items-end">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">{nt.nleMotionIntensity}</span>
                  <span className="font-mono tabular-nums text-foreground">
                    {Math.round(localIntensity * 100)}%
                  </span>
                </div>
                <Slider
                  aria-label={nt.nleMotionIntensity}
                  min={Math.round(MOTION_INTENSITY_MIN * 100)}
                  max={Math.round(MOTION_INTENSITY_MAX * 100)}
                  step={1}
                  disabled={disabled}
                  value={[Math.round(localIntensity * 100)]}
                  onValueChange={([pct]) => setLocalIntensity(pct / 100)}
                  onValueCommit={([pct]) =>
                    commitPatch(
                      activePreset,
                      pct / 100,
                      activeEasing,
                      Number(startStr) || activeStart,
                      Number(endStr) || activeEnd,
                    )
                  }
                />
              </div>

              <div className="space-y-1">
                <span className="block text-[11px] text-muted-foreground">
                  {nt.nleMotionEasing}
                </span>
                <ToggleGroup
                  type="single"
                  value={activeEasing}
                  onValueChange={(val) => {
                    if (val !== "linear" && val !== "ease_in_out") return
                    commitPatch(
                      activePreset,
                      localIntensity,
                      val,
                      Number(startStr) || activeStart,
                      Number(endStr) || activeEnd,
                    )
                  }}
                  aria-label={nt.nleMotionEasing}
                  className="rounded-md border border-border bg-background p-0.5"
                >
                  <ToggleGroupItem
                    value="ease_in_out"
                    size="sm"
                    disabled={disabled}
                    className="min-h-11 px-2.5 text-xs sm:min-h-7"
                  >
                    {nt.nleMotionEaseInOut}
                  </ToggleGroupItem>
                  <ToggleGroupItem
                    value="linear"
                    size="sm"
                    disabled={disabled}
                    className="min-h-11 px-2.5 text-xs sm:min-h-7"
                  >
                    {nt.nleMotionLinear}
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>

              <div className="flex items-end gap-2">
                <div className="space-y-1">
                  <Label htmlFor="nle-motion-start" className="text-[11px] text-muted-foreground">
                    {nt.nleMotionStartLabel}
                  </Label>
                  <Input
                    id="nle-motion-start"
                    type="number"
                    inputMode="decimal"
                    step="0.1"
                    min={0}
                    max={round2(Math.max(0, totalDurationSec - MOTION_MIN_FRAMES / TIMELINE_FPS))}
                    disabled={disabled}
                    value={startStr}
                    onChange={(e) => setStartStr(e.target.value)}
                    onBlur={() =>
                      commitPatch(
                        activePreset,
                        localIntensity,
                        activeEasing,
                        Number(startStr),
                        Number(endStr),
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur()
                    }}
                    className="h-11 w-[84px] font-mono text-xs tabular-nums sm:h-8"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="nle-motion-end" className="text-[11px] text-muted-foreground">
                    {nt.nleMotionEndLabel}
                  </Label>
                  <Input
                    id="nle-motion-end"
                    type="number"
                    inputMode="decimal"
                    step="0.1"
                    min={round2(MOTION_MIN_FRAMES / TIMELINE_FPS)}
                    max={round2(totalDurationSec)}
                    disabled={disabled}
                    value={endStr}
                    onChange={(e) => setEndStr(e.target.value)}
                    onBlur={() =>
                      commitPatch(
                        activePreset,
                        localIntensity,
                        activeEasing,
                        Number(startStr),
                        Number(endStr),
                      )
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") e.currentTarget.blur()
                    }}
                    className="h-11 w-[84px] font-mono text-xs tabular-nums sm:h-8"
                  />
                </div>
              </div>
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </>
      )}
    </div>
  )
}
