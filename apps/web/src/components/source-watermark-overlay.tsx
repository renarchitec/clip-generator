import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react"
import { SourcePlatformIcon } from "@/components/source-platform-icon"
import { useT } from "@/lib/i18n"
import type { SourceWatermarkConfig, SourceWatermarkPlatform } from "@/lib/source-watermark"

type Props = {
  config: SourceWatermarkConfig
  text: string
  platform?: SourceWatermarkPlatform | null
  isPlaceholder?: boolean
  frameWidthPx: number
  frameHeightPx: number
  onChange: (next: SourceWatermarkConfig) => void
}

const CENTER_SNAP_THRESHOLD = 0.014

function clampFrac(value: number, min: number, max: number): number {
  const safeMin = Math.min(min, max)
  const safeMax = Math.max(min, max)
  return Math.round(Math.min(safeMax, Math.max(safeMin, value)) * 10000) / 10000
}

export function SourceWatermarkOverlay({
  config,
  text,
  platform = null,
  isPlaceholder = false,
  frameWidthPx,
  frameHeightPx,
  onChange,
}: Props) {
  const t = useT()
  const buttonRef = useRef<HTMLButtonElement>(null)
  const drag = useRef<{ pointerId: number; offsetX: number; offsetY: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [snappedX, setSnappedX] = useState(false)

  if (!text || frameWidthPx <= 0 || frameHeightPx <= 0) return null

  const shortSide = Math.min(frameWidthPx, frameHeightPx)
  const scaleRatio = shortSide / 1080
  const fontPx = Math.max(7.5, config.fontSize * scaleRatio)
  const isPill = config.style !== "text_shadow"
  const hasIcon = Boolean(platform)
  const padX = isPill ? Math.max(4, fontPx * 0.65) : Math.max(2, fontPx * 0.25)
  const padLeft = isPill && hasIcon ? Math.max(3, padX * 0.78) : padX
  const padY = isPill ? Math.max(2, fontPx * 0.36) : Math.max(1.5, fontPx * 0.22)
  const iconPx = Math.max(9, fontPx * 1.15)
  const iconGap = Math.max(2.5, fontPx * 0.36)
  const iconTone = config.style === "pill_light" ? "dark" : "light"
  const iconShadow =
    config.style === "text_shadow"
      ? `drop-shadow(0 ${Math.max(1, fontPx * 0.08)}px ${Math.max(2, fontPx * 0.18)}px rgba(0, 0, 0, 0.85))`
      : undefined

  const badgeStyle: CSSProperties =
    config.style === "pill_light"
      ? {
          backgroundColor: "rgba(255, 255, 255, 0.90)",
          color: "#09090b",
          border: "1px solid rgba(9, 9, 11, 0.12)",
          borderRadius: 9999,
          padding: `${padY}px ${padX}px ${padY}px ${padLeft}px`,
        }
      : config.style === "pill_dark"
        ? {
            backgroundColor: "rgba(9, 9, 11, 0.74)",
            color: "#ffffff",
            border: "1px solid rgba(255, 255, 255, 0.16)",
            borderRadius: 9999,
            padding: `${padY}px ${padX}px ${padY}px ${padLeft}px`,
          }
        : {
            backgroundColor: "transparent",
            color: "#ffffff",
            padding: `${padY}px ${padX}px`,
            textShadow: `0 ${Math.max(1, fontPx * 0.08)}px ${Math.max(2, fontPx * 0.22)}px rgba(0, 0, 0, 0.92), 0 0 ${Math.max(3, fontPx * 0.35)}px rgba(0, 0, 0, 0.65)`,
          }

  const getBoundsMargin = (frameBounds: DOMRect) => {
    const el = buttonRef.current
    if (!el || frameBounds.width <= 0 || frameBounds.height <= 0) {
      return { halfW: 0.04, halfH: 0.03 }
    }
    const rect = el.getBoundingClientRect()
    return {
      halfW: Math.min(0.45, Math.max(0.02, rect.width / (2 * frameBounds.width))),
      halfH: Math.min(0.45, Math.max(0.02, rect.height / (2 * frameBounds.height))),
    }
  }

  const commitPosition = (nextX: number, nextY: number, frameBounds?: DOMRect) => {
    const bounds = frameBounds ?? buttonRef.current?.parentElement?.getBoundingClientRect()
    const { halfW, halfH } = bounds ? getBoundsMargin(bounds) : { halfW: 0.04, halfH: 0.03 }
    onChange({
      ...config,
      x: clampFrac(nextX, halfW, 1 - halfW),
      y: clampFrac(nextY, halfH, 1 - halfH),
    })
  }

  const handlePointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    const parent = event.currentTarget.parentElement
    if (!parent) return
    event.preventDefault()
    event.stopPropagation()
    const bounds = parent.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) return
    drag.current = {
      pointerId: event.pointerId,
      offsetX: (event.clientX - bounds.left) / bounds.width - config.x,
      offsetY: (event.clientY - bounds.top) / bounds.height - config.y,
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
    setSnappedX(Math.abs(config.x - 0.5) <= CENTER_SNAP_THRESHOLD)
  }

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return
    const parent = event.currentTarget.parentElement
    if (!parent) return
    const bounds = parent.getBoundingClientRect()
    if (bounds.width <= 0 || bounds.height <= 0) return
    const rawX = (event.clientX - bounds.left) / bounds.width - drag.current.offsetX
    const rawY = (event.clientY - bounds.top) / bounds.height - drag.current.offsetY
    const snap = Math.abs(rawX - 0.5) <= CENTER_SNAP_THRESHOLD
    setSnappedX(snap)
    commitPosition(snap ? 0.5 : rawX, rawY, bounds)
  }

  const handlePointerEnd = (event: PointerEvent<HTMLButtonElement>) => {
    if (!drag.current || drag.current.pointerId !== event.pointerId) return
    drag.current = null
    setDragging(false)
    setSnappedX(false)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? 0.05 : 0.01
    const delta: Record<string, [number, number]> = {
      ArrowLeft: [-step, 0],
      ArrowRight: [step, 0],
      ArrowUp: [0, -step],
      ArrowDown: [0, step],
    }
    const move = delta[event.key]
    if (!move) return
    event.preventDefault()
    commitPosition(config.x + move[0], config.y + move[1])
  }

  return (
    <>
      {dragging && snappedX && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-1/2 z-[11] w-px -translate-x-1/2 bg-accent/80"
        />
      )}
      <button
        ref={buttonRef}
        type="button"
        data-testid="source-watermark-overlay"
        aria-label={`${t.sourceWatermark}: ${text}. ${t.sourceWatermarkDragHint}`}
        title={t.sourceWatermarkDragHint}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onKeyDown={handleKeyDown}
        className={`pointer-events-auto absolute z-[12] max-w-[90%] -translate-x-1/2 -translate-y-1/2 touch-none rounded-full outline-none transition-shadow focus-visible:ring-2 focus-visible:ring-accent/90 ${
          dragging
            ? "cursor-grabbing ring-2 ring-accent/90"
            : "cursor-grab hover:ring-2 hover:ring-accent/80"
        }`}
        style={{
          left: `${config.x * 100}%`,
          top: `${config.y * 100}%`,
        }}
      >
        <span
          className={`inline-flex max-w-full items-center whitespace-nowrap font-bold leading-tight tracking-tight ${
            isPlaceholder ? "italic" : ""
          }`}
          style={{
            ...badgeStyle,
            gap: hasIcon ? `${iconGap}px` : undefined,
            fontFamily: '"Plus Jakarta Sans", sans-serif',
            fontSize: `${fontPx}px`,
            opacity: config.opacity,
          }}
        >
          {platform && (
            <SourcePlatformIcon
              platform={platform}
              tone={iconTone}
              className="shrink-0"
              style={{ width: `${iconPx}px`, height: `${iconPx}px`, filter: iconShadow }}
            />
          )}
          <span className="min-w-0 truncate">{text}</span>
        </span>
      </button>
    </>
  )
}
