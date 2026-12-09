import { useEffect, useRef, useState } from "react"
import { Eye, EyeOff, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useSplitText } from "@/components/media-source-picker"
import {
  normalizeCaptionEditText,
  type ProjectedCaptionInstance,
} from "@/lib/editor-nle"
import { CAPTION_EDIT_MAX_CHARS } from "@/lib/editor-nle-types"

const round2 = (n: number) => Math.round(n * 100) / 100

export function EditorCaptionPopover({
  instance,
  minOutSec,
  maxOutSec,
  disabled = false,
  onApply,
  onToggleHidden,
  onClose,
}: {
  instance: ProjectedCaptionInstance
  minOutSec: number
  maxOutSec: number
  disabled?: boolean
  onApply: (patch: { text: string; outStartSec: number; outEndSec: number }) => void
  onToggleHidden: (hidden: boolean) => void
  onClose: () => void
}) {
  const nt = useSplitText()
  const [text, setText] = useState(instance.text)
  const [startStr, setStartStr] = useState(() => String(round2(instance.outStartSec)))
  const [endStr, setEndStr] = useState(() => String(round2(instance.outEndSec)))
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    setText(instance.text)
    setStartStr(String(round2(instance.outStartSec)))
    setEndStr(String(round2(instance.outEndSec)))
    setError(null)
  }, [instance.instanceId, instance.text, instance.outStartSec, instance.outEndSec])

  useEffect(() => {
    inputRef.current?.focus()
  }, [instance.instanceId])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [onClose])

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const normalized = normalizeCaptionEditText(text)
    if (!normalized) {
      setError(nt.nleCaptionEmptyError)
      return
    }
    const nextStart = Number(startStr)
    const nextEnd = Number(endStr)
    if (
      !Number.isFinite(nextStart) ||
      !Number.isFinite(nextEnd) ||
      nextEnd <= nextStart + 0.033 ||
      nextStart < minOutSec - 0.02 ||
      nextEnd > maxOutSec + 0.02
    ) {
      setError(nt.nleCaptionRangeError)
      return
    }
    setError(null)
    onApply({
      text: normalized,
      outStartSec: Math.max(minOutSec, Math.min(maxOutSec, nextStart)),
      outEndSec: Math.max(minOutSec, Math.min(maxOutSec, nextEnd)),
    })
  }

  return (
    <form
      onSubmit={handleSubmit}
      aria-label={nt.nleCaptionEditorTitle}
      className="flex flex-col gap-3 border-t border-border bg-card px-3 py-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">
          {nt.nleCaptionEditorTitle}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onClose}
          aria-label={nt.close}
          className="size-11 sm:size-7 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" aria-hidden="true" />
        </Button>
      </div>

      {!instance.covered && (
        <p role="alert" className="text-xs text-destructive">
          {nt.nleCaptionUncoveredNotice}
        </p>
      )}

      <div className="grid gap-2.5 sm:grid-cols-[minmax(0,1fr)_92px_92px]">
        <div className="space-y-1">
          <Label htmlFor="nle-caption-text" className="text-[11px] text-muted-foreground">
            {nt.nleCaptionTextLabel}
          </Label>
          <Input
            ref={inputRef}
            id="nle-caption-text"
            type="text"
            maxLength={CAPTION_EDIT_MAX_CHARS}
            disabled={disabled || !instance.covered}
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              if (error) setError(null)
            }}
            className="h-11 text-xs sm:h-8"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="nle-caption-start" className="text-[11px] text-muted-foreground">
            {nt.nleCaptionStartLabel}
          </Label>
          <Input
            id="nle-caption-start"
            type="number"
            inputMode="decimal"
            step="0.05"
            min={round2(minOutSec)}
            max={round2(maxOutSec)}
            disabled={disabled || !instance.covered}
            value={startStr}
            onChange={(e) => {
              setStartStr(e.target.value)
              if (error) setError(null)
            }}
            className="h-11 font-mono text-xs tabular-nums sm:h-8"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="nle-caption-end" className="text-[11px] text-muted-foreground">
            {nt.nleCaptionEndLabel}
          </Label>
          <Input
            id="nle-caption-end"
            type="number"
            inputMode="decimal"
            step="0.05"
            min={round2(minOutSec)}
            max={round2(maxOutSec)}
            disabled={disabled || !instance.covered}
            value={endStr}
            onChange={(e) => {
              setEndStr(e.target.value)
              if (error) setError(null)
            }}
            className="h-11 font-mono text-xs tabular-nums sm:h-8"
          />
        </div>
      </div>

      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || !instance.covered}
          onClick={() => onToggleHidden(!instance.hidden)}
          className="min-h-11 gap-1.5 text-xs sm:min-h-8"
        >
          {instance.hidden ? (
            <>
              <Eye className="size-3.5" aria-hidden="true" />
              {nt.nleCaptionRestore}
            </>
          ) : (
            <>
              <EyeOff className="size-3.5" aria-hidden="true" />
              {nt.nleCaptionHide}
            </>
          )}
        </Button>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            className="min-h-11 text-xs sm:min-h-8"
          >
            {nt.nleCaptionCancel}
          </Button>
          <Button
            type="submit"
            size="sm"
            disabled={disabled || !instance.covered}
            className="min-h-11 text-xs sm:min-h-8"
          >
            {nt.nleCaptionApply}
          </Button>
        </div>
      </div>
    </form>
  )
}
