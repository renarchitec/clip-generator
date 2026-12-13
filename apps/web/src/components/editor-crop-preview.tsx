import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
} from "react"
import {
  ArrowDown,
  ArrowUp,
  Columns2,
  Move,
  PictureInPicture2,
  Plus,
  RotateCcw,
  Rows2,
  Trash2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  moveCrop,
  resizeCrop,
  type Crop,
  type CropCorner,
  type Layout,
} from "@/lib/clip-editor"
import {
  drawLayeredFreeCropFrame,
  FREE_CROP_MAX_LAYERS,
  moveFreeCropRect,
  resizeFreeCropRect,
  type FreeCropCorner,
  type FreeCropLayer,
  type FreeCropPreset,
} from "@/lib/free-crop"
import { useT } from "@/lib/i18n"
import { cn } from "@/lib/utils"

type PanelKey = "facecam" | "content"

/** Live 9:16 stacked output canvas rendered directly from the source video element. */
export function EditorCropPreview({
  video,
  layout,
  mediaSrc,
  className,
  onClick,
}: {
  video: RefObject<HTMLVideoElement | null>
  layout: Layout
  /** Rebinds the draw loop when the <video> mounts or its src becomes available. */
  mediaSrc?: string
  className?: string
  onClick?: () => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const media = video.current
    const ctx = canvas.current?.getContext("2d")
    if (!media || !ctx) return

    let rafId = 0

    const draw = () => {
      if (!media || !ctx || media.readyState < 2 || !media.videoWidth || !media.videoHeight) {
        return
      }
      ctx.fillStyle = "#000"
      ctx.fillRect(0, 0, 270, 480)
      let y = 0
      const order: PanelKey[] = layout.swap
        ? ["content", "facecam"]
        : ["facecam", "content"]

      for (const key of order) {
        const h = 480 * (key === "facecam" ? layout.ratio : 1 - layout.ratio)
        const r = layout[key]
        const w = Math.max(1, r.w * media.videoWidth)
        const sh = Math.max(1, r.h * media.videoHeight)
        const scale = Math.max(270 / w, h / sh)
        ctx.drawImage(
          media,
          r.x * media.videoWidth + (w - 270 / scale) / 2,
          r.y * media.videoHeight + (sh - h / scale) / 2,
          270 / scale,
          h / scale,
          0,
          y,
          270,
          h,
        )
        y += h
      }
    }

    const tick = () => {
      draw()
      if (!media.paused && !media.ended) {
        rafId = window.requestAnimationFrame(tick)
      }
    }

    const onPlay = () => {
      window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(tick)
    }

    draw()
    const events = ["loadeddata", "seeked", "timeupdate"] as const
    for (const name of events) media.addEventListener(name, draw)
    media.addEventListener("play", onPlay)
    if (!media.paused && !media.ended) onPlay()

    return () => {
      window.cancelAnimationFrame(rafId)
      for (const name of events) media.removeEventListener(name, draw)
      media.removeEventListener("play", onPlay)
    }
  }, [video, layout, mediaSrc])

  const topPanel: PanelKey = layout.swap ? "content" : "facecam"
  const bottomPanel: PanelKey = layout.swap ? "facecam" : "content"
  const topPct = Math.round((topPanel === "facecam" ? layout.ratio : 1 - layout.ratio) * 100)

  return (
    <div
      className={cn(
        "relative aspect-[9/16] overflow-hidden rounded-lg border border-white/15 bg-black select-none",
        className,
      )}
    >
      <canvas
        ref={canvas}
        width={270}
        height={480}
        onClick={onClick}
        aria-label="9:16 stacked output preview"
        className={cn("h-full w-full object-contain", onClick && "cursor-pointer")}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 border-t border-white/40"
        style={{ top: `${topPct}%` }}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-1.5 top-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white"
      >
        {topPanel === "facecam" ? "CAM" : "CONTENT"} · {topPct}%
      </span>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/75 px-1.5 py-0.5 font-mono text-[10px] font-medium text-white"
      >
        {bottomPanel === "facecam" ? "CAM" : "CONTENT"} · {100 - topPct}%
      </span>
    </div>
  )
}

type VideoBox = { left: number; top: number; width: number; height: number }

function computeContainedBox(
  containerW: number,
  containerH: number,
  videoW: number,
  videoH: number,
): VideoBox | null {
  if (!containerW || !containerH || !videoW || !videoH) return null
  const containerRatio = containerW / containerH
  const videoRatio = videoW / videoH
  if (videoRatio > containerRatio) {
    const width = containerW
    const height = containerW / videoRatio
    return { left: 0, top: (containerH - height) / 2, width, height }
  }
  const height = containerH
  const width = containerH * videoRatio
  return { left: (containerW - width) / 2, top: 0, width, height }
}

const CORNERS: { id: CropCorner; pos: string; cursor: string }[] = [
  { id: "nw", pos: "-left-1.5 -top-1.5", cursor: "cursor-nwse-resize" },
  { id: "ne", pos: "-right-1.5 -top-1.5", cursor: "cursor-nesw-resize" },
  { id: "sw", pos: "-left-1.5 -bottom-1.5", cursor: "cursor-nesw-resize" },
  { id: "se", pos: "-right-1.5 -bottom-1.5", cursor: "cursor-nwse-resize" },
]

/** Interactive normalized Facecam & Content crop boxes aligned directly over the source <video>. */
export function EditorSourceCropOverlay({
  video,
  layout,
  mediaSrc,
  onChange,
  disabled,
  activePanel,
  onSelectPanel,
}: {
  video: RefObject<HTMLVideoElement | null>
  layout: Layout
  mediaSrc?: string
  onChange: (next: Layout) => void
  disabled?: boolean
  activePanel: PanelKey
  onSelectPanel: (panel: PanelKey) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<VideoBox | null>(null)
  const dragRef = useRef<{
    panel: PanelKey
    mode: "move" | CropCorner
    startX: number
    startY: number
    origin: Crop
    boxW: number
    boxH: number
  } | null>(null)

  useEffect(() => {
    const media = video.current
    const container = containerRef.current
    if (!media || !container) return

    const sync = () => {
      const rect = container.getBoundingClientRect()
      setBox(
        computeContainedBox(
          rect.width,
          rect.height,
          media.videoWidth,
          media.videoHeight,
        ),
      )
    }

    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(container)
    media.addEventListener("loadedmetadata", sync)
    media.addEventListener("resize", sync)
    return () => {
      observer.disconnect()
      media.removeEventListener("loadedmetadata", sync)
      media.removeEventListener("resize", sync)
    }
  }, [video, mediaSrc])

  const startDrag = (
    event: PointerEvent<HTMLElement>,
    panel: PanelKey,
    mode: "move" | CropCorner,
  ) => {
    if (disabled || !box) return
    event.preventDefault()
    event.stopPropagation()
    onSelectPanel(panel)
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      panel,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      origin: layout[panel],
      boxW: box.width,
      boxH: box.height,
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag) return
    const dx = (event.clientX - drag.startX) / drag.boxW
    const dy = (event.clientY - drag.startY) / drag.boxH
    const nextCrop =
      drag.mode === "move"
        ? moveCrop(drag.origin, dx, dy)
        : resizeCrop(drag.origin, drag.mode, dx, dy)
    onChange({ ...layout, [drag.panel]: nextCrop })
  }

  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (dragRef.current) {
      dragRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>, panel: PanelKey) => {
    if (disabled) return
    const step = event.shiftKey ? 0.05 : 0.02
    let dx = 0
    let dy = 0
    if (event.key === "ArrowLeft") dx = -step
    else if (event.key === "ArrowRight") dx = step
    else if (event.key === "ArrowUp") dy = -step
    else if (event.key === "ArrowDown") dy = step
    else return
    event.preventDefault()
    onSelectPanel(panel)
    onChange({ ...layout, [panel]: moveCrop(layout[panel], dx, dy) })
  }

  const panels: PanelKey[] = activePanel === "facecam"
    ? ["content", "facecam"]
    : ["facecam", "content"]

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {box && (
        <div
          className="absolute"
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          }}
        >
          {panels.map((panel) => {
            const crop = layout[panel]
            const isCam = panel === "facecam"
            const isSelected = activePanel === panel
            return (
              <div
                key={panel}
                role="region"
                tabIndex={disabled ? -1 : 0}
                aria-label={
                  isCam
                    ? "Facecam crop region. Drag or use arrow keys to move."
                    : "Content crop region. Drag or use arrow keys to move."
                }
                onPointerDown={(e) => startDrag(e, panel, "move")}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
                onKeyDown={(e) => onKeyDown(e, panel)}
                onFocus={() => onSelectPanel(panel)}
                className={cn(
                  "pointer-events-auto absolute touch-none rounded-[2px] border-2 transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white",
                  disabled ? "cursor-not-allowed opacity-60" : "cursor-move",
                  isCam
                    ? "border-[#5CE1C4] bg-[#5CE1C4]/10"
                    : "border-white/90 bg-white/[0.04]",
                  isSelected
                    ? isCam
                      ? "z-20 shadow-[0_0_0_1px_rgba(0,0,0,0.85)]"
                      : "z-20 shadow-[0_0_0_1px_rgba(0,0,0,0.85)]"
                    : "z-10 opacity-80",
                )}
                style={{
                  left: `${crop.x * 100}%`,
                  top: `${crop.y * 100}%`,
                  width: `${crop.w * 100}%`,
                  height: `${crop.h * 100}%`,
                }}
              >
                <span
                  className={cn(
                    "pointer-events-none absolute left-1 top-1 inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wide shadow-xs",
                    isCam
                      ? "bg-[#5CE1C4] text-[#09090b]"
                      : "bg-zinc-950/90 text-white ring-1 ring-white/25",
                  )}
                >
                  {isCam ? "Facecam" : "Content"}
                </span>
                {!disabled &&
                  CORNERS.map((corner) => (
                    <span
                      key={corner.id}
                      aria-hidden="true"
                      onPointerDown={(e) => startDrag(e, panel, corner.id)}
                      onPointerMove={onPointerMove}
                      onPointerUp={onPointerUp}
                      onPointerCancel={onPointerUp}
                      className={cn(
                        "absolute size-3.5 rounded-[2px] border border-zinc-950 shadow-xs",
                        corner.pos,
                        corner.cursor,
                        isCam ? "bg-[#5CE1C4]" : "bg-white",
                      )}
                    />
                  ))}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

const LAYER_COLORS = [
  { border: "border-[#5CE1C4]", bg: "bg-[#5CE1C4]/10", badge: "bg-[#5CE1C4] text-[#09090b]", handle: "bg-[#5CE1C4]" },
  { border: "border-amber-300", bg: "bg-amber-300/10", badge: "bg-amber-300 text-zinc-950", handle: "bg-amber-300" },
  { border: "border-sky-300", bg: "bg-sky-300/10", badge: "bg-sky-300 text-zinc-950", handle: "bg-sky-300" },
  { border: "border-rose-300", bg: "bg-rose-300/10", badge: "bg-rose-300 text-zinc-950", handle: "bg-rose-300" },
] as const

export function LayeredFreeCropCanvas({
  video,
  layers,
  targetWidth,
  targetHeight,
  sourceWidth,
  sourceHeight,
  mediaSrc,
  className,
  onClick,
  ariaLabel,
}: {
  video: RefObject<HTMLVideoElement | null>
  layers: readonly FreeCropLayer[]
  targetWidth: number
  targetHeight: number
  sourceWidth?: number
  sourceHeight?: number
  mediaSrc?: string
  className?: string
  onClick?: () => void
  ariaLabel?: string
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const drawRef = useRef<(() => void) | null>(null)
  const layersRef = useRef(layers)
  layersRef.current = layers

  useEffect(() => {
    const media = video.current
    const canvas = canvasRef.current
    if (!media || !canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return

    let rafId = 0

    const draw = () => {
      if (media.readyState < 2 || !media.videoWidth || !media.videoHeight) {
        ctx.fillStyle = "#000000"
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        return
      }
      drawLayeredFreeCropFrame(
        ctx,
        media,
        layersRef.current,
        targetWidth,
        targetHeight,
        canvas.width,
        canvas.height,
        sourceWidth,
        sourceHeight,
      )
    }
    drawRef.current = draw

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      const dpr = window.devicePixelRatio || 1
      const width = Math.max(2, Math.round(rect.width * dpr))
      const height = Math.max(2, Math.round(rect.height * dpr))
      if (canvas.width !== width) canvas.width = width
      if (canvas.height !== height) canvas.height = height
      draw()
    }

    const tick = () => {
      draw()
      if (!media.paused && !media.ended) {
        rafId = window.requestAnimationFrame(tick)
      }
    }

    const onPlay = () => {
      window.cancelAnimationFrame(rafId)
      rafId = window.requestAnimationFrame(tick)
    }

    const observer = new ResizeObserver(resize)
    observer.observe(canvas)
    resize()

    const events = ["loadeddata", "loadedmetadata", "seeked", "timeupdate"] as const
    for (const name of events) media.addEventListener(name, draw)
    media.addEventListener("play", onPlay)
    if (!media.paused && !media.ended) onPlay()

    return () => {
      observer.disconnect()
      drawRef.current = null
      window.cancelAnimationFrame(rafId)
      for (const name of events) media.removeEventListener(name, draw)
      media.removeEventListener("play", onPlay)
    }
  }, [video, targetWidth, targetHeight, sourceWidth, sourceHeight, mediaSrc])

  useEffect(() => { drawRef.current?.() }, [layers])

  return (
    <canvas
      ref={canvasRef}
      data-testid="layered-free-crop-canvas"
      onClick={onClick}
      aria-label={ariaLabel ?? "Layered free crop preview"}
      className={cn("block size-full bg-black", onClick && "cursor-pointer", className)}
    />
  )
}

export function LayeredFreeCropBoxOverlay({
  video,
  space,
  layers,
  activeIndex,
  onSelectIndex,
  onChange,
  onDraftChange,
  onEscape,
  disabled,
  interactive = true,
  mediaSrc,
}: {
  video?: RefObject<HTMLVideoElement | null>
  space: "source" | "output"
  layers: readonly FreeCropLayer[]
  activeIndex: number
  onSelectIndex: (index: number) => void
  onChange?: (next: FreeCropLayer[]) => void
  onDraftChange?: (draft: FreeCropLayer[] | null) => void
  onEscape?: () => void
  disabled?: boolean
  interactive?: boolean
  mediaSrc?: string
}) {
  const t = useT()
  const containerRef = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<VideoBox | null>(null)
  const draftRef = useRef<FreeCropLayer[] | null>(null)
  const dragRef = useRef<{
    pointerId: number
    index: number
    mode: "move" | FreeCropCorner
    startX: number
    startY: number
    origin: FreeCropLayer
    baseLayers: FreeCropLayer[]
    boxW: number
    boxH: number
  } | null>(null)

  useEffect(() => {
    const container = containerRef.current
    if (!container) return
    const media = space === "source" ? video?.current ?? null : null

    const sync = () => {
      const rect = container.getBoundingClientRect()
      if (!rect.width || !rect.height) {
        setBox(null)
        return
      }
      if (space === "source" && media) {
        setBox(computeContainedBox(rect.width, rect.height, media.videoWidth, media.videoHeight))
      } else {
        setBox({ left: 0, top: 0, width: rect.width, height: rect.height })
      }
    }

    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(container)
    if (media) {
      media.addEventListener("loadedmetadata", sync)
      media.addEventListener("resize", sync)
    }
    return () => {
      observer.disconnect()
      if (media) {
        media.removeEventListener("loadedmetadata", sync)
        media.removeEventListener("resize", sync)
      }
    }
  }, [video, space, mediaSrc])

  const canEdit = Boolean(interactive && !disabled && onChange)

  const startDrag = (
    event: PointerEvent<HTMLElement>,
    index: number,
    mode: "move" | FreeCropCorner,
  ) => {
    if (!canEdit || !box || event.button !== 0 || dragRef.current) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.focus({ preventScroll: true })
    onSelectIndex(index)
    event.currentTarget.setPointerCapture(event.pointerId)
    dragRef.current = {
      pointerId: event.pointerId,
      index,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      origin: layers[index],
      baseLayers: [...layers],
      boxW: box.width,
      boxH: box.height,
    }
  }

  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.stopPropagation()
    const dx = (event.clientX - drag.startX) / drag.boxW
    const dy = (event.clientY - drag.startY) / drag.boxH
    const updated =
      drag.mode === "move"
        ? moveFreeCropRect(drag.origin, space, dx, dy)
        : resizeFreeCropRect(drag.origin, space, drag.mode, dx, dy)
    const next = drag.baseLayers.map((item, i) => (i === drag.index ? updated : item))
    draftRef.current = next
    onDraftChange?.(next)
  }

  const finishDrag = (event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    event.stopPropagation()
    dragRef.current = null
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    const committed = draftRef.current
    draftRef.current = null
    onDraftChange?.(null)
    if (committed) onChange?.(committed)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, mode: "move" | FreeCropCorner) => {
    if (!canEdit) return
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.blur()
      onEscape?.()
      return
    }
    const step = event.shiftKey ? 0.05 : 0.01
    let dx = 0
    let dy = 0
    if (event.key === "ArrowLeft") dx = -step
    else if (event.key === "ArrowRight") dx = step
    else if (event.key === "ArrowUp") dy = -step
    else if (event.key === "ArrowDown") dy = step
    else {
      if (["s", "i", "o", "delete", "backspace", " "].includes(event.key.toLowerCase())) event.stopPropagation()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    onSelectIndex(index)
    const next = layers.map((item, i) =>
      i !== index ? item : mode === "move"
        ? moveFreeCropRect(item, space, dx, dy)
        : resizeFreeCropRect(item, space, mode, dx, dy),
    )
    onChange?.(next)
  }

  return (
    <div
      ref={containerRef}
      data-testid={`layered-free-crop-overlay-${space}`}
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {box && (
        <div
          className="absolute"
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
          }}
        >
          {layers.map((layer, index) => {
            const palette = LAYER_COLORS[index % LAYER_COLORS.length]
            const isSelected = index === activeIndex
            const rectLeft = space === "source" ? layer.x : layer.outX
            const rectTop = space === "source" ? layer.y : layer.outY
            const rectW = space === "source" ? layer.width : layer.outWidth
            const rectH = space === "source" ? layer.height : layer.outHeight
            const handleLabel = (
              space === "source" ? t.freeCanvasSourceHandle : t.freeCanvasOutputHandle
            ).replace("{n}", String(index + 1))

            return (
              <div
                key={index}
                data-testid={`free-crop-box-${space}-${index + 1}`}
                data-active={isSelected ? "true" : "false"}
                className={cn(
                  "pointer-events-none absolute rounded-[2px] border-2",
                  palette.border,
                  isSelected
                    ? cn(palette.bg, "z-20 shadow-[0_0_0_1px_rgba(0,0,0,0.85)]")
                    : "z-10 bg-transparent opacity-75",
                )}
                style={{
                  left: `${rectLeft * 100}%`,
                  top: `${rectTop * 100}%`,
                  width: `${rectW * 100}%`,
                  height: `${rectH * 100}%`,
                }}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute left-1 top-1 inline-flex size-5 items-center justify-center rounded font-mono text-[10px] font-bold shadow-xs",
                    isSelected ? palette.badge : "bg-zinc-950/90 text-white ring-1 ring-white/25",
                  )}
                >
                  {index + 1}
                </span>
                {canEdit && isSelected && <>
                  <button
                    type="button"
                    aria-label={handleLabel}
                    data-testid={`free-crop-handle-${space}-move`}
                    onPointerDown={(e) => startDrag(e, index, "move")}
                    onPointerMove={onPointerMove}
                    onPointerUp={finishDrag}
                    onPointerCancel={finishDrag}
                    onKeyDown={(e) => onKeyDown(e, index, "move")}
                    className="pointer-events-auto absolute left-1/2 top-1/2 grid size-11 -translate-x-1/2 -translate-y-1/2 touch-none cursor-move place-items-center rounded focus-visible:outline-2 focus-visible:outline-white"
                  >
                    <Move aria-hidden="true" className="size-6 rounded bg-black/85 p-1 text-white" />
                  </button>
                  {CORNERS.map((corner) => (
                    <button
                      key={corner.id}
                      type="button"
                      aria-label={t.freeCanvasResizeHandle.replace("{corner}", t.freeCanvasCorners[corner.id])}
                      data-testid={`free-crop-handle-${space}-${corner.id}`}
                      onPointerDown={(e) => startDrag(e, index, corner.id)}
                      onPointerMove={onPointerMove}
                      onPointerUp={finishDrag}
                      onPointerCancel={finishDrag}
                      onKeyDown={(e) => onKeyDown(e, index, corner.id)}
                      className={cn(
                        "pointer-events-auto absolute grid size-11 touch-none rounded focus-visible:outline-2 focus-visible:outline-white",
                        corner.id === "nw" && "left-0 top-0 place-items-start",
                        corner.id === "ne" && "right-0 top-0 place-items-start justify-items-end",
                        corner.id === "sw" && "bottom-0 left-0 place-items-end justify-items-start",
                        corner.id === "se" && "bottom-0 right-0 place-items-end",
                        corner.cursor,
                      )}
                    >
                      <span
                        className={cn(
                          "block size-3.5 rounded-[2px] border border-zinc-950 shadow-xs",
                          palette.handle,
                        )}
                      />
                    </button>
                  ))}
                </>}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Compact icon-first layer strip & quick layout presets for Multi-Crop Free Canvas. */
export function FreeCropLayerStrip({
  layers,
  activeIndex,
  onSelectIndex,
  onAddLayer,
  onDeleteLayer,
  onMoveBackward,
  onMoveForward,
  onApplyPreset,
  onReset,
  disabled,
  className,
}: {
  layers: readonly FreeCropLayer[]
  activeIndex: number
  onSelectIndex: (index: number) => void
  onAddLayer: () => void
  onDeleteLayer: () => void
  onMoveBackward: () => void
  onMoveForward: () => void
  onApplyPreset: (preset: FreeCropPreset) => void
  onReset?: () => void
  disabled?: boolean
  className?: string
}) {
  const t = useT()
  const atMax = layers.length >= FREE_CROP_MAX_LAYERS
  const canDelete = layers.length > 1
  const canSendBackward = activeIndex > 0
  const canBringForward = activeIndex < layers.length - 1

  const iconBtnClass = "size-11 shrink-0 sm:size-8"

  return (
    <div
      data-testid="free-crop-layer-strip"
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-1.5",
        className,
      )}
    >
      <div className="flex items-center gap-1" role="group" aria-label={t.freeCanvas}>
        {layers.map((_, idx) => {
          const isSelected = idx === activeIndex
          return (
            <Tooltip key={idx}>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon"
                  variant={isSelected ? "default" : "outline"}
                  aria-label={t.freeCanvasLayer.replace("{n}", String(idx + 1))}
                  aria-pressed={isSelected}
                  disabled={disabled}
                  onClick={() => onSelectIndex(idx)}
                  className={cn(iconBtnClass, "font-mono text-xs font-semibold tabular-nums")}
                >
                  {idx + 1}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t.freeCanvasLayer.replace("{n}", String(idx + 1))}
              </TooltipContent>
            </Tooltip>
          )
        })}

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="outline"
              data-testid="free-crop-add-layer"
              aria-label={atMax ? t.freeCanvasMaxLayers : t.freeCanvasAddLayer}
              disabled={disabled || atMax}
              onClick={onAddLayer}
              className={iconBtnClass}
            >
              <Plus aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {atMax ? t.freeCanvasMaxLayers : t.freeCanvasAddLayer}
          </TooltipContent>
        </Tooltip>
      </div>

      <div className="flex items-center gap-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid="free-crop-send-backward"
              aria-label={t.freeCanvasSendBackward}
              disabled={disabled || !canSendBackward}
              onClick={onMoveBackward}
              className={iconBtnClass}
            >
              <ArrowDown aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t.freeCanvasSendBackward}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid="free-crop-bring-forward"
              aria-label={t.freeCanvasBringForward}
              disabled={disabled || !canBringForward}
              onClick={onMoveForward}
              className={iconBtnClass}
            >
              <ArrowUp aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t.freeCanvasBringForward}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              data-testid="free-crop-delete-layer"
              aria-label={t.freeCanvasDeleteLayer}
              disabled={disabled || !canDelete}
              onClick={onDeleteLayer}
              className={iconBtnClass}
            >
              <Trash2 aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t.freeCanvasDeleteLayer}</TooltipContent>
        </Tooltip>
      </div>

      <div className="flex items-center gap-1 border-l border-border pl-1.5">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="outline"
              data-testid="free-crop-preset-stack"
              aria-label={t.freeCanvasPresetStack}
              disabled={disabled}
              onClick={() => onApplyPreset("stack")}
              className={iconBtnClass}
            >
              <Rows2 aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t.freeCanvasPresetStack}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="outline"
              data-testid="free-crop-preset-side"
              aria-label={t.freeCanvasPresetSideBySide}
              disabled={disabled}
              onClick={() => onApplyPreset("side_by_side")}
              className={iconBtnClass}
            >
              <Columns2 aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t.freeCanvasPresetSideBySide}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              size="icon"
              variant="outline"
              data-testid="free-crop-preset-pip"
              aria-label={t.freeCanvasPresetPip}
              disabled={disabled}
              onClick={() => onApplyPreset("pip")}
              className={iconBtnClass}
            >
              <PictureInPicture2 aria-hidden="true" className="size-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{t.freeCanvasPresetPip}</TooltipContent>
        </Tooltip>

        {onReset && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                size="icon"
                variant="ghost"
                data-testid="free-crop-reset"
                aria-label={t.freeCropReset}
                disabled={disabled}
                onClick={onReset}
                className={iconBtnClass}
              >
                <RotateCcw aria-hidden="true" className="size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t.freeCropReset}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  )
}
