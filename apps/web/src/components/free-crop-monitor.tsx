import { useRef, useState, type PointerEvent, type ReactNode } from "react"
import { ArrowDownRight, Pause, Play, RotateCcw } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import type { AspectRatio } from "@/lib/api"
import { DEFAULT_FREE_CROP, freeCropWindow, MAX_FREE_CROP_SCALE, type FreeCrop } from "@/lib/free-crop"
import { formatFrameTime, type FramePreviewState } from "@/lib/frame-preview"
import { useT } from "@/lib/i18n"

type Props = {
  src: string
  aspectRatio: AspectRatio
  crop?: FreeCrop | null
  onChange?: (crop: FreeCrop) => void
  onError?: () => void
  sourceAction?: ReactNode
  overlay?: ReactNode
}

function FreeCropMonitor({ src, aspectRatio, crop, onChange, onError, sourceAction, overlay }: Props) {
  const t = useT()
  const mediaRef = useRef<HTMLVideoElement>(null)
  const planeRef = useRef<HTMLDivElement>(null)
  const [sourceRatio, setSourceRatio] = useState(0)
  const [playing, setPlaying] = useState(false)
  const drag = useRef<{ id: number; x: number; y: number; crop: FreeCrop } | null>(null)
  const [w, h] = aspectRatio.split(":").map(Number)
  const outputRatio = w / h
  const value = crop ?? DEFAULT_FREE_CROP
  const rect = freeCropWindow(value, sourceRatio || outputRatio, outputRatio)
  const update = (next: FreeCrop) => {
    const { centerX, centerY, scale } = freeCropWindow(next, sourceRatio, outputRatio)
    onChange?.({ centerX, centerY, scale })
  }
  const pointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || !sourceRatio) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, crop: rect }
  }
  const pointerMove = (event: PointerEvent<HTMLButtonElement>, resize: boolean) => {
    const bounds = planeRef.current?.getBoundingClientRect()
    const start = drag.current
    if (!bounds?.width || !bounds.height || start?.id !== event.pointerId) return
    const dx = (event.clientX - start.x) / bounds.width
    const dy = (event.clientY - start.y) / bounds.height
    if (resize) {
      const initial = freeCropWindow(start.crop, sourceRatio, outputRatio)
      const relativeDelta = dx / initial.width + dy / initial.height
      update({ ...start.crop, scale: start.crop.scale / Math.max(0.01, 1 + relativeDelta) })
    } else {
      update({ ...start.crop, centerX: start.crop.centerX + dx, centerY: start.crop.centerY + dy })
    }
  }
  const togglePlayback = () => {
    const video = mediaRef.current
    if (!video) return
    if (video.paused) void video.play().catch(() => {})
    else video.pause()
  }
  const cropStyle = {
    left: `${100 * (rect.centerX - rect.width / 2)}%`,
    top: `${100 * (rect.centerY - rect.height / 2)}%`,
    width: `${100 * rect.width}%`,
    height: `${100 * rect.height}%`,
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      <div className="flex min-h-0 flex-1 items-center justify-center bg-black [container-type:size]">
        <div
          ref={planeRef}
          className="relative"
          style={{ aspectRatio: sourceRatio || 16 / 9, width: `min(100cqw, ${(sourceRatio || 16 / 9) * 100}cqh)` }}
        >
          <video
            ref={mediaRef}
            src={src}
            muted
            loop
            playsInline
            preload="auto"
            aria-label={t.sourceMonitor}
            className="absolute inset-0 size-full object-contain"
            onLoadedMetadata={({ currentTarget }) => {
              if (currentTarget.videoHeight) setSourceRatio(currentTarget.videoWidth / currentTarget.videoHeight)
            }}
            onResize={({ currentTarget }) => {
              if (currentTarget.videoHeight) setSourceRatio(currentTarget.videoWidth / currentTarget.videoHeight)
            }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onError={onError}
          />
          {sourceRatio > 0 && (
            <>
              <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
                <div style={cropStyle} className="absolute border-2 border-white shadow-[0_0_0_200vmax_rgb(0_0_0/0.6),inset_0_0_0_1px_rgb(0_0_0/0.7)]" />
              </div>
              {onChange && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    aria-label={t.freeCropPan}
                    style={cropStyle}
                    className="absolute touch-none cursor-grab rounded-none bg-transparent p-0 transition-none hover:bg-transparent active:cursor-grabbing focus-visible:ring-inset focus-visible:ring-white"
                    onPointerDown={pointerDown}
                    onPointerMove={(event) => pointerMove(event, false)}
                    onLostPointerCapture={() => { drag.current = null }}
                    onKeyDown={(event) => {
                      const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
                      const direction = directions[event.key]
                      if (!direction) return
                      event.preventDefault()
                      const step = event.shiftKey ? 0.05 : 0.01
                      update({ ...rect, centerX: rect.centerX + direction[0] * step, centerY: rect.centerY + direction[1] * step })
                    }}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    tabIndex={-1}
                    aria-label={t.freeCropZoom}
                    style={{ left: `${100 * (rect.centerX + rect.width / 2)}%`, top: `${100 * (rect.centerY + rect.height / 2)}%` }}
                    className="absolute z-20 size-7 -translate-x-1/2 -translate-y-1/2 touch-none cursor-nwse-resize rounded-none bg-transparent p-0 transition-none hover:bg-transparent pointer-coarse:size-11"
                    onPointerDown={pointerDown}
                    onPointerMove={(event) => pointerMove(event, true)}
                    onLostPointerCapture={() => { drag.current = null }}
                  ><ArrowDownRight aria-hidden="true" className="size-5 rounded-full bg-black p-0.5 text-white outline outline-white" /></Button>
                </>
              )}
              {overlay && <div className="pointer-events-none absolute z-10" style={cropStyle}>{overlay}</div>}
            </>
          )}
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border bg-card px-2 py-1">
        <Button type="button" size="icon" variant="ghost" aria-label={playing ? t.freeCropPause : t.freeCropPlay} disabled={!sourceRatio} onClick={togglePlayback} className="size-11">
          {playing ? <Pause /> : <Play />}
        </Button>
        {onChange && (
          <>
            <label id="free-crop-zoom-label" className="text-xs font-medium">{t.freeCropZoom}</label>
            <Slider
              value={[rect.scale]}
              min={1}
              max={MAX_FREE_CROP_SCALE}
              step={0.1}
              disabled={!sourceRatio}
              aria-labelledby="free-crop-zoom-label"
              onValueChange={([scale]) => update({ ...rect, scale })}
              className="min-h-11 min-w-16 flex-1 [&_[data-slot=slider-thumb]]:size-5 [&_[data-slot=slider-track]]:bg-muted-foreground/40"
            />
            <span className="w-10 text-end font-mono text-xs tabular-nums">{rect.scale.toFixed(1)}×</span>
            <Button type="button" size="icon" variant="ghost" aria-label={t.freeCropReset} title={t.freeCropReset} onClick={() => onChange(DEFAULT_FREE_CROP)} className="size-11">
              <RotateCcw />
            </Button>
          </>
        )}
        {sourceAction}
      </div>
    </div>
  )
}

export function FreeCropSource({
  src, preview, blocked, busy, aspectRatio, crop, onChange, overlay,
}: Omit<Props, "src" | "onError" | "sourceAction"> & { src?: string; preview: FramePreviewState; blocked?: boolean; busy?: boolean }) {
  const t = useT()
  const error = preview.errorKind && (
    <p role="alert" className="text-sm text-destructive">
      {preview.errorKind === "busy" ? t.frameBusy : t.freeCropSourceError}
    </p>
  )
  const video = preview.video
  const url = src || video?.url
  if (url) {
    const nextTime = preview.parsedSec
    const loadAnotherTime = video && onChange && nextTime !== null && video.atSec !== nextTime
    return (
      <FreeCropMonitor key={url} src={url} aspectRatio={aspectRatio} crop={crop} onChange={onChange} overlay={overlay}
        onError={() => { if (video) preview.markImageBroken(video.id) }}
        sourceAction={<>
          {loadAnotherTime && (
            <Button type="button" size="sm" variant="outline" disabled={blocked || busy || preview.running} onClick={preview.render}>
              {preview.running ? t.freeCropLoading : t.freeCropLoadAt.replace("{time}", formatFrameTime(nextTime))}
            </Button>
          )}
          {error}
        </>}
      />
    )
  }
  return (
    <div className="grid h-full w-full place-content-center justify-items-center gap-2 rounded-lg border border-border px-3 text-center">
      {blocked || !preview.hasUrl ? (
        <p className="text-sm text-muted-foreground">{blocked ? t.freeCropSourceUnavailable : t.frameNeedUrl}</p>
      ) : (
        <>
          <Button type="button" variant="outline" disabled={preview.running || busy} onClick={preview.render}>
            {preview.running ? t.freeCropLoading : t.freeCropLoadSource}
          </Button>
          {error}
        </>
      )}
    </div>
  )
}
