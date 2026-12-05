import { useEffect, useId, useState } from "react"
import { RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Slider } from "@/components/ui/slider"
import { useSplitText } from "@/components/media-source-picker"
import { useLanguage } from "@/lib/i18n"
import {
  SPLIT_SYNC_OFFSET_MAX,
  SPLIT_SYNC_OFFSET_MIN,
  clampSplitSyncOffset,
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
}: {
  value: number
  onChange: (next: number) => void
  compact?: boolean
  disabled?: boolean
  className?: string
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
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
        <legend className="text-xs font-medium text-foreground">
          {st.syncOffset}
        </legend>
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
