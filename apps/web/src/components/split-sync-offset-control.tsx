import { useEffect, useId, useState } from "react"
import { Repeat, RotateCcw } from "lucide-react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { useSplitText } from "@/components/media-source-picker"
import { useLanguage } from "@/lib/i18n"
import {
  SPLIT_SYNC_OFFSET_MAX,
  SPLIT_SYNC_OFFSET_MIN,
  clampSplitSyncOffset,
  clipColor,
  type SplitScreenClipSource,
  type SplitScreenSegment,
} from "@/lib/split-screen"
import { cn } from "@/lib/utils"

const SLIDER_MIN = -30
const SLIDER_MAX = 30
const NUDGE_STEPS = [-1, -0.5, -0.1, 0.1, 0.5, 1] as const

function formatSeconds(value: number, language: string): string {
  const fixed = value.toFixed(2)
  return language === "id" ? fixed.replace(".", ",") : fixed
}

export function formatSplitSyncReadout(
  offset: number,
  st: ReturnType<typeof useSplitText>,
  language: string,
): string {
  const safe = clampSplitSyncOffset(offset)
  if (safe === 0) return st.syncInSync
  if (safe > 0) return st.syncLater.replace("{sec}", formatSeconds(safe, language))
  return st.syncEarlier.replace("{sec}", formatSeconds(safe, language))
}

function formatInputDraft(value: number): string {
  if (value === 0) return "0"
  return String(value)
}

export function SplitSyncOffsetControl({
  value,
  onChange,
  compact = false,
  disabled = false,
  className,
  loopSecondary = false,
  onLoopChange,
  loopDisabled = false,
}: {
  value: number
  onChange: (next: number) => void
  compact?: boolean
  disabled?: boolean
  className?: string
  loopSecondary?: boolean
  onLoopChange?: (next: boolean) => void
  loopDisabled?: boolean
}) {
  const st = useSplitText()
  const { language } = useLanguage()
  const inputId = useId()
  const safeValue = clampSplitSyncOffset(value)
  const [draft, setDraft] = useState(() => formatInputDraft(safeValue))
  const [editing, setEditing] = useState(false)

  useEffect(() => {
    if (!editing) {
      setDraft(formatInputDraft(safeValue))
    }
  }, [editing, safeValue])

  const commit = (next: number) => {
    onChange(clampSplitSyncOffset(next))
  }

  const nudge = (delta: number) => {
    commit(safeValue + delta)
  }

  const readout = formatSplitSyncReadout(safeValue, st, language)
  const sliderValue = Math.max(SLIDER_MIN, Math.min(SLIDER_MAX, safeValue))
  const isShifted = safeValue !== 0

  return (
    <fieldset
      disabled={disabled}
      className={cn(
        "min-w-0 space-y-2.5",
        compact && "rounded-lg border border-border bg-secondary/25 p-2.5",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <legend className="text-xs font-medium text-foreground">
          {st.syncOffset}
        </legend>
        <div className="flex items-center gap-1.5">
          {onLoopChange && (
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  data-testid="split-loop-secondary"
                  aria-label={st.loopSecondary}
                  aria-pressed={loopSecondary}
                  disabled={disabled || loopDisabled}
                  onClick={() => onLoopChange(!loopSecondary)}
                  className={cn(
                    "inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 sm:size-8",
                    loopSecondary
                      ? "border-[#087f68] bg-[#087f68]/12 text-[#087f68] hover:bg-[#087f68]/20 dark:border-[#5CE1C4] dark:text-[#5CE1C4] dark:hover:bg-[#5CE1C4]/15"
                      : "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  <Repeat aria-hidden="true" className="size-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent>{st.loopSecondaryHint}</TooltipContent>
            </Tooltip>
          )}
          <span
            data-testid="split-sync-readout"
            className={cn(
              "font-mono text-xs tabular-nums",
              isShifted
                ? "font-medium text-[#087f68] dark:text-[#5CE1C4]"
                : "text-muted-foreground",
            )}
          >
            {readout}
          </span>
        </div>
      </div>

      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {st.syncOffsetHint}
      </p>

      {!compact && (
        <div className="space-y-1.5 pt-0.5">
          <Slider
            aria-label={st.syncOffsetRange}
            min={SLIDER_MIN}
            max={SLIDER_MAX}
            step={0.05}
            disabled={disabled}
            value={[sliderValue]}
            onValueChange={([next]) => commit(next)}
          />
          <div
            aria-hidden="true"
            className="flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground"
          >
            <span>-30s</span>
            <span>0s</span>
            <span>+30s</span>
          </div>
        </div>
      )}

      <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-7 sm:gap-1">
        {NUDGE_STEPS.slice(0, 3).map((step) => (
          <Button
            key={step}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => nudge(step)}
            className="min-h-11 px-1.5 font-mono text-xs tabular-nums sm:min-h-8 sm:px-1 sm:text-[11px]"
          >
            {step}s
          </Button>
        ))}

        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={disabled || !isShifted}
          aria-label={st.syncReset}
          onClick={() => commit(0)}
          className="min-h-11 gap-1 px-1.5 text-xs sm:min-h-8 sm:px-1 sm:text-[11px]"
        >
          <RotateCcw aria-hidden="true" className="size-3 shrink-0" />
          <span className="truncate">{st.syncReset}</span>
        </Button>

        {NUDGE_STEPS.slice(3).map((step) => (
          <Button
            key={step}
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => nudge(step)}
            className="min-h-11 px-1.5 font-mono text-xs tabular-nums sm:min-h-8 sm:px-1 sm:text-[11px]"
          >
            +{step}s
          </Button>
        ))}
      </div>

      <div className="flex items-center justify-between gap-2 pt-0.5">
        <label
          htmlFor={inputId}
          className="text-xs text-muted-foreground"
        >
          {st.syncOffsetInputLabel}
        </label>
        <Input
          id={inputId}
          type="number"
          inputMode="decimal"
          min={SPLIT_SYNC_OFFSET_MIN}
          max={SPLIT_SYNC_OFFSET_MAX}
          step="0.05"
          disabled={disabled}
          value={draft}
          onFocus={() => setEditing(true)}
          onBlur={() => {
            setEditing(false)
            const parsed = Number(draft)
            if (draft.trim() === "" || !Number.isFinite(parsed)) {
              setDraft(formatInputDraft(safeValue))
            } else {
              const clamped = clampSplitSyncOffset(parsed)
              commit(clamped)
              setDraft(formatInputDraft(clamped))
            }
          }}
          onChange={(e) => {
            const raw = e.target.value
            setDraft(raw)
            if (raw.trim() === "" || raw === "-" || raw === "." || raw === "-.") return
            const parsed = Number(raw)
            if (Number.isFinite(parsed)) commit(parsed)
          }}
          className="h-11 w-28 text-right font-mono text-xs tabular-nums sm:h-8"
        />
      </div>
    </fieldset>
  )
}

export function SplitSegmentClipControl({
  clips,
  segment,
  segmentIndex,
  disabled = false,
  onChangeClipId,
}: {
  clips: SplitScreenClipSource[]
  segment: SplitScreenSegment
  segmentIndex: number
  disabled?: boolean
  onChangeClipId: (clipId: string) => void
}) {
  const st = useSplitText()
  const selectId = useId()
  if (clips.length <= 1) return null
  const labelOf = (clip: SplitScreenClipSource, idx: number) =>
    clip.label.trim() ? `#${idx + 1} · ${clip.label.trim()}` : `#${idx + 1} · ${st.broll}`

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <label htmlFor={selectId} className="text-xs font-medium text-foreground">
          {st.segmentClip}
        </label>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          #{segmentIndex + 1} · {segment.atStart.toFixed(1)}s–{segment.atEnd.toFixed(1)}s
        </span>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        {st.segmentClipHint}
      </p>
      <Select
        value={segment.clipId}
        disabled={disabled}
        onValueChange={onChangeClipId}
      >
        <SelectTrigger
          id={selectId}
          data-testid="split-segment-clip-select"
          aria-label={`${st.segmentClip} #${segmentIndex + 1}`}
          className="h-11 w-full text-xs sm:h-9"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {clips.map((clip, idx) => (
            <SelectItem key={clip.id} value={clip.id}>
              <span className="inline-flex min-w-0 items-center gap-2">
                <span
                  aria-hidden="true"
                  className="size-2 shrink-0 rounded-full"
                  style={{ backgroundColor: clipColor(clip.id) }}
                />
                <span className="truncate">{labelOf(clip, idx)}</span>
              </span>
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
