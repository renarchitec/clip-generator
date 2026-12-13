import { useRef, useState, type PointerEvent, type ReactNode, type RefObject } from "react"
import { ArrowDownRight, Crop, Layers, Move, Pause, Play, RotateCcw, Tv } from "lucide-react"
import {
  FreeCropLayerStrip,
  LayeredFreeCropBoxOverlay,
  LayeredFreeCropCanvas,
} from "@/components/editor-crop-preview"
import { Button } from "@/components/ui/button"
import { Slider } from "@/components/ui/slider"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { AspectRatio } from "@/lib/api"
import {
  buildFreeCropPreset,
  createAddedFreeCropLayer,
  DEFAULT_FREE_CROP,
  freeCropWindow,
  isLayeredFreeCrop,
  MAX_FREE_CROP_SCALE,
  outputDimensionsForAspect,
  reorderFreeCropLayers,
  seedInitialFreeCropLayer,
  type FreeCrop,
  type FreeCropLayer,
  type FreeCropPreset,
  type LayeredFreeCrop,
  type LegacyFreeCrop,
} from "@/lib/free-crop"
import { formatFrameTime, type FramePreviewState } from "@/lib/frame-preview"
import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"

type Props = {
  src: string
  aspectRatio: AspectRatio
  targetWidth?: number
  targetHeight?: number
  sourceWidth?: number
  sourceHeight?: number
  crop?: FreeCrop | null
  onChange?: (crop: FreeCrop) => void
  onExitLayered?: () => void
  onError?: () => void
  sourceAction?: ReactNode
  overlay?: ReactNode
  renderOutput?: LayeredOutputRenderer
  onSourceLoad?: (ratio: number) => void
}

type LayeredOutputRenderer = (primaryPanel: ReactNode, mediaSrc: string | undefined) => ReactNode

function FreeCropMonitor({
  src,
  aspectRatio,
  targetWidth,
  targetHeight,
  sourceWidth,
  sourceHeight,
  crop,
  onChange,
  onExitLayered,
  onError,
  sourceAction,
  overlay,
  renderOutput,
  onSourceLoad,
}: Props) {
  const t = useT()
  const mediaRef = useRef<HTMLVideoElement>(null)
  const planeRef = useRef<HTMLDivElement>(null)
  const [sourceRatio, setSourceRatio] = useState(0)
  const [playing, setPlaying] = useState(false)
  const drag = useRef<{ id: number; x: number; y: number; crop: LegacyFreeCrop } | null>(null)

  const defaultDims = outputDimensionsForAspect(aspectRatio)
  const outW = targetWidth ?? defaultDims.width
  const outH = targetHeight ?? defaultDims.height
  const outputRatio = outW / Math.max(1, outH)

  const readSourceRatio = ({ videoWidth, videoHeight }: HTMLVideoElement) => {
    if (!videoHeight) return
    const ratio = videoWidth / videoHeight
    setSourceRatio(ratio)
    onSourceLoad?.(ratio)
  }

  const togglePlayback = () => {
    const video = mediaRef.current
    if (!video) return
    if (video.paused) void video.play().catch(() => {})
    else video.pause()
  }

  if (isLayeredFreeCrop(crop)) {
    return (
      <LayeredFreeCropEditor
        mediaRef={mediaRef}
        mediaSrc={src}
        sourceRatio={sourceRatio}
        crop={crop}
        targetWidth={outW}
        targetHeight={outH}
        sourceWidth={sourceWidth}
        sourceHeight={sourceHeight}
        outputAspectRatio={aspectRatio}
        onChange={onChange}
        onExitLayered={onExitLayered ?? (() => onChange?.(DEFAULT_FREE_CROP))}
        overlay={overlay}
        renderOutput={renderOutput}
        video={
          <video
            ref={mediaRef}
            src={src}
            muted
            loop
            playsInline
            preload="auto"
            aria-label={t.sourceMonitor}
            className="size-full object-contain"
            onLoadedMetadata={({ currentTarget }) => readSourceRatio(currentTarget)}
            onResize={({ currentTarget }) => readSourceRatio(currentTarget)}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onError={onError}
          />
        }
        footer={
          <>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              aria-label={playing ? t.freeCropPause : t.freeCropPlay}
              disabled={!sourceRatio}
              onClick={togglePlayback}
              className="size-11 sm:size-9"
            >
              {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </Button>
            <span className="font-mono text-xs tabular-nums text-muted-foreground">
              {t.freeCanvasLayersSummary.replace("{count}", String(crop.layers.length))}
            </span>
            {sourceAction}
          </>
        }
      />
    )
  }

  const value: LegacyFreeCrop = crop ?? DEFAULT_FREE_CROP
  const rect = freeCropWindow(value, sourceRatio || outputRatio, outputRatio)
  const update = (next: LegacyFreeCrop) => {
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
  const enterLayeredCanvas = () => {
    if (!onChange) return
    const layer1 = seedInitialFreeCropLayer({
      legacyCrop: value,
      sourceRatio: sourceRatio || outputRatio,
      targetWidth: outW,
      targetHeight: outH,
    })
    const layer2 = createAddedFreeCropLayer([layer1], sourceRatio || outputRatio, outW, outH)
    onChange({ layers: layer2 ? [layer1, layer2] : [layer1] })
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
            onLoadedMetadata={({ currentTarget }) => readSourceRatio(currentTarget)}
            onResize={({ currentTarget }) => readSourceRatio(currentTarget)}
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
          {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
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
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant="outline"
                  data-testid="free-crop-enter-canvas"
                  aria-label={t.freeCanvasEnable}
                  disabled={!sourceRatio}
                  onClick={enterLayeredCanvas}
                  className="size-11"
                >
                  <Layers aria-hidden="true" className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t.freeCanvasEnable}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button type="button" size="icon" variant="ghost" aria-label={t.freeCropReset} onClick={() => onChange(DEFAULT_FREE_CROP)} className="size-11">
                  <RotateCcw aria-hidden="true" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="top">{t.freeCropReset}</TooltipContent>
            </Tooltip>
          </>
        )}
        {sourceAction}
      </div>
    </div>
  )
}

/**
 * Layered Free Canvas editor: one decoded primary <video> powers the source cropper and the
 * composited output canvas. Drags commit once on pointer up; presets and z-order commit directly.
 */
export function LayeredFreeCropEditor({
  mediaRef,
  mediaSrc,
  sourceRatio,
  crop,
  targetWidth,
  targetHeight,
  sourceWidth,
  sourceHeight,
  outputAspectRatio,
  onChange,
  onExitLayered,
  overlay,
  renderOutput,
  video,
  footer,
  disabled,
  notice,
}: {
  mediaRef: RefObject<HTMLVideoElement | null>
  mediaSrc?: string
  sourceRatio: number
  crop: LayeredFreeCrop
  targetWidth: number
  targetHeight: number
  sourceWidth?: number
  sourceHeight?: number
  outputAspectRatio: AspectRatio
  onChange?: (crop: FreeCrop) => void
  onExitLayered?: () => void
  overlay?: ReactNode
  renderOutput?: LayeredOutputRenderer
  /** The single decoded primary <video>, rendered inside the source pane. */
  video: ReactNode
  footer?: ReactNode
  disabled?: boolean
  /** Shown over the source pane when interactive edits are unavailable (missing raw source). */
  notice?: ReactNode
}) {
  const t = useT()
  const exitTriggerRef = useRef<HTMLButtonElement>(null)
  const [activeLayerIdx, setActiveLayerIdx] = useState(crop.layers.length > 1 ? 1 : 0)
  const [mobileView, setMobileView] = useState<"source" | "output">("source")
  const [editOutputHandles, setEditOutputHandles] = useState(false)
  const [draftLayers, setDraftLayers] = useState<FreeCropLayer[] | null>(null)
  const { width: frameWidth, height: frameHeight } = outputDimensionsForAspect(outputAspectRatio)
  const outputRatio = frameWidth / frameHeight
  const layers = crop.layers
  const safeIdx = Math.min(activeLayerIdx, Math.max(0, layers.length - 1))
  const displayLayers = draftLayers ?? layers
  const ready = sourceRatio > 0 && !disabled
  const editable = Boolean(onChange) && ready

  const commitLayers = (next: FreeCropLayer[], nextActiveIdx?: number) => {
    setDraftLayers(null)
    if (nextActiveIdx !== undefined) {
      setActiveLayerIdx(Math.max(0, Math.min(next.length - 1, nextActiveIdx)))
    }
    onChange?.({ layers: next })
  }

  const primaryPanel = (
    <div className="absolute inset-0">
      <LayeredFreeCropCanvas
        video={mediaRef}
        mediaSrc={mediaSrc}
        layers={displayLayers}
        targetWidth={targetWidth}
        targetHeight={targetHeight}
        sourceWidth={sourceWidth}
        sourceHeight={sourceHeight}
        ariaLabel={t.freeCanvasOutputView}
      />
      {sourceRatio > 0 && (
        <div className="pointer-events-none absolute inset-0 z-[5]">
          <LayeredFreeCropBoxOverlay
            space="output"
            layers={displayLayers}
            activeIndex={safeIdx}
            onSelectIndex={setActiveLayerIdx}
            onChange={onChange ? (next) => commitLayers(next) : undefined}
            onDraftChange={setDraftLayers}
            onEscape={() => {
              exitTriggerRef.current?.focus()
              setEditOutputHandles(false)
            }}
            interactive={editable && editOutputHandles}
          />
        </div>
      )}
    </div>
  )

  return (
    <div data-testid="layered-free-crop-monitor" className="@container/crop flex h-full min-h-0 w-full flex-col">
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-2 py-1.5",
          !onChange && "@min-[420px]/crop:hidden",
        )}
      >
        {onChange ? (
          <FreeCropLayerStrip
            layers={layers}
            activeIndex={safeIdx}
            onSelectIndex={setActiveLayerIdx}
            onAddLayer={() => {
              const added = createAddedFreeCropLayer(layers, sourceRatio || outputRatio, targetWidth, targetHeight)
              if (added) commitLayers([...layers, added], layers.length)
            }}
            onDeleteLayer={() => {
              if (layers.length > 1) commitLayers(layers.filter((_, i) => i !== safeIdx), Math.max(0, safeIdx - 1))
            }}
            onMoveBackward={() => {
              if (safeIdx > 0) commitLayers(reorderFreeCropLayers(layers, safeIdx, safeIdx - 1), safeIdx - 1)
            }}
            onMoveForward={() => {
              if (safeIdx < layers.length - 1) commitLayers(reorderFreeCropLayers(layers, safeIdx, safeIdx + 1), safeIdx + 1)
            }}
            onApplyPreset={(preset: FreeCropPreset) =>
              commitLayers(buildFreeCropPreset(preset, sourceRatio || outputRatio, targetWidth, targetHeight).layers, 0)
            }
            onReset={onExitLayered}
            disabled={!ready}
          />
        ) : (
          <span className="text-xs font-medium text-muted-foreground">{t.freeCanvas}</span>
        )}
        <div className="flex items-center gap-1">
          <div className="flex items-center rounded-md border border-border bg-muted/40 p-0.5 @min-[420px]/crop:hidden" role="group" aria-label={t.freeCanvas}>
            {([
              ["source", Crop, t.freeCanvasSourceView],
              ["output", Tv, t.freeCanvasOutputView],
            ] as const).map(([id, Icon, label]) => (
              <Tooltip key={id}>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon"
                    variant={mobileView === id ? "default" : "ghost"}
                    aria-label={label}
                    aria-pressed={mobileView === id}
                    data-testid={`free-crop-view-${id}`}
                    onClick={() => setMobileView(id)}
                    className="size-11"
                  >
                    <Icon aria-hidden="true" className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{label}</TooltipContent>
              </Tooltip>
            ))}
          </div>
          {onChange && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  ref={exitTriggerRef}
                  type="button"
                  size="icon"
                  variant={editOutputHandles ? "default" : "outline"}
                  data-testid="free-crop-toggle-output-edit"
                  aria-label={editOutputHandles ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
                  aria-pressed={editOutputHandles}
                  disabled={!ready}
                  onClick={() => {
                    if (!editOutputHandles) setMobileView("output")
                    setEditOutputHandles((v) => !v)
                  }}
                  className="size-11 shrink-0 sm:size-8"
                >
                  <Move aria-hidden="true" className="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {editOutputHandles ? t.freeCanvasDoneEditing : t.freeCanvasEditMode}
              </TooltipContent>
            </Tooltip>
          )}
        </div>
      </div>

      <div className="relative grid min-h-0 flex-1 grid-cols-1 gap-2 bg-zinc-950 p-2 @min-[420px]/crop:grid-cols-2">
        <div
          className={cn(
            "relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-md bg-black",
            mobileView === "output" && "invisible absolute inset-0 @min-[420px]/crop:visible @min-[420px]/crop:static",
          )}
        >
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-1.5 top-1.5 z-30 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white"
          >
            {t.freeCanvasSourceView}
          </span>
          {video}
          {sourceRatio > 0 && (
            <LayeredFreeCropBoxOverlay
              video={mediaRef}
              mediaSrc={mediaSrc}
              space="source"
              layers={displayLayers}
              activeIndex={safeIdx}
              onSelectIndex={setActiveLayerIdx}
              onChange={onChange ? (next) => commitLayers(next) : undefined}
              onDraftChange={setDraftLayers}
              onEscape={() => exitTriggerRef.current?.focus()}
              interactive={editable}
            />
          )}
          {notice && (
            <div className="absolute inset-x-2 bottom-2 z-40 flex flex-wrap items-center gap-2 rounded-md bg-black/85 px-2 py-1.5 text-xs text-white">
              {notice}
            </div>
          )}
        </div>

        <div
          className={cn(
            "relative flex min-h-0 min-w-0 items-center justify-center overflow-hidden rounded-md bg-zinc-950 [container-type:size]",
            mobileView === "source" && "hidden @min-[420px]/crop:flex",
          )}
        >
          <div
            className="relative overflow-hidden bg-black ring-1 ring-white/15"
            style={{
              aspectRatio: `${frameWidth} / ${frameHeight}`,
              width: `min(100cqw, ${outputRatio * 100}cqh)`,
            }}
          >
            {renderOutput ? renderOutput(primaryPanel, mediaSrc) : primaryPanel}
            {overlay && <div className="pointer-events-none absolute inset-0 z-10">{overlay}</div>}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute left-1.5 top-1.5 z-30 rounded bg-black/80 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white"
            >
              {t.freeCanvasOutputView}
            </span>
          </div>
        </div>
      </div>

      {footer && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-t border-border bg-card px-2 py-1">
          {footer}
        </div>
      )}
    </div>
  )
}

export function FreeCropSource({
  src,
  preview,
  blocked,
  busy,
  aspectRatio,
  targetWidth,
  targetHeight,
  sourceWidth,
  sourceHeight,
  crop,
  onChange,
  onExitLayered,
  overlay,
  renderOutput,
  onSourceLoad,
  fallback,
}: Omit<Props, "src" | "onError" | "sourceAction"> & {
  src?: string
  preview: FramePreviewState
  blocked?: boolean
  busy?: boolean
  fallback?: ReactNode
}) {
  const t = useT()
  const [brokenSource, setBrokenSource] = useState<string>()
  const error = preview.errorKind && (
    <p role="alert" className="text-sm text-destructive">
      {preview.errorKind === "busy" ? t.frameBusy : t.freeCropSourceError}
    </p>
  )
  const video = preview.video
  const url = src || video?.url
  if (url && url !== brokenSource) {
    const nextTime = preview.parsedSec
    const loadAnotherTime = video && onChange && nextTime !== null && video.atSec !== nextTime
    return (
      <FreeCropMonitor
        key={url}
        src={url}
        aspectRatio={aspectRatio}
        targetWidth={targetWidth}
        targetHeight={targetHeight}
        sourceWidth={sourceWidth ?? (src ? undefined : video?.sourceWidth)}
        sourceHeight={sourceHeight ?? (src ? undefined : video?.sourceHeight)}
        crop={crop}
        onChange={onChange}
        onExitLayered={onExitLayered}
        overlay={overlay}
        renderOutput={renderOutput}
        onSourceLoad={onSourceLoad}
        onError={() => {
          if (src) setBrokenSource(src)
          else if (video) preview.markImageBroken(video.id)
        }}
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
    <div className="flex size-full min-w-0 flex-col rounded-lg border border-border">
      {fallback && <div className="min-h-0 flex-1">{fallback}</div>}
      <div className="grid shrink-0 place-content-center justify-items-center gap-2 px-3 py-2 text-center">
        {url && url === brokenSource ? (
          <>
            <p role="alert" className="text-sm text-destructive">{t.freeCropSourceError}</p>
            <Button type="button" variant="outline" className="min-h-11" onClick={() => setBrokenSource(undefined)}>
              {t.clipEditorSourceRetry}
            </Button>
          </>
        ) : blocked || !preview.hasUrl ? (
          <p className="text-sm text-muted-foreground">{blocked ? t.freeCropSourceUnavailable : t.frameNeedUrl}</p>
        ) : (
          <>
            <Button type="button" variant="outline" className="min-h-11" disabled={preview.running || busy} onClick={preview.render}>
              {preview.running ? t.freeCropLoading : t.freeCropLoadSource}
            </Button>
            {error}
          </>
        )}
      </div>
    </div>
  )
}
